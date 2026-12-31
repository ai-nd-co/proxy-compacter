// The Responses (Codex) adapter's pure functions, on made-up requests in the shapes Codex 0.177.3 sends.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyResponsesRule, isResponsesPath, RESPONSES_PROTOCOL, responsesError, responsesOrigin, responsesSessionKey, responsesToCanonical,
  responsesUsageToStandard, splitAgentPath, unpairedCalls } from '../src/responses.mjs';
import { classify } from '../src/compactor.mjs';
import { chooseCut, estTokens, MATCH_KEY } from '../src/substitute.mjs';
import { id, said, user, developer, assistant, reasoning, exec, execOut, fn, fnOut, image, tools, agentMessage, compaction, effort, ENV, head, request } from './fixtures/codex-items.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));
const canonical = (items) => responsesToCanonical(request([...head(), ...items]));
// the canonical messages after the head's two
const mapped = (...items) => canonical(items).messages.slice(2).map(({ role, content }) => ({ role, content }));
const reminder = (t) => ({ role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${t}\n</system-reminder>` }] });
const rule = (keepHead, prefixLen, extra = {}) => ({ keepHead, prefixLen, summary: 'SUMMARY', ...extra });
const SUMMARY_ITEM = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SUMMARY' }] };
// what is sent between the head and the summary when `span` is replaced
function carried(span, extra) {
  const items = [...head(), assistant('first'), ...span, assistant('kept'), user('next')];
  const body = responsesToCanonical(request(items)), sent = applyResponsesRule(body, rule(2, body.messages.length - 2, extra)).input;
  assert.deepEqual(sent.slice(0, 5), items.slice(0, 5));
  assert.deepEqual(sent.slice(-2), items.slice(-2));
  return { items: sent.slice(5, -3), summary: sent.at(-3) };
}

test('path: Codex\'s addresses, with and without an agent\'s name; nothing else', () => {
  for (const p of ['/responses', '/v1/responses', '/backend-api/codex/responses', '/backend-api/codex/responses?x=1']) assert.equal(isResponsesPath(p), true, p);
  for (const p of ['/responses/compact', '/backend-api/codex/models?client_version=1', '/v1/messages', '/agent/a/backend-api/codex/responses', '/x/responses', undefined]) assert.equal(isResponsesPath(p), false, String(p));
  for (const u of ['/backend-api/codex/responses', '/backend-api/codex/models?client_version=1']) assert.deepEqual(splitAgentPath(`/agent/made-up.name${u}`), { agent: 'made-up.name', url: u });
  for (const u of ['/backend-api/codex/responses', '/agent//backend-api/codex/responses', '/agent/a/v1/messages', '/agent/a/b/backend-api/codex/x', undefined]) assert.equal(splitAgentPath(u), null, String(u));
});

test('origin: thread, parent and kind from Codex\'s metadata; never the shared session id or cache key', () => {
  const o = (meta, headers = {}, body = {}) => responsesOrigin({ 'thread-id': 'thread-1', 'session-id': 'shared', ...(meta ? { 'x-codex-turn-metadata': JSON.stringify(meta) } : {}), ...headers }, body);
  assert.deepEqual(o({ request_kind: 'turn' }), { thread: 'thread-1', parent: null, sub: false, kind: 'main' });
  assert.deepEqual(o({ request_kind: 'turn', parent_thread_id: 'p' }, { 'x-codex-parent-thread-id': 'p' }), { thread: 'thread-1', parent: 'p', sub: true, kind: 'main' });
  assert.deepEqual(o({ request_kind: 'turn', forked_from_thread_id: 'f' }), { thread: 'thread-1', parent: 'f', sub: false, kind: 'main' });
  assert.equal(o({ request_kind: 'compaction' }).kind, 'compaction');
  assert.equal(o({ request_kind: 'something new' }).kind, 'side');
  assert.equal(o(null).kind, 'side');
  assert.deepEqual(responsesOrigin({ 'x-codex-turn-metadata': 'not json' }, {}), { thread: null, parent: null, sub: false, kind: 'side' });
  assert.equal(responsesOrigin({ 'x-codex-turn-metadata': '{"request_kind":"turn"}', 'session-id': 's' }, { prompt_cache_key: 'k' }).kind, 'side', 'no thread id: passed on');
  assert.equal(responsesOrigin({ 'thread-id': '../x' }, {}).thread, null);
  assert.equal(responsesOrigin({ 'x-codex-turn-metadata': '{"request_kind":"turn"}' }, { client_metadata: { thread_id: 't' } }).thread, null, 'the header alone names it');
});

test('mapping: leading tools and developer items are the system; the request stays reachable but unserialized', () => {
  const raw = request([...head(), assistant('ok')]), body = responsesToCanonical(raw);
  assert.match(body.system[0].text, /^\[tools: functions\.exec, functions\.wait; \d+ characters\]$/);
  assert.deepEqual(body.system.slice(1).map((b) => b.text), ['Base text.', 'Role: made-up gardener.', '<skills_instructions>\nlist one\n</skills_instructions>']);
  assert.equal(body[RESPONSES_PROTOCOL].raw, raw);
  assert.deepEqual(body[RESPONSES_PROTOCOL].start, [3, 4, 5, 6]);
  assert.deepEqual(Object.keys(clone(body)), ['model', 'system', 'tools', 'messages']);
  assert.equal(JSON.stringify(body).includes('matchKey'), false);
  assert.equal(responsesToCanonical({ input: 'text' }), null);
  assert.equal(responsesToCanonical(null), null);
  assert.deepEqual(responsesToCanonical(request([])).messages, []);
});

test('mapping: messages, context fragments, developer text', () => {
  assert.deepEqual(mapped(user('Now the moss.')), [{ role: 'user', content: [{ type: 'text', text: 'Now the moss.' }] }]);
  assert.deepEqual(mapped(assistant('Done.')), [{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }]);
  for (const lead of ['# AGENTS.md instructions for /srv\n\n<INSTRUCTIONS>', '<environment_context>', '<skill>', '<turn_aborted>', '<user_shell_command>', '<subagent_notification>', '<codex_internal_context x="1">', '<goal_context>']) {
    assert.deepEqual(mapped(user(`${lead}\nx`)), [reminder(`${lead}\nx`)], lead);
  }
  // told apart by part, not by message
  assert.deepEqual(mapped(user(ENV, 'typed'))[0].content.map((b) => b.text), [`<system-reminder>\n${ENV}\n</system-reminder>`, 'typed']);
  assert.deepEqual(mapped(user('<skills> are plants?'))[0].content[0].text, '<skills> are plants?');
  assert.deepEqual(mapped(developer('new </system-reminder> rule')), [reminder('new < /system-reminder> rule')]);
  assert.deepEqual(mapped(said('system', 'x')), [reminder('x')]);
  assert.deepEqual(mapped({ role: 'user', content: 'plain string' }), [{ role: 'user', content: [{ type: 'text', text: 'plain string' }] }]);
  assert.deepEqual(mapped(user()), [{ role: 'user', content: [{ type: 'text', text: '' }] }]);
});

test('mapping: calls and outputs of every kind', () => {
  assert.deepEqual(mapped(fn('c1', { to: 'fern' }), fnOut('c1', 'sent')), [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'team__send_message', input: { to: 'fern' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'sent' }] }]);
  assert.deepEqual(mapped(fn('c1', {}, { arguments: '{broken' }))[0].content[0].input, { input: '{broken' });
  assert.deepEqual(mapped(exec('c2', 'code'), execOut('c2', 'Script failed\nno pot')), [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'exec', input: { input: 'code' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: [{ type: 'text', text: 'Script failed\nno pot' }], is_error: true }] }]);
  assert.equal(mapped(fnOut('c1', 'Script completed'))[0].content[0].is_error, undefined);
  assert.deepEqual(mapped({ type: 'local_shell_call', call_id: 'c3', action: { command: ['ls'] } })[0].content, [{ type: 'tool_use', id: 'c3', name: 'local_shell', input: { command: ['ls'] } }]);
  const search = mapped({ type: 'tool_search_call', call_id: 'c4', arguments: { query: 'mist' } }, { type: 'tool_search_output', call_id: 'c4', tools: [{ name: 'mist' }] });
  assert.deepEqual(search[0].content, [{ type: 'tool_use', id: 'c4', name: 'tool_search', input: { query: 'mist' } }]);
  assert.match(search[1].content[0].content, /^\[tools: mist; /);
  assert.deepEqual(mapped({ type: 'web_search_call', action: { query: 'moss' } }), [{ role: 'assistant', content: [{ type: 'text', text: '[web search: {"query":"moss"}]' }] }]);
  assert.deepEqual(mapped({ type: 'image_generation_call', result: 'QUFB', revised_prompt: 'a\nfern' }), [{ role: 'assistant', content: [{ type: 'text', text: '[image generated: a fern]' }] }]);
});

test('mapping: images in messages and in outputs', () => {
  const png = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFB' } };
  assert.deepEqual(mapped(user('look', image('QUFB')))[0].content[1], png);
  assert.deepEqual(mapped(execOut('c', 'pic', image('QUFB', { detail: 'high' })))[0].content[0].content[1], { ...png, source: { ...png.source, detail: 'high' } });
  assert.deepEqual(mapped(user({ type: 'input_image', image_url: 'https://example.com/a.png' }))[0].content[0], { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } });
  assert.deepEqual(mapped(user({ type: 'input_image', file_id: 'file-1' }))[0].content[0], { type: 'text', text: '[image: file file-1]' });
});

test('mapping: tools, agents, settings, opaque and unknown items later in the history', () => {
  assert.match(mapped(tools('mist'))[0].content[0].text, /^<system-reminder>\n\[tools: functions\.mist; \d+ characters\]/);
  assert.deepEqual(mapped(agentMessage({ type: 'input_text', text: 'moss is dry' })), [reminder('message from agent /root/fern\nmoss is dry')]);
  assert.deepEqual(mapped(agentMessage({ type: 'encrypted_content', encrypted_content: 'zzz' })), [reminder('message from agent /root/fern\n[encrypted_content]')]);
  assert.deepEqual(mapped(effort('high')), [reminder('configuration update: {"effort":"high"}')]);
  for (const type of ['compaction', 'context_compaction']) assert.deepEqual(mapped({ type, encrypted_content: 'zzz' }), [reminder('[opaque earlier summary]')]);
  const body = canonical([{ type: 'new_thing', data: 'x'.repeat(5000) }, { type: 'new_thing' }, { type: '' }, {}, null, { type: 'compaction_trigger' }]);
  assert.deepEqual(body[RESPONSES_PROTOCOL].unknown, ['new_thing', '(none)']);
  assert.equal(body.messages.length, 2 + 6);
  assert.match(body.messages[2].content[0].text, /item of type new_thing\]\n\{"type":"new_thing","data":"x+\n<\/system-reminder>$/);
  assert.ok(body.messages[2].content[0].text.length < 2100);
});

test('reasoning stands at the front of the next item\'s message', () => {
  const body = canonical([reasoning(1), reasoning(2), assistant('a'), reasoning(3), exec('c1'), execOut('c1', 'x')]);
  assert.deepEqual(body.messages.slice(2).map((m) => m.content.map((b) => b.type)), [['thinking', 'thinking', 'text'], ['thinking', 'tool_use'], ['tool_result']]);
  assert.equal(body.messages[2].content[0].thinking, '');
  assert.deepEqual(body[RESPONSES_PROTOCOL].start, [3, 4, 5, 8, 10, 11]);
});

test('reasoning of an interrupted turn: held by the last assistant message, else by the next, else alone', () => {
  const kinds = (b) => b.messages.map((m) => `${m.role[0]}:${m.content.map((x) => x.type)}`);
  const late = canonical([assistant('a'), exec('c1'), execOut('c1', 'x'), reasoning(1), user('stop'), assistant('b'), reasoning(2)]);
  assert.deepEqual(kinds(late).slice(2), ['a:text', 'a:tool_use,thinking', 'u:tool_result', 'u:text', 'a:text,thinking']);
  assert.deepEqual(late[RESPONSES_PROTOCOL].start, [3, 4, 5, 6, 7, 9, 10, 12]);
  const early = canonical([reasoning(1), user('stop'), assistant('b')]);
  assert.deepEqual(kinds(early).slice(1), ['u:text', 'u:text', 'a:thinking,text']);
  assert.deepEqual(early[RESPONSES_PROTOCOL].start, [3, 4, 6, 7, 8]);
  // with and without that reasoning the history is the same one
  assert.deepEqual(early.messages.map((m) => m[MATCH_KEY]), responsesToCanonical(request(early[RESPONSES_PROTOCOL].raw.input.filter((x) => x.type !== 'reasoning'))).messages.map((m) => m[MATCH_KEY]));
  assert.deepEqual(kinds(canonical([reasoning(1)])).at(-1), 'a:thinking');
  assert.deepEqual(responsesToCanonical(request([reasoning(1), user('x')]))[RESPONSES_PROTOCOL].start.slice(0, 1), [0]);
});

test('match key: ids, status, phase, metadata, annotations and reasoning do not count', () => {
  const items = [assistant('a'), reasoning(1), fn('c1', { a: 1 }), fnOut('c1', 'x'), exec('c2'), execOut('c2', 'y', image('QUFB', { detail: 'high' })), user('u', image('QkJC')), tools('mist'), agentMessage({ type: 'input_text', text: 't' }), effort('low'), compaction(1), { type: 'new_thing', a: 1 }];
  const other = clone(items).filter((x) => x.type !== 'reasoning').map((x) => {
    const y = { internal_chat_message_metadata_passthrough: { turn_id: 't2' }, ...x, id: 'other', status: 'incomplete', phase: 'final_answer' };
    if (Array.isArray(y.content)) y.content = y.content.map(({ annotations, logprobs, ...p }) => p);
    return y;
  });
  const keys = (its) => canonical(its).messages.map((m) => m[MATCH_KEY]);
  assert.deepEqual(keys(other), keys(items));
  assert.ok(keys(items).every((k) => /^[0-9a-f]{64}$/.test(k)));
});

test('match key: any text, argument, output, image, name or role counts', () => {
  const pairs = [
    [user('a'), user('b')], [user('a'), developer('a')], [user('a', 'b'), user('ab')], [user('a'), assistant('a')],
    [user(image('QUFB')), user(image('QkJC'))], [user({ type: 'input_image', file_id: 'f1' }), user({ type: 'input_image', file_id: 'f2' })],
    [fn('c1', { a: 1 }), fn('c1', { a: 2 })], [fn('c1', {}), fn('c2', {})], [fn('c1', {}), fn('c1', {}, { name: 'other' })], [fn('c1', {}), fn('c1', {}, { namespace: 'other' })],
    [exec('c1', 'a'), exec('c1', 'b')], [fnOut('c1', 'a'), fnOut('c1', 'b')], [execOut('c1', 'a'), execOut('c1', 'b')], [execOut('c1', image('QUFB')), execOut('c1', image('QkJC'))],
    [tools('a'), tools('b')], [effort('low'), effort('high')], [compaction(1), compaction(2)], [agentMessage({ type: 'encrypted_content', encrypted_content: 'a' }), agentMessage({ type: 'encrypted_content', encrypted_content: 'b' })],
    [{ type: 'local_shell_call', call_id: 'c', action: { command: ['a'] } }, { type: 'local_shell_call', call_id: 'c', action: { command: ['b'] } }],
    [{ type: 'tool_search_output', call_id: 'c', tools: [{ name: 'a' }] }, { type: 'tool_search_output', call_id: 'c', tools: [{ name: 'b' }] }],
    [{ type: 'web_search_call', action: { query: 'a' } }, { type: 'web_search_call', action: { query: 'b' } }], [{ type: 'image_generation_call', result: 'a' }, { type: 'image_generation_call', result: 'b' }],
    [{ type: 'new_thing', a: 1 }, { type: 'new_thing', a: 2 }], [{ type: 'new_thing' }, { type: 'newer_thing' }],
  ];
  const key = (x) => canonical([x]).messages[2][MATCH_KEY];
  for (const [a, b] of pairs) assert.notEqual(key(a), key(b), JSON.stringify([a, b]));
});

test('session key: the thread, and a new one after each of Codex\'s own compactions', () => {
  const key = (items, thread = 'thread-1') => responsesSessionKey(thread, responsesToCanonical(request(items)));
  const plain = key([...head(), assistant('a')]);
  assert.match(plain, /^responses-thread-1-[0-9a-f]{10}$/);
  assert.equal(key(head()), plain, 'the first request already has it');
  assert.equal(key([...head(), assistant('a'), user('Another language model started to solve this? No.'), compaction(1)]), plain, 'only the head counts');
  assert.equal(key([...head(), user('Another language model started to solve this problem'), assistant('a')]), plain, 'a person can write that too');
  const once = key([...head(), compaction(1), user('go on'), assistant('a')]);
  assert.equal(new Set([plain, once, key([...head(), compaction(1), compaction(2)])]).size, 3);
  assert.equal(key([...head(), compaction(1)]), once);
  assert.equal(key([...head(), assistant('a')], 'child').slice(-10), plain.slice(-10), 'a fork finds its parent\'s key');
});

test('rule: head and kept part byte for byte, the summary between them, nothing else changed', () => {
  const items = [...head(), reasoning(1), assistant('a'), reasoning(2), exec('c1'), execOut('c1', 'x'), user('typed'), reasoning(3), exec('c2'), execOut('c2', 'y'), user('next “one” – ü')];
  const raw = request(items), before = JSON.stringify(raw), body = responsesToCanonical(raw);
  const sent = applyResponsesRule(body, rule(2, 6)), wire = JSON.stringify(sent);
  const inner = (a) => JSON.stringify(a).slice(1, -1);
  assert.equal(wire, before.replace(inner(items.slice(5, 11)), () => inner([SUMMARY_ITEM])));
  assert.equal(JSON.stringify(raw), before, 'the request itself is not touched');
  assert.ok(!('id' in sent.input[5]));
  // the same rule gives the same bytes once the history has grown
  const grown = applyResponsesRule(responsesToCanonical(request([...items, assistant('more')])), rule(2, 6));
  assert.equal(JSON.stringify(grown.input.slice(0, -1)), JSON.stringify(sent.input));
  for (const bad of [rule(0, 3), rule(3, 2), rule(2, 99), rule(undefined, 3)]) assert.throws(() => applyResponsesRule(body, bad), /invalid rule/);
});

test('rule: changed files, skills, re-read files and pictures go with the summary', () => {
  const pic = mapped(user(image('QUFB', { detail: 'high' })))[0].content[0], url = { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } };
  const { summary } = carried([exec('c'), execOut('c', 'x')], { changedFiles: ['/srv/plan.md'], skills: [{ name: 's', text: 'SKILL TEXT' }], reads: [{ input: { file_path: '/srv/a.md' }, text: 'FILE TEXT' }], attachments: [pic, url] });
  assert.equal('id' in summary, false);
  const [notes, files, skills, reads, l1, p1, l2, p2] = summary.content;
  assert.equal(notes.text, 'SUMMARY');
  assert.match(files.text, /\/srv\/plan\.md/);
  assert.match(skills.text, /SKILL TEXT/);
  assert.match(reads.text, /=== File: \/srv\/a\.md ===\nFILE TEXT/);
  assert.deepEqual([l1.text, l2.text].map((t) => t.slice(0, 12)), ['attachment 1', 'attachment 2']);
  assert.deepEqual(p1, image('QUFB', { detail: 'high' }));
  assert.deepEqual(p2, { type: 'input_image', image_url: 'https://example.com/a.png' });
});

test('carried: what a summary cannot stand for goes on raw and in order; conversation does not', () => {
  const search = [{ type: 'tool_search_call', call_id: 's1', arguments: {} }, { type: 'tool_search_output', call_id: 's1', tools: [{ name: 'mist' }] }];
  const kept = [developer('rule A'), tools('mist'), ...search, agentMessage({ type: 'input_text', text: 'result' }, { type: 'encrypted_content', encrypted_content: 'z' }), compaction(1), { type: 'new_thing', a: 1 }, compaction(1), user(ENV), effort('high')];
  const gone = [user('typed', image('QUFB')), reasoning(1), exec('c'), execOut('c', 'x'), assistant('said'), agentMessage({ type: 'input_text', text: 'plain' }), { type: 'web_search_call', action: {} }, { type: 'image_generation_call', result: 'x' }];
  const span = [...kept.flatMap((k, i) => [k, gone[i]]).filter(Boolean)];
  const items = carried(span).items;
  assert.deepEqual(items, kept);
  items.forEach((x, i) => assert.equal(x, kept[i], 'the very item'));
});

test('carried: of equal items and of present conditions only the last', () => {
  const set = (a) => carried(a).items;
  const last = (...items) => assert.deepEqual(set(items), items.slice(-1));
  last(developer('same'), exec('c'), execOut('c', 'x'), developer('same'));
  last(tools('mist'), tools('mist'));
  last(effort('low'), effort('high'));
  last(user(ENV), user(ENV.replace('ferns', 'moss')));
  last(user('# AGENTS.md instructions for /a\n\n<INSTRUCTIONS>\none'), user('# AGENTS.md instructions for /a\n\n<INSTRUCTIONS>\ntwo'));
  assert.deepEqual(carried([user('# AGENTS.md instructions for /a\nmy draft')]).items, [], 'a person\'s draft is their text');
  last(developer('<model_instructions>\none'), developer('<model_instructions>\ntwo'));
  last(developer('<multi_agent_mode>one'), developer('<multi_agent_mode>two'));
  const both = (...items) => assert.deepEqual(set(items), items);
  both(developer('one'), developer('two'));
  both(developer('<multi_agent_mode>x'), developer('<multi_agent_role>x'));
  both(user('<skill>\n<name>water</name>\nx'), user('<skill>\n<name>prune</name>\nx'));
  last(user('<skill>\n<name>water</name>\nold'), user('<skill>\n<name>water</name>\nnew'));
  both(developer('<skills_instructions>\none', 'and a rule'), developer('<skills_instructions>\ntwo'));
  // a tool added, withdrawn and added again is there; each update keeps the note before it
  const note = 'This is an incremental tools update.';
  const updates = [developer(note), tools('mist'), developer('no longer available: mist'), developer(note), tools('mist')];
  assert.deepEqual(set(updates), updates.slice(2));
  both(developer(note), tools('mist'), developer(note), tools('prune'));
});

test('carried: context beside typed text goes on without the text', () => {
  const [item] = carried([user(ENV, 'typed'), user('<turn_aborted>')]).items;
  assert.deepEqual(item, { type: 'message', role: 'user', content: [{ type: 'input_text', text: ENV }] });
});

test('carried: of changed role files the newest text of each path, whole', () => {
  const news = (...files) => `<role-files># YOUR ROLE FILES HAVE CHANGED\n${files.map(([p, t]) => `===== ${p} =====\n${t}\n`).join('')}</role-files>`;
  const both = developer(news(['/r/role.md', 'FERN\n===== not a path =====\nx'], ['/r/base.md', 'BASE 1'])), later = developer(news(['/r/base.md', 'BASE 2']));
  assert.deepEqual(carried([both, exec('c'), execOut('c', 'x'), later]).items, [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: news(['/r/role.md', 'FERN\n===== not a path =====\nx']) }] }, later]);
  assert.deepEqual(carried([later, both]).items, [both]);
  const back = [developer(news(['/r/role.md', 'FERN'])), developer(news(['/r/role.md', 'MOSS'])), developer(news(['/r/role.md', 'FERN']))];
  assert.deepEqual(carried(back).items, back.slice(2));
  // a person quoting such news: their words, and the real news stays in force
  const real = developer(news(['/r/role.md', 'MOSS'])), quote = news(['/r/role.md', 'FERN']);
  assert.deepEqual(carried([real, user(quote)]).items, [real]);
  assert.equal(mapped(user(quote))[0].content[0].text, quote);
});

