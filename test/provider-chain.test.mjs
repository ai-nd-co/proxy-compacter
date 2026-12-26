// The provider chain (src/compactor.mjs, design decision): GLM, then CLI backends, in order; out of usage told from
// busy; a plan that ran out skipped at once; a part split again for a smaller window; no hold at the hard cap when no
// provider can answer. Fake GLM responses, in-memory backends and the fake CLIs only: no network, no real CLI.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { spawn } from 'node:child_process';
// namespace imports: run against an older src (to show which behaviour is new), a missing export fails its own test only
import * as compactor from '../src/compactor.mjs';
import * as backends from '../src/backends.mjs';
const { compact, compactWithEnv, summarizerFromEnv, glmFromEnv, summarizerOutage, summarizerOutageWithEnv, summarizerProblemsWithEnv,
  resetGlmFallback, quotaOf, chainOf, contextChunkTokens, answerChunkTokens, mergeOldest, OPEN_HEADING, FILES_HEADING } = compactor;
const { claudeCliBackend, codexCliBackend, renderMessages, backendError, fitChunkTokens, quotaResetAt, quotaScope, resetHelpCache, cliProblem } = backends;
import { RuleStore, Trigger } from '../src/trigger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let root, bin, record;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-chain-test-'));
  bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const f of ['fake-claude.mjs', 'fake-codex.mjs']) {
    fs.copyFileSync(path.join(here, 'fixtures', f), path.join(bin, f));
    fs.chmodSync(path.join(bin, f), 0o755);
  }
});
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => { resetGlmFallback(); resetHelpCache(); record = fs.mkdtempSync(path.join(root, 'rec-')); });
const CLAUDE = () => path.join(bin, 'fake-claude.mjs');
const CODEX = () => path.join(bin, 'fake-codex.mjs');
const cliEnv = (extra = {}) => ({ ...process.env, FAKE_CLI_RECORD: record, COMPACT_BACKEND_ENV: 'FAKE_*', ...extra });

// --- fakes -----------------------------------------------------------------------------------------------------------
const span = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' },
  { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }];
const notesFor = (prompt, line) => {
  const segs = [...String(prompt).matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
  return segs.length ? segs.map((n) => `=== NOTES ${n} ===\n${line}\n- ${'detail '.repeat(40)}`).join('\n')
    : `Task: watch PR #41.\n- ${line}; checked PR #41 with gh pr view; state OPEN ${'and the log said so '.repeat(30)}`;
};
const glmFail = (status, body, ra = null) => ({ ok: false, status, headers: { get: (h) => (h === 'retry-after' ? ra : null) }, async text() { return body; } });
const quotaBody = (code) => `{"type":"error","error":{"type":"rate_limit_error","code":"${code}","message":"[${code}][Insufficient balance or no resource package. Please recharge.][SECRET-ID]"}}`;
const glmOk = (body, line = 'from glm') => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, async json() {
  const prompt = typeof body.messages[0].content === 'string' ? body.messages[0].content : JSON.stringify(body.messages);
  return { content: [{ type: 'text', text: notesFor(prompt, line) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } };
} });
// an in-memory CLI-like backend: answer(n, prompt) -> { text } or throws
function memBackend(name, answer, { contextTokens = 200000, model = 'm' } = {}) {
  const prompts = [];
  const b = { name, model, label: `${name}:${model}`, contextTokens, supportsThinking: true,
    async complete({ messages }) { const p = renderMessages(messages); prompts.push(p); return { text: notesFor(p, `from ${name}`), usage: { input_tokens: 7, output_tokens: 3 }, stop: 'end_turn', ...(await answer(prompts.length, p)) }; } };
  return { b, prompts };
}
// glm-5.4 -> glm-5.3 -> the given backends, every GLM call answered by glmAnswer(model, body, n)
function chain(glmAnswer, backends = [], opts = {}) {
  const models = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3',
    fallbackModels: ['glm-5.3', ...backends.map((x) => x.b.label)], backends: Object.fromEntries(backends.map((x) => [x.b.label, x.b])),
    attempts: 1, retryBaseMs: 1, ...opts,
    async fetch(url, init) { const body = JSON.parse(init.body); models.push(body.model); return glmAnswer(body.model, body, models.length); } };
  return { glm, models };
}

// --- out of usage ----------------------------------------------------------------------------------------------------
test('each GLM out-of-usage code (1113, 1308, 1310) moves the call on at once, past every GLM model, and keeps it there', async () => {
  for (const code of ['1113', '1308', '1310']) {
    resetGlmFallback();
    const claude = memBackend('claude-cli', () => ({}));
    const { glm, models } = chain(() => glmFail(429, quotaBody(code)), [claude]);
    const logs = [];
    const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    assert.deepEqual(models, ['glm-5.4'], `${code}: glm-5.3 is on the same plan, not tried`);
    assert.deepEqual(r.stats.models, ['claude-cli:m'], code);
    assert.match(r.summary, /from claude-cli/);
    assert.ok(logs.some((x) => new RegExp(`glm-5\\.4 out of usage \\(HTTP 429 \\(rate_limit_error, code ${code}\\)\\); glm skipped until \\S+; retrying this call on claude-cli:m`).test(x)), logs.join('\n'));
    assert.ok(!logs.join('\n').includes('SECRET-ID') && !logs.join('\n').includes('recharge'), 'never the error text');
    // the next compaction does not ask GLM at all
    await compact({ messages: span(), keepHead: 1, cut: 3, glm });
    assert.deepEqual(models, ['glm-5.4'], `${code}: skipped while the window lasts`);
    assert.equal(claude.prompts.length, 2);
  }
  assert.equal(quotaOf({ status: 529, text: '{"error":{"code":"1305","message":"overloaded"}}' }), null, '1305 is busy, not out of usage');
  assert.deepEqual(quotaOf({ status: 429, text: quotaBody('1113'), headers: { get: () => null } }), { resetAt: null });
});

test('busy (1305) is the breaker of today, not plan-wide: the other GLM model still answers', async () => {
  const claude = memBackend('claude-cli', () => ({}));
  const { glm, models } = chain((m, b) => (m === 'glm-5.4' ? glmFail(529, '{"type":"error","error":{"type":"overloaded_error","code":"1305"}}') : glmOk(b)), [claude]);
  const logs = [];
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  assert.deepEqual(r.stats.models, ['glm-5.3']);
  assert.equal(claude.prompts.length, 0);
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 529 \(overloaded_error, code 1305\)\); retrying this call on glm-5\.3, and calling glm-5\.3 first for the next 15 min/.test(x)), logs.join('\n'));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3'], 'inside the busy window: glm-5.3 first');
});

test('chain of three: GLM out of usage, then Claude out of usage, Codex answers in the same attempt', async () => {
  const claude = memBackend('claude-cli', () => { throw backendError('CLI_QUOTA', 'claude-cli is out of usage'); });
  const codex = memBackend('codex-cli', () => ({}));
  const { glm, models } = chain(() => glmFail(429, quotaBody('1113')), [claude, codex]);
  const logs = [];
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4']);
  assert.equal(claude.prompts.length, 1);
  assert.equal(codex.prompts.length, 1);
  assert.deepEqual(r.stats.models, ['codex-cli:m']);
  assert.equal(r.stats.glmAttempts, 1, 'one attempt: out-of-usage answers do not use up the retries');
  assert.ok(logs.some((x) => /claude-cli:m out of usage \(BackendError CLI_QUOTA\); claude-cli skipped until \S+; retrying this call on codex-cli:m/.test(x)), logs.join('\n'));
  // which provider wrote it, and what each used
  assert.ok(logs.includes('GLM answered by codex-cli:m in 1 call(s)'), logs.join('\n'));
  assert.ok(logs.some((x) => /^Summariser usage by provider: glm-5\.4 1 call\(s\), 0 in \(0 cached, 0 cache write\) \/ 0 out; claude-cli:m 1 call\(s\), 0 in \(0 cached, 0 cache write\) \/ 0 out; codex-cli:m 1 call\(s\), 7 in \(0 cached, 0 cache write\) \/ 3 out$/.test(x)), logs.join('\n'));
});

