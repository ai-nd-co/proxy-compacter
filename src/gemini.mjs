// Gemini / Google Antigravity (CCPA v1internal & Gemini Developer API v1beta) protocol adapter.
//
// Translates Gemini generateContent/streamGenerateContent requests to the proxy's canonical message format
// (1-to-1 index correspondence: canonical.messages.length === raw contents.length) so the existing RuleStore,
// Trigger, Layout 3 compactor, pin/skill/read-first capture, changed-files, archives, folding and owner
// verbatim preservation work identically for Antigravity (agy) without duplicating compaction logic.
//
// Verified empirically against live `agy acp --cloud_code_endpoint` (v1.5.27) on gemini-4-neon-high and
// gemini-4-hydrogen-low (2026-12-09):
//  - main agent turns carry requestType === 'agent' on POST /v1internal:streamGenerateContent?alt=sse
//  - side calls (titles, /compact checkpoints) carry requestType === 'checkpoint' and bypass substitution
//  - synthetic read_file replays use thoughtSignature: 'skip_thought_signature_validator'
//  - kept-tail raw contents keep their original thoughtSignatures byte-for-byte
//  - byte-identical substituted prefix achieves ~85% implicit prefix cache hits (cachedContentTokenCount)
import crypto from 'node:crypto';
import { canon, READS_NOTE, renderChangedFiles, renderSkillsText, sha } from './substitute.mjs';

export const GEMINI_PROTOCOL = Symbol('proxy-compacter.gemini');
export const SYNTHETIC_TOOL_MEDIA = Symbol.for('proxyCompacter.syntheticToolMedia');
export const PROMOTED_TOOL_ID = Symbol.for('proxyCompacter.promotedToolId');
export const FR_PART_TEXT = Symbol.for('proxyCompacter.frPartText');
export const EXPLICIT_USER_TEXT = Symbol.for('proxyCompacter.explicitUserText');
export const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
export const GEMINI_READS_CALL_ID = 'call_proxycompacter_read_';

const CCPA_GEN_RE = /^\/v1internal:(?:streamG|g)enerateContent(?:\?|$)/;
const V1BETA_GEN_RE = /^\/v1beta\/models\/[^/?:]+:(?:streamG|g)enerateContent(?:\?|$)/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const REQ_ID_UUID_RE = /^agent\/([A-Za-z0-9._-]{1,80})\//;

export const isGeminiGeneratePath = (url) => {
  const s = String(url || '');
  return CCPA_GEN_RE.test(s) || V1BETA_GEN_RE.test(s);
};

export const isGeminiModelsPath = (url) => /^\/v1internal:fetchAvailableModels(?:\?|$)/.test(String(url || ''));

const MIN_MODEL_OUTPUT_HEADROOM = 32_768;

// Raise AGY's server-advertised auto-checkpoint limit (default 512k) in /v1internal:fetchAvailableModels responses so
// smart proxy compaction can run at higher thresholds (e.g. 900k) while preserving native compaction as a safety net.
// Only modifies models whose context window fits `checkpointLimit` + at least 32k output headroom.
// Returns the rewritten JSON string, or null if invalid or nothing changed.
export function rewriteGeminiModelLimits(jsonText, checkpointLimit) {
  if (!Number.isFinite(checkpointLimit) || checkpointLimit <= 0) return null;
  let data;
  try { data = JSON.parse(jsonText); } catch { return null; }
  if (!data || typeof data !== 'object' || !data.models || typeof data.models !== 'object') return null;
  const limit = Math.floor(checkpointLimit);
  let changed = false;
  for (const m of Object.values(data.models)) {
    if (!m || typeof m !== 'object') continue;
    if (!Number.isFinite(m.maxTokens) || m.maxTokens < limit + MIN_MODEL_OUTPUT_HEADROOM) continue;
    const exp = m.modelExperiments?.experiments?.CASCADE_USE_EXPERIMENT_CHECKPOINTER;
    if (!exp || typeof exp.stringValue !== 'string') continue;
    let cfg;
    try { cfg = JSON.parse(exp.stringValue); } catch { continue; }
    if (!cfg || typeof cfg !== 'object') continue;
    const curLim = Number(cfg.max_token_limit);
    if (!Number.isFinite(curLim) || curLim < limit) {
      cfg.max_token_limit = String(limit);
      exp.stringValue = JSON.stringify(cfg);
      changed = true;
    }
    // agy acp triggers at min(max_token_limit, maxTokens - maxOutputTokens); cap maxOutputTokens so headroom >= limit.
    const maxOutCap = m.maxTokens - limit;
    if (Number.isFinite(m.maxOutputTokens) && m.maxOutputTokens > maxOutCap) {
      m.maxOutputTokens = maxOutCap;
      changed = true;
    }
  }
  return changed ? JSON.stringify(data) : null;
}

