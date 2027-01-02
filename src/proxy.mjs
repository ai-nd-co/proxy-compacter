// Anthropic pass-through proxy with smart-compaction substitution (prototype).
// - forwards every request with headers untouched (minus hop-by-hop), body bytes untouched unless a
//   substitution rule applies to /v1/messages (and count_tokens)
// - pipes the response bytes untouched; tees the stream to read usage, which drives the compaction trigger
// - CAPTURE_DIR: writes request bodies (+ header NAMES only) for experiments — private content, never commit
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { alignedEnv, applyRule, envKey, hasThinking, replayPlan, sha, stripAllThinking, stripThinkingWhere, thinkingKey } from './substitute.mjs';
import { applyGeminiRule, geminiErrorType, geminiSessionKey, geminiToCanonical, geminiUsageToStandard, isGeminiGeneratePath, isGeminiMainThread, isGeminiModelsPath, isGeminiSideRequest, rewriteGeminiModelLimits } from './gemini.mjs';
import { applyResponsesRule, isResponsesPath, RESPONSES_PROTOCOL, responsesError, responsesOrigin, responsesSessionKey, responsesToCanonical, responsesUsageToStandard, splitAgentPath } from './responses.mjs';
import { AGENT_HEADER, RuleStore, Trigger, agentNoteFrom, isMainThread, parseGraftList, readRootsOf, requestEstimate, rereadSettings, ruleIdOf, sessionKey, usesHourCache } from './trigger.mjs';
import { appendPrivate, checkTrustedFile, ensurePrivate, writeFileAtomic } from './safefs.mjs';

const PORT = Number(process.env.PORT || 8788);
const UPSTREAM = new URL(process.env.UPSTREAM || 'https://api.anthropic.com');
const CAPTURE_DIR = process.env.CAPTURE_DIR || '';
const USAGE_LOG = process.env.USAGE_LOG || '';
const CLIENT_KEY_HEADER = 'x-proxy-compacter-key';
const HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'content-length', 'te', 'trailer', CLIENT_KEY_HEADER, AGENT_HEADER]);
const positive = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : undefined);

// The upstream receives the client's credentials: cleartext only to this machine itself.
const isLoopbackHost = (h) => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i.test(String(h || ''));
// the host as the HTTP client takes it (an IPv6 literal without its brackets)
const UPSTREAM_HOST = UPSTREAM.hostname.replace(/^\[(.*)\]$/, '$1');
if (UPSTREAM.protocol !== 'https:' && !(UPSTREAM.protocol === 'http:' && isLoopbackHost(UPSTREAM.hostname))) {
  console.error(`UPSTREAM must be https:// (plain http only to a loopback address): ${UPSTREAM.protocol}//${UPSTREAM.hostname}; refusing to start`);
  process.exit(2);
}

// Client authentication. Loopback is shared by every local process (and reachable from browser pages), so a request is
// served only when it carries the client key in the x-proxy-compacter-key header (COMPACT_CLIENT_KEY; an installed
// proxy always has one, COMPACT_REQUIRE_CLIENT_KEY=1). Checked before any of the body is read: an unauthenticated caller
// gets no upstream call, no compaction and no buffering. Without a key (a hand-configured proxy) every local caller is
// served as before, with a warning at start.
const CLIENT_KEY = process.env.COMPACT_CLIENT_KEY || '';
if (process.env.COMPACT_REQUIRE_CLIENT_KEY === '1' && !CLIENT_KEY) {
  console.error('COMPACT_REQUIRE_CLIENT_KEY=1 but COMPACT_CLIENT_KEY is not set: refusing to start (run `proxy-compacter install` again)');
  process.exit(2);
}
if (CLIENT_KEY && CLIENT_KEY.length < 32) {
  console.error('COMPACT_CLIENT_KEY is shorter than 32 characters: refusing to start');
  process.exit(2);
}
if (!CLIENT_KEY) console.error('WARNING no client key (COMPACT_CLIENT_KEY): every local process can send requests through this proxy and start compactions with its summariser');
const keyDigest = (v) => crypto.createHash('sha256').update(String(v)).digest();
const WANT_KEY = CLIENT_KEY ? keyDigest(CLIENT_KEY) : null;
const keyOk = (req) => !WANT_KEY || crypto.timingSafeEqual(keyDigest(req.headers[CLIENT_KEY_HEADER] ?? ''), WANT_KEY);
// the request body cap (bytes) and the most requests served at once; beyond them 413 / 529, before anything is read
// and the bytes of request bodies held at once across all of them (COMPACT_MAX_BUFFERED_BYTES). Each a whole number > 0.
const whole = (v, d) => (/^\d{1,15}$/.test(String(v ?? '').trim()) && Number(v) > 0 ? Number(v) : d);
const MAX_BODY = whole(process.env.COMPACT_MAX_BODY_BYTES, 128 * 1024 * 1024);
const MAX_ACTIVE = whole(process.env.COMPACT_MAX_REQUESTS, 256);
const MAX_BUFFERED = whole(process.env.COMPACT_MAX_BUFFERED_BYTES, 512 * 1024 * 1024);
const GEMINI_CHECKPOINT_LIMIT = whole(process.env.COMPACT_GEMINI_CHECKPOINT_LIMIT, 0);
const MODELS_REWRITE_MAX = 4 * 1024 * 1024;
const MODELS_INFLATE_MAX = 8 * 1024 * 1024;
let active = 0, buffered = 0;
// the unauthenticated connectivity checks have their own small budget and a short deadline
const MAX_HELLO = 8, HELLO_MS = 10_000;
// what count_tokens accepts of a request, and how long its answer is waited for
const COUNT_FIELDS = ['model', 'system', 'messages', 'tools', 'tool_choice', 'thinking'], COUNT_MS = 30_000;
// a provider's answer that the request is over the model's context window, with the size it counted when it says so
const TOO_LONG = /prompt is too long|input token count.{0,40}exceeds/i, TOO_LONG_TOKENS = /(\d{5,})\s*tokens?\s*>|token count \(?(\d{5,})/i;
// what such a refusal says: how long the request is (or that much and more, when it gives no number) and, if stated, the most it may be
const statedSize = (text, limit) => {
  const m = TOO_LONG_TOKENS.exec(text), n = m ? Number(m[1] ?? m[2]) : NaN, max = />\s*(\d{5,})/.exec(text);
  return { size: n, tokens: Math.max(Number.isFinite(n) ? n : 0, limit + 1), max: max ? Number(max[1]) : Infinity };
};
let hellos = 0;
// The Host a local client sends (a DNS-rebound page sends its own name), and no browser: a page's request carries Origin
// or Sec-Fetch-Site/Dest/User (Node's own fetch sends only Sec-Fetch-Mode, which is allowed).
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const hostOk = (req) => HOSTS.has(String(req.headers.host || '').toLowerCase());
const fromBrowser = (req) => ['origin', 'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user'].some((h) => req.headers[h] != null);
// Claude Code's connectivity check (HEAD/GET /api/hello, no body) is sent without its custom headers: it is answered
// by a fresh request to the upstream that carries none of the caller's headers (helloForward)
const isHello = (req) => (req.method === 'HEAD' || req.method === 'GET') && req.url.split('?')[0] === '/api/hello'
  && !Number(req.headers['content-length'] || 0) && req.headers['transfer-encoding'] == null;
const hasBody = (req) => Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'] != null;
const pathOnly = (url) => String(url).split('?')[0];
// An answer to a request that is not served; the connection is closed once it is sent (its body is never read).
function reject(req, res, status, type, message) {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }), () => req.socket.destroy());
}

// Files and directories that hold conversation text (POSIX): this user's own, nobody else's access. A weaker mode is
// narrowed at start; a link or someone else's is refused.
function privatePaths() {
  const fixed = [];
  const check = (p, dir) => { if (p && ensurePrivate(p, { dir }) === 'fixed') fixed.push(p); };
  check(process.env.STORE_DIR, true);
  if (Number(process.env.COMPACT_LAYOUT) === 3) check(path.resolve(process.env.COMPACT_ARCHIVE_DIR || path.join(path.dirname(path.resolve(process.env.STORE_DIR || '.')), 'archive')), true);
  check(CAPTURE_DIR, true);
  check(USAGE_LOG, false);
  if (fixed.length) console.error(`note: access for group and others removed from ${fixed.join(', ')}`);
}
try { privatePaths(); } catch (e) { console.error(`${e.message}; refusing to start`); process.exit(2); }

