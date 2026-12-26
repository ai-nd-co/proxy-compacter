// Pure substitution logic: rules replace messages[keepHead..prefixLen) with a stored summary.
import crypto from 'node:crypto';

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Canonical bytes of one message for prefix matching: Claude Code moves cache_control breakpoints between turns,
// so they are excluded from the match (never from what is sent) — only where the protocol puts them: on content
// blocks and on blocks nested in a tool_result. Tool inputs and every other payload are hashed in full.
// Claude Code also rewrites old user messages once a request carries too many images or documents: it replaces the
// oldest with a text marker ("[media removed: request limit. …]"), inside a prefix a rule already replaces (live
// 2026-11-29 and 2026-12-01: the newest rule stopped matching and an older one re-compacted its span). Rules written
// since (`prefixCanon: PREFIX_CANON`) are matched in two parts: `mediaCanon` turns every image, document and marker in a
// user message into one placeholder at its position (text, tool blocks and every other payload count exactly), and
// `rule.media` holds a digest per placeholder, so the only changes accepted are an image or document becoming a marker,
// and a stored marker being an image or document again: which images are removed is the running client's own state, and a
// resumed one chooses again (2026-12-26: 37 markers of the newest rule came back as images on a resume, the rule missed,
// and the request under an older one was far over the context limit). One image is never accepted for another.
// The marker says nothing about what it replaced: when two rules of one conversation stored different media at the
// same position and the request has a marker there, neither is applied (`matchRule`).
// `canon` stays exact: older rules (no `prefixCanon`) keep matching by it.
const MEDIA = { type: 'media' };
// The complete texts Claude Code puts in place of a media block, verbatim (2026-11 transcripts; no variable part): the
// request limit, and an image the API rejected. Anything else, a marker with text appended included, is ordinary text.
export const MEDIA_MARKERS = new Set([
  '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]',
  '(media removed — rejected by API)',
]);
// Exact AGY/Gemini media-eviction markers (from AGY's media budget / omission formatter).
// Synthetic `[tool media: <mime>]` tags emitted by gemini.mjs carry SYNTHETIC_TOOL_MEDIA so literal tool output
// matching that text is never stripped. Promoted tool-response media carry PROMOTED_TOOL_ID so media cannot move
// silently between parallel tool responses in the same message.
export const AGY_TURN_MEDIA_OMITTED = '[Attached images and documents from this turn were omitted to fit the context budget; request fewer media files in parallel if needed.]';
const AGY_ATTACHMENT_OMITTED_RE = /^(?:  - )?\[Attachment omitted due to token budget: [^\n\]]+\]$/;
// AGY's usual form (measured 2026-12-22): it removes the picture AND writes a descriptor into the text of the same tool
// result, `<output>\n\n[image "a.jpg" (image/jpeg, 162.9 KB) at file:///tmp/a.jpg; omitted: unavailable]`.
const AGY_DESCRIPTOR_RE = /^\[[a-z]+ "[^"\n]*" \([\w.+-]+\/[\w.+-]+, [\d.]+ [KMG]?B\) at file:\/\/(?:(?!; omitted: )[^\n])*; omitted: [^\n\]]+\]$/;
// Drop at most `max` whole trailing descriptor lines, each with the separator AGY put before it; the rest stays exact.
function stripAgyDescriptors(text, max) {
  let t = text;
  for (let n = 0; n < max && t.endsWith(']'); n++) {
    const nl = t.lastIndexOf('\n');
    if (t.length - nl > 8192 || !AGY_DESCRIPTOR_RE.test(t.slice(nl + 1))) break;
    t = nl < 0 ? '' : t.slice(0, nl > 0 && t[nl - 1] === '\n' ? nl - 1 : nl);
  }
  return t;
}
const SYNTHETIC_TOOL_MEDIA = Symbol.for('proxyCompacter.syntheticToolMedia');
const PROMOTED_TOOL_ID = Symbol.for('proxyCompacter.promotedToolId');
const FR_PART_TEXT = Symbol.for('proxyCompacter.frPartText');
const EXPLICIT_USER_TEXT = Symbol.for('proxyCompacter.explicitUserText');
const isExplicitUserText = (b) => b?.type === 'text' && b[EXPLICIT_USER_TEXT] === true;
const isMarker = (b) => b.type === 'text' && MEDIA_MARKERS.has(b.text);
const isMedia = (b) => b.type === 'image' || b.type === 'document' || isMarker(b);
const isAgyMediaOmissionText = (t) => t === AGY_TURN_MEDIA_OMITTED || AGY_ATTACHMENT_OMITTED_RE.test(t);
const isAgyMediaOmission = (b) => {
  if (b?.type !== 'text' || typeof b.text !== 'string') return false;
  if (isAgyMediaOmissionText(b.text)) return true;
  // Mixed model-role functionResponse turns wrap sibling text parts in <system-reminder>\n...\n</system-reminder>.
  if (b.text.startsWith('<system-reminder>\n') && b.text.endsWith('\n</system-reminder>')) {
    return isAgyMediaOmissionText(b.text.slice('<system-reminder>\n'.length, -'\n</system-reminder>'.length));
  }
  return false;
};
const isSyntheticToolMedia = (b) => b?.type === 'text' && b[SYNTHETIC_TOOL_MEDIA] === true;
const stripCC = (b, media = false) => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  if (media && isMedia(b)) return MEDIA;
  const { cache_control, ...rest } = b;
  if (rest.type === 'tool_result' && Array.isArray(rest.content)) rest.content = rest.content.map((x) => stripCC(x, media));
  return rest;
};
export const canon = (msg) => JSON.stringify(Array.isArray(msg.content) ? { ...msg, content: msg.content.map((b) => stripCC(b)) } : msg);
export const mediaCanon = (msg) => JSON.stringify(Array.isArray(msg.content) ? { ...msg, content: msg.content.map((b) => stripCC(b, msg.role === 'user')) } : msg);
// One entry per placeholder of mediaCanon, in order: 'm:' + digest of an image or document, 'x:' + digest of a marker.
// Computed only for a rule whose media-tolerant hash already matched.
function messageMedia(msg) {
  if (msg.role !== 'user' || !Array.isArray(msg.content)) return [];
  const out = [];
  const visit = (b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return;
    if (isMedia(b)) { out.push(`${isMarker(b) ? 'x' : 'm'}:${sha(JSON.stringify(stripCC(b))).slice(0, 16)}`); return; }
    if (b.type === 'tool_result' && Array.isArray(b.content)) b.content.forEach(visit);
  };
  msg.content.forEach(visit);
  return out;
}
export const mediaDigests = (messages, from, to) => messages.slice(from, to).flatMap(messageMedia);
// A stored entry is matched by the same entry, or (unless `exact`) an image or document by a marker, or a marker by an
// image, a document or the other marker text. In the last case nothing says it is the image the marker replaced; the evidence is the rest of the
// prefix, which must be equal in the same conversation (`exact` is set for every other one and for the shared key).
export const mediaCompatible = (stored, now, exact) => stored.length === now.length && stored.every((s, i) => s === now[i] || (!exact && (s.startsWith('x:') || now[i].startsWith('x:'))));

// The environment a thinking block was signed under: the system prompt and the tool set (name-sorted). A resume or
// any rebuild of either invalidates every earlier thinking block, so provenance is recorded per environment.
export function envKey(body) {
  const tools = Array.isArray(body.tools) ? [...body.tools].sort((a, b) => String(a.name).localeCompare(String(b.name))) : [];
  const noCC = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? (({ cache_control, ...rest }) => rest)(o) : o);
  const system = Array.isArray(body.system) ? body.system.map(noCC) : body.system ?? null;
  return sha(JSON.stringify([system, tools.map(noCC)])).slice(0, 16);
}