// Unwrap CCPA outer envelope ({ project, requestId, requestType, model, request: {...} }) vs direct Gemini body.
export function geminiInner(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { inner: null, isCCPA: false };
  if (parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)) {
    return { inner: parsed.request, isCCPA: true };
  }
  return { inner: parsed, isCCPA: false };
}

export function geminiToolDeclarations(inner) {
  if (!Array.isArray(inner?.tools)) return [];
  const decls = [];
  for (const group of inner.tools) {
    if (!Array.isArray(group?.functionDeclarations)) continue;
    for (const fd of group.functionDeclarations) {
      if (fd && typeof fd === 'object' && typeof fd.name === 'string' && fd.name) decls.push(fd);
    }
  }
  return decls;
}

export const geminiToolNames = (inner) => geminiToolDeclarations(inner).map((d) => d.name);

// True when this is a CCPA side request (e.g. requestType: 'checkpoint' for titles or native /compact)
// that must bypass rule substitution and trigger bookkeeping completely.
export function isGeminiSideRequest(parsed) {
  const { isCCPA } = geminiInner(parsed);
  return isCCPA && parsed.requestType !== 'agent';
}

// Main conversation turns:
// - CCPA: requestType === 'agent', at least 3 contents, and tool declarations present.
// - Direct Gemini API (v1beta): any chat with at least 3 contents (text-only or built-in tools included).
export function isGeminiMainThread(parsed) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents) || inner.contents.length < 3) return false;
  if (isCCPA) return parsed.requestType === 'agent' && geminiToolDeclarations(inner).length > 0;
  return true;
}

// Unwrap AGY CCPA harness XML envelopes in user text in one strictly O(n) forward pass (per-tag advancing cursors).
// - <USER_REQUEST>...</USER_REQUEST> -> plain text block preserving exact inner whitespace (strips at most one
//   envelope newline right after <USER_REQUEST> and right before </USER_REQUEST>)
// - <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> -> <system-reminder> (harness metadata, not owner speech)
// - <SYSTEM_MESSAGE> -> <task-notification> (background task events)
// - any unclosed tag or plain text outside tags -> kept verbatim
const AGY_USER_TAGS = [
  { open: '<USER_REQUEST>', close: '</USER_REQUEST>', kind: 'user' },
  { open: '<ADDITIONAL_METADATA>', close: '</ADDITIONAL_METADATA>', kind: 'reminder' },
  { open: '<USER_SETTINGS_CHANGE>', close: '</USER_SETTINGS_CHANGE>', kind: 'reminder' },
  { open: '<SYSTEM_MESSAGE>', close: '</SYSTEM_MESSAGE>', kind: 'notification' },
];

// Find the next line-delimited closing tag (at index 0 or right after \n, followed by \n, \r, or EOF) starting at `from`.
function findLineDelimitedClose(text, closeTag, from) {
  let pos = from;
  if (pos === 0 && text.startsWith(closeTag, 0)) {
    const after = closeTag.length;
    if (after === text.length || text[after] === '\n' || text[after] === '\r') return 0;
    pos = after;
  }
  const nlClose = `\n${closeTag}`;
  let idx = text.indexOf(nlClose, Math.max(0, pos - 1));
  while (idx >= 0) {
    const tagStart = idx + 1;
    const after = tagStart + closeTag.length;
    if (tagStart >= from && (after === text.length || text[after] === '\n' || text[after] === '\r')) return tagStart;
    idx = text.indexOf(nlClose, after);
  }
  return -1;
}

function stripEnvelopeNewlines(s) {
  let start = 0, end = s.length;
  if (s[start] === '\r' && s[start + 1] === '\n') start += 2;
  else if (s[start] === '\n') start += 1;
  if (end - start >= 2 && s[end - 2] === '\r' && s[end - 1] === '\n') end -= 2;
  else if (end - start >= 1 && s[end - 1] === '\n') end -= 1;
  return s.slice(start, end);
}

const AGY_SYSTEM_MESSAGE_PREAMBLE = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.(?:\s*It is provided by the system as important information to pay attention to\.)?$/;
const AGY_MODEL_OUTPUT_ERROR = /^Error:\s*model output error:/;

