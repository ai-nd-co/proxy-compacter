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
import { canon, READS_NOTE, renderChangedFiles, renderSkillsText, sha } from './substitute.mjs';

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

// Find the closing tag at a line boundary when available (\n</TAG> followed by \n or EOF, or </TAG> at bodyStart),
// falling back to the next exact close tag so pasted inline mentions of </USER_REQUEST> don't split the envelope.
function findEnvelopeClose(text, closeTag, bodyStart) {
  if (text.startsWith(closeTag, bodyStart)) {
    const after = bodyStart + closeTag.length;
    if (after === text.length || text[after] === '\n' || text[after] === '\r') return bodyStart;
  }
  const nlClose = `\n${closeTag}`;
  let searchFrom = bodyStart;
  while (searchFrom < text.length) {
    const idx = text.indexOf(nlClose, searchFrom);
    if (idx < 0) break;
    const tagStart = idx + 1;
    const after = tagStart + closeTag.length;
    if (after === text.length || text[after] === '\n' || text[after] === '\r') return tagStart;
    searchFrom = tagStart + closeTag.length;
  }
  return text.indexOf(closeTag, bodyStart);
}

function stripEnvelopeNewlines(s) {
  let start = 0, end = s.length;
  if (s[start] === '\r' && s[start + 1] === '\n') start += 2;
  else if (s[start] === '\n') start += 1;
  if (end - start >= 2 && s[end - 2] === '\r' && s[end - 1] === '\n') end -= 2;
  else if (end - start >= 1 && s[end - 1] === '\n') end -= 1;
  return s.slice(start, end);
}

export function unwrapAgyUserText(text) {
  if (typeof text !== 'string' || !text) return [{ type: 'text', text: '' }];
  const blocks = [];
  // One advancing search index per tag; -1 means absent in the remaining suffix -> O(n) total work.
  const nextIdx = AGY_USER_TAGS.map((spec) => text.indexOf(spec.open, 0));
  let pos = 0;
  while (pos < text.length) {
    let bestK = -1, bestPos = -1;
    for (let k = 0; k < AGY_USER_TAGS.length; k++) {
      if (nextIdx[k] >= 0 && nextIdx[k] < pos) nextIdx[k] = text.indexOf(AGY_USER_TAGS[k].open, pos);
      if (nextIdx[k] >= 0 && (bestPos < 0 || nextIdx[k] < bestPos)) { bestPos = nextIdx[k]; bestK = k; }
    }
    if (bestK < 0) {
      const tail = text.slice(pos);
      if (tail.trim()) blocks.push({ type: 'text', text: stripEnvelopeNewlines(tail) });
      break;
    }
    const before = text.slice(pos, bestPos);
    if (before.trim()) blocks.push({ type: 'text', text: stripEnvelopeNewlines(before) });
    const spec = AGY_USER_TAGS[bestK];
    const bodyStart = bestPos + spec.open.length;
    const closeIdx = findEnvelopeClose(text, spec.close, bodyStart);
    if (closeIdx < 0) {
      const rest = text.slice(bestPos);
      if (rest.trim()) blocks.push({ type: 'text', text: rest });
      break;
    }
    const inner = stripEnvelopeNewlines(text.slice(bodyStart, closeIdx));
    if (inner.length > 0) {
      if (spec.kind === 'user') blocks.push({ type: 'text', text: inner });
      else if (spec.kind === 'reminder') blocks.push({ type: 'text', text: `<system-reminder>\n${inner}\n</system-reminder>` });
      else if (spec.kind === 'notification') blocks.push({ type: 'text', text: `<task-notification>\n${inner}\n</task-notification>` });
    }
    pos = closeIdx + spec.close.length;
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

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
    if (keys.length === 1 && typeof resp.output === 'string') text = resp.output;
    else if (keys.length === 1 && typeof resp.result === 'string') text = resp.result;
    else if (keys.length === 1 && typeof resp.error === 'string') text = resp.error;
    else { try { text = JSON.stringify(resp); } catch { text = ''; } }
  } else if (resp != null) {
    text = String(resp);
  }
  const extraParts = Array.isArray(fr?.parts) ? fr.parts : [];
  if (!extraParts.length) return text;
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const ep of extraParts) {
    if (!ep || typeof ep !== 'object') continue;
    const media = mediaPartToCanonical(ep);
    if (media) blocks.push(media);
    else if (typeof ep.text === 'string') blocks.push({ type: 'text', text: ep.text });
    else { try { blocks.push({ type: 'text', text: JSON.stringify(ep) }); } catch {} }
  }
  return blocks.length ? blocks : text;
}