// per message object, as the resume forms are (a request's messages are never changed in place)
const canonCache = new WeakMap();
const cachedCanon = (m) => {
  if (!m || typeof m !== 'object') return canon(m);
  if (!canonCache.has(m)) canonCache.set(m, canon(m));
  return canonCache.get(m);
};
// sha256 of the first `len` lines (`line(message, index)`) joined by newlines, taken in one running pass per request
// array and form: a scan asks for the same prefix once per stored rule of every conversation (hundreds of rules, megabytes
// each), and hashing it from the start each time blocked the process for seconds per request. A copy of the running state
// is kept every HASH_STEP messages, so a shorter length asked for later starts at the nearest one. The messages hashed are
// compared by identity first: an array whose entries were replaced is hashed again from the start. A message object itself
// must not be changed in place after it was hashed (no caller does; the per-message forms are cached the same way).
const HASH_STEP = 64;
const running = new WeakMap(); // request array -> Map(form -> { refs, states, at })
function runningHash(messages, len, form, line) {
  const n = Math.max(0, Math.min(len, messages.length));
  let forms = running.get(messages);
  if (!forms) running.set(messages, (forms = new Map()));
  let r = forms.get(form);
  if (r) for (let i = Math.min(n, r.refs.length) - 1; i >= 0; i--) if (r.refs[i] !== messages[i]) { r = null; break; }
  if (!r) forms.set(form, (r = { refs: [], states: [crypto.createHash('sha256')], at: new Map() }));
  const known = r.at.get(n);
  if (known !== undefined) return known;
  const step = Math.min(Math.floor(n / HASH_STEP), r.states.length - 1);
  const h = r.states[step].copy();
  for (let i = step * HASH_STEP; i < n; i++) {
    h.update(i ? `\n${line(messages[i], i)}` : line(messages[i], i));
    if (i >= r.refs.length) r.refs.push(messages[i]);
    if ((i + 1) % HASH_STEP === 0 && (i + 1) / HASH_STEP === r.states.length) r.states.push(h.copy());
  }
  const out = h.digest('hex');
  r.at.set(n, out);
  return out;
}
export const prefixHash = (messages, len) => runningHash(messages, len, 'exact', cachedCanon);
// What new rules store (with `prefixCanon: PREFIX_CANON` and `media`). The retained head is sent verbatim, so it is
// hashed exactly; only the span the summary replaces is media-tolerant. Over a prefix with no media it equals prefixHash.
export const PREFIX_CANON = 'media';
export const mediaPrefixHash = (messages, len, keepHead) => runningHash(messages, len, `media:${keepHead}`, (m, i) => (i < keepHead ? canon(m) : mediaCanon(m)));
// A resumed Claude Code session re-sends its history rebuilt from the transcript, and when the model changed it strips
// every thinking block an assistant message got from another model (Claude Code 2.1.322: per message, by
// `message.model`; measured 2026-12-06, after sessions were resumed on another model: 1367 of a rule's 15057 prefix messages lost
// their thinking, two lost a trailing "Tool loaded." text after a ToolSearch result, nothing else changed). No rule
// matched and whole histories of 6M tokens were forwarded. Rules written since (`prefixCanon: RESUME_CANON`) hash the
// span the summary replaces in a form without what a resume can drop there: thinking and redacted_thinking blocks,
// that "Tool loaded." text right after a tool_result holding a tool_reference (a ToolSearch result), and key order
// (serialized with sorted keys). Media are placeholders with digests, as in the media-tolerant form, but digested with
// sorted keys too (`resumeMediaDigests`). Text, tool calls and results, roles and the order of messages and blocks count
// exactly; the retained head is hashed exactly (it is sent verbatim).
export const RESUME_CANON = 'resume';
export const TOOL_LOADED_TEXT = 'Tool loaded.';
function sortedJSON(v, out) {
  if (v === null || typeof v !== 'object') { out.push(JSON.stringify(v) ?? 'null'); return; }
  if (Array.isArray(v)) { out.push('['); v.forEach((x, i) => { if (i) out.push(','); sortedJSON(x, out); }); out.push(']'); return; }
  out.push('{');
  let first = true;
  for (const k of Object.keys(v).sort()) {
    if (v[k] === undefined) continue;
    if (!first) out.push(',');
    first = false;
    out.push(JSON.stringify(k), ':');
    sortedJSON(v[k], out);
  }
  out.push('}');
}
const sortedString = (v) => { const out = []; sortedJSON(v, out); return out.join(''); };
const isToolSearchResult = (b) => b?.type === 'tool_result' && Array.isArray(b.content) && b.content.some((x) => x?.type === 'tool_reference');
const isToolLoaded = (content, j) => content[j]?.type === 'text' && content[j].text === TOOL_LOADED_TEXT && j > 0 && isToolSearchResult(content[j - 1]);
const resumeCache = new WeakMap();
export function resumeCanon(msg) {
  if (msg && typeof msg === 'object' && resumeCache.has(msg)) return resumeCache.get(msg);
  let content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  if (Array.isArray(content)) {
    if (msg.role === 'assistant') content = content.filter((b) => !(b && isThinking(b)));
    if (msg.role === 'user') {
      content = content.filter((_, j, all) => !isToolLoaded(all, j)).map((b) => stripCC(b, true));
    } else content = content.map((b) => stripCC(b));
  }
  const s = sortedString({ ...msg, content });
  if (msg && typeof msg === 'object') resumeCache.set(msg, s);
  return s;
}
// mediaDigests with sorted keys: a resume may rebuild an image's source object in another key order.
function resumeMessageMedia(msg) {
  if (msg.role !== 'user') return [];
  // string content is one text block, as resumeCanon reads it (a marker sent as the whole string is a placeholder there)
  const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  const visit = (b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return;
    if (isMedia(b)) { out.push(`${isMarker(b) ? 'x' : 'm'}:${sha(sortedString(stripCC(b))).slice(0, 16)}`); return; }
    if (b.type === 'tool_result' && Array.isArray(b.content)) b.content.forEach(visit);
  };
  content.forEach(visit);
  return out;
}
export const resumeMediaDigests = (messages, from, to) => messages.slice(from, to).flatMap(resumeMessageMedia);
export const resumePrefixHash = (messages, len, keepHead) => runningHash(messages, len, `resume:${keepHead}`, (m, i) => (i < keepHead ? canon(m) : resumeCanon(m)));

// The second resume form (`prefixCanon: RESUME2_CANON`, measured 2026-12-06, sessions resumed on the first model again): Claude
// Code puts "Tool loaded." after ALL the tool results of a user message that carries a ToolSearch result (after a
// parallel Bash result too, not only right after the ToolSearch result), and sends it on one model but not the other.
// The first form dropped it only right after the ToolSearch result, so one live rule (made on another model) missed the
// opus request at message 292: [tool_result(tool_reference), tool_result, tool_result, text "Tool loaded."]. This form
// drops every such text that follows only tool results (and other such texts) in a user message holding a ToolSearch
// result; everything else is as in the first form.
export const RESUME2_CANON = 'resume2';
const isToolLoadedText = (b) => b?.type === 'text' && b.text === TOOL_LOADED_TEXT;
// whether block j is a trailing "Tool loaded." text (only such texts after it) that only tool results (and such texts)
// precede, in a message holding a ToolSearch result; or, as in the first form, one right after the ToolSearch result
const isTrailingToolLoaded = (content, j) => isToolLoaded(content, j) || (isToolLoadedText(content[j]) && j > 0 && content.some(isToolSearchResult)
  && content.slice(0, j).every((b) => b?.type === 'tool_result' || isToolLoadedText(b)) && content.slice(j + 1).every(isToolLoadedText));
const resume2Cache = new WeakMap();
export function resume2Canon(msg) {
  if (msg && typeof msg === 'object' && resume2Cache.has(msg)) return resume2Cache.get(msg);
  let content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  if (Array.isArray(content)) {
    if (msg.role === 'assistant') content = content.filter((b) => !(b && isThinking(b)));
    if (msg.role === 'user') content = content.filter((_, j, all) => !isTrailingToolLoaded(all, j)).map((b) => stripCC(b, true));
    else content = content.map((b) => stripCC(b));
  }
  const s = sortedString({ ...msg, content });
  if (msg && typeof msg === 'object') resume2Cache.set(msg, s);
  return s;
}
const resume2Line = (m, i, keepHead) => (i < keepHead ? canon(m) : resume2Canon(m));
export const resume2PrefixHash = (messages, len, keepHead) => runningHash(messages, len, `resume2:${keepHead}`, (m, i) => resume2Line(m, i, keepHead));

// Gemini/AGY rolling media-eviction tolerance (`rule.mediaOmit`): unlike Claude Code (which replaces evicted media
// in place with a fixed text marker, preserving block count and slot positions), AGY drops inlineData parts
// from old functionResponse/user turns and writes an omission descriptor or note as text, which removes both the promoted
// top-level image/document block and gemini.mjs's synthetic `[tool media: <mime>]` tag inside tool_result.content.
// `mediaOmitCanon` is applied ONLY to message indices that actually held media in `rule.mediaOmit.media` (every other
// prefix message uses strict `geminiStrictCanon`, and the retained head uses `canon()`), so literal non-media text and
// Claude removal markers on non-media turns are never stripped or collapsed. `mediaOmitEntries` tags every media block
// with its message index (and originating tool_use_id for promoted/nested tool media) so surviving media per slot must
// be an ordered subsequence of stored media. Scoped strictly to non-anonymous Gemini rules (`rule.geminiCanon === 2`)
// that actually held media (`media.length > 0`).
const isEmptyText = (b) => b?.type === 'text' && b.text === '';
// Strict non-media canonicalization for Gemini turns that held NO media: identical to resume2Canon except
// Claude MEDIA_MARKERS are NOT collapsed to MEDIA placeholders, so literal marker text stays exact.
const geminiStrictCache = new WeakMap();
function geminiStrictCanon(msg) {
  if (msg && typeof msg === 'object' && geminiStrictCache.has(msg)) return geminiStrictCache.get(msg);
  let content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  if (Array.isArray(content)) {
    if (msg.role === 'assistant') content = content.filter((b) => !(b && isThinking(b))).map((b) => stripCC(b, false));
    else if (msg.role === 'user') content = content.filter((_, j, all) => !isTrailingToolLoaded(all, j)).map((b) => stripCC(b, false));
    else content = content.map((b) => stripCC(b, false));
  }
  const s = sortedString({ ...msg, content });
  if (msg && typeof msg === 'object') geminiStrictCache.set(msg, s);
  return s;
}
const stripToolResultMediaOmit = (b, msgIdx, toolSlotSet, missing) => {
  const { cache_control, ...rest } = b;
  const tid = typeof rest.tool_use_id === 'string' ? rest.tool_use_id : null;
  const slotKey = tid ? `${msgIdx}@${tid}` : null;
  // Only normalize tool_result blocks whose tool_use_id actually had stored media in this rule; unrelated tool results
  // keep their content 100% verbatim. Within an affected tool_result, synthetic `[tool media: ...]` tags, media blocks,
  // and AGY `fr.parts` omission notes (tagged with `FR_PART_TEXT`) are stripped symmetrically at both save and match time
  // so repeated evictions in one slot stay hash-invariant. `fr.response.output` stays verbatim, except that a slot
  // missing N of its stored media loses at most N trailing AGY descriptors: the hash is of the original text.
  if (!slotKey || !toolSlotSet.has(slotKey)) return stripCC(b, false);
  const items = typeof rest.content === 'string'
    ? (rest.content.length ? [{ type: 'text', text: rest.content }] : [])
    : (Array.isArray(rest.content) ? rest.content : null);
  if (items) {
    rest.content = items
      .filter((x) => x && typeof x === 'object' && x.type !== 'image' && x.type !== 'document' && !isSyntheticToolMedia(x)
        && !(x[FR_PART_TEXT] === true && isAgyMediaOmission(x)))
      .flatMap((x) => {
        const max = missing?.get(slotKey) ?? 0;
        if (!max || x.type !== 'text' || typeof x.text !== 'string' || x[FR_PART_TEXT] === true) return [stripCC(x, false)];
        const text = stripAgyDescriptors(x.text, max);
        return text === '' && x.text !== '' ? [] : [stripCC({ ...x, text }, false)];
      });
  }
  return rest;
};
export function mediaOmitCanon(msg, msgIdx = -1, info = null) {
  let content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  const toolSlotSet = info?.toolSlots || null;
  const hasTopMedia = info ? info.topMsgs.has(msgIdx) : true;
  if (Array.isArray(content)) {
    if (msg.role === 'assistant') {
      content = content
        .filter((b) => !(b && (isThinking(b) || b.type === 'image' || b.type === 'document'
          || (hasTopMedia && (isAgyMediaOmission(b) || isEmptyText(b))))))
        .map((b) => stripCC(b, false));
    } else if (msg.role === 'user') {
      const hasToolResult = content.some((b) => b?.type === 'tool_result');
      content = content
        .filter((b, j, all) => !isTrailingToolLoaded(all, j)
          && !(b && (b.type === 'image' || b.type === 'document'
            || (!isExplicitUserText(b) && (hasTopMedia || hasToolResult) && isAgyMediaOmission(b))
            || (!isExplicitUserText(b) && hasTopMedia && isEmptyText(b)))))
        .map((b) => (b?.type === 'tool_result' ? (toolSlotSet ? stripToolResultMediaOmit(b, msgIdx, toolSlotSet, info?.missing) : stripCC(b, false)) : stripCC(b, false)));
    } else {
      content = content.map((b) => stripCC(b, false));
    }
  }
  return sortedString({ ...msg, content });
}
// `now`: the entries the messages in hand hold; `missing` counts, per tool slot, the stored media they no longer have.
function mediaSlotInfoOf(entries, now) {
  const msgIndices = new Set();
  const topMsgs = new Set();
  const toolSlots = new Set();
  const missing = new Map();
  for (const e of entries || []) {
    const m = MEDIA_OMIT_ENTRY_RE.exec(e);
    if (!m) continue;
    const idx = Number(m[1]);
    msgIndices.add(idx);
    if (m[2]) {
      const slot = `${idx}@${m[2]}`;
      toolSlots.add(slot);
      missing.set(slot, (missing.get(slot) ?? 0) + 1);
    }
    else topMsgs.add(idx);
  }
  for (const e of now) {
    const m = MEDIA_OMIT_ENTRY_RE.exec(e);
    const slot = m?.[2] ? `${Number(m[1])}@${m[2]}` : null;
    if (slot && missing.has(slot)) missing.set(slot, missing.get(slot) - 1);
  }
  return { msgIndices, topMsgs, toolSlots, missing };
}
const mediaOmitLine = (m, i, keepHead, info) => (i < keepHead ? canon(m)
  : info.msgIndices.has(i) ? mediaOmitCanon(m, i, info) : geminiStrictCanon(m));
