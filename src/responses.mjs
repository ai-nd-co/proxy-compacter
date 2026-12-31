// OpenAI Responses (Codex) protocol adapter: pure functions, plugged in where gemini.mjs is.
//
// A request's `input` items become the proxy's canonical messages, so cut choice, summary, archive and rules work on
// Codex conversations as on the others. A rule is applied to the raw items: everything not replaced is sent as it came.
// - Tools and developer items before the first other item are the canonical `system`, never part of a span: they always
//   come from the request in hand.
// - A reasoning item is folded into the message of the item after it, so no cut parts the two.
// - `body[RESPONSES_PROTOCOL]` = { raw, start, unknown, own }: the request; the raw index each canonical message starts at
//   (one entry more, the end); item types without a mapping here, for the log; what Codex's own compactions left.
// - `message[MATCH_KEY]`: what prefix matching compares, made of named raw fields and not of the readable text, so a
//   later change of the mapping never costs a stored rule.
import { execCalls } from './codex-exec.mjs';
import { MATCH_KEY, STANDS_FOR, renderChangedFiles, renderSkillsText, sha } from './substitute.mjs';
import { renderReadsAsText } from './gemini.mjs';

export const RESPONSES_PROTOCOL = Symbol('proxy-compacter.responses');

export const isResponsesPath = (url) => /^\/(?:backend-api\/codex\/|v1\/)?responses(?:\?|$)/.test(String(url || ''));
// `/agent/<name>/backend-api/codex/…`: Codex's built-in provider cannot carry a header of ours, so its base URL names the
// agent. { agent, url } with the upstream's own path, for every path below it; null for any other.
export function splitAgentPath(url) {
  const m = /^\/agent\/([A-Za-z0-9._-]{1,80})(\/backend-api\/codex\/.*)$/.exec(String(url || ''));
  return m && { agent: m[1], url: m[2] };
}

// Whose request this is, from Codex's own metadata. kind: 'main' (a turn; a sub-agent's too, in its own thread),
// 'compaction' (Codex's own one) or 'side' (anything else, and a request that names no thread: passed on untouched).
// parent: the thread this one's history was copied from or, for a sub-agent, the one that started it (`sub`). `session_id` and
// `prompt_cache_key` are shared by a whole tree of agents and identify none of them.
const threadId = (v) => (typeof v === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(v) ? v : null);
export function responsesOrigin(headers, parsed) {
  const cm = parsed?.client_metadata ?? {};
  let meta = {};
  try { meta = JSON.parse(headers?.['x-codex-turn-metadata'] ?? cm['x-codex-turn-metadata']) ?? {}; } catch { /* no metadata: a side request */ }
  const thread = threadId(headers?.['thread-id']);
  const starter = threadId(headers?.['x-codex-parent-thread-id'] ?? cm['x-codex-parent-thread-id'] ?? meta.parent_thread_id);
  const kind = !thread ? 'side' : meta.request_kind === 'turn' ? 'main' : meta.request_kind === 'compaction' ? 'compaction' : 'side';
  return { thread, parent: threadId(meta.forked_from_thread_id) ?? starter, sub: starter !== null, kind };
}