if (process.env.COMPACTOR && !process.env.STORE_DIR) {
  console.error('COMPACTOR is set but STORE_DIR is not: rules must persist, refusing to start');
  process.exit(2);
}
// Without a store the proxy is a plain pass-through.
const store = process.env.STORE_DIR ? new RuleStore(process.env.STORE_DIR) : null;
// COMPACTOR is loaded as code: the file must be this user's (or root's) and not writable by others (safefs.mjs).
if (process.env.COMPACTOR) {
  try { const w = checkTrustedFile(path.resolve(process.env.COMPACTOR), 'COMPACTOR module'); if (w) console.error(`warning: ${w}`); } catch (e) { console.error(`${e.message}`); process.exit(2); }
}
// as a file URL: a Windows drive-letter path is not a valid ESM specifier
const compactor = process.env.COMPACTOR ? await import(pathToFileURL(path.resolve(process.env.COMPACTOR)).href) : null;
const compact = compactor?.compactWithEnv || null;
// a GLM endpoint that would get the conversation in cleartext is refused at start, not at the first compaction
if (compactor?.glmBaseUrl && process.env.GLM_BASE_URL) { try { compactor.glmBaseUrl(process.env.GLM_BASE_URL); } catch (e) { console.error(`${e.message}; refusing to start`); process.exit(2); } }
const recompact = compactor?.recompactWithEnv || null;
// the summariser chain, and a CLI it names that cannot start here, at start rather than at the first compaction
if (compact && compactor?.summarizerProblemsWithEnv) {
  const { chain, problems } = compactor.summarizerProblemsWithEnv();
  if (chain.length > 1) console.error(`summariser chain: ${chain.join(' -> ')}`);
  for (const p of problems) console.error(`ALARM summariser: ${p}`);
}
// the owner's messages in folded blocks as one summary per block (COMPACT_OWNER_DIGEST=1) and one-line pointers
// (COMPACT_OWNER_POINTERS=1), both read at each call
const pointers = compactor?.ownerMessagesWithEnv || compactor?.ownerPointersWithEnv || null;
// those summaries are made after the rule is saved, for the next compaction
const digestLater = compactor?.ownerDigestLaterWithEnv || null;
const render = compactor?.renderStack || null;
// skills, and open-items lists, superseded by a newer block's copy
const dedupe = compactor?.dropSuperseded || compactor?.dropSupersededSkills || null;
// archived legacy harness items misattributed as kind: 'user'
const cleanup = compactor?.dropArchivedLegacyHarness || null;
const totalTimeoutMs = Number(process.env.COMPACT_TOTAL_TIMEOUT_MS);
// re-reads and pins: Linux only unless explicitly allowed (rereadSettings)
const reread = rereadSettings();
if (reread.warning) console.error(reread.warning);
const trigger = store && new Trigger({
  store, compact, recompact, pointers, digestLater, render, dedupe, cleanup,
  summaryBudget: Number(process.env.COMPACT_SUMMARY_BUDGET || 150_000),
  trigger: Number(process.env.COMPACT_TRIGGER || 400_000),
  // Earliest start for the growth-based headroom; unset = the trigger itself (no earlier start).
  triggerFloor: positive(process.env.COMPACT_TRIGGER_FLOOR),
  fraction: Number(process.env.COMPACT_FRACTION || 0.5),
  hardCap: positive(process.env.COMPACT_HARD_CAP) ?? 900_000,
  // The model's real context window: the size a request the provider refused as too long is taken to have at least.
  // the first pause between two tries of a request held over the hard cap; it doubles up to 5 minutes
  holdRetryMs: positive(process.env.COMPACT_HOLD_RETRY_MS) ?? 15_000,
  blockingMs: totalTimeoutMs > 0 ? Math.min(2 ** 31 - 1, totalTimeoutMs) : 1_500_000,
  // Index of files each compacted span changed (paths only), after the summary. On unless COMPACT_CHANGED_FILES=0.
  changedFiles: process.env.COMPACT_CHANGED_FILES !== '0',
  // Re-read this many of the files the compacted span worked from and replay them as Read results (0 = off).
  reads: reread.reads,
  // Files re-read in full at every compaction once the conversation has read them: a regex on the real path (e.g.
  // an agent's role file). Unset = off.
  pin: reread.pin,
  // With pins on: the role-file directory for a conversation with no role file pinned (`<dir>/<hub name>.md`,
  // COMPACT_ROLE_DIR) and named workspaces for read-first paths (COMPACT_READ_FIRST_ROOTS). Unset = off.
  // The Markdown files a replayed skill refers to and the agent has read: this many characters of them (0 = off).
  skillDocs: reread.skillDocs || 0,
  roleDir: reread.roleDir,
  roots: reread.roots,
  // every re-read, pinned file, and disk skill read must lie inside these directories (never unrestricted)
  readRoots: reread.readRoots ?? (process.platform === 'linux' ? readRootsOf() : []),
  // Do not start a background compaction for less than this many estimated tokens (0 = no floor).
  minSpan: Number(process.env.COMPACT_MIN_SPAN || 40_000),
  // Layout 3 writes the full original of each compacted part here, for the agent to read back.
  archiveDir: Number(process.env.COMPACT_LAYOUT) === 3 ? path.resolve(process.env.COMPACT_ARCHIVE_DIR || path.join(path.dirname(path.resolve(process.env.STORE_DIR || '.')), 'archive')) : null,
  // One-time graft of old rules into their sessions' next compaction (COMPACT_GRAFT=<session uuid>=<rule file>,...;
  // design decision). Unset = off.
  graft: compact ? parseGraftList(process.env.COMPACT_GRAFT, console.error) : null,
  validate: compactor?.validateBlocks || null,
  // Idle-wake compaction (design decision): a main conversation quiet longer than
  // COMPACT_IDLE_SECS (default 3600, Claude Code's 1-hour cache) and at least COMPACT_IDLE_MIN_TOKENS big is compacted
  // before its next request goes out; that request waits. COMPACT_IDLE_MIN_TOKENS unset = off.
  idleSecs: positive(process.env.COMPACT_IDLE_SECS) ?? 3600,
  idleMinTokens: positive(process.env.COMPACT_IDLE_MIN_TOKENS) ?? 0,
  // Fixed texts a later user message may start with before "You are the <name> track" (e.g. a launcher's resume prompt),
  // separated by "|": the role file by that name when the first message is no longer the opener. Unset = none.
  openerLeads: String(process.env.COMPACT_OPENER_LEADS || '').split('|').map((x) => x.trim()).filter(Boolean),
  // One sentence for a named agent in the notice that its conversation was compacted. Unset = none.
  agentNote: agentNoteFrom(process.env.COMPACT_AGENT_NOTE, console.error),
});

// every summariser out of usage: a held request makes no call that cannot be answered and tries again when one can
if (trigger) trigger.outage = compactor?.summarizerOutageWithEnv || null;

let seq = 0;
const notedDrops = new Map(); // `${session}|${path}` -> largest thinking-drop count seen on a request no rule was applied to
const appliedRules = new WeakSet();

const BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const hasBeta = (header) => String(header || '').split(',').map((b) => b.trim()).includes(BINDING_BETA);
// Whether the forwarded request will carry the binding beta: the proxy adds it when it set block_binding itself
// (binding) or BINDING_DIAG is on; otherwise only if the client sent it. One rule for the net check and the header.
const betaSent = (binding, header) => Boolean(binding || process.env.BINDING_DIAG || hasBeta(header));

// Only where the API accepts it: adaptive/enabled thinking (e.g. 'between_tools' rejects block_binding).
function withBinding(body) {
  if (body.thinking && typeof body.thinking === 'object' && !body.thinking.block_binding && ['adaptive', 'enabled'].includes(body.thinking.type)) {
    body.thinking = { ...body.thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } };
    return true;
  }
  return false;
}
const notedCodex = new Set();     // Codex: threads alarmed for a compressed body, item types without a mapping
const notedNoRule = new Set();
const notedStripAll = new Set(); // conversations already alarmed for stripping all thinking on the no-rule path
const notedFrozen = new Set();   // conversations already noted for a frozen signature journal