test('chain of three through compactWithEnv and the fake CLIs: COMPACT_BACKEND_FALLBACK is an ordered list', async (t) => {
  const keys = ['COMPACT_BACKEND', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_CLAUDE_BIN', 'COMPACT_CODEX_BIN', 'GLM_API_KEY', 'GLM_MODEL', 'GLM_FALLBACK_MODEL',
    'FAKE_CLI_RECORD', 'FAKE_CLAUDE_MODE', 'COMPACT_BACKEND_ENV', 'COMPACT_LAYOUT', 'GLM_BASE_URL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, { GLM_API_KEY: 'k', COMPACT_BACKEND_FALLBACK: 'claude-cli, codex-cli', COMPACT_CLAUDE_BIN: CLAUDE(), COMPACT_CODEX_BIN: CODEX(),
    FAKE_CLI_RECORD: record, FAKE_CLAUDE_MODE: 'quota', COMPACT_BACKEND_ENV: 'FAKE_*' });
  const models = [];
  globalThis.fetch = async (url, init) => { models.push(JSON.parse(init.body).model); return glmFail(429, quotaBody('1308')); };
  const logs = [];
  const r = await compactWithEnv({ messages: span(), keepHead: 1, cut: 3, log: (x) => logs.push(x) });
  assert.deepEqual(chainOf(summarizerFromEnv()), ['glm-5.4', 'claude-cli:sonnet', 'codex-cli:default']);
  assert.deepEqual(models, ['glm-5.4']);
  assert.deepEqual(r.stats.models, ['codex-cli:default']);
  assert.match(r.summary, /notes from fake codex/);
  const all = logs.join('\n');
  assert.ok(/claude-cli:sonnet out of usage \(BackendError CLI_QUOTA\)/.test(all), all);
  assert.ok(!all.includes('SECRET'), 'no CLI or GLM error text in the log');
});

test('retries are not multiplied by the chain: an attempt makes at most two calls that fail busy', async () => {
  const claude = memBackend('claude-cli', () => { throw backendError('CLI_EXIT', 'claude-cli exited with code 1'); });
  const codex = memBackend('codex-cli', () => { throw backendError('CLI_EXIT', 'codex-cli exited with code 1'); });
  const { glm, models } = chain(() => glmFail(529, 'overloaded'), [claude, codex], { fallbackModels: [claude.b.label, codex.b.label], fallbackModel: claude.b.label, attempts: 3 });
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), /failed after 3 attempts/);
  const total = models.length + claude.prompts.length + codex.prompts.length;
  assert.equal(total, 6, `two calls per attempt (glm ${models.length}, claude ${claude.prompts.length}, codex ${codex.prompts.length})`);
  assert.ok(codex.prompts.length >= 1, 'the last of the chain is reached once the others are in their busy window');
});

// --- no provider ---------------------------------------------------------------------------------------------------
test('every plan out of usage: no further call, one ALARM, the compaction fails at once with the next try time', async () => {
  const { glm, models } = chain(() => glmFail(429, quotaBody('1113')), [], { fallbackModels: undefined, attempts: 4 });
  const logs = [];
  const t0 = Date.now();
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER' && e.until > t0);
  assert.deepEqual(models, ['glm-5.4'], 'one call: glm-5.3 is on the same plan, and no retry is sent into the outage');
  assert.ok(Date.now() - t0 < 2000, 'fails at once, no back-off');
  const out = summarizerOutage(glm);
  assert.deepEqual(out.plans, ['glm']);
  assert.ok(Math.abs(out.until - (t0 + 60 * 60000)) < 5000, 'the default window, 60 min');
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER');
  assert.deepEqual(models, ['glm-5.4'], 'the next compaction makes no call');
  assert.equal(logs.filter((x) => /^ALARM .*no summariser can answer: glm out of usage until/.test(x)).length, 1, logs.join('\n'));
});

test('a stated reset only shortens the window: 3 days away gives COMPACT_QUOTA_MINUTES (60), 5 min away gives 5 min', async () => {
  for (const [ra, want] of [[String(3 * 86400), 60 * 60000], ['300', 5 * 60000], ['10', 60000]]) {
    resetGlmFallback();
    const { glm } = chain(() => glmFail(429, quotaBody('1308'), ra), [], { fallbackModels: undefined });
    const t0 = Date.now();
    await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), (e) => e.code === 'NO_PROVIDER');
    assert.ok(Math.abs(summarizerOutage(glm).until - (t0 + want)) < 5000, `Retry-After ${ra} s: window ${summarizerOutage(glm).until - t0} ms, want ${want}`);
  }
  // a CLI's stated reset days away (Claude's "resets Dec 28, 3am (…)") is capped the same way
  resetGlmFallback();
  const claude = memBackend('claude-cli', () => { throw backendError('CLI_QUOTA', 'claude-cli is out of usage', { resetAt: Date.now() + 3 * 86400000 }); });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude], { quotaMs: 30 * 60000 });
  const t0 = Date.now();
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), (e) => e.code === 'NO_PROVIDER');
  assert.ok(Math.abs(summarizerOutage(glm).until - (t0 + 30 * 60000)) < 5000, 'never longer than glm.quotaMs');
});

test('the window ends: the plan is tried again, and its answer closes the outage', async () => {
  let out = true;
  const claude = memBackend('claude-cli', () => ({}));
  const { glm, models } = chain((m, b) => (out ? glmFail(429, quotaBody('1113')) : glmOk(b)), [claude], { quotaMs: 60 });
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4']);
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4'], 'inside the window: Claude answers, GLM is not asked');
  out = false;
  await new Promise((r) => setTimeout(r, 100));
  const logs = [];
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(r.stats.models, ['glm-5.4']);
  assert.ok(logs.some((x) => /the out-of-usage window for glm is over; trying it again/.test(x)), logs.join('\n'));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.4', 'glm-5.4'], 'open again: GLM first');
  assert.equal(summarizerOutage(glm), null);
});

test('concurrent parts share the outage: a plan that ran out for one call is skipped by the others', async () => {
  const claude = memBackend('claude-cli', () => new Promise((r) => setTimeout(() => r({}), 20)));
  const { glm, models } = chain(() => new Promise((r) => setTimeout(() => r(glmFail(429, quotaBody('1113'))), 30)), [claude]);
  const runs = await Promise.all([0, 1, 2].map(() => compact({ messages: span(), keepHead: 1, cut: 3, glm })));
  assert.ok(runs.every((r) => r.stats.models[0] === 'claude-cli:m'));
  assert.equal(models.filter((m) => m === 'glm-5.3').length, 0, 'glm-5.3 never asked');
  assert.ok(models.length <= 3, `${models.length} GLM calls, one per part sent before the outage was known`);
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.ok(models.length <= 3, 'none after it');
});

