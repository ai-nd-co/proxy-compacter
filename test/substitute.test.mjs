import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRule, canon, chooseCut, envKey, estTokensOf, matchRule, prefixHash, spanToolRefs, startsTurn, thinkingKey, TOOL_REFS_USE_ID } from '../src/substitute.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const sys = (t) => ({ role: 'system', content: t });
const a = (t, think = true) => ({ role: 'assistant', content: [...(think ? [{ type: 'thinking', thinking: '', signature: 'sig' + t }] : []), { type: 'text', text: t }] });
const conv = (n) => { const M = [u('ctx'), sys('claude.md')]; for (let i = 0; i < n; i++) M.push(a('a' + i), u('q' + i + ' '.repeat(200))); return M; };

test('chooseCut lands on an assistant turn past the fraction and keeps the head', () => {
  const M = conv(10);
  const c = chooseCut(M, null, 0.5);
  assert.equal(c.keepHead, 2);
  assert.equal(M[c.cut].role, 'assistant');
  assert.ok(c.cut > 2 && c.cut < M.length - 2);
});

test('apply: head verbatim, summary in messages[0], thinking kept only with provenance under the rule', () => {
  const M = conv(6);
  const rule = { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(M, 8), summary: 'S' };
  assert.equal(matchRule(M, [rule]), rule);
  const valid = new Set();
  const out = applyRule(M, rule, (k) => valid.has(k));
  assert.deepEqual(out[0].content.at(-1), { type: 'text', text: 'S' });
  assert.deepEqual(out[1], M[1]);
  assert.equal(out[2].role, 'assistant');
  assert.ok(out.slice(2).every((m) => !m.content.some?.((b) => b.type === 'thinking')));
  // a turn produced under the rule (its signature recorded) keeps its thinking
  const fresh = a('new');
  valid.add(thinkingKey(fresh.content[0]));
  const M2 = [...M, fresh, u('next')];
  const out2 = applyRule(M2, rule, (k) => valid.has(k));
  assert.ok(out2.at(-2).content.some((b) => b.type === 'thinking'));
  // byte-stable across turns
  assert.equal(JSON.stringify(out2.slice(0, out.length)), JSON.stringify(out));
  // a branch: an old-history response arriving later (no provenance) is stripped wherever it lands
  const stale = a('stale');
  const out3 = applyRule([...M2, stale, u('more')], rule, (k) => valid.has(k));
  assert.ok(!out3.at(-2).content.some((b) => b.type === 'thinking'));
  // an assistant message that was only thinking keeps a placeholder block
  const only = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'zz' }] };
  const out4 = applyRule([...M, only, u('x')], rule, () => false);
  assert.deepEqual(out4.at(-2).content, [{ type: 'text', text: '(reasoning omitted)' }]);
});

test('match ignores moving cache_control markers but not content edits', () => {
  const M = conv(4);
  const rule = { keepHead: 2, prefixLen: 6, prefixHash: prefixHash(M, 6), summary: 'S' };
  const moved = structuredClone(M); moved[4].content[0].cache_control = { type: 'ephemeral' };
  assert.equal(matchRule(moved, [rule]), rule);
  const edited = structuredClone(M); edited[3].content[0].text = 'changed';
  assert.equal(matchRule(edited, [rule]), null);
});

test('longest matching prefix wins (chained compactions)', () => {
  const M = conv(10);
  const r1 = { keepHead: 2, prefixLen: 6, prefixHash: prefixHash(M, 6), summary: 'S1' };
  const r2 = { keepHead: 2, prefixLen: 12, prefixHash: prefixHash(M, 12), summary: 'S1\n\nS2' };
  assert.equal(matchRule(M, [r1, r2]), r2);
  const c = chooseCut(M, r1, 0.5);
  assert.ok(c.base === 6 && c.cut > 6);
});