// What stands in a user message without being a person's words, by its lead.
const CONTEXT_RE = /^\s*(# AGENTS\.md instructions(?= for [^\n]*\n\s*<INSTRUCTIONS>)|<(?:environment_context|skill|turn_aborted|user_shell_command|subagent_notification|codex_internal_context|goal_context)\b)/;
// Developer blocks that state a present condition: a newer one replaces an older one.
const STATE_RE = /^\s*(<(?:skills_instructions|model_instructions|multi_agent_\w+)>)/;
// The hub bridge's news of changed role files: each file whole, under a line with its path.
const ROLE_NEWS_RE = /^\s*(?:<role-files>\s*)?# YOUR ROLE FILES HAVE CHANGED/;
const ROLE_FILE_RE = /^(?====== (?:(?:[~/]|[A-Za-z]:).*|[^\s/.]*[/.]\S*) =====$)/m;
const rolePaths = (t) => t.split(ROLE_FILE_RE).slice(1).map((file) => file.slice(6, file.indexOf(' =====')));
const UNKNOWN_MAX = 2000;

const typeOf = (x) => x?.type || (x?.role ? 'message' : '');
const partsOf = (content) => (typeof content === 'string' ? [{ type: 'input_text', text: content }] : Array.isArray(content) ? content : []);
const isRoleNews = (p) => typeof p?.text === 'string' && ROLE_NEWS_RE.test(p.text);
// (role news is a developer message; the same text in a user message is a person's quotation)
const isContext = (p) => typeof p?.text === 'string' && CONTEXT_RE.test(p.text);
const isCall = (type) => /^(?:function|custom_tool|local_shell|tool_search)_call$/.test(type);
const isOutput = (type) => /_output$/.test(type);
const isOwnCompaction = (type) => type === 'compaction' || type === 'context_compaction';
const isEncrypted = (x) => partsOf(x.content).some((p) => p?.type === 'encrypted_content');

const text = (t) => ({ type: 'text', text: t });
const reminder = (t) => text(`<system-reminder>\n${t.replace(/<(\/?)\s*system-reminder\b/gi, '< $1system-reminder')}\n</system-reminder>`);
const partText = (p) => (typeof p?.text === 'string' ? p.text : typeof p?.refusal === 'string' ? p.refusal : `[${p?.type || 'unknown part'}]`);

// Context as material for the summary. News of role files is sent on word for word (carriedItems), so only its paths
// stand here, and the text where it counts for the size alone.
const contextBlocks = (p) => (isRoleNews(p)
  ? [reminder(`role files changed, the newest text of each is in force and is sent on whole: ${rolePaths(p.text).join(', ') || '(no path named)'}`), { type: 'thinking', thinking: p.text }]
  : [reminder(partText(p))]);
// A person's text that starts like a harness's wrapper (pasted, say) would be taken for the harness's.
const WRAPPER_RE = /^\s*<(?:system-reminder|local-command-\w+|bash-stdout|function_results|compacted-history|[a-z][\w-]*-hook)[\s>]/;

function partBlock(p) {
  if (p?.type !== 'input_image') return text(partText(p));
  if (typeof p.image_url !== 'string') return text(`[image: file ${p.file_id ?? 'unknown'}]`);
  const data = /^data:([^;,]+);base64,/.exec(p.image_url);
  const detail = p.detail ? { detail: p.detail } : {};
  return { type: 'image', source: data ? { type: 'base64', media_type: data[1], data: p.image_url.slice(data[0].length), ...detail } : { type: 'url', url: p.image_url, ...detail } };
}

function callInput(x) {
  const v = x.arguments ?? x.input ?? x.action;
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof x.arguments === 'string') { try { const o = JSON.parse(v); if (o && typeof o === 'object' && !Array.isArray(o)) return o; } catch { /* kept as text */ } }
  return { input: v ?? '' };
}

const toolNames = (tools, space = '') => (Array.isArray(tools) ? tools : []).flatMap((t) => (Array.isArray(t?.tools) ? toolNames(t.tools, `${space}${t.name}.`) : [`${space}${t?.name ?? t?.type}`]));
const toolsText = (x) => `[tools: ${toolNames(x.tools).join(', ')}; ${JSON.stringify(x.tools ?? []).length} characters]`;

