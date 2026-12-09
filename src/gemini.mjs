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
//  - side calls (titles, /compact checkpoints) carry requestType === 'checkpoint' and are passed through untouched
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

export function geminiToolNames(inner) {
  if (!Array.isArray(inner?.tools)) return [];
  const names = [];
  for (const group of inner.tools) {
    if (!Array.isArray(group?.functionDeclarations)) continue;
    for (const fd of group.functionDeclarations) {
      if (typeof fd?.name === 'string' && fd.name) names.push(fd.name);
    }
  }
  return names;
}

// Main agent turns carry tools and at least 3 content turns; CCPA side calls (requestType: 'checkpoint') are skipped.
export function isGeminiMainThread(parsed) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents) || inner.contents.length < 3) return false;
  if (isCCPA && parsed.requestType !== 'agent') return false;
  return geminiToolNames(inner).length > 0;
}

// Unwrap AGY harness XML tags in user text in one linear scan (no backtracking regex on user text).
// - <USER_REQUEST>...</USER_REQUEST> -> plain text block (preserves owner/hub content cleanly)
// - <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> -> <system-reminder> (harness metadata, not human speech)
// - <SYSTEM_MESSAGE> -> <task-notification> (background task events)
// - any other text or unclosed tag -> kept verbatim as plain text
const AGY_USER_TAGS = [
  { open: '<USER_REQUEST>', close: '</USER_REQUEST>', kind: 'user' },
  { open: '<ADDITIONAL_METADATA>', close: '</ADDITIONAL_METADATA>', kind: 'reminder' },
  { open: '<USER_SETTINGS_CHANGE>', close: '</USER_SETTINGS_CHANGE>', kind: 'reminder' },
  { open: '<SYSTEM_MESSAGE>', close: '</SYSTEM_MESSAGE>', kind: 'notification' },
];