// Convert one Gemini Content entry to one canonical Anthropic-shaped message.
// Strict 1-to-1 correspondence: canonical.messages[i] always corresponds to inner.contents[i].
// `pendingCalls` pairs ID-less Gemini functionCall/functionResponse entries by name in FIFO order.
function contentToCanonical(c, index, { isCCPA, pendingCalls, nextSeq }) {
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
      let callId = fr.id ? String(fr.id) : '';
      if (!callId) {
        const q = pendingCalls.get(fname);
        callId = q && q.length ? q.shift() : `fr_orphan_${fname}_${index}_${pi}`;
      }
      const isError = Boolean(fr.response && typeof fr.response === 'object' && fr.response.error);
      blocks.push({
        type: 'tool_result',
        tool_use_id: callId,
        content: functionResponseContent(fr),
        ...(isError ? { is_error: true } : {}),
      });
    } else if (p.functionCall) {
      const fc = p.functionCall;
      const fname = typeof fc.name === 'string' ? fc.name : 'unknown';
      let callId = fc.id ? String(fc.id) : '';
      if (!callId) {
        callId = `fc_${fname}_${nextSeq()}`;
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
        if (isCCPA) blocks.push(...unwrapAgyUserText(p.text));
        else blocks.push({ type: 'text', text: p.text });
      } else if (hasFuncResp && rawRole === 'model') {
        // Model text sharing a Content with functionResponse must never be attributed to the user/owner.
        blocks.push({ type: 'text', text: `<system-reminder>\n${p.text}\n</system-reminder>` });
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

export function geminiToCanonical(parsed) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents)) return null;
  const sysParts = Array.isArray(inner.systemInstruction?.parts) ? inner.systemInstruction.parts : [];
  const system = sysParts.filter((p) => typeof p?.text === 'string').map((p) => ({ type: 'text', text: p.text }));
  // Keep full tool declaration schemas so overheadEstimate reflects real tool token weight.
  const tools = geminiToolDeclarations(inner).map((fd) => (isCCPA && fd.name === 'read_file' ? { ...fd, name: 'Read' } : fd));
  const pendingCalls = new Map();
  let seq = 0;
  const nextSeq = () => ++seq;
  const messages = inner.contents.map((c, i) => contentToCanonical(c, i, { isCCPA, pendingCalls, nextSeq }));
  const body = {
    model: parsed?.model || '',
    system,
    tools,
    messages,
    _protocol: 'gemini',
  };
  // Attach raw envelope non-enumerably so rule publication projection (projected()) can measure exact Gemini output.
  Object.defineProperty(body, '_geminiRaw', { value: parsed, enumerable: false, configurable: true });
  return body;
}

// Hash only non-reminder parts of messages[0] when available, so volatile harness metadata cannot rotate the key.
function stableOpenerDigest(m0) {
  if (!m0) return sha('').slice(0, 10);
  if (Array.isArray(m0.content)) {
    const nonMeta = m0.content.filter((b) => !(b?.type === 'text' && typeof b.text === 'string' && b.text.startsWith('<system-reminder>\n')));
    if (nonMeta.length) return sha(canon({ ...m0, content: nonMeta })).slice(0, 10);
  }
  return sha(canon(m0)).slice(0, 10);
}

// Partition Gemini rules and trigger state strictly by protocol ('gemini-'), upstream project/mode, and conversation id.
// Direct requests without a session id get 'gemini-direct-anon-' (never borrows/aligns across anonymous callers).
export function geminiSessionKey(parsed, canonical) {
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
  const m0Hash = Array.isArray(canonical?.messages) && canonical.messages.length ? stableOpenerDigest(canonical.messages[0]) : sha('').slice(0, 10);
  if (isCCPA) {
    const proj = typeof parsed?.project === 'string' && parsed.project ? sha(parsed.project).slice(0, 8) : 'noproj';
    return `gemini-ccpa-${proj}-${id || 'anon'}-${m0Hash}`;
  }
  return `gemini-direct-${id || 'anon'}-${m0Hash}`;
}

export const isAnonymousGeminiSession = (session) => typeof session === 'string' && /^gemini-(?:ccpa-[^-]+-|direct-)anon-/.test(session);

// Render re-read/pinned files as plain text fallback (used on direct Gemini API or when read_file is absent).
function renderReadsAsText(reads) {
  return [
    READS_NOTE,
    ...reads.map((r) => `\n=== File: ${r.input?.file_path || 'unknown'} ===\n${r.text}`),
  ].join('\n');
}

function replayAttachmentPart(a) {
  if (a?.source?._geminiPart && typeof a.source._geminiPart === 'object') return a.source._geminiPart;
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
          if (Number.isInteger(r.input?.offset) && r.input.offset > 0) {
            args.StartLine = r.input.offset;
            if (Number.isInteger(r.input?.limit) && r.input.limit > 0) args.EndLine = r.input.offset + r.input.limit - 1;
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