export function mediaOmitPrefixHash(messages, len, keepHead, entries = null, now = mediaOmitEntries(messages, keepHead, len)) {
  const info = mediaSlotInfoOf(entries ?? now, now);
  return sha(messages.slice(0, len).map((m, i) => mediaOmitLine(m, i, keepHead, info)).join('\n'));
}
export function mediaOmitEntries(messages, from, to) {
  const out = [];
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (!Array.isArray(content)) continue;
    const visit = (b, toolId = null) => {
      if (!b || typeof b !== 'object' || Array.isArray(b)) return;
      // Gemini mediaOmit tracks real image/document parts only (never Claude removal-marker text).
      if (b.type === 'image' || b.type === 'document') {
        const slotId = toolId ?? (typeof b[PROMOTED_TOOL_ID] === 'string' ? b[PROMOTED_TOOL_ID] : null);
        const slot = slotId && /^[A-Za-z0-9_-]+$/.test(slotId) ? `${i}@${slotId}` : `${i}`;
        out.push(`${slot}:m:${sha(sortedString(stripCC(b))).slice(0, 16)}`);
        return;
      }
      if (m.role === 'user' && b.type === 'tool_result' && Array.isArray(b.content)) {
        const tid = typeof b.tool_use_id === 'string' ? b.tool_use_id : null;
        b.content.forEach((x) => visit(x, tid));
      }
    };
    content.forEach((b) => visit(b, null));
  }
  return out;
}
const MEDIA_OMIT_ENTRY_RE = /^(\d+)(?:@([A-Za-z0-9_-]+))?:(m:[0-9a-f]{16})$/;
export const mediaOmitSig = (id, hash, media, reduced = false) => sha(`media-omit-v1\n${id}\n${hash}\n${JSON.stringify(media)}${reduced ? '\nreduced' : ''}`).slice(0, 16);
export const validMediaOmit = (mo, prefixLen, keepHead, expectedRuleId = null) => !!mo && typeof mo === 'object' && !Array.isArray(mo)
  && mo.v === 1 && typeof mo.hash === 'string' && /^[0-9a-f]{64}$/.test(mo.hash)
  && (mo.reduced === undefined || mo.reduced === true)
  && (mo.id === undefined ? expectedRuleId === null : typeof mo.id === 'string' && /^[0-9a-f]{64}$/.test(mo.id) && (expectedRuleId === null || mo.id === expectedRuleId))
  && Array.isArray(mo.media) && mo.media.every((e) => {
    if (typeof e !== 'string') return false;
    const m = MEDIA_OMIT_ENTRY_RE.exec(e);
    if (!m) return false;
    const idx = Number(m[1]);
    return Number.isInteger(idx) && idx >= keepHead && idx < prefixLen;
  })
  && (expectedRuleId === null
    ? (mo.sig === undefined || (typeof mo.id === 'string' && mo.sig === mediaOmitSig(mo.id, mo.hash, mo.media, mo.reduced === true)))
    : typeof mo.sig === 'string' && mo.sig === mediaOmitSig(expectedRuleId, mo.hash, mo.media, mo.reduced === true));
// Group slot-qualified entries by enclosing message index while preserving combined within-message order.
function groupMediaOmitByMsg(entries, maxIdx = Infinity) {
  const byMsg = new Map();
  for (const e of entries || []) {
    const m = MEDIA_OMIT_ENTRY_RE.exec(e);
    if (!m) continue;
    const idx = Number(m[1]);
    if (idx >= maxIdx) continue;
    const token = m[2] ? `@${m[2]}:${m[3]}` : `:${m[3]}`;
    let list = byMsg.get(idx);
    if (!list) byMsg.set(idx, (list = []));
    list.push(token);
  }
  return byMsg;
}
function isSubseqExact(stored, now) {
  let si = 0;
  for (let ni = 0; ni < now.length; ni++) {
    while (si < stored.length && stored[si] !== now[ni]) si++;
    if (si >= stored.length) return false;
    si++;
  }
  return true;
}
export function mediaOmitCompatible(storedEntries, nowEntries) {
  const sMap = groupMediaOmitByMsg(storedEntries);
  const nMap = groupMediaOmitByMsg(nowEntries);
  for (const [idx, nList] of nMap) {
    const sList = sMap.get(idx);
    if (!sList || !isSubseqExact(sList, nList)) return false;
  }
  return true;
}
function exactMediaOmitMatch(storedEntries, nowEntries) {
  return storedEntries.length === nowEntries.length && storedEntries.every((e, i) => e === nowEntries[i]);
}
// Eviction fallback activates when stored media exist AND either:
// (a) at least one stored media item is actually missing, or
// (b) a reduced chained rule (`mo.reduced === true` or `rule.media` has fewer user media than restored) observes full
// restoration of all original media (`exactMediaOmitMatch`).
// Never excuses a text-only change when all media remain intact on an un-reduced rule.
function mediaOmitMatches(messages, rule, mo) {
  if (!mo || !Array.isArray(mo.media) || mo.media.length === 0) return false;
  const nowEntries = mediaOmitEntries(messages, rule.keepHead, rule.prefixLen);
  const restoredReduced = exactMediaOmitMatch(mo.media, nowEntries)
    && (mo.reduced === true || !mediaCompatible(rule.media, resumeMediaDigests(messages, rule.keepHead, rule.prefixLen), true));
  if (nowEntries.length >= mo.media.length && !restoredReduced) return false;
  if (!mediaOmitCompatible(mo.media, nowEntries)) return false;
  return mediaOmitPrefixHash(messages, rule.prefixLen, rule.keepHead, mo.media, nowEntries) === mo.hash;
}
export function mediaOmitFingerprint(messages, rule, carriedMedia = null) {
  const id = ruleId(rule);
  const now = mediaOmitEntries(messages, rule.keepHead, rule.prefixLen);
  const media = carriedMedia ?? now;
  const reduced = !!carriedMedia && now.length < media.length;
  const hash = mediaOmitPrefixHash(messages, rule.prefixLen, rule.keepHead, media, now);
  return { v: 1, id, hash, media, ...(reduced ? { reduced: true } : {}), sig: mediaOmitSig(id, hash, media, reduced) };
}
export const isIntactResume2 = (messages, rule) => rule.prefixCanon === RESUME2_CANON
  && resume2Matches(messages, rule, rule.prefixHash, rule.media, true);