test('pairs: every call one output and every output one call, over parallel calls', () => {
  const ok = [exec('a'), fn('b', {}), fnOut('b', 'x'), execOut('a', 'y'), { type: 'web_search_call', action: {} }, { type: 'tool_search_call', call_id: null }, { type: 'tool_search_output', call_id: null }];
  assert.deepEqual(unpairedCalls(ok), []);
  assert.deepEqual(unpairedCalls(ok.slice(0, 3)), ['a']);
  assert.deepEqual(unpairedCalls(ok.slice(1)), ['a']);
  assert.deepEqual(unpairedCalls([...ok, fnOut('b', 'again')]), ['b']);
  const body = canonical([assistant('x'), exec('a'), fn('b', {}), execOut('a', 'y'), fnOut('b', 'x'), assistant('z'), user('n')]);
  for (const cut of [4, 5, 6]) assert.throws(() => applyResponsesRule(body, rule(2, cut)), /without their output/, `cut ${cut}`);
  for (const cut of [3, 7]) assert.deepEqual(unpairedCalls(applyResponsesRule(body, rule(2, cut)).input), []);
});

// a long history with every awkward shape: parallel calls, interrupted turns, context, tools, pictures
function longHistory(rounds) {
  const out = head();
  for (let n = 0; n < rounds; n++) {
    out.push(reasoning(n), ...(n % 3 ? [] : [assistant(`step ${n}`), reasoning(n)]), exec(`x${n}`, 'c'.repeat(n * 37 % 400)));
    if (n % 5 === 0) out.push(fn(`y${n}`, { n }), execOut(`x${n}`, 'o'.repeat(n * 91 % 900)), fnOut(`y${n}`, 'ok'));
    else out.push(execOut(`x${n}`, 'o'.repeat(n * 91 % 900)));
    if (n % 11 === 0) out.push(reasoning(n), user('<turn_aborted>'), user(`typed ${n}`));
    if (n % 13 === 0) out.push(developer('This is an incremental tools update.'), tools(`t${n}`));
    if (n % 17 === 0) out.push(user('see', image('QUFB')));
  }
  return [...out, assistant('end'), user('next')];
}