// Find the next opening tag at a line-start boundary (index 0 or after \n/\r) so inline prose mentions
// like "The following is a <SYSTEM_MESSAGE> not actually sent by the user." never prematurely open an envelope.
function findLineStartOpen(text, openTag, from) {
  let idx = text.indexOf(openTag, from);
  while (idx >= 0 && idx > 0 && text[idx - 1] !== '\n' && text[idx - 1] !== '\r') {
    idx = text.indexOf(openTag, idx + openTag.length);
  }
  return idx;
}

// Shared strictly O(n) envelope unwrapper backed by monotonic per-tag opening and closing cursors.
// `legacy = true` preserves pre-fix inline-open behavior solely so existing Gemini rules hashed before line-start
// envelope parsing continue matching seamlessly on restart until superseded by a new compaction.
function unwrapAgyCore(text, legacy) {
  if (typeof text !== 'string' || !text) return [{ type: 'text', text: '' }];
  if (!legacy) {
    const trimmed = text.trim();
    if (AGY_MODEL_OUTPUT_ERROR.test(trimmed) && !text.includes('<USER_REQUEST>')) {
      const safeText = trimmed.replace(/<(\/?)\s*system-reminder\b/gi, '< $1system-reminder');
      return [{ type: 'text', text: `<system-reminder>\n${safeText}\n</system-reminder>` }];
    }
  }
  const blocks = [];
  const nextRawOpen = legacy ? AGY_USER_TAGS.map((spec) => text.indexOf(spec.open, 0)) : null;
  const nextLineOpen = AGY_USER_TAGS.map((spec) => findLineStartOpen(text, spec.open, 0));
  const nextLineClose = AGY_USER_TAGS.map((spec) => findLineDelimitedClose(text, spec.close, 0));
  const nextRawClose = AGY_USER_TAGS.map((spec) => text.indexOf(spec.close, 0));
  let pos = 0;
  while (pos < text.length) {
    let bestK = -1, bestPos = -1;
    for (let k = 0; k < AGY_USER_TAGS.length; k++) {
      let cand;
      if (legacy) {
        if (nextRawOpen[k] >= 0 && nextRawOpen[k] < pos) nextRawOpen[k] = text.indexOf(AGY_USER_TAGS[k].open, pos);
        cand = nextRawOpen[k];
      } else if (text.startsWith(AGY_USER_TAGS[k].open, pos)) {
        bestK = k; bestPos = pos; break;
      } else {
        if (nextLineOpen[k] >= 0 && nextLineOpen[k] < pos) nextLineOpen[k] = findLineStartOpen(text, AGY_USER_TAGS[k].open, pos);
        cand = nextLineOpen[k];
      }
      if (cand >= 0 && (bestPos < 0 || cand < bestPos)) { bestPos = cand; bestK = k; }
    }
    if (bestK < 0) {
      const tail = text.slice(pos);
      if (tail.trim()) blocks.push({ type: 'text', text: stripEnvelopeNewlines(tail) });
      break;
    }
    const spec = AGY_USER_TAGS[bestK];
    const before = text.slice(pos, bestPos);
    const isSystemPreamble = !legacy && spec.kind === 'notification' && AGY_SYSTEM_MESSAGE_PREAMBLE.test(before.trim());
    if (before.trim() && !isSystemPreamble) blocks.push({ type: 'text', text: stripEnvelopeNewlines(before) });
    const bodyStart = bestPos + spec.open.length;
    // Bound close search to the next line-start envelope tag so an unclosed tag never merges neighboring envelopes,
    // while inline prose mentions of <SYSTEM_MESSAGE> inside a user prompt don't truncate the outer envelope.
    let nextOpen = text.length;
    for (let k = 0; k < AGY_USER_TAGS.length; k++) {
      if (nextLineOpen[k] >= 0 && nextLineOpen[k] < bodyStart) nextLineOpen[k] = findLineStartOpen(text, AGY_USER_TAGS[k].open, bodyStart);
      if (nextLineOpen[k] >= 0 && nextLineOpen[k] < nextOpen) nextOpen = nextLineOpen[k];
    }
    // Prefer a line-delimited close within [bodyStart, nextOpen), else the first raw close within [bodyStart, nextOpen).
    // Note: an immediately adjacent close at bodyStart (e.g. `<USER_REQUEST></USER_REQUEST>\n`) counts as line-delimited.
    let closeIdx = -1;
    if (text.startsWith(spec.close, bodyStart)) {
      const after = bodyStart + spec.close.length;
      if (after <= nextOpen && (after === text.length || text[after] === '\n' || text[after] === '\r')) closeIdx = bodyStart;
    }
    if (closeIdx < 0) {
      if (nextLineClose[bestK] >= 0 && nextLineClose[bestK] < bodyStart) nextLineClose[bestK] = findLineDelimitedClose(text, spec.close, bodyStart);
      if (nextLineClose[bestK] >= 0 && nextLineClose[bestK] + spec.close.length <= nextOpen) closeIdx = nextLineClose[bestK];
    }
    if (closeIdx < 0) {
      if (nextRawClose[bestK] >= 0 && nextRawClose[bestK] < bodyStart) nextRawClose[bestK] = text.indexOf(spec.close, bodyStart);
      if (nextRawClose[bestK] >= 0 && nextRawClose[bestK] + spec.close.length <= nextOpen) closeIdx = nextRawClose[bestK];
    }
    if (closeIdx < 0) {
      const rest = isSystemPreamble ? text.slice(pos) : text.slice(bestPos);
      if (rest.trim()) blocks.push({ type: 'text', text: rest });
      break;
    }
    const inner = stripEnvelopeNewlines(text.slice(bodyStart, closeIdx));
    if (inner.length > 0) {
      if (spec.kind === 'user') {
        const ub = { type: 'text', text: inner };
        Object.defineProperty(ub, EXPLICIT_USER_TEXT, { value: true });
        blocks.push(ub);
      } else if (spec.kind === 'reminder') blocks.push({ type: 'text', text: `<system-reminder>\n${inner}\n</system-reminder>` });
      else if (spec.kind === 'notification') blocks.push({ type: 'text', text: `<task-notification>\n${inner}\n</task-notification>` });
    }
    pos = closeIdx + spec.close.length;
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

const legacyUnwrapAgyUserText = (text) => unwrapAgyCore(text, true);
export const unwrapAgyUserText = (text) => unwrapAgyCore(text, false);

function mapToolCallToCanonical(fc, isCCPA) {
  const name = typeof fc?.name === 'string' ? fc.name : 'unknown';
  const args = fc?.args && typeof fc.args === 'object' && !Array.isArray(fc.args) ? fc.args : {};
  if (!isCCPA) return { name, input: args };
  // Preserve every original argument field (edits, content, ranges) alongside canonical file_path/command
  // so distinct calls never hash identically and the summarizer/archive see the full operation.
  if (name === 'read_file') {
    const input = { ...args, file_path: args.Path };
    if (args.StartLine != null) input.offset = args.StartLine;
    if (args.EndLine != null && args.StartLine != null) input.limit = Math.max(1, Number(args.EndLine) - Number(args.StartLine) + 1);
    else if (args.EndLine != null) input.limit = args.EndLine;
    return { name: 'Read', input };
  }
  if (name === 'write_file') return { name: 'Write', input: { ...args, file_path: args.Path } };
  if (name === 'edit_file') return { name: 'Edit', input: { ...args, file_path: args.Path } };
  if (name === 'run_command') return { name: 'Bash', input: { ...args, command: args.CommandLine } };
  return { name, input: args };
}

function mediaPartToCanonical(p) {
  const { thoughtSignature: _sig, ...rawPart } = p;
  if (p.inlineData) {
    const mime = typeof p.inlineData.mimeType === 'string' ? p.inlineData.mimeType : 'application/octet-stream';
    const data = typeof p.inlineData.data === 'string' ? p.inlineData.data : '';
    const type = mime.startsWith('image/') ? 'image' : 'document';
    return { type, source: { type: 'base64', media_type: mime, data, _geminiPart: rawPart } };
  }
  if (p.fileData) {
    const mime = typeof p.fileData.mimeType === 'string' ? p.fileData.mimeType : 'application/octet-stream';
    const type = mime.startsWith('image/') ? 'image' : 'document';
    return { type, source: { type: 'gemini_file_data', media_type: mime, file_uri: p.fileData.fileUri || '', _geminiPart: rawPart } };
  }
  return null;
}

function functionResponseContent(fr) {
  const resp = fr?.response;
  let text = '';
  if (typeof resp === 'string') text = resp;
  else if (resp && typeof resp === 'object' && !Array.isArray(resp)) {
    const keys = Object.keys(resp);
    // Preserve exact key distinction: only single-key { output: "..." } (AGY's standard shape) unwraps directly;
    // any other object shape serializes as JSON so { output: "x" } and { result: "x" } never hash identically.
    if (keys.length === 1 && typeof resp.output === 'string') text = resp.output;
    else { try { text = JSON.stringify(resp); } catch { text = ''; } }
  } else if (resp != null) {
    text = String(resp);
  }
  const extraParts = Array.isArray(fr?.parts) ? fr.parts : [];
  if (!extraParts.length) return { content: text, media: [] };
  const blocks = [];
  const media = [];
  if (text) blocks.push({ type: 'text', text });
  for (const ep of extraParts) {
    if (!ep || typeof ep !== 'object') continue;
    const m = mediaPartToCanonical(ep);
    if (m) {
      media.push(m);
      const tag = { type: 'text', text: `[tool media: ${m.source?.media_type || m.type}]` };
      tag[SYNTHETIC_TOOL_MEDIA] = true;
      blocks.push(tag);
    } else if (typeof ep.text === 'string') {
      const tb = { type: 'text', text: ep.text };
      tb[FR_PART_TEXT] = true;
      blocks.push(tb);
    }
    else { try { blocks.push({ type: 'text', text: JSON.stringify(ep) }); } catch {} }
  }
  return { content: blocks.length ? blocks : text, media };
}

// Disjoint, Anthropic-schema-valid (^[A-Za-z0-9_-]+$) canonical call IDs:
// explicit upstream IDs map to u_<raw> (or uh_<hash> if containing disallowed chars),
// while generated FIFO/orphan IDs map to g_ / go_. None can collide with another.
const SAFE_CALL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const explicitCallId = (raw) => {
  const s = String(raw);
  return SAFE_CALL_ID_RE.test(s) ? `u_${s}` : `uh_${sha(s).slice(0, 20)}`;
};
const safeToolSlug = (name) => String(name || 'tool').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'tool';

// Convert one Gemini Content entry to one canonical Anthropic-shaped message.
// Strict 1-to-1 correspondence: canonical.messages[i] always corresponds to inner.contents[i].
// `pendingCalls` pairs ID-less Gemini functionCall/functionResponse entries by name in FIFO order.
function contentToCanonical(c, index, { isCCPA, pendingCalls, nextSeq, legacyUnwrap = false }) {
  const parts = Array.isArray(c?.parts) ? c.parts : [];
  const hasFuncResp = parts.some((p) => p && typeof p === 'object' && p.functionResponse);
  const rawRole = c?.role === 'model' ? 'model' : 'user';
  // AGY emits functionResponse with role: 'model'; canonical maps tool results to role: 'user'
  // so chooseCut, usedFiles, skillFilesRead and compactor see standard assistant(tool_use) -> user(tool_result).
  const role = hasFuncResp ? 'user' : (rawRole === 'model' ? 'assistant' : 'user');
  const blocks = [];
  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    if (!p || typeof p !== 'object') continue;
    if (p.functionResponse) {
      const fr = p.functionResponse;
      const fname = typeof fr.name === 'string' ? fr.name : 'tool';
      let callId = fr.id ? explicitCallId(fr.id) : '';
      if (!callId) {
        const q = pendingCalls.get(fname);
        callId = q && q.length ? q.shift() : `go_${safeToolSlug(fname)}_${index}_${pi}`;
      }
      const isError = Boolean(fr.response && typeof fr.response === 'object' && fr.response.error);
      const { content: frContent, media: frMedia } = functionResponseContent(fr);
      blocks.push({
        type: 'tool_result',
        tool_use_id: callId,
        content: frContent,
        ...(isError ? { is_error: true } : {}),
      });
      // Promote multimodal tool-response parts to top-level user media so spanAttachments & applyGeminiRule carry them.
      for (const m of frMedia) {
        m[PROMOTED_TOOL_ID] = callId;
        blocks.push(m);
      }
    } else if (p.functionCall) {
      const fc = p.functionCall;
      const fname = typeof fc.name === 'string' ? fc.name : 'unknown';
      let callId = fc.id ? explicitCallId(fc.id) : '';
      if (!callId) {
        callId = `g_${safeToolSlug(fname)}_${nextSeq()}`;
        if (!pendingCalls.has(fname)) pendingCalls.set(fname, []);
        pendingCalls.get(fname).push(callId);
      }
      const mapped = mapToolCallToCanonical(fc, isCCPA);
      blocks.push({
        type: 'tool_use',
        id: callId,
        name: mapped.name,
        input: mapped.input,
      });
    } else if (p.thought === true) {
      // Excluded from resume2PrefixHash (same as Anthropic thinking blocks).
      blocks.push({ type: 'thinking', thinking: typeof p.text === 'string' ? p.text : '', signature: typeof p.thoughtSignature === 'string' ? p.thoughtSignature : '' });
    } else if (typeof p.text === 'string') {
      if (role === 'user' && !hasFuncResp) {
        if (isCCPA) blocks.push(...(legacyUnwrap ? legacyUnwrapAgyUserText(p.text) : unwrapAgyUserText(p.text)));
        else {
          const ub = { type: 'text', text: p.text };
          Object.defineProperty(ub, EXPLICIT_USER_TEXT, { value: true });
          blocks.push(ub);
        }
      } else if (hasFuncResp && rawRole === 'model') {
        // Model text sharing a Content with functionResponse must never be attributed to the user/owner.
        // Neutralize any opening or closing system-reminder tag (including whitespace variants) so it stays enclosed.
        const safeText = p.text.replace(/<(\/?)\s*system-reminder\b/gi, '< $1system-reminder');
        blocks.push({ type: 'text', text: `<system-reminder>\n${safeText}\n</system-reminder>` });
      } else if (!isCCPA && role === 'user') {
        const ub = { type: 'text', text: p.text };
        Object.defineProperty(ub, EXPLICIT_USER_TEXT, { value: true });
        blocks.push(ub);
      } else {
        blocks.push({ type: 'text', text: p.text });
      }
    } else if (p.inlineData || p.fileData) {
      const media = mediaPartToCanonical(p);
      if (media) blocks.push(media);
    } else {
      // Preserve any unknown semantic part (e.g. executableCode, codeExecutionResult) so distinct histories never collide.
      const { thoughtSignature: _sig, ...rest } = p;
      if (Object.keys(rest).length) {
        try { blocks.push({ type: 'text', text: `<system-reminder>\n${JSON.stringify(rest)}\n</system-reminder>` }); } catch {}
      }
    }
  }
  return { role, content: blocks.length ? blocks : [{ type: 'text', text: '' }] };
}

const GEMINI_RAW_BY_MESSAGES = new WeakMap();
const GEMINI_LEGACY_MESSAGES_CACHE = new WeakMap();

export function legacyGeminiMessages(messages) {
  if (!messages || typeof messages !== 'object') return null;
  if (GEMINI_LEGACY_MESSAGES_CACHE.has(messages)) return GEMINI_LEGACY_MESSAGES_CACHE.get(messages);
  const raw = GEMINI_RAW_BY_MESSAGES.get(messages);
  if (!raw) return null;
  const legacy = geminiToCanonical(raw, { legacyUnwrap: true })?.messages ?? null;
  GEMINI_LEGACY_MESSAGES_CACHE.set(messages, legacy);
  return legacy;
}

export function geminiToCanonical(parsed, { legacyUnwrap = false } = {}) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents)) return null;
  const sysParts = Array.isArray(inner.systemInstruction?.parts) ? inner.systemInstruction.parts : [];
  const system = sysParts.filter((p) => typeof p?.text === 'string').map((p) => ({ type: 'text', text: p.text }));
  // Keep full tool declaration schemas so overheadEstimate reflects real tool token weight.
  const tools = geminiToolDeclarations(inner).map((fd) => (isCCPA && fd.name === 'read_file' ? { ...fd, name: 'Read' } : fd));
  const pendingCalls = new Map();
  let seq = 0;
  const nextSeq = () => ++seq;
  const messages = inner.contents.map((c, i) => contentToCanonical(c, i, { isCCPA, pendingCalls, nextSeq, legacyUnwrap }));
  if (isCCPA && !legacyUnwrap) GEMINI_RAW_BY_MESSAGES.set(messages, parsed);
  const body = {
    model: parsed?.model || '',
    system,
    tools,
    messages,
  };
  // Attach trusted Symbol protocol marker and raw envelope non-enumerably (unforgeable by caller JSON).
  Object.defineProperty(body, GEMINI_PROTOCOL, { value: true, enumerable: false });
  Object.defineProperty(body, '_geminiRaw', { value: parsed, enumerable: false, configurable: true });
  return body;
}