// Per message of a prefix, 8 hex digits of its line in the second resume form: stored with a rule (and a fingerprint) so
// a miss can name the first message that differs even after a restart, and so `unbackfilledForkConflict` can exclude
// competitors whose retained head demonstrably differs (never used to accept a match on its own).
const digestCache = new WeakMap(); // per message object, as resume2Cache
const resume2Digest = (m) => {
  if (!m || typeof m !== 'object') return sha(resume2Canon(m)).slice(0, 8);
  if (!digestCache.has(m)) digestCache.set(m, sha(resume2Canon(m)).slice(0, 8));
  return digestCache.get(m);
};
export const prefixDigestsOf = (messages, len, keepHead) => messages.slice(0, len).map((m, i) => (i < keepHead ? sha(canon(m)).slice(0, 8) : resume2Digest(m))).join('');
// Positions of a rule's prefix whose message differs from the digests stored with the rule (null: no usable digests).
export function changedInPrefix(messages, rule) {
  const d = rule.prefixDigests;
  if (typeof d !== 'string' || d.length !== rule.prefixLen * 8 || messages.length < rule.prefixLen) return null;
  const now = prefixDigestsOf(messages, rule.prefixLen, rule.keepHead);
  const out = [];
  if (now !== d) for (let i = 0; i < rule.prefixLen; i++) if (now.slice(i * 8, i * 8 + 8) !== d.slice(i * 8, i * 8 + 8)) out.push(i);
  return out;
}
// For each media entry of a span, the message that holds it (stored with a rule as `mediaAt`, next to `media`).
export const resumeMediaPlaces = (messages, from, to) => messages.slice(from, to).flatMap((m, i) => resumeMessageMedia(m).map(() => from + i));
// `now`, the media of a message or span that may have lost some, against the `stored` ones: each must stand, in order,
// for a stored entry. The list to record, with the stored identity wherever only one place fits, or null.
function fitMedia(stored, now) {
  const fits = (s, x) => mediaCompatible([s], [x], false);
  const early = [], late = [];
  for (let i = 0, at = 0; i < now.length; i++, at++) {
    while (at < stored.length && !fits(stored[at], now[i])) at++;
    if (at >= stored.length) return null;
    early.push(at);
  }
  for (let i = now.length - 1, at = stored.length - 1; i >= 0; i--, at--) {
    while (!fits(stored[at], now[i])) at--;
    late[i] = at;
  }
  return now.map((x, i) => (early[i] === late[i] ? stored[early[i]] : x));
}
// A rule's prefix in a request whose messages at `changed` (not empty, ascending) differ from what the rule was made on:
// { media, was }, or null when an image of the request is not one the rule held there (another history).
//  - media: the list for the next rule, one entry per image or marker the request holds now;
//  - was: the other forms of the changed messages, [{ at, digest, media }]: what the rule stored there, and the forms it
//    had recorded itself. A client that puts an image back is recognised by them, with that image only.
// A message in a form of `was` is held against that form's media, another changed message against what the rule has there.
// A rule from before `mediaAt` tells only the order of its media: they are placed by the unchanged messages before the
// first and after the last changed one, and what lies between is held against the entries that remain.
export function realignedMedia(messages, rule, changed) {
  const stored = rule.media || [], differs = new Set(changed), forms = rule.was || [];
  const digestAt = (i) => rule.prefixDigests.slice(i * 8, i * 8 + 8);
  const placed = Array.isArray(rule.mediaAt) && rule.mediaAt.length === stored.length;
  const first = changed[0], last = changed[changed.length - 1];
  const front = resumeMediaDigests(messages, rule.keepHead, first), back = resumeMediaDigests(messages, last + 1, rule.prefixLen);
  const end = stored.length - back.length;
  const was = [...forms];
  const keep = (at, media) => { if (!was.some((w) => w.at === at && w.digest === digestAt(at))) was.push({ at, digest: digestAt(at), media }); };
  if (!placed) {
    if (front.length > end || !mediaCompatible(stored.slice(0, front.length), front, false) || !mediaCompatible(stored.slice(end), back, false)) return null;
    const between = stored.slice(front.length, end);
    const mid = fitMedia(between, resumeMediaDigests(messages, first, last + 1));
    if (!mid) return null;
    for (const i of changed) keep(i, between);
    return { media: [...stored.slice(0, front.length), ...mid, ...stored.slice(end)], was };
  }
  const held = new Map();
  stored.forEach((x, k) => { const i = rule.mediaAt[k]; if (!held.has(i)) held.set(i, []); held.get(i).push(x); });
  const media = [];
  for (let i = rule.keepHead; i < rule.prefixLen; i++) {
    const now = resumeMessageMedia(messages[i]), own = held.get(i) || [];
    let list = own;
    if (differs.has(i)) {
      const d = resume2Digest(messages[i]);
      list = fitMedia(forms.find((w) => w.at === i && w.digest === d)?.media ?? own, now);
      if (!list) return null;
      keep(i, own);
    } else if (!mediaCompatible(own, now, false)) return null;
    media.push(...list);
  }
  return { media, was };
}

// Hashes in the first resume form (rules with `prefixCanon: RESUME_CANON`, fingerprints in `<rule>.resume`) were taken on
// one model, with or without the trailing "Tool loaded." texts the request in hand may have the other way. They are
// checked against the request as it is, and with those texts dropped from, or added to, every user message holding a
// ToolSearch result made of tool results and, at most, trailing such texts (none in between), whose last tool result is
// not the ToolSearch result (the first form drops a text right after that one anyway). Measured on three sessions'
// request records (2026-12-06): on opus every such message ends with the text, on fable none does; a mixture was never
// seen, so the two variants are all and none. A miss is remembered per hash, retained head and request prefix.
const v1Misses = new Map();
// the exact prefix hash, once per request array and length (every candidate rule of a scan shares it)
const exactKeys = new WeakMap();
function exactKey(messages, len) {
  let m = exactKeys.get(messages);
  if (!m) exactKeys.set(messages, (m = new Map()));
  if (!m.has(len)) m.set(len, prefixHash(messages, len));
  return m.get(len);
}
function v1Matches(messages, rule, hash, keepHead = rule.keepHead) {
  const len = rule.prefixLen;
  const sent = resumePrefixHash(messages, len, keepHead);
  if (sent === hash) return true;
  // keyed by the exact bytes: two requests a form makes equal (a text right after the ToolSearch result, dropped) can
  // still differ in what may be toggled
  const key = `${hash}:${keepHead}:${exactKey(messages, len)}`;
  if (v1Misses.has(key)) return false;
  const spots = [];
  for (let i = keepHead; i < len; i++) {
    const m = messages[i];
    if (m?.role !== 'user' || !Array.isArray(m.content) || !m.content.some(isToolSearchResult)) continue;
    const n = m.content.findIndex((b) => b?.type !== 'tool_result');
    const base = n < 0 ? m.content : m.content.slice(0, n);
    if (!base.length || !m.content.slice(base.length).every(isToolLoadedText) || isToolSearchResult(base[base.length - 1])) continue;
    spots.push({ i, without: { ...m, content: base }, with: { ...m, content: [...base, { type: 'text', text: TOOL_LOADED_TEXT }] } });
  }
  for (const all of spots.length ? [false, true] : []) {
    const variant = messages.slice(0, len);
    for (const sp of spots) variant[sp.i] = all ? sp.with : sp.without;
    if (resumePrefixHash(variant, len, keepHead) === hash) return true;
  }
  v1Misses.set(key, true);
  if (v1Misses.size > 10000) v1Misses.delete(v1Misses.keys().next().value);
  return false;
}
const resumeMatches = (messages, rule, hash, media, exactMedia) => v1Matches(messages, rule, hash)
  && mediaCompatible(media, resumeMediaDigests(messages, rule.keepHead, rule.prefixLen), exactMedia);
const resume2Matches = (messages, rule, hash, media, exactMedia) => resume2PrefixHash(messages, rule.prefixLen, rule.keepHead) === hash
  && mediaCompatible(media, resumeMediaDigests(messages, rule.keepHead, rule.prefixLen), exactMedia);
// Rules written before RESUME_CANON keep their own hash. While one still matches by it, the store records the tolerant
// fingerprint of that same verified prefix next to it (`rule.resume` = { hash, media }, `resumeFingerprint`), so the
// rule keeps matching after a later resume on another model. A rule that never matched again before such a resume
// cannot be recovered: its stored hash covers the thinking the resumed request no longer carries.
// It is taken only from a request that holds every image and document the rule stored (no marker in place of one):
// the fingerprint's digests are then all the request's own, in one form. A media-tolerant rule whose images already
// became markers is not fingerprinted (`canFingerprint`); it keeps matching by its own hash as before.
// Fingerprints are taken in the second resume form (`rule.resume2`, `<rule>.resume2`), with the per-message digests
// for the miss diagnostic; one in the first form (`rule.resume`) is still read and matched.
export const resumeFingerprint = (messages, rule) => ({
  v: 2,
  hash: resume2PrefixHash(messages, rule.prefixLen, rule.keepHead),
  media: resumeMediaDigests(messages, rule.keepHead, rule.prefixLen),
  digests: prefixDigestsOf(messages, rule.prefixLen, rule.keepHead),
});
// Only from a request holding every image and document the rule stored, in the form it stored them.
export function canFingerprint(messages, rule) {
  if (rule.prefixCanon === PREFIX_CANON) return mediaCompatible(rule.media, mediaDigests(messages, rule.keepHead, rule.prefixLen), true);
  const list = rule.prefixCanon === RESUME_CANON || rule.prefixCanon === RESUME2_CANON ? rule.media : rule.resume?.media;
  return !list || mediaCompatible(list, resumeMediaDigests(messages, rule.keepHead, rule.prefixLen), true);
}
export const needsResumeFingerprint = (rule) => rule.prefixCanon !== RESUME2_CANON && !rule.resume2;
// The resume-form media digests of a rule (null: an older rule not yet fingerprinted): what a new rule carries on. Both
// resume forms digest media alike.
export const ruleMediaList = (rule) => (rule.prefixCanon === RESUME2_CANON || rule.prefixCanon === RESUME_CANON ? rule.media
  : rule.resume2?.media ?? rule.resume?.media ?? null);
// Whether a rule's prefix matches these messages: the oldest rules by the exact hash, media-tolerant ones by that hash and
// their media digests, current ones by the resume-tolerant hash; an older rule also by its recorded fingerprint.
// `exactMedia`: no media may have become a marker (a rule of another conversation: a marker cannot tell which of two
// forks' attachments it replaced).
// An older rule's match by its own stored hash (and media digests), not by a fingerprint.
// For a first-form resume rule: its hash on the request as it is.
export const ownPrefixMatches = (messages, rule, exactMedia = false) => (rule.prefixCanon === RESUME_CANON
  ? resumePrefixHash(messages, rule.prefixLen, rule.keepHead) === rule.prefixHash
    && mediaCompatible(rule.media, resumeMediaDigests(messages, rule.keepHead, rule.prefixLen), exactMedia)
  : rule.prefixCanon !== PREFIX_CANON
    ? prefixHash(messages, rule.prefixLen) === rule.prefixHash
    : mediaPrefixHash(messages, rule.prefixLen, rule.keepHead) === rule.prefixHash
      && mediaCompatible(rule.media, mediaDigests(messages, rule.keepHead, rule.prefixLen), exactMedia));
function ruleAttachmentCount(rule) {
  if (rule._dehydrated) return Number(rule._attachmentCount) || 0;
  return Array.isArray(rule.attachments) ? rule.attachments.length : (Number(rule._attachmentCount) || 0);
}
export function rulePrefixMatches(messages, rule, exactMedia = false) {
  if (rule.prefixCanon === RESUME2_CANON) {
    // Gemini v2 uses exact ordinary media compatibility (never Claude's removal-marker substitution); Gemini eviction
    // tolerance runs exclusively through the dedicated `mediaOmitMatches` path below.
    if (resume2Matches(messages, rule, rule.prefixHash, rule.media, exactMedia || rule.geminiCanon === 2)) {
      // Under exactMedia: true (cross-conversation or anonymous), a Gemini rule that carries evicted original media
      // (either recorded in `mediaOmit.media` or carried in `attachments` across a rollback compaction before backfill)
      // only matches when the request still holds every original media item.
      if (exactMedia && rule.geminiCanon === 2) {
        const nowEntries = mediaOmitEntries(messages, rule.keepHead, rule.prefixLen);
        if (rule.mediaOmit) return exactMediaOmitMatch(rule.mediaOmit.media, nowEntries);
        if (ruleAttachmentCount(rule) > nowEntries.length) return false;
      }
      return true;
    }
    return !exactMedia && rule.geminiCanon === 2 && !!rule.mediaOmit && mediaOmitMatches(messages, rule, rule.mediaOmit);
  }
  if (rule.resume2 && resume2Matches(messages, rule, rule.resume2.hash, rule.resume2.media, exactMedia)) return true;
  if (rule.prefixCanon === RESUME_CANON) return resumeMatches(messages, rule, rule.prefixHash, rule.media, exactMedia);
  return ownPrefixMatches(messages, rule, exactMedia) || (!!rule.resume && resumeMatches(messages, rule, rule.resume.hash, rule.resume.media, exactMedia));
}
// The identity a rule is stored under: its prefix hash, with its media digests for a media-tolerant rule (two histories
// that differ only in an image share the tolerant hash, never the digests). A recorded fingerprint never changes it.
// The form is part of a resume rule's identity, so it can never collide with an older rule's.
export const ruleId = (rule) => (rule.prefixCanon === RESUME2_CANON || rule.prefixCanon === RESUME_CANON ? sha(`${rule.prefixCanon}\n${rule.prefixHash}\n${JSON.stringify(rule.media)}`)
  : rule.prefixCanon === PREFIX_CANON ? sha(`${rule.prefixHash}\n${JSON.stringify(rule.media)}`) : rule.prefixHash);

