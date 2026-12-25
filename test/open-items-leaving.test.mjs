// Open items that age out are shown once, in full, in the summary of the compaction that takes them off the list, so the
// agent can say again what still counts (it then comes back as a new item); a GATE never ages out. All fixtures invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, dropSuperseded, foldBlock3, isOpenItem, openItem, validateBlocks, OPEN_HEADING } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/arch/s1/000010-000020-aaaaaaaaaaaa.md', turns: 'T10-T19' };
const LEAVING = '## Open items leaving the list';
const A = 'OWES: agent → Alice: the test report for PR #41. As of 10:42 UTC: not sent.';
const B = 'ASKED: agent → Bob: can the lock ship without the bypass? As of 09:10 UTC: no reply.';
const C = 'WAITS: the owner → A or B for the rate-limit change. As of 11:00 UTC: not answered.';
const G = 'GATE: deleting the old volume needs the owner\'s word. As of 08:00 UTC: not given.';
const BODY = `Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(50)}`;
function part() {
  return [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
    msg('assistant', [{ type: 'text', text: 'Fixed the test.' }, { type: 'tool_use', id: 'toolu_q', name: 'Bash', input: { command: 'npm test' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_q', content: `pass ${'ok '.repeat(500)}` }])];
}
const run = (list, opts) => {
  const messages = part();
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1,
    async fetch() { return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `${BODY}\n${OPEN_HEADING}\n${list}` }], stop_reason: 'end_turn', usage: {} }; } }; } };
  return compact({ messages, keepHead: 2, cut: messages.length, glm, layout: 3, archive: ARCH, log() {}, openMaxAge: 3, ...opts });
};
const leavingOf = (b) => b.items.filter((it) => Array.isArray(it.leaving));
const listOf = (b) => b.items.find(isOpenItem);

test('every item that ages out is shown in full, once, ahead of the list, and still goes to the archive', async () => {
  const r = await run('Closed: none\n- none', { openItems: [A, B, C], openAges: [2, 0, 2] });
  const [shown, ...more] = leavingOf(r.blocks[0]);
  assert.equal(more.length, 0);
  assert.deepEqual(shown.leaving, [A, C]);
  assert.ok(shown.text.startsWith(`${LEAVING}\n`));
  for (const t of [A, C]) assert.equal(r.summary.split(t).length, 2, 'exactly once in the summary');
  assert.match(shown.text, /does not mean they are settled/);
  assert.ok(r.blocks[0].items.indexOf(shown) < r.blocks[0].items.indexOf(listOf(r.blocks[0])), 'the list still closes the block');
  assert.deepEqual(listOf(r.blocks[0]).open, [B]);
  assert.deepEqual(r.openAgeOut.aged, [A, C]);
  assert.equal(r.openAgeOut.leaving, shown);
  validateBlocks(r.blocks);
});

test('a GATE stays on the list whatever its age, and goes when it is closed', async () => {
  const r = await run('Closed: none\n- none', { openItems: [G, A], openAges: [9, 2] });
  assert.deepEqual(listOf(r.blocks[0]).open, [G]);
  assert.deepEqual(r.openAgeOut.aged, [A]);
  const closed = await run('Closed: E1\n- none', { openItems: [G], openAges: [9] });
  assert.deepEqual(listOf(closed.blocks[0]).open, []);
});

test('nothing ages out: no section, the block is as before', async () => {
  const r = await run('Closed: none\n- none', { openItems: [A], openAges: [0] });
  assert.equal(leavingOf(r.blocks[0]).length, 0);
  assert.ok(!r.summary.includes(LEAVING));
});

test('an item the agent states again comes back as a new one, age 0', async () => {
  const r = await run(`Closed: none\n- ${A}`, { openItems: [B], openAges: [0] });
  const it = listOf(r.blocks[0]);
  assert.deepEqual([it.open, it.ages], [[B, A], [1, 0]]);
});

test('the next compaction removes the section from the older block; the newest block keeps its own', async () => {
  const one = (await run('Closed: none\n- none', { openItems: [A, B], openAges: [2, 0] })).blocks[0];
  const quiet = { ...one, items: [{ kind: 'work-summary', text: 'later work' }, openItem([B], { ages: [1] })] };
  const after = dropSuperseded([one, quiet]);
  assert.equal(after.flatMap(leavingOf).length, 0);
  const two = (await run('Closed: none\n- none', { openItems: [C], openAges: [2] })).blocks[0];
  assert.deepEqual(dropSuperseded([one, two]).flatMap(leavingOf).map((x) => x.leaving), [[C]]);
  assert.equal(dropSuperseded([one]).flatMap(leavingOf).length, 1, 'alone, it stays');
});

test('a gate written "Gate:" or "**GATE**:" stays too; a word that only starts like one does not', async () => {
  const odd = [G.replace('GATE:', 'Gate:'), G.replace('GATE:', '**GATE**:').replace('old', 'new')];
  const r = await run('Closed: none\n- none', { openItems: [...odd, 'Gateway: restart it.'], openAges: [9, 9, 9] });
  assert.deepEqual(listOf(r.blocks[0]).open, odd);
  assert.deepEqual(r.openAgeOut.aged, ['Gateway: restart it.']);
});

test('past 40 items the newest gates are still shown, up to half the places, and ages stay with their items', async () => {
  const gates = Array.from({ length: 25 }, (_, i) => `GATE: step ${i} needs approval ${i}. As of 08:00 UTC: not given.`);
  const owes = Array.from({ length: 45 }, (_, i) => `OWES: agent → Alice: report ${i}. As of 08:00 UTC: not sent.`);
  const r = await run('Closed: none\n- none', { openItems: [...gates, ...owes], openAges: [...gates.map(() => 7), ...owes.map(() => 0)] });
  const it = listOf(r.blocks[0]);
  assert.equal(it.open.length, 70, 'nothing dropped');
  it.open.forEach((t, i) => assert.equal(it.ages[i], t.startsWith('GATE') ? 8 : 1));
  const shown = it.text.split('\n').filter((l) => /^- (GATE|OWES)/.test(l));
  assert.equal(shown.filter((l) => l.startsWith('- GATE')).length, 20);
  assert.ok(shown.includes(`- ${gates[24]}`) && shown.includes(`- ${owes[44]}`));
  const off = await run('Closed: none\n- none', { openItems: [...gates, ...owes], openMaxAge: 0 });
  assert.deepEqual(listOf(off.blocks[0]).open, [...gates, ...owes], 'age-out off: the order is the stored one');
});

test('folding never outlines the section; age-out off has none', async () => {
  const r = await run('Closed: none\n- none', { openItems: [A], openAges: [2] });
  const folded = foldBlock3({ ...r.blocks[0], items: [{ kind: 'work-summary', text: `Task: x.\n${'- did a thing. And more words about it that an outline drops.\n'.repeat(40)}` }, ...r.blocks[0].items] });
  assert.ok(folded);
  assert.equal(leavingOf(folded)[0].text, leavingOf(r.blocks[0])[0].text);
  const off = await run('Closed: none\n- none', { openItems: [A], openAges: [9], openMaxAge: 0 });
  assert.equal(leavingOf(off.blocks[0]).length, 0);
  assert.deepEqual(listOf(off.blocks[0]).open, [A]);
});