test('all out means no hold at the hard cap: ensureUnder returns at once, the background trigger waits for the window', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'store-'));
  const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
  const a = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const body = () => { const m = [u('ctx')]; for (let i = 0; i < 30; i++) m.push(a(`a${i}${'x'.repeat(300)}`), u(`q${i}`)); return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m }; };
  let compactions = 0;
  const until = Date.now() + 120000;
  let outage = { until, plans: ['glm', 'claude-cli'] };
  const logs = [];
  const t = new Trigger({ store: new RuleStore(dir), trigger: 1e9, fraction: 0.5, hardCap: 1500, blockingMs: 60000, log: (x) => logs.push(x),
    compact: async () => { compactions++; await new Promise((r) => setTimeout(r, 300)); return { summary: `S${compactions}` }; } });
  t.outage = () => outage;   // as the proxy sets it
  const b = body();
  assert.ok(t.forwardedEstimate(b.messages, null) > 1500, 'setup: over the hard cap');
  const t0 = Date.now();
  assert.equal(await t.ensureUnder('abc-1', b), null);
  assert.equal(await t.ensureUnder('abc-1', b), null);
  assert.ok(Date.now() - t0 < 200, 'not held');
  assert.equal(compactions, 0, 'no compaction started');
  assert.equal(logs.filter((x) => /no summariser can answer \(glm, claude-cli out of usage\) until .*forwarded at once/.test(x)).length, 1, logs.join('\n'));
  // the background trigger: no start, next try at the window's end
  const t2 = new Trigger({ store: new RuleStore(fs.mkdtempSync(path.join(root, 'store-'))), trigger: 10, fraction: 0.5, log: () => {},
    compact: async () => { compactions++; return { summary: 'S' }; } });
  t2.outage = () => outage;
  t2.onRequest('abc-1', body());
  assert.equal(t2.onUsage('abc-1', { cache_read_input_tokens: 5000 }, body()), null);
  assert.equal(compactions, 0);
  assert.equal(t2.st('abc-1').nextTryAt, until);
  // once a provider can answer again, the hard cap holds for the compaction as before
  outage = null;
  assert.ok(await t.ensureUnder('abc-1', b));
  assert.ok(compactions >= 1, 'compacted before forwarding');
});

test('a background compaction that failed for no provider is tried again when the first window ends', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'store-'));
  const until = Date.now() + 5000;
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, log: () => {}, retryMs: 600000,
    compact: async () => { throw Object.assign(new Error('no summariser can answer'), { code: 'NO_PROVIDER', until }); } });
  const u = (x) => ({ role: 'user', content: [{ type: 'text', text: x }] });
  const body = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: [u('ctx'), ...Array.from({ length: 10 }, (_, i) => [{ role: 'assistant', content: [{ type: 'text', text: `a${i}${'x'.repeat(300)}` }] }, u(`q${i}`)]).flat()] };
  t.onRequest('abc-1', body);
  await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, body);
  assert.equal(t.st('abc-1').nextTryAt, until);
});

// --- part size follows the provider ------------------------------------------------------------------------------
const span3 = (n, size) => {
  const msg = (role, content) => ({ role, content });
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 --json state #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN on /srv/app/a.js ${'log line '.repeat(size)}` }])];
  return [msg('user', 'opening: you run the review track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'watch PR #41' }]),
    ...Array.from({ length: n }, (_, i) => round(`toolu_${i}`, `checking PR #41, round ${i}`)).flat()];
};
const ARCH = { path: '/x/000002-000015.md', turns: 'T2-T14' };

test('re-split: a part planned for GLM goes to a smaller window once GLM is out; split for it, every message once and in order', async () => {
  // GLM holds the whole part; the Claude fake about 4,000 tokens of material per call
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  const glmPrompts = [];
  const { glm } = chain((m, b) => { glmPrompts.push(JSON.stringify(b.messages)); return glmFail(429, quotaBody('1113')); }, [claude]);
  const msgs = span3(6, 1000);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.equal(glmPrompts.length, 1, 'one GLM call for the whole part');
  assert.equal(contextChunkTokens(glm), fitChunkTokens(84000), 'the smallest of the chain, for layouts 1 and 2');
  for (let i = 0; i < 6; i++) assert.ok(glmPrompts[0].includes(`round ${i}`), `GLM's call held round ${i}`);
  assert.ok(claude.prompts.length >= 2, `${claude.prompts.length} Claude calls`);
  assert.ok(logs.some((x) => /split into \d+ calls for it/.test(x)), logs.join('\n'));
  // never sent too large: each call within the window
  for (const p of claude.prompts) assert.ok(p.length < 4000 * 3.5 + 12000, `one call's prompt ${p.length} chars`);
  // every round in exactly one call, in order
  const seen = claude.prompts.flatMap((p) => [...p.matchAll(/checking PR #41, round (\d+)/g)].map((m) => Number(m[1])));
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5]);
  const toolIds = claude.prompts.flatMap((p) => [...new Set([...p.matchAll(/#toolu_(\d+)/g)].map((m) => Number(m[1])))]);
  assert.deepEqual(toolIds, [0, 1, 2, 3, 4, 5], 'each tool call and its result in one call only');
  const items = r.blocks[0].items;
  assert.ok(!items.some((it) => it.kind === 'work-detail'), 'every piece summarized, nothing cut or kept raw');
  assert.equal(items.filter((it) => it.kind === 'work-summary').length, claude.prompts.length);
  assert.equal(items.filter((it) => it.kind === 'user' && it.text === 'watch PR #41').length, 1, 'the preserved message once');
  assert.deepEqual(r.stats.models, ['claude-cli:m']);
});

test('the window large calls are planned for follows the model that answers now', async () => {
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude], { fallbackModels: [claude.b.label], fallbackModel: claude.b.label });
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });   // GLM out
  assert.equal(answerChunkTokens(glm), fitChunkTokens(84000), 'GLM out: Claude answers now, and its window is the plan');
});

// --- configuration ---------------------------------------------------------------------------------------------------
test('config: COMPACT_BACKEND_FALLBACK takes an ordered list; one entry is the old shape; COMPACT_QUOTA_MINUTES', (t) => {
  const keys = ['COMPACT_BACKEND', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_BACKEND_MODEL', 'GLM_MODEL', 'GLM_FALLBACK_MODEL', 'GLM_API_KEY', 'COMPACT_QUOTA_MINUTES'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  process.env.GLM_API_KEY = 'k';
  assert.deepEqual(summarizerFromEnv(), glmFromEnv(), 'unset: glmFromEnv exactly');
  assert.equal(glmFromEnv().quotaMs, 60 * 60000);
  assert.deepEqual(chainOf(summarizerFromEnv()), ['glm-5.4', 'glm-5.3']);
  process.env.COMPACT_BACKEND_FALLBACK = 'claude-cli:sonnet';
  let s = summarizerFromEnv();
  assert.equal(s.fallbackModel, 'claude-cli:sonnet');
  assert.ok(!('fallbackModels' in s), 'one entry: the shape of before');
  process.env.COMPACT_BACKEND_FALLBACK = 'glm:glm-5.3, claude-cli:sonnet,codex-cli';
  s = summarizerFromEnv();
  assert.deepEqual(chainOf(s), ['glm-5.4', 'glm-5.3', 'claude-cli:sonnet', 'codex-cli:default']);
  assert.equal(s.fallbackModel, 'glm-5.3');
  process.env.COMPACT_BACKEND = 'claude-cli';
  process.env.COMPACT_BACKEND_FALLBACK = 'codex-cli,claude-cli,glm';
  assert.deepEqual(chainOf(summarizerFromEnv()), ['claude-cli:sonnet', 'codex-cli:default', 'glm-5.4'], 'the primary is not repeated');
  process.env.COMPACT_BACKEND_FALLBACK = 'none';
  assert.deepEqual(chainOf(summarizerFromEnv()), ['claude-cli:sonnet']);
  process.env.COMPACT_QUOTA_MINUTES = '240';
  assert.equal(summarizerFromEnv().quotaMs, 240 * 60000);
  process.env.COMPACT_BACKEND_FALLBACK = 'claude-cli,gemini';
  assert.throws(() => summarizerFromEnv(), /unknown backend "gemini"/);
  assert.equal(summarizerOutageWithEnv(), null, 'an unreadable configuration is no outage');
});

test('a missing CLI is named at startup: not found, or a node script with no node on its PATH', (t) => {
  const keys = ['COMPACT_BACKEND', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_CLAUDE_BIN', 'COMPACT_CODEX_BIN', 'PATH'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  const empty = fs.mkdtempSync(path.join(root, 'emptybin-'));
  Object.assign(process.env, { COMPACT_BACKEND: 'glm', COMPACT_BACKEND_FALLBACK: 'claude-cli,codex-cli', COMPACT_CLAUDE_BIN: path.join(root, 'no-such-claude'), COMPACT_CODEX_BIN: CODEX(), PATH: empty });
  const { chain: c, problems } = summarizerProblemsWithEnv();
  assert.deepEqual(c, ['glm-5.4', 'claude-cli:sonnet', 'codex-cli:default']);
  assert.match(problems[0], /^claude-cli: .*no-such-claude not found on PATH \(set COMPACT_CLAUDE_BIN to its full path\)$/);
  // a script run by its shebang: not how Windows starts one, so the node-script case is checked elsewhere only
  if (process.platform !== 'win32') {
    assert.equal(problems.length, 2, problems.join('\n'));
    assert.match(problems[1], /^codex-cli: fake-codex\.mjs is a node script and node is not on the PATH it gets/);
  }
  process.env.PATH = saved.PATH;
  if (process.platform !== 'win32') assert.equal(cliProblem('codex-cli', CODEX()), null, 'with node on PATH: fine');
  assert.equal(cliProblem('claude-cli', 'surely-not-a-binary-here'), 'claude-cli: surely-not-a-binary-here not found on PATH (set COMPACT_CLAUDE_BIN to its full path)');
});

// --- the CLIs' out-of-usage answers ---------------------------------------------------------------------------------
test('claude-cli: its usage-limit answer is CLI_QUOTA (with the reset when it states one); no text in the error', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'quota' }) });
  await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }),
    (e) => e.code === 'CLI_QUOTA' && e.resetAt === undefined && !/SECRET|resets/.test(e.message));
  const epoch = Math.floor(Date.now() / 1000) + 3600;
  const c = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'quota-epoch', FAKE_RESET_EPOCH: String(epoch) }) });
  await assert.rejects(c.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }), (e) => e.code === 'CLI_QUOTA' && e.resetAt === epoch * 1000);
  // an answer that mentions usage limits, from a run that failed: an ordinary failure, not out of usage
  const d = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'okexit1-usage' }) });
  await assert.rejects(d.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }), (e) => e.code === 'CLI_EXIT');
});

