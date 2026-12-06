// One "Closed:" line may stand anywhere in the open-items section: GLM wrote a valid line after
// its bullets (2026-12-03, "Closed line after a bullet") and the forced retry cost a full GLM call. A second Closed line
// is still a conflict (Codex r4: "Closed: E1 … Closed: none" must not close E1). All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, takeOpenItems, isOpenItem, OPEN_HEADING } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000009.md', turns: 'T2-T8' };
function span() {
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'look at the login refusals' }]),
    ...round('toolu_a', 'I will tell Support when the refusals stop.'), ...round('toolu_b', 'Asked Alice whether the lock can ship; no reply yet.')];
}
const BODY = `Task: watch the login refusals.\n- checked PR #41 three times with gh pr view; state OPEN each time ${'and the log said so '.repeat(30)}`;
function glmSeq(answers, calls = []) {
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const openOf = (r) => r.blocks[0].items.find(isOpenItem);
const PREV = ['Dave owes a decision on the rate-limit change; asked, no answer', 'this agent owes Erin the export file once the job ends',
  'precondition for the release: the staging smoke test must pass; not run yet', 'Frank owes a review of the lock change',
  'Gina owes the new quota numbers', 'merge gate for PR #41: Bob must answer first'];
const NEW = 'Alice owes an answer on whether the lock can ship; no reply yet';
// what a parse yields, without the notes (the same in every placement)
const parsed = (t) => ({ items: t.items, closed: t.closed, unknown: t.unknown, closedLine: t.closedLine, replaced: [...t.replaced], malformed: t.malformed, shape: t.shape });

test('trailing Closed: one Closed line after the bullets reads exactly as the same line placed first', () => {
  const first = takeOpenItems(`Task: t.\n${OPEN_HEADING}\nClosed: E2, E5, E6\n- E1: Dave answered A; rollout pending\n- ${NEW}`, 6);
  const last = takeOpenItems(`Task: t.\n${OPEN_HEADING}\n- E1: Dave answered A; rollout pending\n- ${NEW}\nClosed: E2, E5, E6`, 6);
  assert.equal(last.malformed, false, JSON.stringify(last.shape));
  assert.deepEqual(parsed(last), parsed(first));
  assert.deepEqual(last.closed, [2, 5, 6]);
  assert.equal(last.note, first.note);
  // the 12-03 shape: bullets only, then the line ("- Closed: …" as a bullet reads the same)
  for (const [line, closed] of [['Closed: E2, E5, E6', [2, 5, 6]], ['- Closed: E2, E5, E6', [2, 5, 6]], ['Closed: none', []]]) {
    const t = takeOpenItems(`${OPEN_HEADING}\n- ${NEW}\n- Hank owes a reply\n${line}`, 6);
    assert.equal(t.malformed, false, line);
    assert.equal(t.closedLine, true, line);
    assert.deepEqual(t.closed, closed, line);
    assert.deepEqual(t.items, [NEW, 'Hank owes a reply'], line);
  }
});

test('trailing Closed: a Closed line between bullets; a bullet after it is a new bullet, an indented line after it is stray', () => {
  const t = takeOpenItems(`${OPEN_HEADING}\n- E3: smoke test ran, one failure left\n  on the EU shard\nClosed: E2\n- ${NEW}\n  still waiting`, 6);
  assert.equal(t.malformed, false, JSON.stringify(t.shape));
  assert.deepEqual(t.closed, [2]);
  assert.deepEqual([...t.replaced], [[3, 'smoke test ran, one failure left on the EU shard']]);
  assert.deepEqual(t.items, [`${NEW} still waiting`]);
  // the Closed line ends the bullet above it: an indented line right after it belongs to nothing (as before)
  const s = takeOpenItems(`${OPEN_HEADING}\n- ${NEW}\nClosed: E2\n  on the lock`, 6);
  assert.equal(s.malformed, true);
  assert.deepEqual(s.shape, [{ reason: 'stray non-bullet line', line: 'on the lock' }]);
  assert.deepEqual(s.items, [NEW]);
});

test('trailing Closed: a second Closed line is still a conflict, logged with the PR 55 reason, wherever the lines stand', () => {
  for (const sec of [`- ${NEW}\nClosed: E1\nClosed: none`, `Closed: E1\n- ${NEW}\nClosed: none`, `- ${NEW}\nClosed: E1\n- x\nClosed: E2`]) {
    const t = takeOpenItems(`${OPEN_HEADING}\n${sec}`, 6);
    assert.equal(t.malformed, true, sec);
    assert.deepEqual(t.shape.map((x) => x.reason), ['second Closed line'], sec);
  }
  // a trailing line that is not labels or none is still malformed too
  const v = takeOpenItems(`${OPEN_HEADING}\n- ${NEW}\nClosed: E1, E2 still pending`, 6);
  assert.deepEqual(v.shape, [{ reason: 'Closed value not labels or none', line: 'Closed: E1, E2 still pending' }]);
});

test('trailing Closed: end to end the named items close with no retry; an item updated and closed stays open', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- E1: Dave answered A; the rollout is still pending\n- ${NEW}\nClosed: E1, E2, E5, E6`;
  const { glm, calls } = glmSeq([answer]);
  const logs = [];
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV, log: (m) => logs.push(m) });
  assert.equal(calls.length, 1, 'no shape retry');
  assert.ok(!logs.some((l) => l.includes('not in the asked shape')), logs.join('\n'));
  assert.deepEqual(openOf(r).open, ['Dave answered A; the rollout is still pending', PREV[2], PREV[3], NEW]);
  // the same answer with the line first gives the same list
  const firstAnswer = `${BODY}\n${OPEN_HEADING}\nClosed: E1, E2, E5, E6\n- E1: Dave answered A; the rollout is still pending\n- ${NEW}`;
  const f = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([firstAnswer]).glm, layout: 3, archive: ARCH, openItems: PREV });
  assert.deepEqual(openOf(f).open, openOf(r).open);
  assert.deepEqual(f.stats.openItems, r.stats.openItems);
});

test('trailing Closed: a Closed line indented under a bullet may be its text, not a directive: malformed, nothing closes', async () => {
  // Codex r1: "confirm this mapping:\n  Closed: E2" must not silently close E2
  for (const sec of ['- ASKED: agent → Alice: confirm this proposed status mapping:\n  Closed: E2', '- E3: smoke test ran\n  Closed: E2',
    // Codex r2: a blank line between does not make it a directive (Markdown nests an indented block in the bullet)
    '- ASKED: agent → Alice: confirm the proposed status mapping below.\n\n      Closed: E2', '- E3: smoke test ran\n\n  Closed: E2']) {
    const t = takeOpenItems(`${OPEN_HEADING}\n${sec}`, 6);
    assert.equal(t.malformed, true, sec);
    assert.deepEqual(t.shape, [{ reason: 'Closed line indented under a bullet', line: 'Closed: E2' }], sec);
  }
  // before every bullet, an indented Closed line reads as before; after them, one at the margin is a directive
  for (const sec of ['  Closed: E2\n- x', '- x\n\nClosed: E2', '- none\n  Closed: E2']) assert.equal(takeOpenItems(`${OPEN_HEADING}\n${sec}`, 6).malformed, false, sec);
  // end to end: the shape retry is asked; if it comes back the same, E2 stays and so does every carried item
  const bad = `${BODY}\n${OPEN_HEADING}\n- ASKED: agent → Alice: confirm this proposed status mapping:\n  Closed: E2`;
  const { glm, calls } = glmSeq([bad]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV });
  assert.equal(calls.length, 2, 'one shape correction');
  assert.ok(openOf(r).open.includes(PREV[1]), 'E2 not closed');
  assert.deepEqual(openOf(r).open.slice(0, PREV.length), PREV);
});

test('trailing Closed: the Codex r4 conflict end to end: a second Closed line closes nothing even if the retry repeats it', async () => {
  const bad = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- ${NEW}\nClosed: none`;
  const { glm, calls } = glmSeq([bad]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV });
  assert.equal(calls.length, 2, 'one shape correction');
  assert.deepEqual(openOf(r).open.slice(0, PREV.length), PREV, 'E1 kept');
});

test('trailing Closed: a correction that ends in "- Closed: E2" closes E2 through the corrected answer', async () => {
  const bad = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nNo further actions.`;
  const good = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\n- Closed: E2`;
  const { glm, calls } = glmSeq([bad, good]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV });
  assert.equal(calls.length, 2);
  assert.deepEqual(openOf(r).open, [PREV[0], ...PREV.slice(2), NEW]);
});

test('trailing Closed: a correction holding only the section, ending in "- Closed: E2", is spliced into the first notes', async () => {
  // Codex r2: the splice path (saved section into the earlier answer) authorizes a trailing Closed line too
  const bad = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nNo further actions.`;
  const section = `${OPEN_HEADING}\n- ${NEW}\n- Closed: E2`;
  const { glm, calls } = glmSeq([bad, section]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV });
  assert.equal(calls.length, 2);
  assert.deepEqual(openOf(r).open, [PREV[0], ...PREV.slice(2), NEW]);
  assert.ok(JSON.stringify(r.blocks[0]).includes('checked PR #41 three times'), 'the first answer\'s notes survive');
});