// One raw item (never a reasoning one) as { role, content }.
function toMessage(x, index, unknown, cwd) {
  const type = typeOf(x), parts = partsOf(x?.content);
  const user = (...content) => ({ role: 'user', content }), assistant = (...content) => ({ role: 'assistant', content });
  const some = (blocks) => (blocks.length ? blocks : [text('')]);
  if (type === 'message') {
    if (x.role === 'assistant') return assistant(...some(parts.map((p) => text(partText(p)))));
    if (x.role === 'user') return user(...some(parts.flatMap((p) => (isContext(p) ? contextBlocks(p) : WRAPPER_RE.test(p?.text ?? '') ? text(`[pasted] ${p.text}`) : partBlock(p)))));
    return user(...some(parts.flatMap(contextBlocks)));
  }
  if (isCall(type)) {
    const name = [x.namespace, x.name ?? type.slice(0, -'_call'.length)].filter(Boolean).join('__').replace(/[^A-Za-z0-9_-]/g, '_');
    const calls = name === 'exec' && typeof x.input === 'string' ? execCalls(x.input, cwd) : [];
    return assistant({ type: 'tool_use', id: x.call_id ?? x.id ?? `item_${index}`, name, input: callInput(x), ...(calls.length ? { [STANDS_FOR]: calls } : {}) });
  }
  if (isOutput(type)) {
    const out = type === 'tool_search_output' ? toolsText(x) : x.output;
    const content = Array.isArray(out) ? out.map(partBlock) : typeof out === 'string' ? out : JSON.stringify(out ?? '');
    const failed = (typeof content === 'string' ? content : content[0]?.text ?? '').startsWith('Script failed');
    return user({ type: 'tool_result', tool_use_id: x.call_id ?? x.id ?? `item_${index}`, content, ...(failed ? { is_error: true } : {}) });
  }
  if (type === 'web_search_call') return assistant(text(`[web search: ${JSON.stringify(x.action ?? {})}]`));
  if (type === 'image_generation_call') return assistant(text(`[image generated: ${String(x.revised_prompt ?? '').replace(/\s+/g, ' ')}]`));
  if (type === 'additional_tools') return user(reminder(toolsText(x)));
  if (type === 'agent_message') return user(reminder(`message from agent ${x.author ?? 'unknown'}\n${parts.map(partText).join('\n')}`));
  if (type === 'configuration_update') return user(reminder(`configuration update: ${JSON.stringify(x.reasoning ?? {})}`));
  if (isOwnCompaction(type)) return user(reminder('[opaque earlier summary]'));
  if (type !== 'compaction_trigger') unknown.add(type || '(none)');   // the trigger ends the request of Codex's own compaction
  return user(reminder(`[item of type ${type || '(none)'}]\n${(JSON.stringify(x) ?? '').slice(0, UNKNOWN_MAX)}`));
}

// Fields that carry what was said or done. Ids of items, status, phase, metadata and reasoning are left out: they differ
// between two sendings of one history. An unknown type counts whole, without those.
const KEY_FIELDS = ['role', 'name', 'namespace', 'call_id', 'arguments', 'input', 'action', 'tools', 'author', 'recipient', 'reasoning', 'result', 'revised_prompt'];
const partKey = ({ type, text: t, refusal, image_url, file_id, ...rest }) => (t !== undefined || refusal !== undefined || type === 'input_image' ? [type, t, refusal, image_url, file_id, rest.detail] : [type, rest]);
const partKeys = (v) => (Array.isArray(v) ? v.map((p) => (p && typeof p === 'object' ? partKey(p) : p)) : v);
function matchKey(x) {
  const type = typeOf(x);
  let fields;
  if (['message', 'agent_message', 'additional_tools', 'configuration_update', 'web_search_call', 'image_generation_call'].includes(type) || isCall(type) || isOutput(type)) {
    fields = [KEY_FIELDS.map((k) => x[k]), partKeys(typeof x.content === 'string' ? partsOf(x.content) : x.content), partKeys(x.output)];
  } else if (isOwnCompaction(type)) fields = x.encrypted_content;
  else if (x && typeof x === 'object') { const { id, status, phase, internal_chat_message_metadata_passthrough, ...rest } = x; fields = rest; } else fields = x;
  return sha(JSON.stringify([type, fields]));
}