test('codex-cli: its usage-limit error event is CLI_QUOTA with the stated "try again in"', async () => {
  const b = codexCliBackend({ bin: CODEX(), env: cliEnv({ FAKE_CODEX_MODE: 'quota' }) });
  const t0 = Date.now();
  await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }),
    (e) => e.code === 'CLI_QUOTA' && Math.abs(e.resetAt - (t0 + 2 * 3600000 + 5 * 60000)) < 10000 && !/SECRET/.test(e.message));
  assert.equal(quotaResetAt('try again in 3 days', 0), 3 * 86400000);
  assert.equal(quotaResetAt('try again at 3:05 PM'), null, 'a clock time without a date: the default window');
});

// --- a limit that names one model (Claude Code, seen live 2026-12-23) ---------------------------------------------
test('a limit that names one model skips that model only: the other model of the same CLI still answers', async () => {
  const fable = memBackend('claude-cli', () => { throw backendError('CLI_QUOTA', 'claude-cli is out of usage', { scope: 'model' }); }, { model: 'fable' });
  const sonnet = memBackend('claude-cli', () => ({}), { model: 'sonnet' });
  const { glm, models } = chain(() => glmFail(429, quotaBody('1113')), [fable, sonnet]);
  const logs = [];
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(r.stats.models, ['claude-cli:sonnet'], 'the plan is not marked spent');
  assert.ok(logs.some((x) => /claude-cli:fable out of usage \(BackendError CLI_QUOTA\); claude-cli:fable \(its own limit\) skipped until/.test(x)), logs.join('\n'));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual([models.length, fable.prompts.length, sonnet.prompts.length], [1, 1, 2], 'fable skipped while its window lasts, sonnet asked');
  // only when every model is out is there an outage
  assert.equal(summarizerOutage(glm), null);
});

test('claude-cli: "You\'ve hit your Fable limit · resets Dec 28, 3am (Asia/Tokyo)" is a model-scoped CLI_QUOTA; its clock-time reset is not read', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'quota-model' }) });
  await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }),
    (e) => e.code === 'CLI_QUOTA' && e.scope === 'model' && e.resetAt === undefined && !/Fable|Tokyo/.test(e.message));
  assert.equal(quotaResetAt("You've hit your limit · resets 3pm (Europe/Berlin)"), null, 'a clock time: COMPACT_QUOTA_MINUTES applies');
  assert.deepEqual(["You've hit your Fable limit", "You've hit your limit", 'You\u2019ve hit your usage limit', "You've hit your session limit", "You've hit your monthly spend limit"].map(quotaScope),
    ['model', 'plan', 'plan', 'plan', 'plan']);
});

test('codex run by its full path with no node on the child PATH: the CLI_SETUP error says why', { skip: process.platform === 'win32' && 'a script runs by its shebang only off Windows' }, async () => {
  const empty = fs.mkdtempSync(path.join(root, 'nopath-'));
  const b = codexCliBackend({ bin: CODEX(), env: { ...cliEnv(), PATH: empty } });
  await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }),
    (e) => e.code === 'CLI_SETUP' && /fake-codex\.mjs is a node script and node is not on the PATH it gets, so every call fails before it starts/.test(e.message));
});

