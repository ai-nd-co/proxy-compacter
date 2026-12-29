// Mid-conversation tool changes carried across a compaction (live 400 tool_reference_unresolved
// on support-desk): the tools a compacted span added and did not remove are replayed after the head.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger } from '../src/trigger.mjs';
import { applyRule, netToolAdds, removedTools, replayableToolAdds, ruleToolAdds, toolAddsMessage, toolChangesAllowed, TOOL_ADDS_NOTE } from '../src/substitute.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const a = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
const def = (name, v = 1) => ({ name, description: `${name} v${v}`, input_schema: { type: 'object', properties: { x: { type: 'string' } } }, eager_input_streaming: true });
const add = (name, v) => ({ type: 'tool_addition', tool: { type: 'tool_definition', definition: def(name, v) } });
const rem = (name) => ({ type: 'tool_removal', tool: { type: 'tool_reference', name } });
const ref = (name) => ({ type: 'tool_addition', tool: { type: 'tool_reference', name } });
const sys = (...blocks) => ({ role: 'system', content: [{ type: 'text', text: 'tools changed' }, ...blocks] });
const B = 'mcp__claude_ai_Claude_Docs__batch', G = 'mcp__claude_ai_Claude_Docs__guide', U = 'mcp__claude_ai_Claude_Docs__update';

test('netToolAdds: the blocks that recreate the state at the cut, in order of last change (Codex r10: definitions and availability apart)', () => {
  const span = [u('q'), sys(add(B), add(G), add(U)), a('ok'), u('q2'), sys(rem(G)), a('ok'), sys(add(B, 2)), a('ok')];
  // active tools by their LAST definition; a removed inline tool keeps its definition, followed by its removal
  assert.deepEqual(netToolAdds([], span), [add(U), add(G), rem(G), add(B, 2)]);
  assert.deepEqual(netToolAdds([add(G)], [sys(rem(G)), a('x')]), [add(G), rem(G)], 'a span may remove a tool added in an older span');
  assert.deepEqual(netToolAdds([add(G)], [sys(add(B)), a('x')]), [add(G), add(B)], 'carried first');
  // re-added by reference after removal: active again, with its definition
  assert.deepEqual(netToolAdds([], [sys(add(B)), a('x'), sys(rem(B)), a('y'), sys(ref(B)), a('z')]), [add(B)]);
  // a top-level tool activated by reference stays activated; one withdrawn keeps its removal (Codex r11)
  assert.deepEqual(netToolAdds([], [sys(ref('Read')), a('x'), sys(rem('Grep')), a('y')]), [ref('Read'), rem('Grep')]);
  // the result replayed and reduced again is the same state (carried from rule to rule)
  assert.deepEqual(netToolAdds(netToolAdds([], span), []), netToolAdds([], span));
  // the API permits these blocks only in system messages: anything elsewhere is not a tool change
  assert.deepEqual(netToolAdds([], [{ role: 'user', content: [add(B)] }, a('x')]), []);
  assert.deepEqual(netToolAdds([], [sys({ type: 'tool_addition', tool: { type: 'tool_definition', definition: {} } })]), [], 'malformed addition ignored');
});

test('toolChangesAllowed: an inline definition needs inline-tools; references and removals take either beta (measured)', () => {
  assert.equal(toolChangesAllowed([add(B)], ['inline-tools-2026-09-15']), true);
  assert.equal(toolChangesAllowed([add(B)], ['mid-conversation-tool-changes-2026-07-01']), false);
  assert.equal(toolChangesAllowed([ref('Read')], ['mid-conversation-tool-changes-2026-07-01']), true);
  assert.equal(toolChangesAllowed([ref('Read')], ['claude-code-20250219']), false);
});

test('ruleToolAdds: a rule written before the state was stored derives it from the matched prefix (Codex r10)', () => {
  const messages = [u('ctx'), sys(add(G)), a('a0'), u('q0'), sys(add(B)), a('a1'), u('q1'), a('a2'), u('now')];
  assert.deepEqual(ruleToolAdds({ keepHead: 2, prefixLen: 6 }, messages), [add(B)], 'head additions stand on their own');
  assert.deepEqual(ruleToolAdds({ keepHead: 2, prefixLen: 6, toolAdds: [] }, messages), [], 'a stored state wins');
});