test('cut: the chosen one never parts reasoning from its item nor a call from its output, wherever it falls', () => {
  const items = longHistory(70), body = responsesToCanonical(request(items)), { start } = body[RESPONSES_PROTOCOL], cuts = new Set();
  let prev = null;
  for (let f = 0.004; f < 1; f += 0.004) {
    for (const p of [null, prev]) {
      const c = chooseCut(body.messages, p, f, { turnSlack: 0 });
      if (!c) continue;
      cuts.add(c.cut);
      const at = start[c.cut], sent = applyResponsesRule(body, rule(c.keepHead, c.cut)).input;
      assert.notEqual(items[at - 1].type, 'reasoning', `reasoning left behind at ${at}`);
      assert.deepEqual(sent.slice(-(items.length - at)), items.slice(at));
      assert.deepEqual(unpairedCalls(sent), []);
      if (f > 0.3 && !prev) prev = rule(c.keepHead, c.cut);
    }
  }
  assert.ok(cuts.size > 50, `${cuts.size} cuts`);
});

test('a history that starts with Codex\'s own opaque summary: it stays, in place, through every rule', () => {
  const items = [...head(), compaction(1), compaction(2), user('go on'), ...longHistory(20).slice(5)];
  const body = responsesToCanonical(request(items)), c = chooseCut(body.messages, null, 0.5);
  const sent = applyResponsesRule(body, rule(c.keepHead, c.cut)).input;
  assert.deepEqual(sent.slice(0, 8), items.slice(0, 8));
});

