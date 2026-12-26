// Bullets that name carried items by number without being an update ("E1/E3: unchanged as stated"): they were stored as
// new items and took the places of real ones in the shown list. Every fixture is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, tidyOpenItem, isOpenItem, OPEN_HEADING, ABOUT_CARRIED } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000009.md', turns: 'T2-T8' };
function span() {
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'look at the login refusals' }]),
    ...round('toolu_a', 'I will tell Support when the refusals stop.'), ...round('toolu_b', 'Asked Alice whether the lock can ship; no reply yet.')];
}
const BODY = `Task: watch the login refusals.\n- checked PR #41 three times with gh pr view; state OPEN each time ${'and the log said so '.repeat(30)}`;
const PREV = ['WAITS: Dave → the rate-limit change. As of 09:00: not answered.', 'OWES: agent → Erin: the export file. As of 09:10: not sent.',
  'GATE: the release needs the staging smoke test. As of 09:20: not run.', 'WAITS: Frank → the review of the lock change. As of 09:30: not given.'];
const NEW = 'ASKED: agent → Alice: can the lock ship? As of 10:00: no reply.';
async function run(section, opts = {}) {
  const logs = [], ms = span();
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `${BODY}\n${OPEN_HEADING}\n${section}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV, log: (m) => logs.push(m), ...opts });
  const items = r.blocks[0].items, open = items.find(isOpenItem);
  return { open: open.open, ages: open.ages, notes: items.filter((i) => i.kind === 'work-summary' && i !== open).map((i) => i.text).join('\n'), logs };
}

test('tidyOpenItem: only a bullet without any news is no item; an item loses at most a bare number group or NEW', () => {
  for (const t of ['E1/E3: unchanged as stated.', 'E1/E3, E5–E9 and E12: all others stay as stated.', 'E2-E4: unchanged.', 'E5 remains as stated.', 'E3, E4, E6: unchanged, still open as written before.',
    'E7/E8: unchanged as stated (first batch, 20 pairs).', 'Carried E-items unchanged.', 'Carried older items (E1, E3–E9) remain as stated.', 'E1, E2: unchanged from earlier parts; none touched in this excerpt.'])
    assert.deepEqual(tidyOpenItem(t, 20), { about: t }, t);
  const owes = 'OWES: agent → Bob: the plan (E9). As of 10:00: not sent.';
  for (const lead of ['', 'NEW ', 'E3: ', 'E1/E14: ', 'E1/E2: NEW ']) assert.deepEqual(tidyOpenItem(lead + owes, 20), { item: owes }, lead);
  // news, words of its own before the form, names of its own, numbers no carried item has: as written
  for (const t of ['E4/E7: unchanged except: the load run is still owed.', 'E1/E7 (state changed): the folders are on disk (done); cleanup still owed.', 'E10/E12: unchanged (E12 met).',
    'E5/E6: unchanged, not sent.', 'E5/E6: unchanged since 5 January.', 'E7 still blocked on the vendor until 5 January: GATE: the release needs the smoke test. As of 10:00: not run.', `E3 (Bob is on leave until Monday): ${owes}`,
    'Carried E-items unchanged unless named above: E3 partly done.', 'E12/E13 boards need a fan', 'E4 boards in the hall: order two', 'E3-27: Alice still owes sign-off', 'E3–27: Alice still owes sign-off',
    'E21/E22: unchanged', 'E0/E1: unchanged', 'NEW laptops for the team: Bob decides', 'WAITS: Dave → the plan. As of 10:00: unchanged.', 'still open']) assert.deepEqual(tidyOpenItem(t, 20), { item: t }, t);
  assert.deepEqual(tidyOpenItem('E1/E2: unchanged', 0), { item: 'E1/E2: unchanged' }, 'no carried list, no such numbers');
});

test('a list with such lines: the carried items stay, the real one is added, the remarks go to the notes', async () => {
  const { open, notes, logs } = await run(`Closed: E4\n- E1/E2: unchanged as stated.\n- NEW ${NEW}\n- E2/E3: GATE: the release needs one more smoke test. As of 10:05: not run.`);
  assert.deepEqual(open, [...PREV.slice(0, 3), NEW, 'GATE: the release needs one more smoke test. As of 10:05: not run.']);
  assert.ok(notes.includes(`${ABOUT_CARRIED}\n- E1/E2: unchanged as stated.`));
  assert.ok(logs.some((l) => /1 line\(s\) only say that carried items are unchanged/.test(l)));
});

test('one an earlier compaction stored as an item leaves the list too; the ages of the others go on as before', async () => {
  const { open, ages, notes } = await run(`Closed: none\n- ${NEW}`, { openItems: [...PREV, 'E1/E2: unchanged as stated.'], openAges: [1, 0, 1, 0, 0], openMaxAge: 3 });
  assert.deepEqual(open, [...PREV, NEW]);
  assert.deepEqual(ages, [2, 1, 2, 1, 0]);
  assert.ok(notes.includes('- E1/E2: unchanged as stated.'));
});

test('without such lines nothing changes', async () => {
  const { open, notes, logs } = await run(`Closed: E1\n- E2: OWES: agent → Erin: the export file. As of 10:00: half sent.\n- ${NEW}`);
  assert.deepEqual(open, ['OWES: agent → Erin: the export file. As of 10:00: half sent.', PREV[2], PREV[3], NEW]);
  assert.ok(!notes.includes(ABOUT_CARRIED) && !logs.some((l) => /are unchanged; moved/.test(l)));
});

test('"E n: unchanged" is no update: the item keeps its text and age, also when the Closed line names it', async () => {
  const { open, ages, notes } = await run(`Closed: E1, E4\n- E1: unchanged as stated.\n- E2: unchanged (the job log was not read).\n- ${NEW}`, { openAges: [1, 0, 0, 0], openMaxAge: 3 });
  assert.deepEqual(open, [...PREV.slice(0, 3), NEW]);
  assert.deepEqual(ages, [2, 1, 1, 0]);
  assert.ok(notes.includes('- E2: unchanged (the job log was not read).') && !notes.includes('- E1: unchanged'));
});

test('a remark with news stays in the list; a malformed section loses nothing', async () => {
  const news = 'E1/E2 (state changed): the folders are on disk; cleanup still owed.';
  assert.deepEqual((await run(`Closed: none\n- ${news}`)).open, [...PREV, news]);
  const bad = await run(`Closed: E1 maybe\n- E1/E2: unchanged.\n- NEW ${NEW}`);
  assert.deepEqual(bad.open, [...PREV, NEW]);
  assert.ok(bad.notes.includes('- E1/E2: unchanged.'));
});