export function responsesToCanonical(parsed) {
  if (!Array.isArray(parsed?.input)) return null;
  const items = parsed.input, system = [], messages = [], start = [], unknown = new Set();
  let i = 0;
  for (; i < items.length; i++) {
    const x = items[i], type = typeOf(x);
    if (type === 'additional_tools') system.push(text(toolsText(x)));
    else if (type === 'message' && (x.role === 'developer' || x.role === 'system')) system.push(...partsOf(x.content).map((p) => text(partText(p))));
    else break;
  }
  // `waiting`: reasoning whose own item has not come yet; `from`: where it starts
  let waiting = [], from = -1, last = null, cwd = null;
  for (; i < items.length; i++) {
    const x = items[i];
    if (typeOf(x) === 'reasoning') {
      if (from < 0) from = i;
      waiting.push({ type: 'thinking', thinking: '', signature: x.encrypted_content ?? '' });   // for its size only
      continue;
    }
    if (x?.role === 'user') for (const p of partsOf(x.content)) if (/^\s*<environment_context>/.test(p?.text ?? '')) cwd = /<cwd>(\/[^<]*)<\/cwd>/.exec(p.text)?.[1] ?? cwd;
    const m = { ...toMessage(x, i, unknown, cwd), [MATCH_KEY]: matchKey(x) };
    if (m.role === 'assistant') {
      m.content.unshift(...waiting);
      waiting = [];
      last = m;
    } else if (waiting.length && last) {
      // an interrupted turn: its item never came. The last assistant message holds it, and with none yet the next one
      // will (`waiting` stays); its raw place is the end of the message before this one.
      last.content.push(...waiting);
      waiting = [];
    }
    // the first canonical message begins where `system` ends, so no raw item is outside the map
    start.push(from >= 0 && (m.role === 'assistant' || !messages.length) ? from : i);
    from = -1;
    messages.push(m);
  }
  if (waiting.length) {
    if (last) last.content.push(...waiting);
    else { messages.push({ role: 'assistant', content: waiting, [MATCH_KEY]: sha('reasoning') }); start.push(from >= 0 ? from : items.length); }
  }
  start.push(items.length);
  const body = { model: parsed.model || '', system, tools: [], messages };
  // Codex's own compaction leaves its summary in the head, before the first assistant item
  const first = messages.findIndex((m) => m.role === 'assistant');
  const own = items.slice(0, first < 0 ? undefined : start[first]).filter((x) => isOwnCompaction(typeOf(x))).map((x) => x.encrypted_content ?? '');
  Object.defineProperty(body, RESPONSES_PROTOCOL, { value: { raw: parsed, start, unknown: [...unknown], own } });
  return body;
}

// `responses-<thread>-<digest>`: each compaction of Codex's own gives the thread a new key. The parent's id with the same
// body gives the key the parent's rules are under.
export function responsesSessionKey(thread, body) {
  return `responses-${thread}-${sha(JSON.stringify(body[RESPONSES_PROTOCOL].own)).slice(0, 10)}`;
}

// What a part of a user or developer message stands for: a later part standing for the same makes it superfluous.
function partKinds(p) {
  if (isRoleNews(p)) { const files = rolePaths(p.text).map((f) => `role file ${f}`); return files.length ? files : [p.text]; }
  const kind = CONTEXT_RE.exec(p?.text ?? '')?.[1] ?? STATE_RE.exec(p?.text ?? '')?.[1];
  // a skill is one kind per name: two loaded skills are both in force
  if (kind === '<skill') return [`skill ${/<name>([^<]*)/.exec(p.text)?.[1] ?? p.text}`];
  return [kind ?? JSON.stringify(p)];
}
// News of several role files without the files `dropped` says a later item brings again.
function withoutFiles(p, dropped) {
  const end = /<\/role-files>\s*$/.exec(p.text)?.[0] ?? '';
  const [lead, ...files] = p.text.slice(0, p.text.length - end.length).split(ROLE_FILE_RE);
  const kinds = partKinds(p);
  return { ...p, text: `${lead}${files.filter((_, i) => !dropped(kinds[i])).join('')}${end}` };
}

// The items of a replaced span that are sent on raw, in order: what the summary cannot stand for. Of equal ones, and of
// those that state a present condition, the last is kept: it is the one in force. Computed from the request each time.
// An item sent on in part (context beside typed text, one role file of two) gets no id: an id stands for the whole item.
function carriedItems(items) {
  const seen = new Set(), out = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i], type = typeOf(x);
    const search = type.startsWith('tool_search_');   // makes a tool known, as `additional_tools` does: call and output
    if (type === 'reasoning' || (isCall(type) && !search) || (isOutput(type) && !search) || type === 'web_search_call' || type === 'image_generation_call') continue;
    let item = x, kinds, note = false;
    if (type === 'message') {
      if (x.role === 'assistant') continue;
      const all = partsOf(x.content), parts = x.role === 'user' ? all.filter(isContext) : all;
      if (!parts.length) continue;
      kinds = parts.flatMap(partKinds);
      const dropped = (k) => seen.has(k), split = parts.some((p) => isRoleNews(p) && partKinds(p).some(dropped));
      if (split || parts.length < all.length) item = { type: 'message', role: x.role, content: split ? parts.map((p) => (isRoleNews(p) ? withoutFiles(p, dropped) : p)) : parts };
      // the note Codex puts before a tools update is the same each time and stays with its update
      note = typeOf(items[i + 1]) === 'additional_tools' && out.at(-1) === items[i + 1];
    } else if (type === 'agent_message' && !isEncrypted(x)) continue;
    else kinds = [type === 'configuration_update' ? type : isOwnCompaction(type) || search ? `${type} ${i}` : matchKey(x)];
    if (!note && kinds.every((k) => seen.has(k))) continue;
    kinds.forEach((k) => seen.add(k));
    out.push(item);
  }
  return out.reverse();
}