export function unwrapAgyUserText(text) {
  if (typeof text !== 'string' || !text) return [{ type: 'text', text: '' }];
  const blocks = [];
  let pos = 0;
  while (pos < text.length) {
    let best = null;
    for (const spec of AGY_USER_TAGS) {
      const idx = text.indexOf(spec.open, pos);
      if (idx >= 0 && (!best || idx < best.idx)) best = { idx, spec };
    }
    if (!best) {
      const tail = text.slice(pos).trim();
      if (tail) blocks.push({ type: 'text', text: tail });
      break;
    }
    const before = text.slice(pos, best.idx).trim();
    if (before) blocks.push({ type: 'text', text: before });
    const bodyStart = best.idx + best.spec.open.length;
    const closeIdx = text.indexOf(best.spec.close, bodyStart);
    if (closeIdx < 0) {
      // Unclosed tag: keep the rest verbatim so nothing is lost.
      const rest = text.slice(best.idx).trim();
      if (rest) blocks.push({ type: 'text', text: rest });
      break;
    }
    const inner = text.slice(bodyStart, closeIdx).trim();
    if (inner) {
      if (best.spec.kind === 'user') blocks.push({ type: 'text', text: inner });
      else if (best.spec.kind === 'reminder') blocks.push({ type: 'text', text: `<system-reminder>\n${inner}\n</system-reminder>` });
      else if (best.spec.kind === 'notification') blocks.push({ type: 'text', text: `<task-notification>\n${inner}\n</task-notification>` });
    }
    pos = closeIdx + best.spec.close.length;
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

function mapToolCallToCanonical(fc) {
  const name = typeof fc?.name === 'string' ? fc.name : 'unknown';
  const args = fc?.args && typeof fc.args === 'object' && !Array.isArray(fc.args) ? fc.args : {};
  if (name === 'read_file') {
    const input = { file_path: args.Path };
    if (args.StartLine != null) input.offset = args.StartLine;
    if (args.EndLine != null) input.limit = args.EndLine;
    return { name: 'Read', input };
  }
  if (name === 'write_file') return { name: 'Write', input: { file_path: args.Path } };
  if (name === 'edit_file') return { name: 'Edit', input: { file_path: args.Path } };
  if (name === 'run_command') return { name: 'Bash', input: { command: args.CommandLine } };
  return { name, input: args };
}

function extractFunctionResponseText(resp) {
  if (typeof resp === 'string') return resp;
  if (!resp || typeof resp !== 'object') return String(resp ?? '');
  if (typeof resp.output === 'string') return resp.output;
  if (typeof resp.result === 'string') return resp.result;
  if (typeof resp.error === 'string') return resp.error;
  try { return JSON.stringify(resp); } catch { return ''; }
}

function inlineDataToCanonical(inlineData) {
  const mime = typeof inlineData?.mimeType === 'string' ? inlineData.mimeType : 'application/octet-stream';
  const data = typeof inlineData?.data === 'string' ? inlineData.data : '';
  const type = mime.startsWith('image/') ? 'image' : 'document';
  return { type, source: { type: 'base64', media_type: mime, data } };
}

// Convert one Gemini Content entry to one canonical Anthropic-shaped message.
// Strict 1-to-1 correspondence: canonical.messages[i] always corresponds to inner.contents[i].
function contentToCanonical(c, index) {
  const parts = Array.isArray(c?.parts) ? c.parts : [];
  const hasFuncResp = parts.some((p) => p && typeof p === 'object' && p.functionResponse);
  // AGY emits functionResponse with role: 'model'; canonical maps tool results to role: 'user'
  // so chooseCut, usedFiles, skillFilesRead and compactor see standard assistant(tool_use) -> user(tool_result).
  const role = hasFuncResp ? 'user' : (c?.role === 'model' ? 'assistant' : 'user');
  const blocks = [];
  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    if (!p || typeof p !== 'object') continue;
    if (p.functionResponse) {
      const fr = p.functionResponse;
      const isError = Boolean(fr.response && typeof fr.response === 'object' && fr.response.error);
      blocks.push({
        type: 'tool_result',
        tool_use_id: String(fr.id || `${fr.name || 'tool'}_${index}_${pi}`),
        content: extractFunctionResponseText(fr.response),
        ...(isError ? { is_error: true } : {}),
      });
    } else if (p.functionCall) {
      const fc = p.functionCall;
      const mapped = mapToolCallToCanonical(fc);
      blocks.push({
        type: 'tool_use',
        id: String(fc.id || `${fc.name || 'tool'}_${index}_${pi}`),
        name: mapped.name,
        input: mapped.input,
      });
    } else if (p.thought === true) {
      // Excluded from resume2PrefixHash (same as Anthropic thinking blocks).
      blocks.push({ type: 'thinking', thinking: typeof p.text === 'string' ? p.text : '', signature: typeof p.thoughtSignature === 'string' ? p.thoughtSignature : '' });
    } else if (typeof p.text === 'string') {
      if (role === 'user' && !hasFuncResp) {
        blocks.push(...unwrapAgyUserText(p.text));
      } else {
        blocks.push({ type: 'text', text: p.text });
      }
    } else if (p.inlineData) {
      blocks.push(inlineDataToCanonical(p.inlineData));
    }
  }
  return { role, content: blocks.length ? blocks : [{ type: 'text', text: '' }] };
}

export function geminiToCanonical(parsed) {
  const { inner } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents)) return null;
  const sysParts = Array.isArray(inner.systemInstruction?.parts) ? inner.systemInstruction.parts : [];
  const system = sysParts.filter((p) => typeof p?.text === 'string').map((p) => ({ type: 'text', text: p.text }));
  const rawTools = geminiToolNames(inner);
  const tools = rawTools.map((name) => ({ name: name === 'read_file' ? 'Read' : name }));
  const messages = inner.contents.map((c, i) => contentToCanonical(c, i));
  return {
    model: parsed?.model || '',
    system,
    tools,
    messages,
    _protocol: 'gemini',
  };
}