// Keep only message digests for the newest client request. A candidate cut can be checked at any prefix length.
// 52 bits each, as plain numbers (an array of them is stored unboxed): they are kept per conversation for the life of
// the process, and a hex substring would keep its whole parent string alive.
export const messageDigest = (message) => Number.parseInt(sha(canon(message)).slice(0, 13), 16);
export function matchesPrefixDigests(messages, len, digests) {
  if (digests.length <= len) return false;
  for (let i = 0; i < len; i++) {
    if (messageDigest(messages[i]) !== digests[i]) return false;
  }
  return true;
}

const isThinking = (b) => b.type === 'thinking' || b.type === 'redacted_thinking';

// Two media-tolerant rules that both match one request can disagree only where the request has a marker (elsewhere
// each holds the request's own media or a marker); an image or document stored there by both means two different histories unless
// it is the same one. A rule's entries are in the resume form (a resume rule, or a fingerprint) or in the older form
// (a media-tolerant rule not fingerprinted), and the older form has no entry for a marker sent as a whole string
// message, so its positions are mapped through the request (`mediaSlots`). The same form compares by digest; two forms
// cannot be compared, and an image stored in each counts as a conflict.
function mediaSlots(messages, from, to) {
  const slots = [];
  let old = 0;
  for (const m of messages.slice(from, to)) {
    const counted = m.role === 'user' && Array.isArray(m.content);
    for (const d of resumeMessageMedia(m)) slots.push({ marker: d.startsWith('x:'), old: counted ? old++ : null });
  }
  return slots;
}
// Per position, a rule may hold the image in the resume form (a resume rule, a fingerprint) and in the older form (a
// media-tolerant rule, where the position has an older-form entry). The same image in any form both rules hold means no
// conflict; different images in the forms they share, or images in no shared form, mean one.
// The older form lines up with the request only for a media-tolerant rule that matches it by its own hash and digests
// (same placeholder layout, entry for entry); a rule that matched through its fingerprint may have held, as an image
// block, what the request sends as a string marker. Decided once per rule and request (`aligned`).
const imagesAt = (r, slot, p, aligned) => {
  const list = ruleMediaList(r);
  const nu = list?.[p]?.startsWith('m:') ? list[p] : null;
  const old = aligned && slot.old !== null && r.media[slot.old]?.startsWith('m:') ? r.media[slot.old] : null;
  return { nu, old, any: !!(nu || old) };
};
const mediaConflict = (aligned, a, b, slots) => a.keepHead === b.keepHead && slots.some((slot, p) => {
  if (!slot.marker) return false;
  const x = imagesAt(a, slot, p, aligned(a)), y = imagesAt(b, slot, p, aligned(b));
  if (!x.any || !y.any) return false;
  if ((x.nu && x.nu === y.nu) || (x.old && x.old === y.old)) return false;
  return true;
});
// Two Gemini rules matching one request after media eviction conflict if, within their shared prefix, any message/slot
// has differing effective original media lists (reconstructed via `effectiveMediaOmitEntries` across `made.from` ancestry
// so both chained compactions and rollback successors preserve their ancestor's original media verbatim).
function shiftedMediaOmitEntries(r) {
  const entries = r?.mediaOmit?.media;
  if (!Array.isArray(entries)) return null;
  if (!r.aligned) return entries;
  const d = r.aligned;
  return entries.map((e) => {
    const c = e.indexOf(':');
    const slot = e.slice(0, c);
    const at = slot.indexOf('@');
    const idx = Number(at >= 0 ? slot.slice(0, at) : slot) + d;
    return `${at >= 0 ? `${idx}${slot.slice(at)}` : idx}${e.slice(c)}`;
  });
}
function isAncestorByFrom(descendant, ancestor, allRules) {
  const targetId = ruleId(ancestor.alignedFrom || ancestor);
  const byId = new Map();
  for (const r of allRules || []) byId.set(ruleId(r.alignedFrom || r), r);
  const seen = new Set();
  let cur = (descendant.alignedFrom || descendant).made?.from;
  while (typeof cur === 'string' && !seen.has(cur)) {
    if (cur === targetId) return true;
    seen.add(cur);
    const next = byId.get(cur);
    cur = next ? (next.alignedFrom || next).made?.from : null;
  }
  return false;
}
// Reconstruct effective original media entries for `r` (for conflict resolution and unbackfilled-fork checking):
// uses `r.mediaOmit.media` when present, else walks verified `made.from` ancestry to the nearest fingerprinted
// ancestor (handling pre-backfill rollback successors AND corrupted intermediate rollback sidecars), else falls back
// to `messages` over `[r.keepHead, r.prefixLen)`.
function effectiveMediaOmitEntries(r, messages, allRules) {
  const direct = shiftedMediaOmitEntries(r);
  if (direct) return direct;
  const base = r.alignedFrom || r;
  const byId = new Map();
  for (const x of allRules || []) byId.set(ruleId(x.alignedFrom || x), x);
  const seen = new Set();
  let cur = base.made?.from;
  while (typeof cur === 'string' && !seen.has(cur)) {
    seen.add(cur);
    const anc = byId.get(cur) || null;
    if (!anc) break;
    const ancBase = anc.alignedFrom || anc;
    if (ancBase.mediaOmit && ancBase.keepHead === base.keepHead && ancBase.prefixLen <= base.prefixLen) {
      const d = r.aligned || 0;
      const ancEntries = ancBase.mediaOmit.media.map((e) => {
        if (!d) return e;
        const c = e.indexOf(':');
        const slot = e.slice(0, c);
        const at = slot.indexOf('@');
        const idx = Number(at >= 0 ? slot.slice(0, at) : slot) + d;
        return `${at >= 0 ? `${idx}${slot.slice(at)}` : idx}${e.slice(c)}`;
      });
      return [...ancEntries, ...mediaOmitEntries(messages, ancBase.prefixLen + d, r.prefixLen)];
    }
    cur = ancBase.made?.from;
  }
  return mediaOmitEntries(messages, r.keepHead, r.prefixLen);
}
export function mediaOmitConflict(a, b, messages, allRules, usedOmit = null) {
  if (a.keepHead !== b.keepHead || (a.geminiCanon !== 2 && b.geminiCanon !== 2)) return false;
  const aEff = effectiveMediaOmitEntries(a, messages, allRules);
  const bEff = effectiveMediaOmitEntries(b, messages, allRules);
  const aHasEvicted = (usedOmit?.has(a) ?? false) || !exactMediaOmitMatch(aEff, mediaOmitEntries(messages, a.keepHead, a.prefixLen));
  const bHasEvicted = (usedOmit?.has(b) ?? false) || !exactMediaOmitMatch(bEff, mediaOmitEntries(messages, b.keepHead, b.prefixLen));
  if (!aHasEvicted && !bHasEvicted) return false;
  const [shorter, longer] = a.prefixLen <= b.prefixLen ? [a, b] : [b, a];
  const sMap = groupMediaOmitByMsg(shorter === a ? aEff : bEff, shorter.prefixLen);
  const lMap = groupMediaOmitByMsg(longer === a ? aEff : bEff, shorter.prefixLen);
  const keys = new Set([...sMap.keys(), ...lMap.keys()]);
  for (const idx of keys) {
    const sl = sMap.get(idx) || [], ll = lMap.get(idx) || [];
    if (sl.length !== ll.length || sl.some((x, i) => x !== ll[i])) return true;
  }
  return false;
}
function ruleHasAnyMedia(r) {
  return (Array.isArray(r.media) && r.media.length > 0) || ruleAttachmentCount(r) > 0;
}
// Check for unbackfilled pre-fix (v2 or legacy) Gemini competitors in the same session that could be ambiguous forks:
// - When `best` itself is missing original media (including an unbackfilled rollback successor whose ancestry carries
//   evicted media), any unbackfilled media-bearing non-lineage competitor not ruled out by retained head or surviving
//   user media conflicts.
// - Even when `best`'s own media are intact, an unbackfilled non-lineage superset competitor (holding strictly more
//   media than `now` in `[r.keepHead, r.prefixLen)` and not ruled out by retained head or surviving user media) could
//   have evicted its extra media to look like `best`, and therefore also conflicts.
function unbackfilledForkConflict(best, messages, allRules, extraCompetitors = null, legacyMessages = null) {
  if (best.geminiCanon !== 2) return null;
  const baseBest = best.alignedFrom || best;
  const effBest = effectiveMediaOmitEntries(best, messages, allRules);
  const nowBestEntries = mediaOmitEntries(messages, best.keepHead, best.prefixLen);
  const bestMissingOriginal = !exactMediaOmitMatch(effBest, nowBestEntries)
    || (!baseBest.mediaOmit && ruleAttachmentCount(baseBest) > nowBestEntries.length);
  const bestIntact = !best.aligned && !bestMissingOriginal
    && (baseBest.mediaOmit || resume2Matches(messages, baseBest, baseBest.prefixHash, baseBest.media, true));
  const candidates = extraCompetitors?.length ? [...(allRules || []), ...extraCompetitors] : (allRules || []);
  for (const r of candidates) {
    if (r === baseBest || r === best || r.mediaOmit) continue;
    if (r.keepHead !== baseBest.keepHead || r.prefixLen >= messages.length) continue;
    if (!ruleHasAnyMedia(r)) continue;
    if (isAncestorByFrom(baseBest, r, candidates) || isAncestorByFrom(r, baseBest, candidates)) continue;
    // Eliminate competitors whose retained head demonstrably differs (the retained head is never subject to eviction).
    const rDigests = typeof r.prefixDigests === 'string' ? r.prefixDigests
      : (typeof r.resume2?.digests === 'string' ? r.resume2.digests : null);
    const headMsgs = !r.geminiCanon && legacyMessages ? legacyMessages : messages;
    if (rDigests && rDigests.length >= r.keepHead * 8 && headMsgs.length >= r.keepHead) {
      let headDiff = false;
      for (let i = 0; i < r.keepHead; i++) {
        if (rDigests.slice(i * 8, i * 8 + 8) !== lineDigest(headMsgs[i])) { headDiff = true; break; }
      }
      if (headDiff) continue;
    }
    // Eliminate demonstrably incompatible forks using surviving user real media on the request.
    const nowUserReal = resumeMediaDigests(messages, r.keepHead, r.prefixLen).filter((d) => d.startsWith('m:'));
    const rUserReal = (r.media || []).filter((d) => d.startsWith('m:'));
    if (nowUserReal.length > 0 && !isSubseqExact(rUserReal, nowUserReal)) continue;
    if (bestIntact) {
      const nowREntries = r.prefixLen === best.prefixLen && r.keepHead === best.keepHead
        ? nowBestEntries : mediaOmitEntries(messages, r.keepHead, r.prefixLen);
      const isSuperset = rUserReal.length > nowUserReal.length || ruleAttachmentCount(r) > nowREntries.length;
      if (!isSuperset) continue;
    }
    return r;
  }
  return null;
}

