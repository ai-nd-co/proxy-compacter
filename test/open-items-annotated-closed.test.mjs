// A Closed line whose labels carry a note in parentheses: GLM kept writing "Closed: E73, E85
// (partly: …)" after the prompt said not to, and each one cost a full retry. Now a bare label closes its item, a label
// with one note closes nothing (the item stays as it was) and one log line names them; anything else on the line is still
// malformed with its PR 55 reason. The three line shapes are from the 12-03 logs, trimmed; every other fixture is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, takeOpenItems, closedEntries, standAlone, isOpenItem, OPEN_HEADING } from '../src/compactor.mjs';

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
const run = (answer, opts = {}) => { const { glm, calls } = glmSeq([answer]); const logs = []; const ms = span();
  return compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV, log: (m) => logs.push(m), ...opts }).then((r) => ({ r, logs, calls })); };

// three invented Closed lines in the shape notes write them: bare labels mixed with labels annotated in parentheses
const REAL = [
  ['Closed: E33, E41, E58, E11 (partly: #2741 and the old cron cleanup still not reviewed)', [33, 41, 58], ['E11']],
  ['Closed: E29, E31, E38 (load run, lint gate on track), E39 (smoke check done; config switch still undecided)', [29, 31], ['E38', 'E39']],
  ['Closed: E73, E83, E85 (partly: beta flag not yet on), E78 (REQ-7213 plan approved; REQ-7385 already), E87, E90 (partly: the canary deploy)',
    [73, 83, 87], ['E85', 'E78', 'E90']],
];

test('annotated Closed: the three lines close only their bare labels and keep the annotated ones', () => {
  for (const [line, closed, annotated] of REAL) {
    for (const placed of [`${line}\n- ${NEW}`, `- ${NEW}\n${line}`, `- ${NEW}\n- ${line}`]) {
      const t = takeOpenItems(`Task: t.\n${OPEN_HEADING}\n${placed}`, 95);
      assert.equal(t.malformed, false, `${placed} ${JSON.stringify(t.shape)}`);
      assert.equal(t.closedLine, true, placed);
      assert.deepEqual(t.closed, closed, placed);
      assert.deepEqual(t.annotated, annotated, placed);
      assert.deepEqual(t.unknown, [], placed);
      assert.deepEqual(t.items, [NEW], placed);
      assert.equal(t.note, 'Task: t.', placed);
    }
  }
  // a line of bare labels returns exactly the fields it always did (no `annotated` key)
  assert.equal('annotated' in takeOpenItems(`${OPEN_HEADING}\nClosed: E1, E2\n- a`, 3), false);
  // a label with a note past the carried ones is unknown, as a bare one is; a label both bare and annotated stays open
  const u = takeOpenItems(`${OPEN_HEADING}\nClosed: E1, E9 (done), E2, E2 (partly: half)\n- a`, 3);
  assert.deepEqual([u.malformed, u.closed, u.annotated, u.unknown], [false, [1], ['E2'], ['E9']]);
  // spacing and a final full stop as the bare grammar allows them
  const s = takeOpenItems(`${OPEN_HEADING}\nClosed: E1(partly) ,E2 , E3 ( waits on Bob ).\n- a`, 3);
  assert.deepEqual([s.malformed, s.closed, s.annotated], [false, [2], ['E1', 'E3']]);
});

test('annotated Closed: every other shape is still malformed with its PR 55 reason, and closes nothing', () => {
  const NV = 'Closed value not labels or none';
  const cases = [
    ['Closed: the rollout and the review are done', [NV]],
    ['Closed: E1, E2 still pending', [NV]],
    ['Closed: none (E2 still pending)', [NV]],
    ['Closed: E1 (partly (the EU shard) left)', [NV]],
    ['Closed: E1 (partly: the EU shard', [NV]],
    ['Closed: E1 partly: the EU shard)', [NV]],
    ['Closed: E1 (partly) and E2 is done', [NV]],
    ['Closed: E1 (partly) done, E2', [NV]],
    ['Closed: E1 (partly) (the EU shard)', [NV]],
    ['Closed: E1 ()', [NV]],
    ['Closed: E1,', [NV]],
    // Codex r1: a "(" inside a note, and a space before the final full stop (rejected by the bare grammar too)
    ['Closed: E1 (partly: EU (staging), E2', [NV]],
    ['Closed: E1, E2 .', [NV]],
    ['Closed: E2, E1 (partly) .', [NV]],
    ['Closed: E1 ( ), E2', [NV]],
    ['Closed: (partly) E1', [NV]],
    ['Closed: E1\nClosed: E2 (partly)', ['second Closed line']],
    ['Closed: E2 (partly)\nClosed: E1', ['second Closed line']],
    ['- E3: smoke test ran\n  Closed: E1, E2 (partly)', ['Closed line indented under a bullet']],
  ];
  for (const [sec, reasons] of cases) {
    const t = takeOpenItems(`${OPEN_HEADING}\n${sec}\n- a`, 3);
    assert.equal(t.malformed, true, sec);
    assert.deepEqual(t.shape.map((x) => x.reason), reasons, sec);
    if (reasons[0] === NV) { assert.deepEqual(t.closed, [], sec); assert.equal('annotated' in t, false, sec); }
    // the value of the first Closed line parses only where the reason is not about the value
    assert.equal(closedEntries(sec.match(/Closed:\s*(.*)/)[1]) === null, reasons[0] === NV, sec);
  }
});