// --- one window per CLI --------------------------------------------------------------------------------------------
const CTX_KEYS = ['COMPACT_BACKEND', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_BACKEND_CONTEXT_TOKENS', 'COMPACT_CLAUDE_CONTEXT_TOKENS', 'COMPACT_CODEX_CONTEXT_TOKENS', 'GLM_API_KEY'];
function ctxEnv(t, vars) {
  const saved = Object.fromEntries(CTX_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of CTX_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of CTX_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}

test('per-CLI window: shared 400000 with a Codex override of 258000; a part Claude held is split again for Codex', async (t) => {
  ctxEnv(t, { COMPACT_BACKEND: 'claude-cli', COMPACT_BACKEND_FALLBACK: 'codex-cli', COMPACT_BACKEND_CONTEXT_TOKENS: '400000', COMPACT_CODEX_CONTEXT_TOKENS: '258000' });
  const glm = summarizerFromEnv();
  const [cl, cx] = chainOf(glm);
  assert.deepEqual([glm.backends[cl].contextTokens, glm.backends[cx].contextTokens], [400000, 258000]);
  // the CLIs' calls answered in memory, with the windows the environment gave them
  const prompts = { [cl]: [], [cx]: [] };
  glm.backends[cl].complete = async ({ messages }) => { prompts[cl].push(renderMessages(messages)); throw backendError('CLI_QUOTA', 'claude-cli is out of usage'); };
  glm.backends[cx].complete = async ({ messages }) => { const p = renderMessages(messages); prompts[cx].push(p); return { text: notesFor(p, 'from codex'), usage: {}, stop: 'end_turn' }; };
  assert.equal(answerChunkTokens(glm), fitChunkTokens(400000), 'planned for Claude, which answers first');
  // ~210,000 tokens of material (a tool result is cut to 4,000 chars): within Claude's ~272,000, over Codex's ~151,300
  const msgs = span3(180, 600);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm: { ...glm, attempts: 1 }, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.equal(prompts[cl].length, 1, 'Claude got the whole part once');
  assert.ok(prompts[cx].length >= 2, `${prompts[cx].length} Codex calls`);
  for (const p of prompts[cx]) assert.ok(p.length / 3.5 < fitChunkTokens(258000) + 4000, `a Codex call of ~${Math.round(p.length / 3.5)} tokens`);
  const seen = prompts[cx].flatMap((p) => [...p.matchAll(/checking PR #41, round (\d+)/g)].map((m) => Number(m[1])));
  assert.deepEqual(seen, Array.from({ length: 180 }, (_, i) => i), 'every round once, in order');
  assert.deepEqual(r.stats.models, [cx]);
  assert.ok(logs.some((x) => /split into \d+ calls for it/.test(x)), logs.join('\n'));
});

test('per-CLI window: without the overrides, every CLI takes the shared value or the 200000 default, as before', (t) => {
  ctxEnv(t, { COMPACT_BACKEND: 'claude-cli', COMPACT_BACKEND_FALLBACK: 'codex-cli' });
  let g = summarizerFromEnv();
  assert.deepEqual(chainOf(g).map((m) => g.backends[m].contextTokens), [200000, 200000]);
  process.env.COMPACT_BACKEND_CONTEXT_TOKENS = '300000';
  g = summarizerFromEnv();
  assert.deepEqual(chainOf(g).map((m) => g.backends[m].contextTokens), [300000, 300000]);
  process.env.COMPACT_CLAUDE_CONTEXT_TOKENS = '500000';
  g = summarizerFromEnv();
  assert.deepEqual(chainOf(g).map((m) => g.backends[m].contextTokens), [500000, 300000], 'each override is for its own CLI');
  process.env.COMPACT_CODEX_CONTEXT_TOKENS = 'lots';
  g = summarizerFromEnv();
  assert.equal(g.backends[chainOf(g)[1]].contextTokens, 300000, 'an unreadable override: the shared value');
});

// --- idle wake -------------------------------------------------------------------------------------------------------
test('idle wake: with no provider able to answer, the request is not held and no compaction starts', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'store-'));
  let compactions = 0;
  const logs = [];
  const t = new Trigger({ store: new RuleStore(dir), trigger: 1e9, fraction: 0.5, idleSecs: 1, idleMinTokens: 100, log: (x) => logs.push(x),
    compact: async () => { compactions++; return { summary: 'S' }; } });
  t.outage = () => ({ until: Date.now() + 60000, plans: ['glm'] });
  const u = (x) => ({ role: 'user', content: [{ type: 'text', text: x }] });
  const body = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}],
    messages: [u('ctx'), ...Array.from({ length: 10 }, (_, i) => [{ role: 'assistant', content: [{ type: 'text', text: `a${i}${'x'.repeat(300)}` }] }, u(`q${i}`)]).flat()] };
  const r = await t.idleWake('abc-1', body, { idleMs: 5000, context: () => ({ tokens: 50000, source: 'estimate' }) });
  assert.equal(r, null);
  assert.equal(compactions, 0);
  assert.ok(logs.some((x) => /idle-wake compaction: abc-1 idle .*; not compacting: no summariser can answer/.test(x)), logs.join('\n'));
  // with a provider back, the same idle request is compacted
  t.outage = () => null;
  const r2 = await t.idleWake('abc-1', body, { idleMs: 5000, context: () => ({ tokens: 50000, source: 'estimate' }) });
  assert.ok(r2 && compactions === 1, `outcome ${r2?.outcome}`);
});

// --- audit round 1 ---------------------------------------------------------------------------------------------------
const only = (x) => ({ fallbackModels: [x.b.label], fallbackModel: x.b.label });
const busyBody = '{"type":"error","error":{"type":"overloaded_error","message":"busy"}}';
const roundsOf = (prompts) => prompts.flatMap((p) => [...p.matchAll(/checking PR #41, round (\d+)/g)].map((m) => Number(m[1])));
const upTo = (n) => Array.from({ length: n }, (_, i) => i);

test('busy, not out: GLM 529 and a fallback that holds less; the part is split for the fallback at once', async () => {
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  const { glm, models } = chain(() => glmFail(529, busyBody), [claude], only(claude));
  const msgs = span3(6, 1000);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4'], 'GLM asked once, then passed over while busy');
  assert.ok(claude.prompts.length >= 2, `${claude.prompts.length} Claude calls`);
  assert.deepEqual(roundsOf(claude.prompts), upTo(6), 'every round once, in order');
  assert.deepEqual(r.stats.models, [claude.b.label]);
  assert.ok(logs.some((x) => /split into \d+ calls for it/.test(x)), logs.join('\n'));
});

test('busy on a correction: the usable first answer is kept, not thrown away by a split', async () => {
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  // the first answer has no open-items section (sent back once); its correction meets a busy GLM
  const { glm, models } = chain((m, b, n) => (n === 1 ? glmOk(b) : glmFail(529, busyBody)), [claude], { ...only(claude), attempts: 2 });
  const msgs = span3(6, 1000);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, openItems: [], log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.4'], 'the answer and its correction');
  assert.equal(claude.prompts.length, 0, 'no split, no call to the smaller model');
  assert.ok(!logs.some((x) => /split into/.test(x)), logs.join('\n'));
  assert.ok(logs.some((x) => /correction did not complete .*keeping the earlier notes/.test(x)), logs.join('\n'));
  assert.ok(r.blocks[0].items.some((it) => it.kind === 'work-summary' && it.text.includes('from glm')), "GLM's first notes kept");
});

test('a CLI that cannot answer at all (not logged in) gets a skip window: GLM out of usage + Claude logged out is no provider, each named for its reason', async () => {
  const claude = memBackend('claude-cli', () => { throw backendError('CLI_AUTH', 'claude-cli is not logged in'); });
  const { glm, models } = chain(() => glmFail(429, quotaBody('1113')), [claude], { ...only(claude), attempts: 4, retryBaseMs: 2000 });
  const logs = [];
  const t0 = Date.now();
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }),
    (e) => e.code === 'NO_PROVIDER' && /glm out of usage, claude-cli not logged in \(CLI_AUTH\)/.test(e.message));
  assert.ok(Date.now() - t0 < 1500, 'no back-off, no retries');
  assert.deepEqual([models.length, claude.prompts.length], [1, 1]);
  assert.ok(logs.some((x) => /claude-cli:m not logged in \(CLI_AUTH\) \(BackendError CLI_AUTH\); claude-cli skipped until/.test(x)), logs.join('\n'));
  const alarms = logs.filter((x) => x.startsWith('ALARM'));
  assert.equal(alarms.length, 1, logs.join('\n'));
  assert.match(alarms[0], /no summariser can answer: glm out of usage until \S+, claude-cli not logged in \(CLI_AUTH\) until \S+;/);
  assert.deepEqual(summarizerOutage(glm).reasons, { glm: 'out of usage', 'claude-cli': 'not logged in (CLI_AUTH)' });
  // Claude's window is the busy one (fallbackMs, 15 min), not COMPACT_QUOTA_MINUTES: the first to end
  assert.ok(Math.abs(summarizerOutage(glm).until - (t0 + 15 * 60000)) < 5000);
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), (e) => e.code === 'NO_PROVIDER');
  assert.deepEqual([models.length, claude.prompts.length], [1, 1], 'no call while both windows last');
  // a CLI with no fallback: its error as before, no window
  resetGlmFallback();
  const solo = { model: claude.b.label, backends: { [claude.b.label]: claude.b }, fallbackModel: null, attempts: 3, retryBaseMs: 1 };
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm: solo }), (e) => e.code === 'CLI_AUTH');
  assert.equal(summarizerOutage(solo), null);
});