test('applyRule: the tool state goes in ONE system message right after the head, before the replay pairs; only with the beta', () => {
  const messages = [u('ctx'), { role: 'system', content: [{ type: 'text', text: 'env' }] }, a('a0'), u('q0'), sys(add(B)), a('a1'), u('q1'),
    a('a2'), u('q2'), sys(rem(B)), a('a3'), u('now')];
  const rule = { keepHead: 2, prefixLen: 7, summary: 'S', attachments: [], toolRefs: ['WebFetch'], toolAdds: [add(B)] };
  const out = applyRule(messages, rule, () => false, { toolSearchName: 'ToolSearch', toolChanges: true });
  assert.deepEqual(out[2], toolAddsMessage([add(B)]));
  assert.equal(out[2].content[0].text, TOOL_ADDS_NOTE);
  assert.equal(out[3].role, 'assistant', 'followed by an assistant turn (the refs pair)');
  assert.equal(out[3].content[0].name, 'ToolSearch');
  assert.deepEqual(out.slice(5), messages.slice(7), 'kept part unchanged, its removal now resolves');
  assert.deepEqual(applyRule(messages, rule, () => false, { toolSearchName: 'ToolSearch', toolChanges: true }), out, 'same bytes every time');
  const none = applyRule(messages, rule, () => false, { toolSearchName: 'ToolSearch' });
  assert.ok(!JSON.stringify(none).includes('tool_addition'), 'without the beta nothing is replayed');
  const bare = applyRule(messages, { ...rule, toolRefs: [] }, () => false, { toolChanges: true });
  assert.equal(bare[2].role, 'system');
  assert.equal(bare[3].role, 'assistant', 'without pairs: followed by the kept part, which starts with an assistant message');
});

test('trigger: the tool state is stored, carried to the next rule with that span\'s changes, and valid on reload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-tooladd-'));
  const t = new Trigger({ store: new RuleStore(dir, () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {},
    compact: async ({ messages, keepHead }) => ({ summary: `S${messages.length - keepHead}` }) });
  const head = [u('ctx'), { role: 'system', content: [{ type: 'text', text: 'env' }] }];
  const turns = (k, from = 0) => Array.from({ length: k }, (_, i) => [a(`a${from + i}${'x'.repeat(3000)}`), u(`q${from + i}`)]).flat();
  const m1 = [...head, a('start'), u('go'), sys(add(B), add(G)), ...turns(10)];
  const body = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: 'ta-1' }) }, messages });
  t.onRequest('s', body(m1));
  const r1 = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r1 && r1.prefixLen > 4);
  assert.deepEqual(r1.toolAdds, [add(B), add(G)]);
  const m2 = [...m1, sys(rem(B), add(U)), ...turns(30, 10)];
  t.onRequest('s', body(m2));
  const r2 = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r2 && r2.prefixLen > r1.prefixLen + 2);
  assert.deepEqual(r2.toolAdds, [add(G), add(B), rem(B), add(U)], 'B removed in the new span (definition kept), U added; G carried');
  const again = new RuleStore(dir, () => {}).rules('s');
  assert.equal(again.length, 2, 'both valid on reload');
  assert.deepEqual(again.find((r) => r.prefixLen === r2.prefixLen).toolAdds, [add(G), add(B), rem(B), add(U)]);
});

test('store: a malformed tool state quarantines the rule; old rules without one still load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-tooladd-'));
  const base = { keepHead: 1, prefixLen: 4, prefixHash: 'a'.repeat(64), summary: 'S', attachments: [], toolRefs: [] };
  fs.mkdirSync(path.join(dir, 's'), { recursive: true });
  fs.writeFileSync(path.join(dir, 's', `000004-${'a'.repeat(16)}.json`), JSON.stringify({ ...base, toolAdds: [add(B), { type: 'tool_addition', tool: { type: 'tool_definition', definition: {} } }] }));
  fs.writeFileSync(path.join(dir, 's', `000005-${'b'.repeat(16)}.json`), JSON.stringify({ ...base, prefixLen: 5, prefixHash: 'b'.repeat(64), toolAdds: [{ type: 'tool_removal', tool: { name: B } }] }));
  fs.writeFileSync(path.join(dir, 's', `000006-${'c'.repeat(16)}.json`), JSON.stringify({ ...base, prefixLen: 6, prefixHash: 'c'.repeat(64) }));
  const logs = [];
  const rules = new RuleStore(dir, (x) => logs.push(x)).rules('s');
  assert.deepEqual(rules.map((r) => r.prefixLen), [6]);
  assert.equal(logs.filter((x) => /corrupt rule/.test(x)).length, 2);
});