test('cut: one giant turn is split between two tool calls near the target, pairs intact; a nearby turn end still wins', () => {
  const tu = (id) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x'.repeat(300) } }] });
  const tr = (id) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'y'.repeat(300) }] });
  // head, then ONE human message followed by 40 tool calls (one long turn), then a reply and a final message
  const M = [u('ctx'), sys('md'), a('start'), u('do the whole migration')];
  for (let i = 0; i < 40; i++) M.push(tu(`t${i}`), tr(`t${i}`));
  M.push(a('done'), u('next question'), a('ok'), u('more'), a('fine'), u('last'));   // turn ends exist, far past the target
  const c = chooseCut(M, null, 0.5);
  assert.equal(c.boundary, 'between-calls');
  assert.equal(M[c.cut].role, 'assistant');
  assert.ok(M[c.cut].content[0].type === 'tool_use' && M[c.cut + 1].content[0].tool_use_id === M[c.cut].content[0].id, 'the call at the cut keeps its result');
  const total = c.spanTokens + c.tailTokens;
  assert.ok(Math.abs(c.spanTokens / total - 0.5) < 0.05, `cut near half (got ${(c.spanTokens / total).toFixed(2)})`);
  // the old rule would have slid to the end of the turn and summarized almost everything
  assert.ok(c.cut < M.length - 10);

  // a turn end just past the target (within slack) is preferred over the nearest call boundary
  const N = [u('ctx'), sys('md'), a('start')];
  for (let i = 0; i < 10; i++) N.push(u(`q${i}`), tu(`a${i}`), tr(`a${i}`), a(`r${i}`));
  N.push(u('last'));
  const d = chooseCut(N, null, 0.5);
  assert.equal(d.boundary, 'turn');
  assert.ok(startsTurn(N[d.cut - 1]));
  // channel events: a mid-turn system channel message is a valid place to end the span
  const chan = { role: 'system', content: [{ type: 'text', text: 'A message arrived from watch while you were working:\n<channel source="watch" watch="hub" ts="t">hi</channel>' }] };
  assert.ok(startsTurn(chan));
  assert.ok(!startsTurn({ role: 'user', content: [{ type: 'tool_result', tool_use_id: '9', content: 'r' }, { type: 'text', text: '<system-reminder>x</system-reminder>' }] }));
  assert.ok(!startsTurn(u('<system-reminder>only a reminder</system-reminder>')));
});

test('canon ignores protocol cache_control only; tool payload named cache_control still counts', () => {
  const tu = (cfg) => ({ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'X', input: { config: { cache_control: cfg } } }] });
  assert.notEqual(canon(tu('a')), canon(tu('b')));
  const blk = { role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] };
  assert.equal(canon(blk), canon({ role: 'user', content: [{ type: 'text', text: 'x' }] }));
  const tr = (cc) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'r', ...(cc ? { cache_control: { type: 'ephemeral' } } : {}) }] }] });
  assert.equal(canon(tr(true)), canon(tr(false)));
});

test('attachments carried in the rule follow the summary in messages[0]', () => {
  const M = conv(4);
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const rule = { keepHead: 2, prefixLen: 6, prefixHash: prefixHash(M, 6), summary: 'S', attachments: [img] };
  const out = applyRule(M, rule);
  assert.deepEqual(out[0].content.slice(-3), [{ type: 'text', text: 'S' }, { type: 'text', text: "attachment 1 (image, from the user's message):" }, img]);
});

test('stripAllThinking keeps every non-thinking block and never leaves an empty assistant message', async () => {
  const { stripAllThinking, hasThinking } = await import('../src/substitute.mjs');
  const M = conv(3);
  const out = stripAllThinking(M);
  assert.ok(!out.some(hasThinking));
  assert.equal(out.length, M.length);
  const only = stripAllThinking([{ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }] }]);
  assert.deepEqual(only[0].content, [{ type: 'text', text: '(reasoning omitted)' }]);
});