test("claude-cli limit wordings: 5-hour, weekly, a model name with digits or two words, '… limit reached'; the scope follows the words", async () => {
  const cases = [
    ["You've hit your 5-hour limit · resets 3pm", 'plan'], ["You've hit your weekly limit", 'plan'],
    ["You've hit your Opus 4.5 limit · resets 3pm", 'model'], ["You've hit your Opus weekly limit", 'model'],
    ['5-hour limit reached ∙ resets 3pm', 'plan'], ['Weekly limit reached', 'plan'], ['Session limit reached', 'plan'],
    ['Daily limit reached', 'plan'], ['Monthly limit reached', 'plan'], ['Opus weekly limit reached', 'model'],
  ];
  for (const [text, scope] of cases) {
    const b = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'quota-text', FAKE_QUOTA_TEXT: text }) });
    await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }),
      (e) => { assert.equal(e.code, 'CLI_QUOTA', text); assert.equal(e.scope ?? 'plan', scope, text); return true; });
    assert.equal(quotaScope(text), scope, text);
  }
});

test('an answer to a call sent after the refused one closes the window (two parts: one refused, the later one answered)', async () => {
  const claude = memBackend('claude-cli', () => ({}));
  const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
  const { glm, models } = chain((m, b, n) => (n === 1 ? delay(40, glmFail(429, quotaBody('1308'))) : n === 2 ? delay(120, glmOk(b)) : glmOk(b)), [claude], only(claude));
  const logs = [];
  const runs = await Promise.all([0, 1].map(() => compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) })));
  assert.deepEqual(runs.map((r) => r.stats.models[0]).sort(), [claude.b.label, 'glm-5.4'].sort());
  assert.ok(logs.some((x) => /glm answers again; its out-of-usage window is closed/.test(x)), logs.join('\n'));
  // GLM's own window is gone (a chain of GLM alone would be out while it lasted)
  assert.equal(summarizerOutage({ model: 'glm-5.4' }), null);
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.4', 'glm-5.4'], 'GLM first again, at once');
});

test('after a window ends a new outage alarms again, and GLM answers once it is back', async () => {
  let out = true;
  const { glm, models } = chain((m, b) => (out ? glmFail(429, quotaBody('1113')) : glmOk(b)), [], { fallbackModels: undefined, quotaMs: 60 });
  const logs = [];
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER');
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER');
  assert.equal(logs.filter((x) => /^ALARM .*no summariser can answer/.test(x)).length, 2, logs.join('\n'));
  assert.ok(logs.some((x) => /the out-of-usage window for glm is over; trying it again/.test(x)));
  out = false;
  await new Promise((r) => setTimeout(r, 100));
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(r.stats.models, ['glm-5.4']);
  assert.equal(summarizerOutage(glm), null);
  assert.equal(models.length, 3);
});

test('the usage-by-provider line counts cached and cache-write tokens per provider', async () => {
  const claude = memBackend('claude-cli', () => ({ usage: { input_tokens: 2, output_tokens: 9, cache_read_input_tokens: 150000, cache_creation_input_tokens: 4000 } }));
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude], only(claude));
  const logs = [];
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.ok(logs.includes('Summariser usage by provider: glm-5.4 1 call(s), 0 in (0 cached, 0 cache write) / 0 out; claude-cli:m 1 call(s), 2 in (150000 cached, 4000 cache write) / 9 out'), logs.join('\n'));
});

test("a spent plan's Retry-After does not delay the retry of a busy model", async () => {
  const codex = memBackend('codex-cli', (n) => { if (n === 1) throw backendError('CLI_EXIT', 'codex-cli exited 1'); return {}; });
  const { glm } = chain(() => glmFail(429, quotaBody('1308'), '3600'), [codex], { ...only(codex), attempts: 2 });
  const logs = [];
  let timer;
  const r = await Promise.race([compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }),
    new Promise((_, no) => { timer = setTimeout(() => no(new Error('waited on the spent plan\'s Retry-After')), 5000); })]).finally(() => clearTimeout(timer));
  assert.deepEqual(r.stats.models, [codex.b.label]);
  assert.equal(codex.prompts.length, 2);
});

test('a piece of a part split again is told which piece it is, in the prompt and the log', async () => {
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude]);
  const msgs = span3(6, 1000);
  const logs = [];
  await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  const n = claude.prompts.length;
  assert.ok(n >= 2);
  claude.prompts.forEach((p, i) => {
    assert.ok(p.includes(`compress (part 1 of 1, piece ${i + 1} of ${n})`), `piece ${i + 1}: ${p.slice(0, 200)}`);
    assert.ok(p.includes(`END OF EXCERPT (part 1 of 1, piece ${i + 1} of ${n}).`));
  });
  for (let i = 1; i <= n; i++) assert.ok(logs.some((x) => x.startsWith(`part 1/1 piece ${i}/${n}: GLM call 1 claude-cli:m`)), `log of piece ${i}\n${logs.join('\n')}`);
  // an unsplit part's prompt is as it was
  resetGlmFallback();
  const plain = memBackend('claude-cli', () => ({}));
  const g2 = chain(() => glmFail(429, quotaBody('1113')), [plain]).glm;
  await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm: g2, layout: 3, archive: ARCH });
  assert.ok(!/piece/.test(plain.prompts[0].slice(0, 400)) && plain.prompts[0].includes('given to you to compress.'), plain.prompts[0].slice(0, 300));
});

test('layout 3 logs "window is over": a read-only lookup does not drop the ended window first', async () => {
  let out = true;
  const claude = memBackend('claude-cli', () => ({}));
  const { glm } = chain((m, b) => (out ? glmFail(429, quotaBody('1113')) : glmOk(b)), [claude], { quotaMs: 60 });
  const msgs = span3(4, 200);
  await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH });
  out = false;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(summarizerOutage(glm), null, 'a lookup in between (the trigger reads it)');
  answerChunkTokens(glm);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.deepEqual(r.stats.models, ['glm-5.4']);
  assert.ok(logs.some((x) => /the out-of-usage window for glm is over; trying it again/.test(x)), logs.join('\n'));
});