test('annotated Closed: end to end the bare labels close, the annotated items stay unchanged, one log line, no retry', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nClosed: E2, E3 (partly: run on the EU shard only), E6, E5 (Gina sent half the numbers)`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 1, 'no shape retry');
  assert.ok(!logs.some((l) => l.includes('not in the asked shape')), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('directive rule does not authorize')), logs.join('\n'));
  assert.equal(logs.filter((l) => l.includes('annotated label')).length, 1, logs.join('\n'));
  assert.ok(logs.includes('open items: Closed line had 2 annotated label(s) (E3, E5); kept open'), logs.join('\n'));
  assert.deepEqual(openOf(r).open, [PREV[0], PREV[2], PREV[3], PREV[4], NEW]);
  assert.equal(r.stats.openItems.closed, 2);
  // the Closed line is not moved into the notes (nothing was filtered from it)
  assert.ok(!JSON.stringify(r.blocks[0]).includes('(not an open item) Closed'), 'no rewritten Closed line');
});

test('annotated Closed: an annotated label also updated by "- E n:" keeps the update; update and close interplay unchanged', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- E1: Dave answered A; the rollout is still pending\n- E4: Frank reviewed half\nClosed: E1 (partly: rollout pending), E2, E4\n- ${NEW}`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 1);
  assert.ok(logs.includes('open items: Closed line had 1 annotated label(s) (E1); kept open'), logs.join('\n'));
  // E1 annotated + updated: the update; E4 bare + updated: open with its update (as before); E2 closed
  assert.deepEqual(openOf(r).open, ['Dave answered A; the rollout is still pending', PREV[2], 'Frank reviewed half', PREV[4], PREV[5], NEW]);
});

test('annotated Closed: an annotated item nobody updates ages like any carried item and leaves at the age limit', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nClosed: E1 (partly: half the change reviewed), E2`;
  const { r } = await run(answer, { openItems: PREV.slice(0, 2), openAges: [1, 0], openMaxAge: 3 });
  assert.deepEqual([openOf(r).open, openOf(r).ages], [[PREV[0], NEW], [2, 0]]);
  const { r: out } = await run(answer, { openItems: PREV.slice(0, 2), openAges: [2, 0], openMaxAge: 3 });
  assert.deepEqual(openOf(out).open, [NEW], 'aged out at the limit');
});

test('annotated Closed: a section malformed for another reason stays all-or-nothing; no annotated log line', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nClosed: E2, E3 (partly)\nNo further actions.`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 2, 'one shape correction');
  assert.ok(!logs.some((l) => l.includes('annotated label')), logs.join('\n'));
  assert.deepEqual(openOf(r).open.slice(0, PREV.length), PREV, 'nothing closed');
});

test('annotated Closed: a label inside a note is no closure; the directive rule leaves such a line as written', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- ${NEW}\nClosed: E2, E3 (waits on E2's export, and E4)`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 1);
  assert.ok(!logs.some((l) => l.includes('directive rule does not authorize')), logs.join('\n'));
  assert.ok(!JSON.stringify(r.blocks[0]).includes('(not an open item) Closed'), 'no rewritten Closed line');
  assert.deepEqual(openOf(r).open, [PREV[0], ...PREV.slice(2), NEW]);
});

test('annotated Closed (Codex r1): a long note that fails to match is rejected in linear time', () => {
  for (const n of [50000, 200000]) {
    const v = `E1 (${'a'.repeat(n)}) pending`;
    const t0 = process.hrtime.bigint();
    assert.equal(closedEntries(v), null);
    assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 250, `${n} chars`);
  }
});

