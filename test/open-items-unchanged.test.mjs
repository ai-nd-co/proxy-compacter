// "- E3: unchanged." is no update: the carried item keeps its text (it used to become the word "unchanged", and what was
// owed was lost). All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, isOpenItem, noChangeRemark, onlyNoChangeLabels, OPEN_HEADING } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const quiet = () => [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
  msg('assistant', [{ type: 'text', text: 'Fixed the test.' }, { type: 'tool_use', id: 'toolu_q', name: 'Bash', input: { command: 'npm test' } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_q', content: `pass ${'ok '.repeat(500)}` }])];
const BODY = `Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(50)}`;
const A = 'OWES: agent → Alice: the test report for PR #41. As of 10:42 UTC: not sent.';
const B = 'ASKED: agent → Bob: can the lock ship without the bypass? As of 09:10 UTC: no reply.';
const C = 'WAITS: the owner → A or B for the rate-limit change. As of 11:00 UTC: not answered.';
async function run(section, opts = {}) {
  const ms = quiet(), logs = [];
  const text = `${BODY}\n${OPEN_HEADING}\n${section}`;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1,
    async fetch() { return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } }; } };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: { path: '/arch/s1/000010-000020-aaaaaaaaaaaa.md', turns: 'T10-T19' }, log: (m) => logs.push(m),
    openItems: [A, B, C], openAges: [1, 1, 1], openMaxAge: 5, ...opts });
  return { it: r.blocks[0].items.find(isOpenItem), logs };
}

test('an item written as "unchanged" keeps its text and its age', async () => {
  for (const w of ['unchanged.', 'Unchanged', 'carried unchanged.', 'still unchanged', 'no change.', 'as before', 'still open.', 'carried.']) {
    const { it, logs } = await run(`Closed: none\n- E2: ${w}`);
    assert.deepEqual(it.open, [A, B, C], w);
    assert.deepEqual(it.ages, [2, 2, 2], w);
    assert.ok(logs.some((l) => l.includes('E2 written as "unchanged"')), w);
  }
});

test('a remark written with it goes behind the carried text; the next one takes its place', async () => {
  const one = await run('Closed: none\n- E2: unchanged (Bob is away until Monday).');
  assert.deepEqual(one.it.open, [A, `${B} [later: Bob is away until Monday]`, C]);
  assert.deepEqual(one.it.ages, [2, 0, 2], 'a remark is news');
  const two = await run('Closed: none\n- E2: carried unchanged; asked again (see PR #41)', { openItems: one.it.open });
  assert.deepEqual(two.it.open, [A, `${B} [later: asked again (see PR #41)]`, C]);
});

test('named on the Closed line and as unchanged: it stays open', async () => {
  const { it } = await run('Closed: E1, E2\n- E2: unchanged');
  assert.deepEqual(it.open, [B, C]);
});

test('an "unchanged" does not beat a newer state of the same item written as a bullet', async () => {
  const newer = B.replace('09:10 UTC: no reply', '12:00 UTC: Bob will answer today');
  const { it } = await run(`Closed: none\n- E2: unchanged\n- ${newer}`);
  assert.deepEqual(it.open, [A, newer, C]);
});

test('a line of nothing but labels and "unchanged" is no item; one that says more is kept', async () => {
  const says = 'E1, E3: unchanged (E3 is met for the next release).';
  const { it } = await run(`Closed: none\n- E1, E3: unchanged.\n- Carried unchanged: E1, E2 and E3.\n- E1–E3: still unchanged\n- ${says}`);
  assert.deepEqual(it.open, [A, B, C, says]);
});

test('a real update that only mentions such a word still replaces the text', async () => {
  const upd = 'OWES: agent → Alice: the test report for PR #41, format unchanged. As of 12:00 UTC: half written.';
  assert.deepEqual((await run(`Closed: none\n- E1: ${upd}`)).it.open, [upd, B, C]);
  const open = 'still open: Alice needs the report before the release.';
  assert.deepEqual((await run(`Closed: none\n- E1: ${open}`)).it.open, [open, B, C]);
  assert.equal(noChangeRemark('unchanged-files check for Bob'), null);
  assert.equal(onlyNoChangeLabels('unchanged'), false);
  assert.equal(onlyNoChangeLabels('E1: ask Bob whether the limit is unchanged'), false);
});