// Mid-conversation tool changes are replayed only for requests whose betas allow those blocks (Claude Code retries a
// refused request without them, with the blocks gone).
function substitute(raw, parsed, session, betas, rule) {
  const body = { ...parsed };
  if (!store || !Array.isArray(body.messages)) return { body: raw, applied: null, rule: null };
  if (!rule) {
    // No rule matches a conversation that was substituted before (rule lost or quarantined): its later thinking
    // was signed against a summary, not this history. Strip all thinking rather than send it against the wrong
    // prefix — reasoning is lost, the request stays valid. The hard cap still bounds the size.
    if (store.everSubstituted(session) && body.messages.some(hasThinking)) {
      // Claude Code's own compaction starts a new conversation under the same session id: its thinking is valid
      // except blocks that were signed under one of our summaries, which the proxy recorded. Strip only those.
      // The recorded set can be incomplete (a conversation that borrowed another's rule, a quarantined journal), so
      // keeping any thinking is safe only when the API will drop a block bound to another prefix instead of
      // rejecting the request. Without that net, strip it all as before.
      // A frozen journal (a crash cut a record) makes the record incomplete, the same as a borrowed rule: with the
      // net, strip what is known and let the API drop the rest (live 2026-12-16: one frozen journal of an old rule
      // made every new conversation of the session, e.g. each sub-agent, lose all its thinking and ALARM per request).
      const keys = store.summaryThinkingKeys(session, { partial: true });
      const binding = withBinding(body);
      // the net counts only when the API will honour it: drop_block in the body AND the binding beta on the forwarded
      // request (betaSent: added by the proxy when it set the field or BINDING_DIAG is on, or sent by the client)
      const net = body.thinking?.block_binding?.prefix_mismatch_behavior === 'drop_block' && betaSent(binding, betas.join(','));
      if (!net) {
        if (!notedStripAll.has(session)) { notedStripAll.add(session); console.error(`ALARM ${session}: substituted conversation with no matching rule and no drop_block net for this thinking mode${keys.frozen ? ' (and a frozen signature journal)' : ''}; stripping thinking (alarmed once per conversation)`); }
        body.messages = stripAllThinking(body.messages);
        return { body: Buffer.from(JSON.stringify(body)), applied: 'stripped-no-rule', rule: null, binding };
      }
      if (keys.frozen && !notedFrozen.has(session)) { notedFrozen.add(session); console.error(`note ${session}: a signature journal of this session is frozen, so the record of summary-bound thinking is incomplete; stripping what is recorded, drop_block as the net`); }
      const recorded = (b) => keys.has(thinkingKey(b));
      const n = body.messages.reduce((a, m) => a + (m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b) => (b?.type === 'thinking' || b?.type === 'redacted_thinking') && recorded(b)).length : 0), 0);
      body.messages = stripThinkingWhere(body.messages, recorded);
      if (!notedNoRule.has(session)) { notedNoRule.add(session); console.error(`note ${session}: no rule matches a conversation whose session was substituted before (e.g. after Claude Code's own compaction); stripping only thinking signed under a summary, drop_block as the net`); }
      return { body: Buffer.from(JSON.stringify(body)), applied: n ? `stripped-recorded:${n}` : 'unsubstituted', rule: null, binding };
    }
    return { body: raw, applied: null, rule: null };
  }
  // Rules written before tool references or the tool state were carried: derived from the matched (fingerprint-identical)
  // prefix. Only tools that exist in this request; none the carried tool state withdrew.
  const { toolAdds, toolChanges, toolRefsAll: refsAll, toolRefs: refs, toolSearchName, readName, skillName } = replayPlan(rule, body.messages, body.tools, betas);
  if (refs.length < refsAll.length) console.error(`note ${session}: ${refsAll.length - refs.length} carried tool reference(s) not in the current tool list; not replayed`);
  if (refs.length && !toolSearchName) console.error(`ALARM ${session}: ${refs.length} tool reference(s) to replay but the request has no usable ToolSearch tool; not replayed`);
  if (rule.skills?.length && !skillName) console.error(`note ${session}: ${rule.skills.length} kept skill(s) but the request has no usable Skill tool; sent as text after the summary`);
  if (rule.reads?.length && !readName) console.error(`note ${session}: ${rule.reads.length} re-read file(s) but the request has no usable Read tool; not replayed`);
  if (toolAdds.length && !toolChanges) console.error(`note ${session}: ${toolAdds.length} carried mid-conversation tool block(s) but the request lacks the beta for them; not replayed`);
  // Thinking provenance is bound to the exact prefix sent. Whether the tool-state message is replayed (and what it holds)
  // changes that prefix but not envKey (system + tools), and a request can toggle it by its betas alone, so signatures
  // are recorded and checked under an environment tag of the replay actually sent: thinking signed with the message is
  // never accepted without it, or with other contents. Rules written before the state was stored had no such message:
  // their old signatures (plain env) stay valid only while nothing is replayed.
  const backfilled = rule.toolAdds === undefined && toolChanges;
  if (backfilled) console.error(`note ${session}: tool state derived from the matched prefix for a rule that predates it; thinking recorded before it is not kept`);
  const env = envKey(body);
  const plainEnv = toolChanges ? sha(`${env}:toolstate:${sha(JSON.stringify(toolAdds))}`).slice(0, 16) : env;
  const sigEnv = alignedEnv(plainEnv, rule, body.messages);
  body.messages = applyRule(body.messages, { ...rule, toolRefs: refs, toolAdds }, (k) => rule._sigs.has(`${k}:${sigEnv}`), { toolSearchName, readName, skillName, toolChanges });
  // Safety net: if any kept thinking block is invalid anyway (an edit the proxy cannot see), the API drops it and
  // reports it instead of rejecting the request. The ALARM on reported drops still fires.
  const binding = withBinding(body);
  return { body: Buffer.from(JSON.stringify(body)), applied: rule.prefixHash.slice(0, 12), rule, env: sigEnv, binding };
}

// The usage fields worth keeping: numbers (nested one level, e.g. cache_creation), and the kinds of input
// transformations; never free text an upstream put there.
function usageNumbers(u) {
  const out = {};
  for (const [k, v] of Object.entries(u || {})) {
    if (!/^[a-z_]{1,64}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (k === 'input_transformations' && Array.isArray(v)) out[k] = v.map((x) => (typeof x?.type === 'string' && /^[a-z_]{1,64}$/.test(x.type) ? x.type : 'unknown'));
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = Object.fromEntries(Object.entries(v).filter(([ik, iv]) => /^[a-z_0-9]{1,64}$/.test(ik) && typeof iv === 'number' && Number.isFinite(iv)));
      if (Object.keys(inner).length) out[k] = inner;
    }
  }
  return out;
}
// The `error.type` of an Anthropic error body (a short identifier), or 'unknown'.
function errorType(body) {
  let t = null;
  try { t = JSON.parse(String(body)).error?.type; } catch {}
  if (typeof t !== 'string') { const m = /"type"\s*:\s*"error"[^]*?"type"\s*:\s*"([a-z_]{1,64})"/.exec(String(body).slice(0, 65536)); t = m?.[1]; }
  return typeof t === 'string' && /^[a-z_]{1,64}$/.test(t) ? t : 'unknown';
}

// Reads the response as it streams through: usage for the trigger, and the signature of every thinking block
// (recorded at content_block_stop, before the client has the message) for provenance under the applied rule.
function usageTee(res, meta, onUsage, onThinking) {
  let buf = '';
  // A JSON (non-streaming) answer is kept whole: the line loop below would eat a pretty-printed or newline-ended
  // body as non-"data:" lines and leave nothing to parse, so its usage never reached the trigger.
  const sse = String(res.headers?.['content-type'] || '').includes('text/event-stream');
  const JSON_MAX = 32 * 1024 * 1024;
  const usage = {};
  const blocks = new Map(); // index -> { last, all } signature parts of a thinking block
  const record = (b) => { if (!onThinking || !b) return; onThinking(sha(b.all).slice(0, 32)); if (b.last !== b.all) onThinking(sha(b.last).slice(0, 32)); };
  res.on('data', (c) => {
    if (!sse) { if (buf.length < JSON_MAX) buf += c.toString('utf8'); return; }
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      try {
        const ev = JSON.parse(line.slice(5));
        if (ev.type === 'message_start') { Object.assign(usage, ev.message.usage); if (ev.message.input_transformations) usage.input_transformations = ev.message.input_transformations; }
        if (ev.type === 'message_delta' && ev.usage) Object.assign(usage, ev.usage);
        if (ev.type === 'content_block_start' && (ev.content_block?.type === 'thinking' || ev.content_block?.type === 'redacted_thinking')) {
          const v = String(ev.content_block.signature ?? ev.content_block.data ?? '');
          blocks.set(ev.index, { last: v, all: v });
        }
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'signature_delta' && blocks.has(ev.index)) {
          const b = blocks.get(ev.index); b.last = ev.delta.signature; b.all += ev.delta.signature;
        }
        if (ev.type === 'content_block_stop' && blocks.has(ev.index)) { record(blocks.get(ev.index)); blocks.delete(ev.index); }
      } catch {}
    }
  });
  res.on('end', () => {
    if (!Object.keys(usage).length) {
      // non-streaming response: one JSON body
      try {
        const msg = JSON.parse(buf);
        Object.assign(usage, msg.usage || {});
        for (const b of msg.content || []) if (onThinking && (b.type === 'thinking' || b.type === 'redacted_thinking')) onThinking(thinkingKey(b));
      } catch {}
    }
    // ALARM only when the drop can be the proxy's doing (a rule was applied to this request). Drops on an
    // unsubstituted request come from the client's own history (e.g. a --resume rebuilt system/tools, which
    // invalidates every earlier thinking block): noted once per conversation, not alarmed every turn.
    // `applied` is also set on the no-rule path ('unsubstituted', 'stripped-recorded:<n>', 'stripped-no-rule'), which
    // keeps the client's own thinking on purpose with drop_block as the net (e.g. thinking from before a --resume): drops
    // there are that net working, not the proxy's doing (live 2026-12-16: an ALARM on every request of three resumed
    // sessions). So only a request a rule was applied to (meta.ruleApplied) is alarmed per drop. On the no-rule path a
    // resume drops a fixed set of older blocks: the count stays or shrinks. A count that GROWS there means thinking
    // signed since is being dropped (e.g. an incomplete record of summary-bound signatures): alarmed once per growth.
    const dropped = Array.isArray(usage.input_transformations) ? usage.input_transformations.length : 0;
    if (dropped && (meta.ruleApplied || meta.substitutionFailed)) {
      console.error(`ALARM #${meta.n}: thinking binding mismatch (${[...new Set(usageNumbers(usage).input_transformations || [])].join(', ')}) ${meta.substitutionFailed ? 'after a FAILED substitution' : 'after substitution'}`);
    } else if (dropped) {
      // per conversation AND path, so an earlier note on one path does not hide a drop on another. A partial strip
      // ('stripped-recorded:<n>') changed the prefix the kept blocks were signed under, so its first drop can be the
      // proxy's doing: ALARM once there, note once elsewhere.
      const kind = String(meta.applied || 'none').replace(/:\d+$/, '');
      const key = `${meta.session}|${kind}`;
      const prev = notedDrops.get(key);
      if (prev === undefined) {
        if (notedDrops.size >= 1000) notedDrops.delete(notedDrops.keys().next().value); // bounded; oldest evicted
        notedDrops.set(key, dropped);
        const what = `the API dropped ${dropped} thinking block(s); no rule was applied to this request${meta.applied ? ` (${meta.applied})` : ''}`;
        if (kind === 'stripped-recorded') console.error(`ALARM #${meta.n} ${meta.session}: ${what}; after a partial strip, so possibly the proxy's doing; alarmed once`);
        else console.error(`note #${meta.n} ${meta.session}: ${what}; noted once`);
      } else if (dropped > prev) {
        notedDrops.set(key, dropped);
        if (meta.applied) console.error(`ALARM #${meta.n}: thinking drops grew from ${prev} to ${dropped} on a request no rule was applied to (${meta.applied}): thinking signed since is being dropped`);
      }
    }
    // an error answer is logged by its status and error type only: its text can quote the request
    const error = res.statusCode >= 400 ? errorType(buf) : undefined;
    if (error) console.error(`ERROR #${meta.n} ${res.statusCode}: ${error}`);
    if (USAGE_LOG) { try { appendPrivate(USAGE_LOG, JSON.stringify({ ...meta, status: res.statusCode, usage: usageNumbers(usage), error }) + '\n'); } catch (e) { console.error(`usage log write failed: ${e.code || e.message}`); } }
    // Never let the trigger's bookkeeping throw out of this listener: the answer has already been forwarded.
    if (res.statusCode === 200 && Object.keys(usage).length) { try { onUsage?.(usage); } catch (e) { console.error(`usage handling failed #${meta.n}: ${e.message}`); } }
  });
}