test('trigger: a state over the cap is never cut; that compaction is refused (Codex r10)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-tooladd-'));
  const logs = [];
  const t = new Trigger({ store: new RuleStore(dir, () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x),
    compact: async () => ({ summary: 'S' }) });
  const many = Array.from({ length: 1001 }, (_, i) => add(`mcp__x__t${i}`));
  const messages = [u('ctx'), a('start'), u('go'), sys(...many), ...Array.from({ length: 10 }, (_, i) => [a(`a${i}${'x'.repeat(3000)}`), u(`q${i}`)]).flat()];
  t.onRequest('s', { metadata: { user_id: JSON.stringify({ session_id: 'ta-cap' }) }, messages });
  assert.equal(await t.onUsage('s', { cache_read_input_tokens: 1e6 }).catch(() => null), null);
  assert.equal(new RuleStore(dir, () => {}).rules('s').length, 0, 'nothing published');
});

test('replayableToolAdds: references and removals only for tools defined in the state or declared by the request (Codex r11)', () => {
  const state = [add(B), rem(B), ref('Read'), rem('Grep'), ref('mcp__gone__x'), rem('mcp__gone__y')];
  assert.deepEqual(replayableToolAdds(state, new Set(['Read', 'Grep'])), [add(B), rem(B), ref('Read'), rem('Grep')],
    'a tool the request does not declare is left out: the API refuses it as unknown (measured)');
  assert.deepEqual([...removedTools(state)], [B, 'Grep', 'mcp__gone__y']);
});

test('replayPlan: a tool the retained head defines counts as known; synthetic calls never use a tool the state withdrew (Codex r12)', async () => {
  const { replayPlan } = await import('../src/substitute.mjs');
  const messages = [u('ctx'), sys(add(B)), a('a0'), u('q0'), sys(rem(B)), a('a1'), sys(ref(B), rem('Read')), a('a2'), u('q1'), a('kept'), u('now')];
  const rule = { keepHead: 2, prefixLen: 9, summary: 'S', attachments: [], reads: [{ path: '/x', input: { file_path: '/x' }, text: '1\tx' }], toolRefs: ['Read'] };
  const tools = [{ name: 'Read' }, { name: 'ToolSearch' }, { name: 'Skill' }];
  const p = replayPlan(rule, messages, tools, ['inline-tools-2026-09-15']);
  assert.deepEqual(p.toolAdds, [ref(B), rem('Read')], 'the re-addition by reference of a head-defined tool is kept');
  assert.equal(p.toolChanges, true);
  assert.equal(p.readName, null, 'Read was withdrawn by the replayed state: no synthetic Read call');
  assert.deepEqual(p.toolRefs, [], 'nor a ToolSearch reference to it');
  assert.equal(p.toolSearchName, 'ToolSearch');
  // without the beta nothing is replayed, so Read stays available for the synthetic calls
  assert.equal(replayPlan(rule, messages, tools, ['claude-code-20250219']).readName, 'Read');
  const out = applyRule(messages, { ...rule, toolRefs: p.toolRefs, toolAdds: p.toolAdds }, () => false, p);
  assert.ok(!out.some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_use' && b.name === 'Read')), 'no Read call after its withdrawal');
});

test('replayPlan: a withdrawal in the retained head also keeps synthetic calls off that tool (Codex r13)', async () => {
  const { replayPlan } = await import('../src/substitute.mjs');
  const messages = [u('ctx'), sys(rem('Skill')), a('a0'), u('q0'), a('a1'), u('q1'), a('kept'), u('now')];
  const rule = { keepHead: 2, prefixLen: 5, summary: 'S', attachments: [], toolAdds: [] };
  const p = replayPlan(rule, messages, [{ name: 'Skill' }, { name: 'Read' }], ['inline-tools-2026-09-15']);
  assert.equal(p.skillName, null);
  assert.equal(p.readName, 'Read');
});

test('projected: with the beta unknown, the larger replay variant counts (Codex r13)', async () => {
  const { projected } = await import('../src/trigger.mjs');
  const big = '     1\t' + 'y'.repeat(20000);
  const messages = [u('ctx'), { role: 'system', content: [{ type: 'text', text: 'env' }] }, a('a0'), u('q0'), sys(rem('Read')), a('a1'), u('q1'), a('kept'), u('now')];
  const rule = { keepHead: 2, prefixLen: 7, summary: 'S', attachments: [], toolAdds: [rem('Read')], reads: [{ path: '/x', input: { file_path: '/x' }, text: big }] };
  const out = projected({ messages, tools: [{ name: 'Read' }] }, rule);
  // replayed, the withdrawal suppresses the synthetic Read pair; without the beta that pair (20k chars) is sent
  assert.ok(JSON.stringify(out).includes('y'.repeat(20000)), 'the larger (no-beta) variant is the one sized');
});