const CRED_HASH_CACHE = new Map();
function credHash(credTag) {
  const s = String(credTag);
  const hit = CRED_HASH_CACHE.get(s);
  if (hit) return hit;
  // Memory-hard KDF (cached per unique credential) so upstream API keys/tokens are never hashed with bare SHA-256.
  const out = crypto.scryptSync(s, 'proxy-compacter:gemini-cred-v1', 8).toString('hex').slice(0, 8);
  if (CRED_HASH_CACHE.size >= 128) CRED_HASH_CACHE.clear();
  CRED_HASH_CACHE.set(s, out);
  return out;
}

// Partition Gemini rules and trigger state strictly by protocol ('gemini-'), upstream project/credential, and conversation id.
// Direct requests without a session id include a KDF tag of the upstream credential header (never logged) so distinct accounts
// never share trigger state or rules.
export function geminiSessionKey(parsed, canonical, credTag = '') {
  const { inner, isCCPA } = geminiInner(parsed);
  let id = null;
  const candidates = [
    inner?.labels?.cascade_id,
    REQ_ID_UUID_RE.exec(String(parsed?.requestId || ''))?.[1],
    inner?.sessionId != null ? String(inner.sessionId) : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && SAFE_ID_RE.test(c)) { id = c; break; }
  }
  const m0Hash = Array.isArray(canonical?.messages) && canonical.messages.length ? sha(canon(canonical.messages[0])).slice(0, 10) : sha('').slice(0, 10);
  const acct = credTag ? credHash(credTag) : 'nocred';
  if (isCCPA) {
    const proj = typeof parsed?.project === 'string' && parsed.project ? sha(parsed.project).slice(0, 8) : 'noproj';
    return `gemini-ccpa-${proj}-${id || `anon_${acct}`}-${m0Hash}`;
  }
  return `gemini-direct-${acct}-${id || 'anon'}-${m0Hash}`;
}