// Claude Code's effort setting: a system message with no content and an `output_config`, sent right after messages[0]
// only to models that take it. A refusal fallback to another model drops it, and going back brings it back (live
// 2026-12-07: messages[1] went missing and every later message moved up one). A rule's retained head is matched
// exactly, so the conversation's rule stopped matching and the next compaction started a new stack without the old
// one. `alignedView` lines a rule up with a request whose head holds more or fewer of these messages.
export const isControlMessage = (m) => m?.role === 'system' && Array.isArray(m.content) && m.content.length === 0
  && !!m.output_config && typeof m.output_config === 'object' && !Array.isArray(m.output_config) && typeof m.output_config.effort === 'string';
// The control messages of a retained head, by position (stored with a rule, so the rule can be lined up with a
// request that lacks them).
export const headControlsOf = (messages, keepHead) => messages.slice(1, keepHead).flatMap((m, i) => (isControlMessage(m) ? [{ at: i + 1, message: m }] : []));
export const validHeadControls = (list, keepHead) => Array.isArray(list) && list.every((x, i) => x && Number.isInteger(x.at) && x.at >= 1 && x.at < keepHead
  && (i === 0 || x.at > list[i - 1].at) && isControlMessage(x.message));
// For a rule stored before its head controls were recorded: the effort messages Claude Code sends, tried only where the
// rule's stored per-message digest says the message there is one of them.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const effortMessage = (effort) => ({ role: 'system', content: [], output_config: { effort } });
const lineDigest = (m) => sha(canon(m)).slice(0, 8);
// The request as the rule saw it, or null: `messages` with the rule's missing head controls put back, or with the
// controls the rule did not have taken out. `d`: how many more head messages the request has than the rule.
function alignedMessages(messages, rule) {
  const a = messages.findIndex((m) => m?.role === 'assistant');
  if (a < 1 || a === rule.keepHead) return null;
  // another first message: not this rule's conversation (checked by its stored digest before any hashing)
  const digests0 = typeof rule.prefixDigests === 'string' ? rule.prefixDigests : null;
  if (digests0 && digests0.slice(0, 8) !== lineDigest(messages[0])) return null;
  const d = a - rule.keepHead;
  const head = messages.slice(1, a);
  if (d > 0) {
    // the request has controls the rule did not: all of them come out, and exactly `d` must
    if (head.filter(isControlMessage).length !== d) return null;
    return { d, views: [[messages[0], ...head.filter((m) => !isControlMessage(m)), ...messages.slice(a)]] };
  }
  const slots = rule.keepHead - 1;
  const build = (controls) => {
    if (controls.length !== -d) return null;
    const out = [messages[0]];
    let j = 0;
    for (let p = 1; p <= slots; p++) {
      const c = controls.find((x) => x.at === p);
      out.push(c ? c.message : head[j++]);
    }
    return j === head.length ? [...out, ...messages.slice(a)] : null;
  };
  if (rule.headControls) {
    const v = build(rule.headControls);
    return v ? { d, views: [v] } : null;
  }
  // a rule from before head controls were stored: one missing effort message, where its digest says it was
  const digests = typeof rule.prefixDigests === 'string' ? rule.prefixDigests : rule.resume2?.digests;
  if (d !== -1 || typeof digests !== 'string' || digests.length < rule.keepHead * 8) return null;
  const views = [];
  for (let p = 1; p <= slots; p++) {
    for (const e of EFFORTS) {
      const m = effortMessage(e);
      if (lineDigest(m) !== digests.slice(p * 8, p * 8 + 8)) continue;
      const v = build([{ at: p, message: m }]);
      if (v) views.push(v);
    }
  }
  return views.length ? { d, views } : null;
}
// A matched rule in the request's own positions. Built once per rule and shift, so it keeps one identity across
// requests; the signature journal and its frozen flag stay the stored rule's own.
const views = new WeakMap();
function viewOf(rule, d) {
  let m = views.get(rule);
  if (!m) views.set(rule, (m = new Map()));
  if (!m.has(d)) {
    const { prefixDigests: _digests, headControls: _controls, attachments: _att, mediaOmit: _mo, ...rest } = rule;
    const v = { ...rest, keepHead: rule.keepHead + d, prefixLen: rule.prefixLen + d, aligned: d,
      ...(rule.mediaAt ? { mediaAt: rule.mediaAt.map((i) => i + d) } : {}), ...(rule.was ? { was: rule.was.map((w) => ({ ...w, at: w.at + d })) } : {}) };
    Object.defineProperty(v, '_journalBroken', { get: () => rule._journalBroken, set: (x) => { rule._journalBroken = x; }, enumerable: true });
    Object.defineProperty(v, 'attachments', { get: () => rule.attachments, enumerable: true });
    Object.defineProperty(v, 'mediaOmit', { get: () => rule.mediaOmit, enumerable: true });
    Object.defineProperty(v, '_sigFile', { get: () => rule._sigFile, enumerable: false });
    Object.defineProperty(v, '_dehydrated', { get: () => rule._dehydrated, enumerable: false });
    Object.defineProperty(v, 'alignedFrom', { value: rule });
    m.set(d, v);
  }
  return m.get(d);
}
// The environment tag thinking signatures are recorded and checked under. A rule matched with its head lined up sends
// the request's own retained head, not the rule's: its tag names that head, so thinking signed under one head is never
// taken as signed under another (the same shift can come with another effort level).
export const alignedEnv = (env, rule, messages) => (rule.aligned
  ? sha(`${env}:aligned:${rule.aligned}:${sha(messages.slice(1, rule.keepHead).map(canon).join('\n'))}`).slice(0, 16) : env);
// Whether `rule` matches the request lined up as the rule saw it (only rules in the current form: nothing is recorded
// from a lined-up request, and an older form's media comparison needs the request as the rule saw it). Returns the view
// in the request's positions, or null.
export function alignedMatch(messages, rule, exactMedia = false) {
  if (rule.prefixCanon !== RESUME2_CANON) return null;
  const al = alignedMessages(messages, rule);
  if (!al) return null;
  for (const v of al.views) if (v.length > rule.prefixLen && rulePrefixMatches(v, rule, exactMedia)) return viewOf(rule, al.d);
  return null;
}

// Longest rule whose prefix matches this request's messages. With media tolerance, a matching rule from a different
// history (`mediaConflict`) leaves the choice to iteration order: no rule is returned and `onAmbiguous(best, rival)` is
// called. A rule whose media no longer match never conflicts (it does not match), so surviving media still decide.
// `align`: a rule that misses only because the request's head holds more or fewer effort messages matches through
// its view in the request's positions (`alignedMatch`); never under the shared `default-` key.
export function matchRule(messages, rules, { exactMedia = false, onAmbiguous = null, align = false, extraCompetitors = null, legacyMessages = null } = {}) {
  let best = null;
  const hits = [];
  const usedOmit = new WeakSet();
  const first = align ? messages.findIndex((m) => m?.role === 'assistant') : -1;
  for (const r0 of rules) {
    let r = r0;
    if (messages.length <= r.prefixLen && !align) continue;
    // exact media: two matches cannot conflict, so shorter rules need no check
    // (a lined-up rule can cut later than stored, by as many messages as the request's head has more)
    if (exactMedia && best && !best.aligned && best.prefixLen >= r.prefixLen + (align ? Math.max(0, first - r.keepHead) : 0)) continue;
    if (messages.length <= r.prefixLen || !rulePrefixMatches(messages, r, exactMedia)) {
      r = align ? alignedMatch(messages, r0, exactMedia) : null;
      if (!r) continue;
    } else if (!exactMedia && r.prefixCanon === RESUME2_CANON && r.geminiCanon === 2 && r.mediaOmit
      && !resume2Matches(messages, r, r.prefixHash, r.media, false)) {
      usedOmit.add(r);
    }
    hits.push(r);
    // at the same cut a rule matched as it is wins over one lined up
    if (!best || r.prefixLen > best.prefixLen || (r.prefixLen === best.prefixLen && best.aligned && !r.aligned)) best = r;
  }
  if (best && !exactMedia) {
    if (hits.length > 1) {
      const slots = mediaSlots(messages, best.keepHead, best.prefixLen);
      const memo = new Map();
      const aligned = (r) => {
        if (!memo.has(r)) memo.set(r, r.prefixCanon === PREFIX_CANON && ownPrefixMatches(messages, r, false));
        return memo.get(r);
      };
      const rival = (slots.some((x) => x.marker) ? hits.find((r) => r !== best && mediaConflict(aligned, r, best, slots)) : null)
        || hits.find((r) => r !== best && mediaOmitConflict(r, best, messages, rules, usedOmit));
      if (rival) { onAmbiguous?.(best, rival); return null; }
    }
    const unbackfilled = unbackfilledForkConflict(best, messages, rules, extraCompetitors, legacyMessages);
    if (unbackfilled) { onAmbiguous?.(best, unbackfilled); return null; }
  }
  return best;
}