test('nested split: a piece split for Claude meets Claude out of usage and is split again for Codex', async () => {
  const claude = memBackend('claude-cli', () => { throw backendError('CLI_QUOTA', 'claude-cli is out of usage'); }, { contextTokens: 90000 });
  const codex = memBackend('codex-cli', () => ({}), { contextTokens: 84000 });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude, codex]);
  const msgs = span3(16, 1000);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.equal(claude.prompts.length, 1, 'Claude refused the first piece, then was skipped');
  assert.ok(logs.some((x) => /^part 1\/1: .*split into \d+ calls for it/.test(x)), logs.join('\n'));
  assert.ok(logs.some((x) => /^part 1\/1 piece 1\/\d+: .*split into \d+ calls for it/.test(x)), logs.join('\n'));
  assert.deepEqual(roundsOf(codex.prompts), upTo(16), 'every round once, in order');
  assert.ok(codex.prompts[0].includes('(part 1 of 1, piece 1 of '), codex.prompts[0].slice(0, 300));
  assert.match(codex.prompts[0], /piece 1 of \d+, piece 1 of \d+\)/);
  assert.equal(r.blocks[0].items.filter((it) => it.kind === 'work-summary').length, codex.prompts.length);
  assert.deepEqual(r.stats.models, [codex.b.label]);
});

test('forced send: one round larger than the only window left is sent whole, with an ALARM', async () => {
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude]);
  const ids = upTo(6).map((i) => `toolu_${i}`);
  const msgs = [{ role: 'user', content: 'opening: you run the review track' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'watch PR #41' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'checking PR #41, round 0' }, ...ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: `cat /srv/app/${id}.log` } }))] },
    { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: `log ${'line of the log '.repeat(400)}` })) }];
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /^ALARM part 1\/1(?: piece \d+\/\d+)?: one message run of ~\d+ tokens is larger than the summariser that answers now holds \(about 4000\) and cannot be split; sent whole/.test(x)), logs.join('\n'));
  assert.equal(claude.prompts.length, 1);
  assert.deepEqual(r.stats.models, [claude.b.label]);
});

test('a split with open items and file picks: each piece is asked for both, and the block carries what every piece found', async () => {
  const claude = memBackend('claude-cli', (n, p) => {
    const rounds = [...p.matchAll(/checking PR #41, round (\d+)/g)].map((m) => m[1]);
    return { text: `Task: watch PR #41.\n- checked PR #41 rounds ${rounds.join(', ')} with gh pr view; state OPEN ${'and the log said so '.repeat(30)}\n${OPEN_HEADING}\nClosed: none\n- WAITS: PR #41 review after round ${rounds.at(-1)} (no reply yet)\n${FILES_HEADING}\n- /srv/app/a.js` };
  }, { contextTokens: 84000 });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude]);
  const msgs = span3(6, 1000);
  const logs = [];
  const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, openItems: [], pickFiles: 3, log: (x) => logs.push(x) });
  const n = claude.prompts.length;
  assert.ok(n >= 2, `${n} pieces`);
  for (const p of claude.prompts) assert.ok(p.includes(OPEN_HEADING) && p.includes(FILES_HEADING), 'each piece asked for both sections');
  const text = JSON.stringify(r.blocks[0]);
  const last = claude.prompts.map((p) => [...p.matchAll(/checking PR #41, round (\d+)/g)].at(-1)[1]);
  for (const k of last) assert.ok(text.includes(`PR #41 review after round ${k}`), `open item of the piece ending at round ${k}\n${text.slice(0, 2000)}`);
  // each piece's pick is kept (one per piece, as for any part of several calls; the proxy reads a file once)
  assert.deepEqual([...new Set(r.files.map((f) => f.path))], ['/srv/app/a.js']);
  // one summary per piece, and the open-items list
  assert.equal(r.blocks[0].items.filter((it) => it.kind === 'work-summary').length, n + 1);
});

test('merge planning along the chain: the merge is planned for the model that answers now', async () => {
  const notes = (i) => `Task: part ${i}.\n- worked on /srv/app/part${i}.js ${'and checked the build '.repeat(900)}`;
  const block3 = (i) => ({ header: 'H3', layout: 2, attrs: { archive: `/x/00${i}00-00${i}99.md`, turns: `T${i}00-T${i}99` }, recompacted: 0, items: [{ kind: 'work-summary', text: notes(i) }] });
  const stack = () => [1, 2, 3, 4, 5, 6].map(block3);
  const claude = memBackend('claude-cli', () => ({}), { contextTokens: 84000 });
  let answer = (b) => glmOk(b);
  const { glm, models } = chain((m, b) => answer(b), [claude], only(claude));
  // GLM answers: merged by GLM in one call (the notes are larger than Claude holds)
  const r = await mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm });
  assert.equal(r.blocks.length, 4);
  assert.deepEqual(models, ['glm-5.4']);
  // GLM busy on the merge call: Claude cannot hold it; no call to Claude, the merge fails (the caller folds)
  answer = () => glmFail(529, busyBody);
  await assert.rejects(mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm }));
  assert.equal(claude.prompts.length, 0);
  // GLM out of usage: planned for Claude, which holds less; not merged, no call at all
  resetGlmFallback();
  answer = () => glmFail(429, quotaBody('1113'));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  const before = models.length;
  await assert.rejects(mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm }), /do not fit one call of the summariser \(about 4000\)/);
  assert.equal(models.length, before, 'no GLM call');
  assert.equal(claude.prompts.length, 1, 'only the compaction that found GLM out');
});