test('cut never separates a tool_result from its tool_use, even across consecutive assistant messages', () => {
  const big = 'z'.repeat(3000);
  // assistant A (tool_use a), assistant B (tool_use b), user (results a+b) — the boundary before B is unsafe
  const M = [u('ctx'), sys('md'), a('start'), u('go ' + big),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'X', input: { q: big } }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'b', name: 'X', input: { q: 'b' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ra' }, { type: 'tool_result', tool_use_id: 'b', content: 'rb' }] },
    a('continue ' + big), u('more ' + big), a('ok'), u('last')];
  for (const f of [0.3, 0.4, 0.5, 0.6, 0.7]) {
    const c = chooseCut(M, null, f);
    if (!c) continue;
    const kept = M.slice(c.cut);
    const keptUses = new Set(kept.flatMap((m) => (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === 'tool_use').map((b) => b.id)));
    for (const m of kept) for (const b of (Array.isArray(m.content) ? m.content : [])) if (b.type === 'tool_result') assert.ok(keptUses.has(b.tool_use_id), `fraction ${f}: orphan result ${b.tool_use_id} at cut ${c.cut}`);
  }
});

test('tool references in a summarized span are replayed as one valid ToolSearch pair after the head', () => {
  const M = conv(6);
  M[5] = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ts1', content: [{ type: 'tool_reference', tool_name: 'mcp__watch__watch_start' }, { type: 'tool_reference', tool_name: 'SendMessage' }] }] };
  assert.deepEqual(spanToolRefs(M.slice(2, 8)), ['mcp__watch__watch_start', 'SendMessage']);
  const rule = { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(M, 8), summary: 'S', toolRefs: ['mcp__watch__watch_start', 'SendMessage'] };
  const out = applyRule(M, rule, () => false, { toolSearchName: 'ToolSearch' });
  assert.equal(out[1].role, 'system');
  assert.equal(out[2].role, 'assistant');
  assert.equal(out[2].content[0].type, 'tool_use');
  assert.equal(out[2].content[0].name, 'ToolSearch');
  assert.equal(out[3].role, 'user');
  assert.equal(out[3].content[0].tool_use_id, TOOL_REFS_USE_ID);
  assert.deepEqual(out[3].content[0].content.map((x) => x.tool_name), ['mcp__watch__watch_start', 'SendMessage']);
  assert.equal(out[4].role, 'assistant', 'tail continues with an assistant turn');
  // byte-stable, and absent without a ToolSearch tool
  assert.equal(JSON.stringify(applyRule(M, rule, () => false, { toolSearchName: 'ToolSearch' })), JSON.stringify(out));
  assert.equal(applyRule(M, rule).length, out.length - 2);
});

test('size estimate: thinking by its signature size beyond the fixed part, base64 image fixed, tool inputs never media', () => {
  const sig = (n) => [{ type: 'thinking', thinking: '', signature: 'x'.repeat(n) }];
  assert.ok(estTokensOf(sig(900)) < 40, 'a ~0.9 KB signature (measured ~15-24 thinking tokens) estimates small');
  assert.ok(estTokensOf(sig(200000)) > 15000, 'a huge signature is a lot of thinking');
  const img = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(500000) } }];
  assert.equal(estTokensOf(img), 1600);
  const tool = [{ type: 'tool_use', id: 't', name: 'Write', input: { data: 'y'.repeat(35000) } }];
  assert.ok(estTokensOf(tool) > 9000, 'a tool input named data is counted as text, not as media');
});

test('envKey ignores cache_control and tool order, but changes when the system prompt or a tool changes', () => {
  const b = { system: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }], tools: [{ name: 'B' }, { name: 'A' }] };
  assert.equal(envKey(b), envKey({ system: [{ type: 'text', text: 'S' }], tools: [{ name: 'A' }, { name: 'B' }] }));
  assert.notEqual(envKey(b), envKey({ ...b, system: [{ type: 'text', text: 'S2' }] }));
  assert.notEqual(envKey(b), envKey({ ...b, tools: [{ name: 'A' }, { name: 'B', input_schema: {} }] }));
});