test('annotated Closed (Codex r1): a cross-reference as the note is not removed from the Closed line, so it closes nothing', async () => {
  const answer = `${BODY} (see NOTES 3)\n${OPEN_HEADING}\n- ${NEW}\nClosed: E1 (see NOTES 3), E2`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 1);
  assert.ok(logs.includes('open items: Closed line had 1 annotated label(s) (E1); kept open'), logs.join('\n'));
  assert.deepEqual(openOf(r).open, [PREV[0], ...PREV.slice(2), NEW]);
  assert.ok(!JSON.stringify(r.blocks[0]).includes('see NOTES'), 'still removed from the notes');
});

test('annotated Closed (Codex r1): an indented annotated Closed line under a bullet stays malformed through the directive rule', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n- Alice owes Bob a reply\n  Closed: E1 (partly), E2`;
  const { r, logs, calls } = await run(answer);
  assert.equal(calls.length, 2, 'one shape correction');
  assert.ok(!logs.some((l) => l.includes('annotated label')), logs.join('\n'));
  assert.deepEqual(openOf(r).open.slice(0, PREV.length), PREV, 'nothing closed');
});

test('annotated Closed (Codex r2): cross-reference cleanup never makes a Closed line of labels; elsewhere it works as before', async () => {
  // a bullet that would read as a Closed line once its cross-references go stays as written (a new item, closing nothing)
  const answer = `${BODY}\n${OPEN_HEADING}\n- (see NOTES 3) Closed: E1 (see NOTES 4), E2`;
  const { r } = await run(answer);
  assert.deepEqual(openOf(r).open.slice(0, PREV.length), PREV, 'nothing closed');
  assert.equal(standAlone('- (see NOTES 3) Closed: E1, E2', 'x'), '- (see NOTES 3) Closed: E1, E2');
  // not labels once cleaned: cleaned as any line ("Closed: PR #41" under another heading, "Closed: none")
  assert.equal(standAlone('## Review\n- Closed: PR #41 (see NOTES 3)', 'x'), '## Review\n- Closed: PR #41');
  assert.equal(standAlone('Closed: none (see NOTES 2)', 'x'), 'Closed: none');
  // a line that held only a cross-reference goes with its line break, as before
  assert.equal(standAlone('Deploy done.\n(see NOTES 2)\nNext.', 'x'), 'Deploy done.\nNext.');
});

test('annotated Closed (Codex r2): a valid line written "- Closed: …" or with a final full stop is not rewritten', async () => {
  for (const line of ['Closed: E2, E1 (partly: rollout pending).', '- Closed: E2, E1 (partly: rollout pending)', '- Closed: E2, E5.']) {
    const { r, logs, calls } = await run(`${BODY}\n${OPEN_HEADING}\n- ${NEW}\n${line}`);
    assert.equal(calls.length, 1, line);
    assert.ok(!logs.some((l) => l.includes('directive rule does not authorize')), `${line}\n${logs.join('\n')}`);
    assert.ok(!JSON.stringify(r.blocks[0]).includes('(not an open item)'), line);
    assert.equal(openOf(r).open.includes(PREV[1]), false, line);
  }
});

test('annotated Closed (Codex r2): many labels and many cross-references stay linear', () => {
  const many = Array.from({ length: 15000 }, (_, i) => `E${i + 1} (x)`).join(', ');
  let t0 = process.hrtime.bigint();
  assert.equal(takeOpenItems(`${OPEN_HEADING}\nClosed: ${many}\n- a`, Infinity).annotated.length, 15000);
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500, 'takeOpenItems');
  const refs = `Closed: E1 (${'see NOTES 3, '.repeat(10000)}still pending)`;
  t0 = process.hrtime.bigint();
  standAlone(refs, 'x');
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500, 'standAlone');
});

test('annotated Closed (Codex r3): cleanup never unmakes a Closed line of labels; elsewhere it still spans lines as before', () => {
  // two references as the whole note: left as written (the note stays a note), not "E1 ()"
  assert.equal(standAlone('Closed: E1 (see NOTES 3, see NOTES 4), E2', 'x'), 'Closed: E1 (see NOTES 3, see NOTES 4), E2');
  // a reference wrapped over two lines is removed as one, as the note-wide cleanup always did
  assert.equal(standAlone(`${OPEN_HEADING}\nClosed: E2\n- E1: staging still pending (\nsee NOTES 3)`, 'x'), `${OPEN_HEADING}\nClosed: E2\n- E1: staging still pending`);
  assert.equal(standAlone('Pushed c5d29f8 (later shown unmeasured, see NOTES 3).', 'material'), 'Pushed c5d29f8 (later shown unmeasured).');
});