// What the reader below takes from an answer, by protocol: the usage in an event, the type of an error body.
const GEMINI_ANSWER = { usage: (ev) => geminiUsageToStandard(ev?.response?.usageMetadata || ev?.usageMetadata), errorType: geminiErrorType };
const HELD_START_MAX = 64 * 1024;   // of a Codex answer, before its first real event (measured: under 3 KB)
const HELD_START_MS = 60_000;   // and for how long: Codex gives a silent answer up only once it has the headers
const RESPONSES_ANSWER = { usage: responsesUsageToStandard, errorType: (text) => responsesError(text).type };

// Reads a Gemini/CCPA or Responses SSE or JSON response as it streams through, translating its usage to standard fields.
// Decodes compressed responses on the tee copy only (never altering bytes piped to the client), parses complete SSE
// events across multi-line data blocks, bounds all buffers, and preserves error status text for >= 400 responses.
function adaptedUsageTee(res, meta, onUsage, answer, onEvent = null) {
  // (the provider behind Codex sends its streams without a content type)
  const sse = String(res.headers?.['content-type'] || '').includes('text/event-stream') || (answer === RESPONSES_ANSWER && res.statusCode === 200);
  const JSON_MAX = 32 * 1024 * 1024;
  const ERR_MAX = 65_536;
  const ce = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
  let stream = res;
  if (ce === 'gzip' || ce === 'x-gzip') stream = res.pipe(zlib.createGunzip());
  else if (ce === 'deflate') stream = res.pipe(zlib.createInflate());
  else if (ce === 'br') stream = res.pipe(zlib.createBrotliDecompress());
  const EVENT_LINES_MAX = 16_384;
  let buf = '';
  let errBuf = '';
  let eventLines = [];
  let eventBytes = 0;
  let eventOverflow = false;
  let lineOverflow = false;
  let lastUsage = null;
  let lastError = null;
  let finalized = false;
  const takeEvent = (ev) => {
    if (onEvent?.(ev)) finalized = true;   // another request took this one's place: nothing of this answer counts
    if (finalized) return;
    const u = answer.usage(ev);
    if (u) lastUsage = u;
    // Codex closes its connection after the event that carries the usage, so the end of the stream is never seen
    if (u && answer === RESPONSES_ANSWER) finalize();
    if (res.statusCode >= 400 && !lastError && ev?.error) {
      const e = answer.errorType(JSON.stringify(ev));
      if (e !== 'unknown') lastError = e;
    }
  };
  const flushEvent = () => {
    const overflow = eventOverflow;
    eventOverflow = false;
    if (!eventLines.length) return;
    const payload = overflow ? '' : eventLines.join('\n');
    eventLines = [];
    eventBytes = 0;
    if (!payload) return;
    try { takeEvent(JSON.parse(payload)); } catch {}
  };
  const consumeLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) { flushEvent(); return; }
    if (line.startsWith('data:')) {
      if (eventOverflow) return;
      const d = line.slice(5).trimStart();
      if (eventLines.length >= EVENT_LINES_MAX || eventBytes + d.length + 1 > JSON_MAX) {
        eventOverflow = true;
        eventLines = [];
        eventBytes = 0;
        return;
      }
      eventLines.push(d);
      eventBytes += d.length + 1;
    }
  };
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    const error = res.statusCode >= 400 ? (lastError || answer.errorType(errBuf || buf)) : undefined;
    if (error) console.error(`ERROR #${meta.n} ${res.statusCode}: ${error}`);
    if (USAGE_LOG) { try { appendPrivate(USAGE_LOG, JSON.stringify({ ...meta, status: res.statusCode, usage: usageNumbers(lastUsage || {}), error }) + '\n'); } catch (e) { console.error(`usage log write failed: ${e.code || e.message}`); } }
    if (res.statusCode === 200 && lastUsage) { try { onUsage?.(lastUsage); } catch (e) { console.error(`usage handling failed #${meta.n}: ${e.message}`); } }
  };
  if (stream !== res) stream.on('error', () => finalize());
  stream.on('data', (c) => {
    const text = c.toString('utf8');
    if (res.statusCode >= 400 && errBuf.length < ERR_MAX) errBuf += text.slice(0, ERR_MAX - errBuf.length);
    if (!sse) { if (buf.length < JSON_MAX) buf += text.slice(0, JSON_MAX - buf.length); return; }
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (nl < 0) {
        if (!lineOverflow) {
          if (buf.length + (text.length - pos) > JSON_MAX) {
            buf = '';
            lineOverflow = true;
            eventOverflow = true;
            eventLines = [];
            eventBytes = 0;
          } else {
            buf += text.slice(pos);
          }
        }
        break;
      }
      if (lineOverflow) {
        lineOverflow = false;
        buf = '';
      } else if (buf.length + (nl - pos) > JSON_MAX) {
        buf = '';
        eventOverflow = true;
        eventLines = [];
        eventBytes = 0;
      } else {
        const line = buf ? buf + text.slice(pos, nl) : text.slice(pos, nl);
        buf = '';
        consumeLine(line);
      }
      pos = nl + 1;
    }
  });
  stream.on('end', () => {
    if (sse) {
      if (buf) consumeLine(buf);
      flushEvent();
    } else if (!lastUsage && buf) {
      try {
        const parsed = JSON.parse(buf);
        if (Array.isArray(parsed)) parsed.forEach(takeEvent);
        else takeEvent(parsed);
      } catch {}
    }
    finalize();
  });
}

// Graceful stop: on SIGTERM/SIGINT no new connections, every open request finishes (streams included), then exit 0.
// Past the drain deadline (below systemd's 90 s stop timeout) the stragglers' sockets are destroyed.
const DRAIN_MS = /^\d+$/.test(process.env.COMPACT_DRAIN_MS || '') ? Math.min(2 ** 31 - 1, Number(process.env.COMPACT_DRAIN_MS)) : 75_000;
// Open responses per connection. A response leaves when it closes (its last bytes handed to the OS) or when its
// connection closes (a pipelined response that never got the socket emits no close of its own).
const conns = new Map(); // socket -> Set of open responses
const openCount = () => { let n = 0; for (const set of conns.values()) n += set.size; return n; };
let stopping = false, exiting = false;

function track(socket) {
  if (!conns.has(socket)) { conns.set(socket, new Set()); socket.on('close', () => { conns.delete(socket); settle(); }); }
  return conns.get(socket);
}

// Connections with no open response. Node's own sweep (server.close, closeIdleConnections) also takes a connection
// whose answer has called end() with bytes still queued, and would cut that answer short. Ended, not destroyed: a
// destroy with unread input resets the connection and can drop the tail of an answer the kernel still holds. A
// request sent after the FIN is not answered: the client sees the connection closed and retries it.
function closeIdle() { for (const [socket, set] of conns) if (!set.size && !socket.writableEnded) socket.end(); }

function settle() {
  if (!stopping) return;
  closeIdle(); // a keep-alive connection whose answer just finished
  if (!openCount()) exit('drained');
}

function exit(why) {
  if (exiting) return;
  exiting = true;
  settleThenFinish(why);
}

// A state file still being written in the background ends first, so it cannot land over the last version written below.
// Not bounded here, as that last write is not: the service manager's stop timeout is the limit on a disk that hangs.
function settleThenFinish(why) {
  const writing = trigger?.settled();
  if (writing) writing.then(() => settleThenFinish(why)); else finish(why);
}

function finish(why) {
  // the last-seen times and real contexts still held back by the once-a-minute throttles: the next process needs them
  // to tell an idle wake and its size
  try { trigger?.flush({ stopped: true }); } catch (e) { console.error(`flush at stop failed: ${e.message}`); }
  const n = trigger?.inFlight() || 0;
  // A compaction writes its archive and rule synchronously after its last await, so exiting leaves nothing half-written.
  const msg = `${n ? `stopping with ${n} compaction(s) in flight; they will be retried after restart\n` : ''}stopped: ${why}\n`;
  // Exit once the lines are written (stderr can be a backed-up journal socket), at most 2 s later.
  // the control file goes last: while it exists its pid is this proxy, so a purge or start waits for the process
  const done = () => { removeControlFile(); process.exit(0); };
  setTimeout(done, 2000);
  process.stderr.write(msg, done);
}