test('codex exec: one prompt and 200 tool rounds are cut inside the turn, the prompt whole', () => {
  const items = [...head()];
  for (let n = 0; n < 200; n++) items.push(reasoning(n), exec(`c${n}`), execOut(`c${n}`, `output ${n}`));
  const body = responsesToCanonical(request(items)), c = chooseCut(body.messages, null, 0.7);
  assert.equal(c.boundary, 'between-calls');
  const sent = applyResponsesRule(body, rule(c.keepHead, c.cut)).input;
  assert.deepEqual(sent.slice(0, 6), [...items.slice(0, 5), SUMMARY_ITEM]);
  assert.ok(sent.length < items.length / 2);
  // applied, then compacted again on the client's full history
  const next = chooseCut(body.messages, rule(c.keepHead, c.cut), 0.7);
  assert.ok(next.cut > c.cut);
  assert.deepEqual(unpairedCalls(applyResponsesRule(body, rule(next.keepHead, next.cut)).input), []);
});

test('usage: cached and reasoning tokens are parts of the reported totals', () => {
  const usage = { input_tokens: 13630, input_tokens_details: { cached_tokens: 11776, cache_write_tokens: 1000 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 13690 };
  const std = { input_tokens: 854, cache_read_input_tokens: 11776, cache_creation_input_tokens: 1000, output_tokens: 60 };
  assert.deepEqual(responsesUsageToStandard({ type: 'response.completed', response: { usage } }), std);
  assert.deepEqual(responsesUsageToStandard({ usage }), std);
  assert.deepEqual(responsesUsageToStandard({ usage: { input_tokens: 5 } }), { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 });
  for (const e of [null, {}, { type: 'response.created', response: { usage: null } }, { usage: { input_tokens: 0 } }]) assert.equal(responsesUsageToStandard(e), null);
});

test('errors: HTTP bodies and stream events; too long told apart', () => {
  const long = { message: 'Your input exceeds the context window of this model.', type: 'invalid_request_error', code: 'context_length_exceeded' };
  assert.deepEqual(responsesError(JSON.stringify({ error: long })), { type: 'context_length_exceeded', tooLong: true, unpaired: false });
  assert.deepEqual(responsesError(JSON.stringify({ error: { ...long, code: null } })), { type: 'invalid_request_error', tooLong: true, unpaired: false });
  assert.deepEqual(responsesError({ type: 'response.failed', response: { error: long } }), { type: 'context_length_exceeded', tooLong: true, unpaired: false });
  assert.deepEqual(responsesError({ type: 'error', code: 'context_length_exceeded', message: 'x' }), { type: 'context_length_exceeded', tooLong: true, unpaired: false });
  const pair = { type: 'error', error: { message: 'No tool output found for function call c1.', type: 'invalid_request_error', param: 'input', code: 'validation_error' } };
  assert.deepEqual(responsesError(pair), { type: 'validation_error', tooLong: false, unpaired: true });
  assert.deepEqual(responsesError('{"detail":"made-up"}'), { type: 'unknown', tooLong: false, unpaired: false });
  assert.deepEqual(responsesError('<html>'), { type: 'unknown', tooLong: false, unpaired: false });
  assert.deepEqual(responsesError({ type: 'error' }), { type: 'unknown', tooLong: false, unpaired: false });
  for (const e of [{ type: 'response.created', response: {} }, { type: 'response.completed', response: { error: null } }, null]) assert.equal(responsesError(e), null);
});

test('what a person typed is theirs, also when it starts like a wrapper of a harness', () => {
  for (const tag of ['system-reminder', 'local-command-stdout', 'bash-stdout', 'function_results', 'stop-hook', 'compacted-history']) {
    const typed = `<${tag}>\n${'why is this here? '.repeat(300)}\n</${tag}>`;
    const items = classify(canonical([user(typed), user(`  ${typed} and more`)]).messages, 2, 4);
    assert.deepEqual(items.map((x) => x.kind), ['user', 'user'], tag);
    assert.ok(items[0].text.includes(typed) && items[1].text.includes(`${typed} and more`), 'word for word');
  }
  assert.equal(classify(canonical([user(ENV)]).messages, 2, 3)[0].kind, 'other', 'Codex\'s own context is not');
});

test('news of role files is material for no summary: a line names them, their size still counts', () => {
  const news = `# YOUR ROLE FILES HAVE CHANGED\n===== /r/role.md =====\n${'End with FERN. '.repeat(9000)}\n===== prompts/base.md =====\nMOSS`;
  const { messages } = canonical([developer(`<role-files>${news}</role-files>`)]), seen = classify(messages, 2, 3).map((x) => x.text).join();
  assert.ok(!/FERN|MOSS/.test(seen));
  assert.ok(seen.includes('/r/role.md') && seen.includes('prompts/base.md'));
  assert.ok(estTokens(messages[2]) > news.length / 4);
});

test('carried: role news with any path, and with none that is recognised', () => {
  const news = (path, text) => developer(`# YOUR ROLE FILES HAVE CHANGED\n===== ${path} =====\n${text}`), odd = developer('# YOUR ROLE FILES HAVE CHANGED\nsee the board'), now = news('prompts/a.md', 'NEW');
  assert.deepEqual(carried([news('prompts/a.md', 'OLD'), odd, now]).items, [odd, now]);
});

test('match key: how sharp a picture is to be read counts', () => {
  const key = (detail) => canonical([user('x', image('QUFB', { detail }))]).messages[2][MATCH_KEY];
  assert.notEqual(key('low'), key('high'));
  assert.equal(key(undefined), canonical([user('x', image('QUFB'))]).messages[2][MATCH_KEY]);
});