export const isAnonymousGeminiSession = (session) => typeof session === 'string' && /^gemini-(?:ccpa-[^-]+-anon_|direct-[^-]+-anon-)/.test(session);

// Render re-read/pinned files as plain text fallback (used on direct Gemini API or when read_file is absent).
export function renderReadsAsText(reads) {
  return [
    READS_NOTE,
    ...reads.map((r) => `\n=== File: ${r.input?.file_path || 'unknown'} ===\n${r.text}`),
  ].join('\n');
}

// Strip duplicate inlineData.data from a Gemini base64 attachment before persisting it in rule.attachments.
// Leaves mediaPartToCanonical() untouched so prefix matching / resumeMediaDigests() remain byte-for-byte compatible.
export function compactAttachmentForRule(a) {
  if (!a || typeof a !== 'object' || a.source?.type !== 'base64' || typeof a.source.data !== 'string') return a;
  const part = a.source._geminiPart;
  if (!part || typeof part !== 'object' || !part.inlineData || typeof part.inlineData !== 'object') return a;
  if (part.inlineData.data !== a.source.data) return a;
  const { data: _dup, ...inlineRest } = part.inlineData;
  const partKeys = Object.keys(part);
  const inlineKeys = Object.keys(inlineRest);
  const partOnlyInline = partKeys.length === 1 && partKeys[0] === 'inlineData';
  const inlineRedundant = inlineKeys.length === 0
    || (inlineKeys.length === 1 && inlineKeys[0] === 'mimeType' && inlineRest.mimeType === a.source.media_type);
  const { _geminiPart: _oldPart, ...sourceRest } = a.source;
  if (partOnlyInline && inlineRedundant) return { ...a, source: sourceRest };
  return { ...a, source: { ...sourceRest, _geminiPart: { ...part, inlineData: inlineRest } } };
}