function stop(signal) {
  if (stopping) { console.error(`${signal} again while draining; closing ${openCount()} open request(s) now`); server.closeAllConnections(); exit('forced'); return; }
  stopping = true;
  server.close(); // stops listening; idle keep-alive connections are closed (closeIdle)
  console.error(`${signal}: no new connections; draining ${openCount()} open request(s), deadline ${DRAIN_MS} ms`);
  if (!openCount()) { exit('nothing in flight'); return; }
  setTimeout(() => {
    console.error(`drain deadline ${DRAIN_MS} ms passed with ${openCount()} open request(s); closing them`);
    server.closeAllConnections();
    exit('drain deadline');
  }, DRAIN_MS);
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
// Windows has no SIGTERM: Ctrl+Break in a console, or the control endpoint below (what `proxy-compacter stop` uses).
if (process.platform === 'win32') process.on('SIGBREAK', () => stop('SIGBREAK'));

// Control endpoint, only when COMPACT_CONTROL_FILE is set (the installed service): GET health, and POST stop with the
// token this process writes to that file (user-only), which starts the same graceful drain as SIGTERM. A stop is the
// only way to drain on Windows, where a service or task stop is a hard kill. Never forwarded upstream.
const CONTROL_FILE = process.env.COMPACT_CONTROL_FILE || '';
const CONTROL_PREFIX = '/_proxy-compacter/';
const controlToken = CONTROL_FILE ? crypto.randomBytes(32).toString('hex') : '';
let stopQueued = false;
function writeControlFile() {
  if (!CONTROL_FILE) return;
  try {
    fs.mkdirSync(path.dirname(CONTROL_FILE), { recursive: true, mode: 0o700 });
    writeFileAtomic(CONTROL_FILE, JSON.stringify({ pid: process.pid, port: PORT, token: controlToken }));
  } catch (e) { console.error(`control file write failed: ${e.code || e.message}`); }
}
function removeControlFile() {
  if (!CONTROL_FILE) return;
  try { if (JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8')).pid === process.pid) fs.rmSync(CONTROL_FILE, { force: true }); } catch {}
}
function control(req, res) {
  req.resume();
  const reply = (status, o) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  const [route, query = ''] = req.url.slice(CONTROL_PREFIX.length).split('?');
  if (route === 'health' && req.method === 'GET') {
    // Identity is proved, not claimed: with a client key the answer carries HMAC(key, nonce) for the caller's nonce, so
    // only a process holding this install's key can pass as it. Nothing here identifies the install's files.
    const nonce = new URLSearchParams(query).get('nonce');
    const proof = CLIENT_KEY && typeof nonce === 'string' && /^[0-9a-f]{32,128}$/.test(nonce)
      ? crypto.createHmac('sha256', CLIENT_KEY).update(`proxy-compacter-health:${PORT}:${nonce}`).digest('hex') : null;
    return reply(200, { name: 'proxy-compacter', pid: process.pid, port: PORT, auth: Boolean(CLIENT_KEY), proof, stopping });
  }
  if (route === 'stop' && req.method === 'POST') {
    const given = Buffer.from(String(req.headers['x-proxy-compacter-token'] || ''));
    const want = Buffer.from(controlToken);
    // a browser page cannot send this header cross-origin without a preflight, and never knows the token
    if (req.headers.origin || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return reply(403, { error: 'bad token' });
    reply(202, { stopping: true, open: Math.max(0, openCount() - 1) });
    // once: a second request before the first stop ran must not take stop()'s "again while draining" (force) path
    if (!stopping && !stopQueued) { stopQueued = true; setImmediate(() => stop('control stop')); }
    return;
  }
  reply(404, { error: 'unknown control request' });
}

// Admission, before anything of the body is read (also before a `100 Continue`): what this request is, or null when it
// has been answered already. Browser pages and rebound host names never reach anything, the control endpoint included.
function admit(req, res) {
  const named = splitAgentPath(req.url);
  if (named) { req.url = named.url; req.agentName = named.agent; }
  if (!hostOk(req)) { reject(req, res, 421, 'invalid_request_error', 'proxy-compacter: unexpected Host header'); return null; }
  if (fromBrowser(req)) { reject(req, res, 403, 'permission_error', 'proxy-compacter: browser requests are refused'); return null; }
  if (CONTROL_FILE && req.url.startsWith(CONTROL_PREFIX)) {
    if (hasBody(req)) { reject(req, res, 413, 'request_too_large', 'proxy-compacter: control requests have no body'); return null; }
    return 'control';
  }
  // A new request on a connection that was open before the stop: the client retries it against the new process.
  if (stopping) { req.resume(); res.writeHead(503, { connection: 'close', 'retry-after': '1' }); res.end(); return null; }
  if (!keyOk(req)) {
    if (isHello(req)) {
      if (hellos >= MAX_HELLO) { reject(req, res, 529, 'overloaded_error', 'proxy-compacter: too many connectivity checks; retry'); return null; }
      return 'hello';
    }
    reject(req, res, 401, 'authentication_error', `proxy-compacter: missing or wrong ${CLIENT_KEY_HEADER} header (route Claude Code with \`proxy-compacter env\` or \`proxy-compacter wrap\`)`);
    return null;
  }
  // Codex tries a WebSocket first and falls back to a plain POST after this answer
  if (isResponsesPath(req.url) && String(req.headers.upgrade || '').toLowerCase() === 'websocket') { reject(req, res, 426, 'invalid_request_error', 'proxy-compacter: no WebSocket here; use POST'); return null; }
  if (Number(req.headers['content-length'] || 0) > MAX_BODY) { reject(req, res, 413, 'request_too_large', `proxy-compacter: request body over ${MAX_BODY} bytes`); return null; }
  if (active >= MAX_ACTIVE) { reject(req, res, 529, 'overloaded_error', `proxy-compacter: ${MAX_ACTIVE} requests already in progress; retry`); return null; }
  return 'request';
}

// An unauthenticated connectivity check: the same path to the upstream with no header of the caller's (no credential
// passes), no body, and a short deadline; only the status goes back.
// Cleanup that runs once, when the answer closes or its connection does (a queued pipelined answer emits no close of its
// own), and is detached from a kept-alive connection once it ran, so the connection holds nothing of this request.
function onDone(req, res, fn) {
  const sock = req.socket;
  let ran = false;
  const run = () => { if (ran) return; ran = true; sock.off('close', run); res.off('close', run); fn(); };
  res.on('close', run);
  sock.on('close', run);
  return run;
}

function helloForward(req, res) {
  hellos++;
  let up = null;
  // a wall-clock deadline (the request's own timeout is only for inactivity)
  const timer = setTimeout(() => up?.destroy(new Error('timeout')), HELLO_MS);
  // the budget is for upstream work: given back once that settles (answer, error, deadline) or the caller left
  let settled = false;
  const settle = () => { if (settled) return; settled = true; hellos--; clearTimeout(timer); up?.destroy(); };
  onDone(req, res, settle);
  req.resume();
  up = (UPSTREAM.protocol === 'http:' ? http : https).request({ hostname: UPSTREAM_HOST, port: UPSTREAM.port || (UPSTREAM.protocol === 'http:' ? 80 : 443),
    path: '/api/hello', method: req.method, headers: { 'user-agent': 'proxy-compacter', accept: '*/*' }, timeout: HELLO_MS }, (ur) => {
    ur.resume();
    res.writeHead(ur.statusCode >= 200 && ur.statusCode < 600 ? ur.statusCode : 502, { 'content-type': 'text/plain' });
    res.end();
    settle();
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', () => { if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end(); } else res.destroy(); settle(); });
  up.end();
}

function handle(req, res, kind) {
  if (kind === 'control') { control(req, res); return; }
  if (kind === 'hello') { helloForward(req, res); return; }
  // one slot and this request's buffered bytes, given back exactly once: when the answer closes, or when its connection
  // closes (a pipelined request that never got the socket emits no close of its own)
  active++;
  let held = 0, released = false, up = null;
  const chunks = [];
  // also stops the upstream generation when the caller went away mid-response (nobody reads that answer)
  let busy = false;
  const freeBytes = () => { buffered -= held; held = 0; chunks.length = 0; };
  onDone(req, res, () => {
    released = true; active--;
    if (!busy) freeBytes();
    if (up && !res.writableEnded) up.destroy();
  });
  let received = 0, tooBig = false;
  req.on('data', (c) => {
    if (tooBig || released) return;
    received += c.length;
    if (received > MAX_BODY) { tooBig = true; chunks.length = 0; buffered -= held; held = 0; reject(req, res, 413, 'request_too_large', `proxy-compacter: request body over ${MAX_BODY} bytes`); return; }
    if (buffered + c.length > MAX_BUFFERED) { tooBig = true; chunks.length = 0; buffered -= held; held = 0; reject(req, res, 529, 'overloaded_error', 'proxy-compacter: too many request bytes in progress; retry'); return; }
    buffered += c.length; held += c.length;
    chunks.push(c);
  });
  req.on('error', (e) => console.error(`client request error: ${e.code || e.message}`));
  res.on('error', (e) => console.error(`client response error: ${e.code || e.message}`));
  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) clientGone = true; });
  const run = async () => {
    if (tooBig || released) return;
    const n = ++seq;
    const received = Buffer.concat(chunks);
    chunks.length = 0;
    let body = received;
    let applied = null, session = null, main = false, rule = null, substitutionFailed = false, env = null, binding = false, parsed = null;
    let fwdEst = 0, requestAt, idleTracked = false;
    // A main request over the hard cap is never sent on: it waits until a compaction has brought it under (owner's rule;
    // the client's own compaction would replace the whole conversation by one short summary). hold() is that wait.
    // The wait is silent: Claude Code leaves after 305 s without a byte and comes back, up to ten times (measured on
    // 2.1.355), and its retry joins the compaction that is running. A 529 is no way to make it wait: three tries within
    // two seconds, then the turn ends with an error.
    const upstreamHeaders = (buf, bind) => {
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
      headers['content-length'] = buf.length;
      delete headers['accept-encoding']; // the usage tee reads the stream
      if (isResponses) headers['accept-encoding'] = 'identity';   // so do the refusals inside it
      if (isMsg && betaSent(bind, headers['anthropic-beta']) && !hasBeta(headers['anthropic-beta']))
        headers['anthropic-beta'] = headers['anthropic-beta'] ? `${headers['anthropic-beta']},${BINDING_BETA}` : BINDING_BETA;
      return headers;
    };
    // The provider's own count of what would be sent, with the caller's credentials (free of charge); null when it cannot
    // say. Anthropic requests only.
    const countReal = async (cand) => {
      if (adapted || clientGone || released) return null;
      let out = null, stop = () => {};
      try {
        const o = JSON.parse(cand.body), pick = {};
        for (const k of COUNT_FIELDS) if (o[k] !== undefined) pick[k] = o[k];
        const buf = Buffer.from(JSON.stringify(pick));
        out = await new Promise((resolve) => {
          const r = (UPSTREAM.protocol === 'http:' ? http : https).request({ hostname: UPSTREAM_HOST, port: UPSTREAM.port || (UPSTREAM.protocol === 'http:' ? 80 : 443),
            path: req.url.replace(/^\/v1\/messages/, '/v1/messages/count_tokens'), method: 'POST', headers: upstreamHeaders(buf, cand.binding) }, (ur) => {
            let t = '';
            ur.on('data', (c) => { if (t.length < 65536) t += c; });
            ur.on('error', () => resolve({ why: 'reset' }));
            ur.on('end', () => {
              if (ur.statusCode !== 200 && TOO_LONG.test(t)) { const x = statedSize(t, trigger.hardCap); resolve({ tokens: x.max < trigger.hardCap && x.size > 0 ? x.size : x.tokens }); return; }
              try { const v = JSON.parse(t).input_tokens; resolve(ur.statusCode === 200 && Number.isSafeInteger(v) && v > 0 ? { tokens: v } : { why: `HTTP ${ur.statusCode}` }); } catch { resolve({ why: `HTTP ${ur.statusCode}` }); }
            });
          });
          // for the whole answer, however slowly it comes; ended early when the caller leaves
          const timer = setTimeout(() => { r.destroy(); resolve({ why: 'timed out' }); }, COUNT_MS);
          const left = () => { r.destroy(); resolve({ why: 'the caller left' }); };
          res.once('close', left);
          stop = () => { clearTimeout(timer); res.off('close', left); };
          r.on('error', (e) => resolve({ why: e.code || e.name }));
          r.end(buf);
        });
      } catch (e) { out = { why: e?.name || 'error' }; } finally { stop(); }
      if (!Number.isFinite(out?.tokens)) { console.error(`#${n} ${session}: real size unknown (count_tokens: ${out?.why}); counted as the most it can be`); return null; }
      out.tokens = trigger.noteCount(fpOf(cand), out.tokens);
      console.error(`#${n} ${session}: counted by the provider: ${out.tokens} tokens (estimate ${Math.ceil(cand.estimate)})`);
      return out.tokens;
    };
    const fpOf = (cand) => (cand.fp ??= crypto.createHash('sha256').update(cand.body).digest('hex'));
    // What is known of the size of exactly this request: stated by the provider, or, when it would not say, the most it
    // can be. null: not asked yet.
    const bounded = new Map();
    const known = (cand) => trigger.counted.get(fpOf(cand)) ?? bounded.get(fpOf(cand)) ?? null;
    // the stated size; asked once per request, and again after every failed try as long as there was no answer
    const stated = async (cand) => trigger.counted.get(fpOf(cand)) ?? countReal(cand);
    // Whether a request may not go yet. When it could be over the cap, the provider counts it first. (Gemini and Codex have no count
    // here: the calibrated estimate decides.)
    const overCap = async (cand) => {
      const hash = ruleIdOf(cand.rule), size = trigger.sizeOf(session, cand.estimate, hash);
      // (a request Codex sends again after a refusal is too long still)
      if (adapted) return size > trigger.hardCap || (isResponses && trigger.counted.size > 0 && trigger.counted.get(fpOf(cand)) > trigger.hardCap);
      const most = Math.max(size, trigger.boundOf(session, cand.estimate, hash));
      if (most <= trigger.hardCap && !trigger.counted.has(trigger.counted.size ? fpOf(cand) : '')) return false;
      const n = await stated(cand);
      if (Number.isFinite(n)) return n > trigger.hardCap;
      bounded.set(fpOf(cand), most);
      return true;
    };
    // the request to send, under the cap; null: the caller left or was cut off
    const hold = async () => {
      for (;;) {
        const outcome = await trigger.holdUntilUnder(session, parsed, (candidate) => prepare(candidate).estimate,
          { gone: () => clientGone || released, quit: () => stopping, measure: () => stated(prepare(matched())), real: (candidate) => known(prepare(candidate)) });
        if (outcome === 'gone') { console.error(`#${n} caller disconnected during compaction; not forwarded`); return null; }
        if (outcome === 'quit') { console.error(`#${n} held request cut off at stop; the caller retries it`); res.destroy(); return null; }
        // Rules and thinking journals may have changed while the request was waiting.
        prepared = undefined;
        const cand = prepare(matched());
        if (outcome === 'stuck') { stuck = true; console.error(`ALARM #${n} ${session}: over the hard cap and nothing is left to compact; sent on as it is, a refusal goes to Codex`); return cand; }
        if (!await overCap(cand)) { if (clientGone || released) return null; return cand; }
      }
    };
    let prepare = null, prepared, preparedFor, matched = null, sentFp = null, stuck = false;
    const messagePath = req.method === 'POST' && /^\/v1\/messages(\/count_tokens)?(?:\?|$)/.exec(req.url);
    const isMsg = Boolean(messagePath);
    const isCount = Boolean(messagePath?.[1]);
    const reqCE = String(req.headers['content-encoding'] || '').trim().toLowerCase();
    const isGemini = !isMsg && req.method === 'POST' && isGeminiGeneratePath(req.url) && (!reqCE || reqCE === 'identity');
    const codexPost = req.method === 'POST' && isResponsesPath(req.url);
    const isResponses = codexPost && (!reqCE || reqCE === 'identity');
    const adapted = isGemini || isResponses;
    if (codexPost && !isResponses) {
      const thread = responsesOrigin(req.headers, null).thread;
      if (!notedCodex.has(thread)) { notedCodex.add(thread); console.error(`ALARM #${n} responses-${thread}: Codex sends compressed requests: passed on as they are, never compacted (set features.enable_request_compression=false)`); }
    }
    if ((isMsg || adapted) && body.length) {
      try {
        const rawParsed = JSON.parse(body);
        const origin = isResponses ? responsesOrigin(req.headers, rawParsed) : null;
        const side = isGemini ? isGeminiSideRequest(rawParsed) : origin?.kind === 'side';
        parsed = isGemini ? geminiToCanonical(rawParsed) : isResponses ? (side ? null : responsesToCanonical(rawParsed)) : rawParsed;
        if (!parsed && !(isResponses && side)) throw new Error('invalid request body');
        const geminiCred = isGemini ? String(req.headers['x-goog-api-key'] || req.headers.authorization || new URL(req.url, 'http://localhost').searchParams.get('key') || '') : '';
        if (!isResponses) {
          session = isGemini ? geminiSessionKey(rawParsed, parsed, geminiCred) : sessionKey(parsed);
          if (session) trigger?.noteAgent(session, req.headers[AGENT_HEADER], parsed);
          main = isGemini ? isGeminiMainThread(rawParsed) : (!isCount && isMainThread(parsed));
        } else if (!side) {
          session = responsesSessionKey(origin.thread, parsed);
          if (origin.parent) store?.parents.set(session, responsesSessionKey(origin.parent, parsed));
          // a sub-agent is reached by its parent's address, so the name there is not its own
          if (trigger && req.agentName && !origin.sub) trigger.st(session).agentName = req.agentName;
          main = origin.kind === 'main' && parsed.messages.length >= 3;
          if (origin.kind === 'compaction') console.error(`ALARM #${n} ${session}: Codex compacts this conversation itself; its request gets the stored summary, and nothing is started for it`);
          for (const type of parsed[RESPONSES_PROTOCOL].unknown) if (!notedCodex.has(`type ${type}`)) { notedCodex.add(`type ${type}`); console.error(`note #${n} ${session}: an item type without a mapping (${/^[a-z_]{1,64}$/.test(type) ? type : 'unreadable'}); kept as it is in every compaction`); }
        }
        if (!side) {
          const betas = adapted ? [] : String(req.headers['anthropic-beta'] || '').split(',').map((b) => b.trim());
          matched = () => store && Array.isArray(parsed.messages) ? store.matchAny(parsed.messages, session)?.rule || null : null;
          prepare = (candidate) => {
            if (prepared && candidate === preparedFor) return prepared;
            if (adapted) {
              if (!store || !candidate) {
                preparedFor = candidate;
                prepared = { body: received, applied: null, rule: null, env: null, binding: false, estimate: trigger ? requestEstimate(parsed) : 0 };
                return prepared;
              }
              const appliedObj = isGemini ? applyGeminiRule(rawParsed, candidate) : applyResponsesRule(parsed, candidate);
              const appliedCanon = isGemini ? geminiToCanonical(appliedObj) : responsesToCanonical(appliedObj);
              preparedFor = candidate;
              prepared = {
                body: Buffer.from(JSON.stringify(appliedObj)),
                applied: candidate.prefixHash.slice(0, 12),
                rule: candidate,
                env: null,
                binding: false,
                estimate: trigger && appliedCanon ? requestEstimate(appliedCanon) : 0,
              };
              return prepared;
            }
            const next = substitute(received, parsed, session, betas, candidate);
            preparedFor = candidate;
            prepared = { ...next, estimate: !isCount && trigger ? requestEstimate(next.body === received ? parsed : JSON.parse(next.body)) : 0 };
            return prepared;
          };
          if (!isCount && compact && Array.isArray(parsed.messages) && parsed.messages.length && (isGemini || (isResponses ? origin.kind === 'main' : Array.isArray(parsed.tools) && parsed.tools.length))) {
            requestAt = trigger.onRequest(session, parsed, false);
          }
          let next = prepare(matched());
          // the hold applies to every main request of a conversation whose idle-wake compaction is running
          if (main && compact && trigger.idleMinTokens && (isGemini || usesHourCache(parsed) || trigger.st(session).idleWake)) {
            // Nothing goes upstream until an idle-wake compaction of this conversation has settled (owner: "Don't let
            // request reach Claude"). The context is the last answered request's real usage under the rule this request
            // gets (persisted across a restart); with none (a newer rule since) the calibrated estimate.
            const idleMs = trigger.touchSeen(session, requestAt ?? Date.now());
            const context = () => {
              const st = trigger.st(session), u = st.usageSample;
              return u && u.appliedHash === ruleIdOf(next.rule) ? { tokens: u.total, source: 'usage' } : { tokens: next.estimate * st.scale, source: 'estimate' };
            };
            const deadline = performance.now() + trigger.blockingMs;
            const woke = await trigger.idleWake(session, parsed, { idleMs, context, deadline })
              .catch((e) => { console.error(`#${n} idle-wake compaction failed: ${e.message}; forwarded uncompacted`); return null; });
            if (woke) {
              if (clientGone || released) { console.error(`#${n} caller disconnected during idle-wake compaction; not forwarded`); return; }
              prepared = undefined;
              next = prepare(matched());
            }
            idleTracked = true;
          }
          if (main && compact && await overCap(next)) next = await hold();
          if (!next || clientGone || released) return;
          if (main && compact) { trigger.admitted(session); sentFp = () => fpOf(next); }
          ({ body, applied, rule, env = null, binding = false, estimate: fwdEst } = next);
          if (rule) store.markSubstituted(session);
          // log only: why a conversation that has rules (or whose session has) matched none
          if (main && !rule && trigger) { try { const d = trigger.diagnoseMiss(session, parsed.messages); if (d) console.error(`note #${n} ${d}`); } catch (e) { console.error(`note #${n} miss diagnostic failed: ${e.message}`); } }
        }
      } catch (e) {
        // Never forward thinking that may be bound to a summary (Anthropic): strip all of it (reasoning lost, request valid).
        // by its kind only: a parse error's message quotes the request
        console.error(`ALARM #${n} substitute failed (${/^[A-Za-z]{1,40}$/.test(e?.name || '') ? e.name : 'error'}); ${adapted ? 'forwarding original' : 'stripping all thinking from the original'}`);
        body = received; applied = null; rule = null; binding = false; substitutionFailed = true; sentFp = null;
        if (!adapted) {
          try { const o = JSON.parse(body); if (Array.isArray(o.messages)) { o.messages = stripAllThinking(o.messages); body = Buffer.from(JSON.stringify(o)); } } catch {}
        }
        if (!isCount && parsed && trigger) {
          try { fwdEst = requestEstimate(adapted ? parsed : (body === received ? parsed : JSON.parse(body))); } catch { fwdEst = Infinity; }
        }
      }
      if (!isCount && parsed && trigger) {
        // (a restored history was not measured by overCap)
        const own = main && compact && trigger.counted.size ? trigger.counted.get(sentFp ? sentFp() : fpOf({ body })) ?? null : null;
        const size = own ?? (substitutionFailed && !adapted ? trigger.boundOf(session, fwdEst, null) : trigger.sizeOf(session, fwdEst, ruleIdOf(rule)));
        if (size > trigger.hardCap && main && compact && !stuck) {
          // a failed substitution, or a refusal of the same request that arrived meanwhile: cut off, the caller retries it whole
          console.error(`ALARM #${n} ${session}: ~${Math.ceil(size)} tokens, over hard cap ${trigger.hardCap}${substitutionFailed ? ', and it could not be substituted' : ''}; not forwarded, the caller retries`);
          res.destroy();
          return;
        }
        if (size > trigger.hardCap) console.error(`#${n} ${session}: forwarded estimate ~${Math.ceil(size)} over hard cap ${trigger.hardCap} (${main ? 'compaction is off' : 'not a main request'})`);
        if (!Number.isFinite(fwdEst)) fwdEst = 0;
      }
      if (CAPTURE_DIR) try {
        fs.mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 });
        const stem = path.join(CAPTURE_DIR, `${String(n).padStart(4, '0')}${isCount ? '-ct' : ''}`);
        fs.writeFileSync(`${stem}.json`, body, { mode: 0o600 });
        fs.writeFileSync(`${stem}.meta.json`, JSON.stringify({ url: pathOnly(req.url), beta: req.headers['anthropic-beta'], session, main, applied, ...(adapted ? { protocol: isGemini ? 'gemini' : 'responses' } : {}) }, null, 1), { mode: 0o600 });
      } catch (e) { console.error(`capture write failed: ${e.code || e.message}`); }
      console.error(`#${n} ${pathOnly(req.url)} ${body.length}B session=${session} main=${main} applied=${applied}`);
    }
    const answer = isGemini ? GEMINI_ANSWER : RESPONSES_ANSWER;
    const send = () => {
      const headers = upstreamHeaders(body, binding);
      let finished = false;   // Codex: the answer's last event was read; a close after it is a normal end
      let replaced = false;   // another request took this one's place: nothing of its answer counts any more
      // the caller's connection closed while this request waited: nothing goes upstream
      if (released) return;
      up = (UPSTREAM.protocol === 'http:' ? http : https).request({ hostname: UPSTREAM_HOST, port: UPSTREAM.port || (UPSTREAM.protocol === 'http:' ? 80 : 443), path: req.url, method: req.method, headers }, (ur) => {
        // The provider counted more than its window: our size was wrong. Handing that answer on makes the client compact
        // the whole conversation itself; the request waits for our compaction instead and is sent again.
        if (main && compact && !isCount && !stuck && (ur.statusCode === 400 || ur.statusCode === 413)) {
          const got = [];
          let bytes = 0, passed = false;
          const meta = { n, url: pathOnly(req.url), session, main, applied, ruleApplied: Boolean(rule), substitutionFailed, bytes: body.length, t: new Date().toISOString() };
          if (adapted) adaptedUsageTee(ur, meta, null, answer); else usageTee(ur, meta, null, null);   // logs the refusal
          const eh = { ...ur.headers };
          delete eh['transfer-encoding']; delete eh['connection'];
          ur.on('error', (e) => { console.error(`upstream response error #${n}: ${e.code || e.message}`); res.destroy(); });
          ur.on('data', (c) => {
            bytes += c.length;
            if (passed) { res.write(c); return; }
            got.push(c);
            if (bytes > 1024 * 1024) { passed = true; res.writeHead(ur.statusCode, eh); for (const x of got) res.write(x); got.length = 0; }   // no such refusal is this long
          });
          ur.on('end', () => {
            if (passed) { res.end(); return; }
            const answer = Buffer.concat(got), text = answer.toString('utf8');
            // (a model with a window smaller than the cap is not ours to compact for: its answer is handed on)
            if ((isResponses ? responsesError(text).tooLong : TOO_LONG.test(text)) && prepare && statedSize(text, trigger.hardCap).max >= trigger.hardCap) {
              refusedAsTooLong(text);
              return;
            }
            res.writeHead(ur.statusCode, eh);
            res.end(answer);
          });
          return;
        }
        const h = { ...ur.headers };
        delete h['transfer-encoding']; delete h['connection'];
        if (GEMINI_CHECKPOINT_LIMIT > 0 && req.method === 'POST' && isGeminiModelsPath(req.url) && ur.statusCode === 200) {
          const respChunks = [];
          let respBytes = 0;
          let overflow = false;
          ur.on('error', (e) => { console.error(`upstream response error #${n}: ${e.code || e.message}`); res.destroy(); });
          ur.on('data', (c) => {
            if (overflow) { res.write(c); return; }
            if (respBytes + c.length > MODELS_REWRITE_MAX) {
              overflow = true;
              res.writeHead(ur.statusCode, h);
              for (const prev of respChunks) res.write(prev);
              respChunks.length = 0;
              res.write(c);
              return;
            }
            respChunks.push(c);
            respBytes += c.length;
          });
          ur.on('end', () => {
            if (overflow) { res.end(); return; }
            const rawBuf = Buffer.concat(respChunks);
            try {
              const ce = String(ur.headers['content-encoding'] || '').trim().toLowerCase();
              let plainBuf = rawBuf;
              if (ce === 'gzip' || ce === 'x-gzip') plainBuf = zlib.gunzipSync(rawBuf, { maxOutputLength: MODELS_INFLATE_MAX });
              else if (ce === 'deflate') plainBuf = zlib.inflateSync(rawBuf, { maxOutputLength: MODELS_INFLATE_MAX });
              else if (ce === 'br') plainBuf = zlib.brotliDecompressSync(rawBuf, { maxOutputLength: MODELS_INFLATE_MAX });
              else if (ce && ce !== 'identity') throw new Error(`unsupported encoding ${ce}`);
              const rewritten = rewriteGeminiModelLimits(plainBuf.toString('utf8'), GEMINI_CHECKPOINT_LIMIT);
              if (rewritten) {
                const outBuf = Buffer.from(rewritten);
                const outH = { ...h, 'content-length': String(outBuf.length) };
                delete outH['content-encoding'];
                res.writeHead(ur.statusCode, outH);
                res.end(outBuf);
                return;
              }
            } catch (e) { console.error(`models limit rewrite skipped #${n}: ${e.message}`); }
            res.writeHead(ur.statusCode, { ...h, 'content-length': String(rawBuf.length) });
            res.end(rawBuf);
          });
          return;
        }
        // Codex: a refusal can come as the first event of a 200 stream that is neither `created` nor `in_progress`. Until
        // that one is read nothing is passed on; afterwards the stream goes out as it came.
        let onEvent = null;
        if (isResponses && ur.statusCode === 200 && (rule || (main && compact))) {
          let bytes = 0;
          const held = [], keep = (c) => { held.push(c); if ((bytes += c.length) > HELD_START_MAX) onEvent?.(null); };
          onEvent = (ev) => {
            if (ev?.type === 'response.created' || ev?.type === 'response.in_progress') return;
            onEvent = null;
            clearTimeout(limit);
            const refusal = responsesError(ev);
            if (refusal) console.error(`ERROR #${n} ${ur.statusCode}: ${refusal.type}`);
            if (refusal?.tooLong && main && compact && prepare && !stuck) { replaced = true; refusedAsTooLong(''); }
            else if (refusal?.unpaired && rule) {
              const fits = trigger.sizeOf(session, requestEstimate(parsed), null) <= trigger.hardCap;
              console.error(`ALARM #${n} ${session}: the provider refused the compacted request (${refusal.type}: a tool call without its pair); ${fits ? 'the original is sent once' : 'the original is over the hard cap, so the refusal is passed on'}`);
              if (fits) {
                replaced = true;
                body = received; applied = null; rule = null; binding = false; substitutionFailed = true; sentFp = null; fwdEst = requestEstimate(parsed);
                send();
              }
            }
            ur.off('data', keep);
            if (replaced) { ur.destroy(); return; }
            res.writeHead(ur.statusCode, h);
            res.flushHeaders();   // a silent answer has no bytes yet that would carry them
            for (const c of held) res.write(c);
            ur.pipe(res);
          };
          const limit = setTimeout(() => onEvent?.(null), HELD_START_MS);
          ur.on('data', keep);
          ur.on('close', () => clearTimeout(limit));
          ur.on('end', () => onEvent?.(null));   // ended before such an event
        } else {
          res.writeHead(ur.statusCode, h);
          if (isResponses) res.flushHeaders();
        }
        const peeking = Boolean(onEvent);
        if (isMsg && !isCount) usageTee(ur, { n, url: pathOnly(req.url), session, main, applied, ruleApplied: Boolean(rule), substitutionFailed, bytes: body.length, t: new Date().toISOString() },
          // no new background compaction once stopping: the exit would cut it (the usage is still recorded for the next process)
          main && trigger ? (u) => {
            trigger.onUsage(session, u, parsed, fwdEst, ruleIdOf(rule), { requestAt, lastCompactionMs: rule?.made?.ms, start: !stopping });
          } : null,
          rule ? (k) => store.addSig(rule, `${k}:${env}`) : null);
        else if (adapted) adaptedUsageTee(ur, { n, url: pathOnly(req.url), session, main, applied, substitutionFailed, bytes: body.length, t: new Date().toISOString() },
          main && trigger ? (u) => {
            trigger.onUsage(session, u, parsed, fwdEst, ruleIdOf(rule), { requestAt, lastCompactionMs: rule?.made?.ms, start: !stopping });
          } : null, answer, (ev) => { finished ||= isResponses && /^response\.(?:completed|incomplete|failed)$/.test(ev?.type); onEvent?.(ev); return replaced; });
        // The upstream can die after its headers (a reset mid-stream). Unhandled, that 'error' on the response stream
        // takes the whole process down; handled, only this answer is cut and the client retries it.
        ur.on('error', (e) => { if (replaced || (finished && clientGone)) return; console.error(`upstream response error #${n}: ${e.code || e.message}`); res.destroy(); });
        if (!peeking) ur.pipe(res);
      });
      // Before the answer started: a 502 the client retries. After it started (a reset mid-stream): cut the client's
      // connection too. Ending it cleanly handed the client a truncated answer as if it were complete.
      up.on('error', (e) => {
        console.error(`upstream error #${n}: ${e.code || e.name}`);
        if (replaced) return;
        if (res.headersSent) { res.destroy(); return; }
        res.writeHead(502); res.end();
      });
      // (the caller going away mid-response stops the upstream generation: onDone above)
      if (rule && !isCount && !appliedRules.has(rule)) {
        appliedRules.add(rule);
        console.error(`[compact] ${session}: rule first applied prefixLen=${rule.prefixLen} hash=${applied} request=#${n}`);
      }
      // the cache is written when the request goes out: the last-seen time of an idle-wake conversation is recorded here
      if (idleTracked) trigger.seenSent(session);
      up.end(body);
    };
    const refusedAsTooLong = (text) => {
      if (substitutionFailed || !sentFp) { console.error(`ALARM #${n} ${session}: refused as too long and it could not be substituted; connection cut, the caller retries`); res.destroy(); return; }
      resendSmaller(text).catch((e) => { console.error(`#${n} resend failed: ${e?.name || 'error'}`); res.destroy(); });
    };
    const resendSmaller = async (text) => {
      const { size, tokens } = statedSize(text, trigger.hardCap);
      console.error(`#${n} ${session}: the provider refused the request as too long (${Number.isFinite(size) ? `${size} tokens` : 'size not stated'}); held for a compaction, then sent again`);
      trigger.noteCount(sentFp(), tokens);   // exactly this request is never sent again
      const next = await hold();
      if (!next || clientGone || released) return;
      trigger.admitted(session);
      sentFp = () => fpOf(next);
      ({ body, applied, rule, env = null, binding = false, estimate: fwdEst } = next);
      if (rule) store.markSubstituted(session);
      send();
    };
    send();
  };
  // the bytes stay charged while this handler still holds the body (a compaction it waits on), however the caller left
  req.on('end', () => { busy = true; run().catch((e) => {
    console.error(`request handler failed: ${/^[A-Za-z]{1,40}$/.test(e?.name || '') ? e.name : 'error'}`);
    // the answer is ended either way, so the slot and the bytes go back
    if (!res.headersSent && !res.destroyed) reject(req, res, 500, 'api_error', 'proxy-compacter: internal error'); else res.destroy();
  }).finally(() => { busy = false; if (released) freeBytes(); }); });
}
const server = http.createServer((req, res) => {
  const mine = track(req.socket);
  mine.add(res);
  res.on('close', () => { mine.delete(res); settle(); });
  const kind = admit(req, res);
  if (kind) handle(req, res, kind);
});
// `Expect: 100-continue`: admitted first, so a refused request is never invited to send its body
server.on('checkContinue', (req, res) => {
  const mine = track(req.socket);
  mine.add(res);
  res.on('close', () => { mine.delete(res); settle(); });
  const kind = admit(req, res);
  if (!kind) return;
  res.writeContinue();
  handle(req, res, kind);
});
server.on('connection', track);
server.closeIdleConnections = closeIdle; // server.close() calls it
server.listen(PORT, '127.0.0.1', () => { writeControlFile(); console.error(`proxy on 127.0.0.1:${PORT} -> ${UPSTREAM.origin} store=${process.env.STORE_DIR || 'none (pass-through)'} trigger=${trigger?.trigger} fraction=${trigger?.fraction} hardCap=${trigger?.hardCap} triggerFloor=${trigger?.triggerFloor} minSpan=${trigger?.minSpan}${trigger?.idleMinTokens ? ` idleWake=${trigger.idleMinTokens}@${trigger.idleMs / 1000}s` : ''} maxParallel=${compactor?.summariserSlots?.().limit || "off"} archive=${trigger?.archiveDir || 'off'} changedFiles=${trigger?.changedFiles ? 'on' : 'off'} reads=${trigger?.reads ?? 0} pin=${trigger?.pin ? "on" : "off"}${trigger?.roleDir ? ` roleDir=${trigger.roleDir}` : ''}${Object.keys(trigger?.roots || {}).length ? ` readFirstRoots=${Object.keys(trigger.roots).join(',')}` : ''}${trigger?.readRoots ? ` readRoots=${trigger.readRoots.join(path.delimiter) || 'none'}` : ''} clientKey=${CLIENT_KEY ? 'required' : 'off'} compactor=${process.env.COMPACTOR || 'none'} drain=${DRAIN_MS}`); });