export const hasThinking = (m) => Array.isArray(m.content) && m.content.some(isThinking);
// Remove the thinking blocks `drop` selects from assistant messages; an assistant message keeps at least one block.
export const stripThinkingWhere = (messages, drop) => messages.map((m) => {
  if (m.role !== 'assistant' || !hasThinking(m) || !m.content.some((b) => isThinking(b) && drop(b))) return m;
  const content = m.content.filter((b) => !(isThinking(b) && drop(b)));
  return { ...m, content: content.length ? content : [{ type: 'text', text: '(reasoning omitted)' }] };
});
export const stripAllThinking = (messages) => stripThinkingWhere(messages, () => true);

// Identity of a thinking block: its signature (or the opaque payload of a redacted block).
export const thinkingKey = (b) => sha(String(b.signature ?? b.data ?? '')).slice(0, 32);

// Apply a matched rule. Preserved thinking binds each thinking block to the exact history it was produced
// under. After the cut, a thinking block may stay only if it was produced by a request this rule was applied to:
// `isValid(key)` answers that from the signatures the proxy recorded while streaming those responses back.
// Every other thinking block after the cut (produced before the swap, under an earlier rule, or on another
// branch) is stripped. A block's validity never changes once recorded, so the substituted prefix is byte-stable.
// Tools the agent loaded through tool search live in `tool_reference` blocks inside ToolSearch results. When those
// results are summarized away, the loaded definitions would disappear, so the rule carries the referenced tool names
// and the proxy replays them as ONE synthetic ToolSearch call + result right after the head (deterministic).
export const TOOL_REFS_USE_ID = 'toolu_proxycompacter_refs';
export function toolRefsPair(names, toolName) {
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id: TOOL_REFS_USE_ID, name: toolName, input: { query: `select:${names.join(',')}`, max_results: names.length } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: TOOL_REFS_USE_ID, content: names.map((n) => ({ type: 'tool_reference', tool_name: n })) }] },
  ];
}

// Index of files the compacted span changed: paths only, carried as one text block after the summary.
export function renderChangedFiles(paths) {
  return ['<changed-files>',
    'Files changed (edited or written) during the compacted part above, most recent first. Their contents are not included',
    'here and some may have changed again since: if you need one, read it yourself, only the parts you need.',
    ...paths, '</changed-files>'].join('\n');
}

// Files the agent used most recently in the compacted span, re-read at compaction time and replayed right where the
// span was, as ONE batch of Read calls and their results (design decision). Each stored read holds the
// Read input and the result text exactly as they are replayed, so the replayed bytes never change.
export const READS_USE_ID = 'toolu_proxycompacter_read_';
export const READS_NOTE = 'The earlier part of this conversation was compacted (the summary is at the top). '
  + 'Re-reading the files I was using most recently, as they were when the summary was made: '
  + 'some changes that appear after this point may already be in them.';
export function readsPair(reads, readName) {
  return [
    { role: 'assistant', content: [{ type: 'text', text: READS_NOTE },
      ...reads.map((r, i) => ({ type: 'tool_use', id: `${READS_USE_ID}${i + 1}`, name: readName, input: r.input }))] },
    { role: 'user', content: reads.map((r, i) => ({ type: 'tool_result', tool_use_id: `${READS_USE_ID}${i + 1}`, content: r.text })) },
  ];
}

// Skills kept by the compacted blocks (latest copy of each, design decision), replayed as real Skill calls
// and their results right after the head, so the model sees an ordinary skill load and not a summary. Each
// stored skill holds the exact text Claude Code delivered; the bytes never change, so the cache stays warm.
export const SKILLS_USE_ID = 'toolu_proxycompacter_skill_';
export const SKILLS_NOTE = 'The earlier part of this conversation was compacted (the summary is at the top). '
  + 'Loading again the skills I had loaded there, so I keep following them in full.';
export function skillsPair(skills, skillName) {
  skills = skills.filter((k) => k.name);
  if (!skills.length) return [];
  return [
    { role: 'assistant', content: [{ type: 'text', text: SKILLS_NOTE },
      ...skills.map((k, i) => ({ type: 'tool_use', id: `${SKILLS_USE_ID}${i + 1}`, name: skillName, input: { skill: k.name } }))] },
    { role: 'user', content: [
      ...skills.map((k, i) => ({ type: 'tool_result', tool_use_id: `${SKILLS_USE_ID}${i + 1}`, content: `Launching skill: ${k.name}` })),
      ...skills.map((k) => ({ type: 'text', text: k.text }))] },
  ];
}
// Without a Skill tool in the request the skills still reach the model, as text after the summary.
export function renderSkillsText(skills) {
  return ['Skills loaded in the compacted part above, each in full as it was loaded (latest copy of each); follow them',
    'as if just loaded. A copy of the same skill loaded again later in this conversation wins.',
    ...skills.map((k) => `\n${k.text}`)].join('\n');
}

// Mid-conversation tool changes (betas inline-tools-2026-09-15 / mid-conversation-tool-changes-2026-07-01): Claude Code
// announces tools inside role `system` messages as `tool_addition` blocks, either an inline definition
// ({tool: {type: 'tool_definition', definition}}) or a reference to a tool by name ({tool: {type: 'tool_reference',
// name}}), and withdraws them with `tool_removal` ({tool: {type: 'tool_reference', name}}). A later addition, removal or
// use refers to the tool state at that point, so a compacted span must hand that state on: the API refuses a removal of
// a tool it never saw (live 2026-11-21: 400 tool_reference_unresolved).
// The state of a stretch, as the blocks that recreate it, in the order of each tool's last change:
//   - a tool defined inline and active: its LAST definition block (exact bytes);
//   - a tool active by reference only (a top-level deferred tool): its last reference addition;
//   - a tool defined inline but removed: its last definition followed by its removal, so a later re-addition by
//     reference still finds the definition (accepted by the API, 2026-11-21);
//   - a tool removed that was never defined inline (a top-level tool): its removal, replayed only while the request's
//     own tool list still declares that tool (a removal of a tool the request does not know is refused: measured).
const toolName = (b) => (typeof b?.tool?.definition?.name === 'string' ? b.tool.definition.name : (typeof b?.tool?.name === 'string' ? b.tool.name : ''));
export const isToolDefinition = (b) => b?.type === 'tool_addition' && b.tool?.type === 'tool_definition' && toolName(b).length > 0;
const isRefAddition = (b) => b?.type === 'tool_addition' && b.tool?.type === 'tool_reference' && toolName(b).length > 0;
const isRemoval = (b) => b?.type === 'tool_removal' && b.tool?.type === 'tool_reference' && toolName(b).length > 0;
export const isToolChange = (b) => isToolDefinition(b) || isRefAddition(b) || isRemoval(b);
export function netToolAdds(carried, messages) {
  const defs = new Map();     // name -> last definition block
  const state = new Map();    // name -> last activating block, or null once removed; insertion order = last change
  const apply = (b) => {
    const n = toolName(b);
    if (isToolDefinition(b)) defs.set(n, b);
    if (!isToolChange(b)) return;
    state.delete(n);
    state.set(n, isRemoval(b) ? null : b);
  };
  for (const b of carried || []) apply(b);
  for (const m of messages) {
    if (m?.role !== 'system' || !Array.isArray(m.content)) continue;   // the API permits these blocks only there
    for (const b of m.content) apply(b);
  }
  const out = [];
  for (const [n, on] of state) {
    if (on) out.push(defs.get(n) ?? on);
    else out.push(...(defs.has(n) ? [defs.get(n)] : []), { type: 'tool_removal', tool: { type: 'tool_reference', name: n } });
  }
  return out;
}
// The part of a state this request can take: definitions always; a reference addition or removal only for a tool
// defined earlier in the state or declared in the request's own tool list (anything else is refused as unknown).
export function replayableToolAdds(adds, toolNames) {
  const defined = new Set(toolNames);
  return adds.filter((b) => {
    if (isToolDefinition(b)) { defined.add(toolName(b)); return true; }
    return defined.has(toolName(b));
  });
}
// Tools whose last change in the state is a removal: a synthetic ToolSearch replay must not bring them back.
export const removedTools = (adds) => new Set(adds.filter(isRemoval).map(toolName));
// The tool changes the retained head makes (its system messages stay verbatim, so they stand), in order.
const headToolBlocks = (messages, keepHead) => messages.slice(0, keepHead)
  .flatMap((m) => (m?.role === 'system' && Array.isArray(m.content) ? m.content.filter(isToolChange) : []));
export const headDefinedTools = (messages, keepHead) => new Set(headToolBlocks(messages, keepHead).filter(isToolDefinition).map(toolName));
// Everything that decides the replay after the head, for one request: the tool state it can take and whether its betas
// allow it, then the synthetic calls (ToolSearch, Read, Skill) chosen from the tools that are available AFTER that
// state (a call to a tool the replayed state withdrew would be refused, or shows the model a call it could not make).
// `betas` null = unknown (estimates): counted as if replayed.
export function replayPlan(rule, messages, tools, betas = null) {
  const declared = new Set((tools || []).map((t) => t?.name));
  const state = ruleToolAdds(rule, messages);
  const known = new Set([...declared, ...headDefinedTools(messages, rule.keepHead)]);
  const toolAdds = replayableToolAdds(state, known);
  const toolChanges = toolAdds.length > 0 && (betas === null || toolChangesAllowed(toolAdds, betas));
  const withdrawn = removedTools(state);
  // availability after the retained head's own changes and then the replayed state (when it is replayed)
  const off = removedTools(netToolAdds([...headToolBlocks(messages, rule.keepHead), ...(toolChanges ? toolAdds : [])], []));
  const usable = (n) => declared.has(n) && !off.has(n);
  const toolRefsAll = ruleToolRefs(rule, messages).filter((n) => !withdrawn.has(n));
  return { toolAdds, toolChanges, toolRefsAll, toolRefs: toolRefsAll.filter((n) => declared.has(n)),
    toolSearchName: usable('ToolSearch') ? 'ToolSearch' : null, readName: usable('Read') ? 'Read' : null, skillName: usable('Skill') ? 'Skill' : null };
}
// The state a rule carries: its own, or (rules written before it was stored) derived from the compacted prefix of the
// matched request, which is fingerprint-identical to the original.
export const ruleToolAdds = (rule, messages) => rule.toolAdds ?? netToolAdds([], messages.slice(rule.keepHead, rule.prefixLen));
// Which betas the request carries for these blocks: an inline definition needs inline-tools; references and removals
// work with either (measured 2026-11-21: mid-conversation-tool-changes alone refuses a tool_definition).
export function toolChangesAllowed(adds, betas) {
  const inline = betas.some((x) => x.startsWith('inline-tools-')), mid = betas.some((x) => x.startsWith('mid-conversation-tool-changes-'));
  return adds.some(isToolDefinition) ? inline : (inline || mid);
}
// Replayed as ONE system message right after the head (proven against the API 2026-11-21: a system message there is
// accepted after a user or a system message and before an assistant turn; the blocks are refused inside a user message).
// It is followed by the replay pairs or the kept part, both of which start with an assistant message.
export const TOOL_ADDS_NOTE = 'Tools that were added earlier in this conversation (in the part summarized above) and are still available.';
export const toolAddsMessage = (adds) => ({ role: 'system', content: [{ type: 'text', text: TOOL_ADDS_NOTE }, ...adds] });