export function replayAttachmentPart(a) {
  const part = a?.source?._geminiPart;
  if (part && typeof part === 'object') {
    if (part.inlineData && typeof part.inlineData === 'object' && typeof part.inlineData.data !== 'string'
      && a.source.type === 'base64' && typeof a.source.data === 'string') {
      return {
        ...part,
        inlineData: {
          ...part.inlineData,
          ...(part.inlineData.mimeType ? {} : { mimeType: a.source.media_type || 'application/octet-stream' }),
          data: a.source.data,
        },
      };
    }
    return part;
  }
  if (a?.source?.type === 'gemini_file_data' && a.source.file_uri) {
    return { fileData: { mimeType: a.source.media_type || 'application/octet-stream', fileUri: a.source.file_uri } };
  }
  if (a?.source?.type === 'base64' && typeof a.source.data === 'string') {
    return { inlineData: { mimeType: a.source.media_type || 'application/octet-stream', data: a.source.data } };
  }
  return null;
}

// Apply a stored substitution rule directly to a raw Gemini/CCPA request envelope.
// - Keeps rawContents[0] verbatim (preserving bridge hub brief/opener) and appends summary + changedFiles + skills + attachments.
// - On CCPA with `read_file` declared: replays rule.reads as synthetic read_file functionCall
//   (thoughtSignature: skip_thought_signature_validator) + functionResponse (role: 'model'), including line ranges.
// - On direct Gemini API (or without read_file): replays rule.reads as text in head[0].
// - Keeps rawContents.slice(rule.prefixLen) untouched byte-for-byte (preserving kept-tail thoughtSignatures).
export function applyGeminiRule(parsed, rule) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents)) throw new Error('missing Gemini contents');
  const rawContents = inner.contents;
  if (!Number.isInteger(rule?.prefixLen) || rule.prefixLen < 1 || rule.prefixLen > rawContents.length) {
    throw new Error(`invalid prefixLen ${rule?.prefixLen} for contents length ${rawContents.length}`);
  }
  const keepHead = Number.isInteger(rule.keepHead) && rule.keepHead >= 1 ? Math.min(rule.keepHead, rule.prefixLen) : 1;
  const useSyntheticRead = isCCPA && geminiToolNames(inner).includes('read_file');

  const extraHeadParts = [{ text: rule.summary }];
  if (rule.changedFiles?.length) extraHeadParts.push({ text: renderChangedFiles(rule.changedFiles) });
  if (rule.skills?.length) extraHeadParts.push({ text: renderSkillsText(rule.skills) });
  if (rule.reads?.length && !useSyntheticRead) extraHeadParts.push({ text: renderReadsAsText(rule.reads) });
  for (let i = 0; i < (rule.attachments || []).length; i++) {
    const a = rule.attachments[i];
    const part = replayAttachmentPart(a);
    if (part) {
      extraHeadParts.push({ text: `attachment ${i + 1} (${a.type || 'file'}, from the user's message):` });
      extraHeadParts.push(part);
    }
  }

  const c0 = rawContents[0];
  const c0Parts = Array.isArray(c0?.parts) ? c0.parts : [];
  const head = [
    { ...c0, parts: [...c0Parts, ...extraHeadParts] },
    ...rawContents.slice(1, keepHead),
  ];

  const replayTurns = [];
  if (rule.reads?.length && useSyntheticRead) {
    replayTurns.push({
      role: 'model',
      parts: [
        { text: READS_NOTE },
        ...rule.reads.map((r, i) => {
          const args = { Path: r.input?.file_path || '' };
          const hasOffset = Number.isInteger(r.input?.offset) && r.input.offset > 0;
          const hasLimit = Number.isInteger(r.input?.limit) && r.input.limit > 0;
          if (hasLimit) {
            const start = hasOffset ? r.input.offset : 1;
            args.StartLine = start;
            args.EndLine = start + r.input.limit - 1;
          } else if (hasOffset) {
            args.StartLine = r.input.offset;
          }
          return {
            functionCall: { id: `${GEMINI_READS_CALL_ID}${i + 1}`, name: 'read_file', args },
            thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE,
          };
        }),
      ],
    });
    replayTurns.push({
      role: 'model',
      parts: rule.reads.map((r, i) => ({
        functionResponse: {
          id: `${GEMINI_READS_CALL_ID}${i + 1}`,
          name: 'read_file',
          response: { output: r.text },
        },
      })),
    });
  }

  const outContents = [...head, ...replayTurns, ...rawContents.slice(rule.prefixLen)];
  if (isCCPA) return { ...parsed, request: { ...inner, contents: outContents } };
  return { ...inner, contents: outContents };
}