// call_ids that have not exactly one call and one output: the provider refuses such a request (an `error` event in a
// 200 stream). Items without a call_id are run by the provider itself and have no pair.
export function unpairedCalls(items) {
  const calls = new Map(), outputs = new Map();
  for (const x of items) {
    const count = isCall(typeOf(x)) ? calls : isOutput(typeOf(x)) ? outputs : null;
    if (count && x.call_id != null) count.set(x.call_id, (count.get(x.call_id) ?? 0) + 1);
  }
  return [...new Set([...calls.keys(), ...outputs.keys()])].filter((id) => calls.get(id) !== 1 || outputs.get(id) !== 1);
}

const attachmentPart = ({ source }) => ({ type: 'input_image', image_url: source.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : source.url, ...(source.detail ? { detail: source.detail } : {}) });

// The raw request with a rule applied; `body` is its canonical form. Throws when the result could not be sent.
export function applyResponsesRule(body, rule) {
  const { raw, start } = body[RESPONSES_PROTOCOL], { keepHead, prefixLen } = rule;
  if (!Number.isInteger(keepHead) || !Number.isInteger(prefixLen) || keepHead < 1 || prefixLen < keepHead || prefixLen > body.messages.length) {
    throw new Error(`invalid rule ${keepHead}..${prefixLen} for ${body.messages.length} messages`);
  }
  const say = (t) => ({ type: 'input_text', text: t });
  const content = [say(rule.summary)];
  if (rule.changedFiles?.length) content.push(say(renderChangedFiles(rule.changedFiles)));
  if (rule.skills?.length) content.push(say(renderSkillsText(rule.skills)));
  if (rule.reads?.length) content.push(say(renderReadsAsText(rule.reads)));
  (rule.attachments || []).forEach((a, i) => content.push(say(`attachment ${i + 1} (${a.type}, from the user's message):`), attachmentPart(a)));
  // without an id: the provider takes a made-up one, and then finds nothing in its cache
  const input = [...raw.input.slice(0, start[keepHead]), ...carriedItems(raw.input.slice(start[keepHead], start[prefixLen])),
    { type: 'message', role: 'user', content }, ...raw.input.slice(start[prefixLen])];
  const bad = unpairedCalls(input);
  if (bad.length) throw new Error(`${bad.length} call(s) without their output, or the reverse`);
  return { ...raw, input };
}

// The usage a stream event (or a plain answer) reports, in the proxy's standard shape; null when it has none.
// `input_tokens` holds the cached and the newly cached tokens, `output_tokens` the reasoning.
export function responsesUsageToStandard(event) {
  const u = event?.response?.usage ?? event?.usage;
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  if (!n(u?.input_tokens)) return null;
  const read = n(u.input_tokens_details?.cached_tokens), created = n(u.input_tokens_details?.cache_write_tokens);
  return { input_tokens: Math.max(0, u.input_tokens - read - created), cache_read_input_tokens: read, cache_creation_input_tokens: created, output_tokens: n(u.output_tokens) };
}

// An error answer (its body as text) or a stream event (parsed) as { type, tooLong, unpaired }; null for an event that is
// none. unpaired: a call without its output, or the reverse (unpairedCalls).
export function responsesError(answer) {
  let o = answer;
  if (typeof answer === 'string') { try { o = JSON.parse(answer); } catch { o = { message: answer }; } } else if (o?.type !== 'error' && o?.type !== 'response.failed') return null;
  const e = o?.response?.error ?? o?.error ?? o ?? {};
  const type = [e.code, e.type].find((t) => typeof t === 'string' && t !== 'error' && /^[A-Za-z0-9_]{1,64}$/.test(t)) ?? 'unknown';
  const message = String(e.message ?? '');
  return { type, tooLong: type === 'context_length_exceeded' || /exceeds the context window|maximum context length/i.test(message), unpaired: /^No tool (?:call|output) found for /.test(message) };
}