export function geminiSessionKey(parsed, canonical) {
  const { inner } = geminiInner(parsed);
  let id = 'default';
  const candidates = [
    inner?.labels?.cascade_id,
    REQ_ID_UUID_RE.exec(String(parsed?.requestId || ''))?.[1],
    inner?.sessionId != null ? String(inner.sessionId) : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && SAFE_ID_RE.test(c)) { id = c; break; }
  }
  const m0 = Array.isArray(canonical?.messages) && canonical.messages.length ? canon(canonical.messages[0]) : '';
  return `${id}-${sha(m0).slice(0, 10)}`;
}

// Render re-read/pinned files as plain text fallback when read_file is not declared in the request's tool list.
function renderReadsAsText(reads) {
  return [
    READS_NOTE,
    ...reads.map((r) => `\n=== File: ${r.input?.file_path || 'unknown'} ===\n${r.text}`),
  ].join('\n');
}

// Apply a stored substitution rule directly to a raw Gemini/CCPA request envelope.
// - Keeps rawContents[0] verbatim (preserving bridge hub brief/opener) and appends summary + changedFiles + skills + attachments.
// - Replays rule.reads (pinned role file, _shared-base, read-first files, top re-reads) as synthetic read_file
//   functionCall (with thoughtSignature: skip_thought_signature_validator) + functionResponse turns.
// - Keeps rawContents.slice(rule.prefixLen) untouched byte-for-byte (preserving kept-tail thoughtSignatures).
export function applyGeminiRule(parsed, rule) {
  const { inner, isCCPA } = geminiInner(parsed);
  if (!inner || !Array.isArray(inner.contents)) throw new Error('missing Gemini contents');
  const rawContents = inner.contents;
  if (!Number.isInteger(rule?.prefixLen) || rule.prefixLen < 1 || rule.prefixLen > rawContents.length) {
    throw new Error(`invalid prefixLen ${rule?.prefixLen} for contents length ${rawContents.length}`);
  }
  const keepHead = Number.isInteger(rule.keepHead) && rule.keepHead >= 1 ? Math.min(rule.keepHead, rule.prefixLen) : 1;
  const hasReadFile = geminiToolNames(inner).includes('read_file');

  const extraHeadParts = [{ text: rule.summary }];
  if (rule.changedFiles?.length) extraHeadParts.push({ text: renderChangedFiles(rule.changedFiles) });
  if (rule.skills?.length) extraHeadParts.push({ text: renderSkillsText(rule.skills) });
  if (rule.reads?.length && !hasReadFile) extraHeadParts.push({ text: renderReadsAsText(rule.reads) });
  for (let i = 0; i < (rule.attachments || []).length; i++) {
    const a = rule.attachments[i];
    if (a?.source?.type === 'base64' && typeof a.source.data === 'string') {
      extraHeadParts.push({ text: `attachment ${i + 1} (${a.type || 'file'}, from the user's message):` });
      extraHeadParts.push({ inlineData: { mimeType: a.source.media_type || 'application/octet-stream', data: a.source.data } });
    }
  }

  const c0 = rawContents[0];
  const c0Parts = Array.isArray(c0?.parts) ? c0.parts : [];
  const head = [
    { ...c0, parts: [...c0Parts, ...extraHeadParts] },
    ...rawContents.slice(1, keepHead),
  ];

  const replayTurns = [];
  if (rule.reads?.length && hasReadFile) {
    replayTurns.push({
      role: 'model',
      parts: [
        { text: READS_NOTE },
        ...rule.reads.map((r, i) => ({
          functionCall: {
            id: `${GEMINI_READS_CALL_ID}${i + 1}`,
            name: 'read_file',
            args: { Path: r.input?.file_path || '' },
          },
          thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE,
        })),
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
