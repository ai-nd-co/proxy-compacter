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
  return { it: r.blocks[0].items.find(isOpenItem), summary: r.summary, logs };
}

const REMARK = (item, r) => `- About the open item "${item}": ${r}`;

test('an item written as "unchanged" keeps its text and its age', async () => {
  for (const w of ['unchanged.', 'Unchanged', 'carried unchanged.', 'still unchanged', 'kept unchanged', 'no change.', 'as before', 'same as before.']) {
    const { it, logs } = await run(`Closed: none\n- E2: ${w}`);
    assert.deepEqual(it.open, [A, B, C], w);
    assert.deepEqual(it.ages, [2, 2, 2], w);
    assert.ok(logs.some((l) => l.includes('E2 written as "unchanged"')), w);
  }
});

test('a remark written with it goes into the notes with the item; the item itself stays word for word', async () => {
  const { it, summary } = await run('Closed: none\n- E2: unchanged (Bob is away until Monday, see PR #41 (draft)).');
  assert.deepEqual(it.open, [A, B, C]);
  assert.deepEqual(it.ages, [2, 2, 2]);
  const at = summary.indexOf(REMARK(B, 'Bob is away until Monday, see PR #41 (draft)'));
  assert.ok(at > 0 && at < summary.indexOf(it.text), 'in the notes, above the list');
});

test('named on the Closed line and as unchanged: it stays open', async () => {
  assert.deepEqual((await run('Closed: E1, E2\n- E2: unchanged')).it.open, [B, C]);
});

test('an "unchanged", with a remark or without, does not beat a newer state written as a bullet', async () => {
  const newer = B.replace('09:10 UTC: no reply', '12:00 UTC: Bob will answer today');
  for (const w of ['unchanged', 'unchanged (asked twice)']) {
    const { it } = await run(`Closed: none\n- E2: ${w}\n- ${newer}`, { openAges: [1, 4, 1] });
    assert.deepEqual(it.open, [A, newer, C], w);
    assert.deepEqual(it.ages, [2, 0, 2], w);
  }
});

test('a line of nothing but labels and "unchanged" is no item', async () => {
  const lines = ['E1, E3: unchanged.', 'Carried unchanged: E1, E2 and E3.', 'E1–E3: still unchanged', 'E1, E2: kept unchanged', 'E1/E2: no change', 'E1 & E2: unchanged', 'E1, E2 — unchanged', 'E1, E2:unchanged'];
  assert.deepEqual((await run(`Closed: none\n${lines.map((l) => `- ${l}`).join('\n')}`)).it.open, [A, B, C]);
});

test('a bullet that says anything more is kept', async () => {
  const lines = ['E1, E3: unchanged (E3 is met for the next release).', 'Open /items/E42/unchanged', 'E1, E2 unchanged. Open /items/E3.',
    'E3-27: unchanged', 'E1: ask Bob whether the limit is unchanged', 'unchanged'];
  for (const l of lines) assert.equal(onlyNoChangeLabels(l), false, l);
  assert.deepEqual((await run(`Closed: none\n- ${lines[0]}\n- ${lines[1]}\n- ${lines[2]}\n- ${lines[3]}`)).it.open, [A, B, C, ...lines.slice(0, 4)]);
});

test('a real update that begins with or mentions such a word still replaces the text', async () => {
  for (const upd of ['OWES: agent → Alice: the test report for PR #41, format unchanged. As of 12:00 UTC: half written.', 'No change is permitted before QA approves.',
    'unchanged.json needs review', 'unchanged — --force is forbidden', 'still open: Alice needs the report before the release.', 'PENDING',
    'unchanged (staging), but production now requires sign-off (Alice).', 'unchanged (staging) but Bob must approve']) {
    assert.equal(noChangeRemark(upd), null, upd);
    assert.deepEqual((await run(`Closed: none\n- E1: ${upd}`)).it.open, [upd, B, C], upd);
  }
});