// Convert Gemini usageMetadata to the proxy's standard usage shape so Trigger.onUsage and calibration work unchanged.
// Note: Gemini promptTokenCount ALREADY includes cachedContentTokenCount (verified empirically on live CCPA).
export function geminiUsageToStandard(um) {
  if (!um || typeof um !== 'object') return null;
  const prompt = Number(um.promptTokenCount || 0);
  const cached = Number(um.cachedContentTokenCount || 0);
  const output = Number(um.candidatesTokenCount || 0);
  const thoughts = Number(um.thoughtsTokenCount || 0);
  if (!Number.isFinite(prompt) || prompt <= 0) return null;
  const uncached = Math.max(0, prompt - (Number.isFinite(cached) && cached > 0 ? cached : 0));
  const out = {
    input_tokens: uncached,
    cache_read_input_tokens: Number.isFinite(cached) && cached > 0 ? cached : 0,
    cache_creation_input_tokens: 0,
    output_tokens: Number.isFinite(output) && output > 0 ? output : 0,
  };
  if (Number.isFinite(thoughts) && thoughts > 0) out.thoughts_tokens = thoughts;
  return out;
}

export function geminiErrorType(body) {
  try {
    const parsed = JSON.parse(String(body));
    const err = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
    const status = err?.status || err?.type;
    if (typeof status === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(status)) return status;
    if (Number.isInteger(err?.code)) return `code_${err.code}`;
  } catch {}
  return 'unknown';
}