// --- the proxy, a real process: every summariser out, a request over the hard cap is forwarded at once -------------
test('proxy: with no summariser able to answer, a request over the hard cap is forwarded at once, no compaction started', async (t) => {
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(root, 'proxy-store-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'outage-compactor.mjs'), COMPACT_TEST_DELAY_MS: '5000', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  const until = async (cond, ms = 15000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting\n${log}`); await new Promise((r) => setTimeout(r, 25)); } };
  await until(() => log.includes('proxy on'));
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'context' }] }];
  for (let i = 0; i < 20; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ${'x'.repeat(400)}` }] }, { role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
  const body = JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-out' }) }, tools: [{ name: 'T' }], messages, stream: false });
  const t0 = Date.now();
  const status = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve('error'));
    req.end(body);
  });
  assert.equal(status, 200);
  assert.ok(Date.now() - t0 < 3000, `forwarded after ${Date.now() - t0} ms`);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].messages.length, messages.length, 'forwarded as it came, not compacted');
  assert.match(log, /no summariser can answer \(glm out of usage, claude-cli not logged in \(CLI_AUTH\)\) until/);
  assert.ok(!log.includes('outage stub: compaction started'), log);
  assert.ok(!/blocking compaction, forwarded estimate/.test(log), log);
});

// --- audit round 2 ---------------------------------------------------------------------------------------------------
test('CLI_AUTH is read from the CLI\'s own error text, never from stdout: an answer about a 401 is a plain failure, a real login failure is CLI_AUTH', async () => {
  const run = (backend, mode) => backend({ bin: backend === claudeCliBackend ? CLAUDE() : CODEX(), env: cliEnv({ FAKE_CLAUDE_MODE: mode, FAKE_CODEX_MODE: mode }) })
    .complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }).then(() => 'ok', (e) => e.code);
  // the answer mentions "authentication" and "401", and the run exits 1
  assert.equal(await run(claudeCliBackend, 'okexit1-auth'), 'CLI_EXIT');
  assert.equal(await run(codexCliBackend, 'okexit1-auth'), 'CLI_EXIT');
  // where each CLI prints a login failure: Claude Code in its error result (or on stderr), Codex on stderr or as an error event
  assert.equal(await run(claudeCliBackend, 'auth'), 'CLI_AUTH');
  assert.equal(await run(claudeCliBackend, 'auth-stderr'), 'CLI_AUTH');
  assert.equal(await run(codexCliBackend, 'auth-stderr'), 'CLI_AUTH');
  assert.equal(await run(codexCliBackend, 'auth-event'), 'CLI_AUTH');
});

test('an unusable CLI is skipped for the busy window (fallbackMs), not COMPACT_QUOTA_MINUTES: then asked again', async () => {
  let n = 0;
  const claude = memBackend('claude-cli', () => { if (++n === 1) throw backendError('CLI_SPAWN', 'could not start claude (EAGAIN)'); return {}; });
  const codex = memBackend('codex-cli', () => ({}));
  const { glm } = chain(() => glmFail(429, quotaBody('1113')), [claude, codex], { fallbackMs: 60, quotaMs: 3600000 });
  const r1 = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(r1.stats.models, [codex.b.label]);
  await new Promise((r) => setTimeout(r, 100));
  const r2 = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(r2.stats.models, [claude.b.label], 'Claude back after the short window');
});

test('limit patterns, negative cases: no limit wording is no CLI_QUOTA; an earlier sentence or "5 hour" is no model name', async () => {
  for (const text of ['limit reached for the loop counter', 'Weekly report sent', 'an error occurred; try again later', 'context window exceeded']) {
    const b = claudeCliBackend({ bin: CLAUDE(), env: cliEnv({ FAKE_CLAUDE_MODE: 'quota-text', FAKE_QUOTA_TEXT: text }) });
    await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }), (e) => { assert.equal(e.code, 'CLI_ERROR', text); return true; });
  }
  assert.deepEqual(['Request failed. Weekly limit reached', "You've hit your 5 hour limit", '5 hour limit reached', 'Error: Weekly limit reached'].map(quotaScope), ['plan', 'plan', 'plan', 'plan']);
});

test('a model that holds the call but is busy is not called again for the next part: the part is split for the open smaller one', async () => {
  const big = memBackend('claude-cli', () => { throw backendError('CLI_EXIT', 'claude-cli exited with code 1'); }, { contextTokens: 100000, model: 'big' });
  const small = memBackend('codex-cli', () => ({}), { contextTokens: 84000 });
  const glm = { model: big.b.label, fallbackModel: small.b.label, fallbackModels: [small.b.label], backends: { [big.b.label]: big.b, [small.b.label]: small.b }, attempts: 1, retryBaseMs: 1 };
  const msgs = span3(30, 1000);
  const logs = [];
  await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm, layout: 3, archive: ARCH, concurrency: 1, log: (x) => logs.push(x) });
  assert.ok(logs.filter((x) => /^part \d+\/\d+: ~\d+ tokens are more than/.test(x)).length >= 2, `several parts planned for the big model\n${logs.join('\n')}`);
  assert.equal(big.prompts.length, 1, 'the busy model asked once, for the first part only');
  assert.ok(logs.some((x) => /claude-cli:big holds this call but is busy; not called for it/.test(x)), logs.join('\n'));
  assert.deepEqual(roundsOf(small.prompts), upTo(30), 'every round once, in order');
});

test("Retry-After of a spent plan that is the last try does not delay the retry either", async () => {
  const codex = memBackend('codex-cli', (n) => { if (n === 1) throw backendError('CLI_EXIT', 'codex-cli exited 1'); return {}; });
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: codex.b.label, fallbackModel: 'glm-5.4', fallbackModels: ['glm-5.4'], backends: { [codex.b.label]: codex.b },
    attempts: 2, retryBaseMs: 1, async fetch() { return glmFail(429, quotaBody('1308'), '3600'); } };
  let timer;
  const r = await Promise.race([compact({ messages: span(), keepHead: 1, cut: 3, glm }),
    new Promise((_, no) => { timer = setTimeout(() => no(new Error("waited on the spent plan's Retry-After")), 5000); })]).finally(() => clearTimeout(timer));
  assert.deepEqual(r.stats.models, [codex.b.label]);
  assert.equal(codex.prompts.length, 2);
});

test('the outage ALARM appears once even when the owner digest (no ALARM of its own) saw GLM out first', async () => {
  const { glm: digest } = chain(() => glmFail(429, quotaBody('1113')), [], { alarm: false });
  const { glm } = chain(() => glmFail(429, quotaBody('1113')));
  const logs = [];
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm: digest, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER');
  assert.equal(logs.filter((x) => x.startsWith('ALARM')).length, 0, 'none for the digest');
  for (let i = 0; i < 2; i++) await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), (e) => e.code === 'NO_PROVIDER');
  assert.equal(logs.filter((x) => /^ALARM .*no summariser can answer: glm out of usage until/.test(x)).length, 1, logs.join('\n'));
});

test('codex: a workspace out of credits or at its spend cap is out of usage, for the whole plan', async () => {
  for (const text of ['Your workspace is out of credits. Ask an owner to add more.', 'You hit your spend cap for this month.']) {
    assert.equal(quotaScope(text), 'plan');
    const b = codexCliBackend({ bin: CODEX(), env: cliEnv({ FAKE_CODEX_MODE: 'quota-text', FAKE_QUOTA_TEXT: text }) });
    await assert.rejects(b.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], timeoutMs: 20000 }), (e) => e.code === 'CLI_QUOTA');
  }
});

test('a chain in another order for the next compaction: the model that is last now is asked, though it was busy when it was first', async () => {
  const big = memBackend('claude-cli', (n) => { if (n === 1) throw backendError('CLI_EXIT', 'claude-cli exited with code 1'); return {}; }, { contextTokens: 100000, model: 'big' });
  const small = memBackend('codex-cli', () => ({}), { contextTokens: 84000 });
  const glm = (a, b) => ({ model: a.b.label, fallbackModel: b.b.label, backends: { [big.b.label]: big.b, [small.b.label]: small.b }, attempts: 1, retryBaseMs: 1 });
  const run = async (msgs, g) => { const logs = []; const r = await compact({ messages: msgs, keepHead: 2, cut: msgs.length, glm: g, layout: 3, archive: ARCH, log: (x) => logs.push(x) }); return { r, logs }; };
  assert.deepEqual((await run(span3(2, 300), glm(big, small))).r.stats.models, [small.b.label], 'the big one is busy');
  // one round that only the big one holds, and that cannot be split
  const ids = upTo(6).map((i) => `toolu_${i}`);
  const one = [...span3(0, 0), { role: 'assistant', content: [{ type: 'text', text: 'checking PR #41, round 0' }, ...ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: `cat /srv/app/${id}.log` } }))] },
    { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: `log ${'line of the log '.repeat(400)}` })) }];
  const { r, logs } = await run(one, glm(small, big));
  assert.deepEqual(r.stats.models, [big.b.label], logs.join('\n'));
  assert.ok(!logs.some((x) => /sent whole|not called for it/.test(x)), logs.join('\n'));
});