export function applyRule(messages, rule, isValid = () => false, { toolSearchName = null, readName = null, skillName = null, toolChanges = false } = {}) {
  const kept = messages.slice(rule.prefixLen).map((m) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some(isThinking)) return m;
    const content = m.content.filter((b) => !isThinking(b) || isValid(thinkingKey(b)));
    if (content.length === m.content.length) return m;
    // an assistant message must keep at least one block
    return { ...m, content: content.length ? content : [{ type: 'text', text: '(reasoning omitted)' }] };
  });
  // The summary is folded into messages[0] (Claude Code's context message) as a trailing text block: a
  // mid-conversation system message at messages[1] must stay followed by an assistant turn.
  const m0 = messages[0];
  const m0content = typeof m0.content === 'string' ? [{ type: 'text', text: m0.content }] : m0.content;
  // User attachments (images, documents) from the summarized span follow the summary, verbatim.
  // Each carried attachment is preceded by a label matching the summary's numbered placeholder.
  const atts = (rule.attachments || []).flatMap((a, i) => [{ type: 'text', text: `attachment ${i + 1} (${a.type}, from the user's message):` }, a]);
  const changed = rule.changedFiles?.length ? [{ type: 'text', text: renderChangedFiles(rule.changedFiles) }] : [];
  // skills without a replayable name, or all of them when the request has no Skill tool, go as text after the summary
  const asText = (rule.skills || []).filter((k) => !skillName || !k.name);
  const skillText = asText.length ? [{ type: 'text', text: renderSkillsText(asText) }] : [];
  const head = [{ ...m0, content: [...m0content, { type: 'text', text: rule.summary }, ...changed, ...skillText, ...atts] }, ...messages.slice(1, rule.keepHead)];
  const refs = rule.toolRefs?.length && toolSearchName ? toolRefsPair(rule.toolRefs, toolSearchName) : [];
  // The kept part always starts with an assistant message (every cut is one), so the pair keeps the roles alternating.
  const skills = rule.skills?.length && skillName ? skillsPair(rule.skills, skillName) : [];
  const reads = rule.reads?.length && readName ? readsPair(rule.reads, readName) : [];
  // only when the request uses the mid-conversation tool changes beta: without it these blocks are refused
  const tools = rule.toolAdds?.length && toolChanges ? [toolAddsMessage(rule.toolAdds)] : [];
  const out = [...head, ...tools, ...refs, ...skills, ...reads, ...kept];
  // assertion: no thinking block without provenance under this rule survives
  if (out.slice(head.length + tools.length + refs.length + skills.length + reads.length).some((m) => Array.isArray(m.content) && m.content.some((b) => isThinking(b) && !isValid(thinkingKey(b)))))
    throw new Error('thinking without provenance survived the strip');
  return out;
}

// Names of tools loaded through tool search inside a span (tool_reference blocks in tool_result content).
export function spanToolRefs(messages) {
  const names = [];
  for (const m of messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== 'tool_result' || !Array.isArray(b.content)) continue;
      for (const x of b.content) if (x.type === 'tool_reference' && typeof x.tool_name === 'string') names.push(x.tool_name);
    }
  }
  return names;
}

// Tool references a rule stands for: stored ones, or — for rules written before they were carried — derived from
// the fingerprint-matched span the rule replaces (identical bytes every time, so the result is deterministic).
export function ruleToolRefs(rule, messages) {
  return rule.toolRefs ?? [...new Set(spanToolRefs(messages.slice(rule.keepHead, rule.prefixLen)))];
}

// Token estimate for message content, walking typed blocks (never reinterpreting tool inputs). Thinking is billed
// as its thinking tokens, not its signature bytes (measured): estimated from the signature's size beyond its fixed
// part. Base64 images count ~1600 tokens; inline video/audio use bounded media sizing; other base64 documents by decoded size.
const SIG_BASE = 600, SIG_BYTES_PER_TOKEN = 12;
const estBase64DocumentTokens = (source) => {
  const raw = typeof source.data === 'string' ? source.data : '';
  if (!raw) return 0;
  const bytes = Math.ceil(raw.length * 0.75);
  const mime = typeof source.media_type === 'string' ? source.media_type.trim().toLowerCase() : '';
  if (mime.startsWith('video/')) return Math.min(64_000, Math.max(1_600, Math.ceil(bytes / 512)));
  if (mime.startsWith('audio/')) return Math.min(32_000, Math.max(800, Math.ceil(bytes / 512)));
  return Math.ceil(bytes / 4);
};
export function estTokensOf(value) {
  if (Array.isArray(value)) return value.reduce((n, v) => n + estTokensOf(v), 0);
  if (typeof value === 'string') return Math.ceil(value.length / 3.5);
  if (!value || typeof value !== 'object') return 1;
  if (value.role && 'content' in value) return 4 + estTokensOf(value.content);
  switch (value.type) {
    case 'thinking': return Math.ceil((value.thinking || '').length / 3.5) + Math.max(0, Math.ceil(((value.signature || '').length - SIG_BASE) / SIG_BYTES_PER_TOKEN));
    case 'redacted_thinking': return Math.max(0, Math.ceil(((value.data || '').length - SIG_BASE) / SIG_BYTES_PER_TOKEN));
    case 'image': return value.source?.type === 'base64' ? 1600 : 100;
    case 'document': return value.source?.type === 'base64' ? estBase64DocumentTokens(value.source) : value.source?.type === 'gemini_file_data' ? 1600 : estTokensOf(value.source?.content ?? value.source?.data ?? '');
    case 'tool_result': return 8 + estTokensOf(value.content ?? '');
    case 'tool_use': return 8 + Math.ceil(JSON.stringify(value.input ?? {}).length / 3.5);
    case 'text': return Math.ceil((value.text || '').length / 3.5);
    default: return Math.ceil(JSON.stringify(value).length / 3.5);
  }
}
export const estTokens = (m) => estTokensOf(m.content);

const textOf = (m) => (typeof m.content === 'string' ? m.content
  : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));

// A turn starts with a human message or a channel event: a user message carrying text (not only tool_results),
// or a mid-conversation system message carrying a <channel> event. Cutting right after one keeps every tool loop
// together with the request that started it, and channel events become boundaries, never split.
const isReminder = (t) => t.trimStart().startsWith('<system-reminder>');
export const startsTurn = (m) => {
  if (m.role === 'system') return textOf(m).includes('<channel source=');
  if (m.role !== 'user') return false;
  if (typeof m.content === 'string') return !isReminder(m.content);
  const texts = m.content.filter((b) => b.type === 'text').map((b) => b.text);
  if (texts.some((t) => t.includes('<channel source='))) return true;
  // reminders appended to a tool_result message do not start a turn
  return !m.content.some((b) => b.type === 'tool_result') && texts.some((t) => !isReminder(t));
};

// Choose the next cut. `prev` is the rule currently applied (or null). The span to summarize starts where the
// previous summary ends; the target is `fraction` of the estimated tokens from there to the end.
// Design decision (2026-10-06): cut at the tool-call boundary NEAREST the target, even inside one long turn —
// a turn that is a single message followed by dozens of calls, or a run of channel events, must not drag the cut
// far past (or swallow) the target. A turn boundary (right after a human message or channel event) is preferred
// only when it lies within `turnSlack` of the total after the target. Every candidate is an assistant message, so
// a tool_use always stays with its tool_result. At least the last two messages stay verbatim.
export function chooseCut(messages, prev, fraction, { turnSlack = 0.1 } = {}) {
  const keepHead = prev ? prev.keepHead : messages.findIndex((m) => m.role === 'assistant');
  if (keepHead < 1) return null;
  const base = prev ? prev.prefixLen : keepHead;
  const sizes = messages.map(estTokens);
  const total = sizes.slice(base).reduce((a, b) => a + b, 0);
  const target = fraction * total;
  // A cut at i is unsafe if any tool_result at index >= i answers a tool_use at index < i (e.g. a parallel round
  // spread across consecutive assistant messages). Mark those cut positions with a difference array.
  const useAt = new Map();
  messages.forEach((m, idx) => { if (m.role === 'assistant' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_use') useAt.set(b.id, idx); });
  const diff = new Array(messages.length + 1).fill(0);
  messages.forEach((m, idx) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return;
    for (const b of m.content) {
      const u = b.type === 'tool_result' ? useAt.get(b.tool_use_id) : undefined;
      if (u !== undefined && u < idx) { diff[u + 1]++; diff[idx + 1]--; } // cuts in (u, idx] would orphan the result
    }
  });
  let open = 0;
  const unsafe = diff.map((d) => (open += d) > 0);
  let cum = 0, nearest = null, turn = null;
  for (let i = base; i < messages.length - 2; i++) {
    if (i > base && messages[i].role === 'assistant' && !unsafe[i]) {
      const cand = { keepHead, base, cut: i, spanTokens: cum, tailTokens: total - cum };
      if (!nearest || Math.abs(cum - target) < Math.abs(nearest.spanTokens - target)) nearest = cand;
      if (!turn && cum >= target && cum <= target + turnSlack * total && startsTurn(messages[i - 1])) turn = cand;
    }
    cum += sizes[i];
  }
  if (turn) return { ...turn, boundary: 'turn' };
  return nearest ? { ...nearest, boundary: startsTurn(messages[nearest.cut - 1]) ? 'turn' : 'between-calls' } : null;
}
