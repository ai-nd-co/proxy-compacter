// Why an open-items section is "not in the asked shape": the log line names the reason and up
// to two offending lines, cut and single-line, so the prompt can be fixed from evidence. Diagnostics only: the ask, the
// retry and what a section yields stay as they were. All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, takeOpenItems, openShapeWhy, OPEN_HEADING } from '../src/compactor.mjs';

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
const lastText = (call) => JSON.stringify(call.messages.at(-1).content);

test('shape log: each malformed reason is recorded with the line that caused it', () => {
  const cases = [
    [`${OPEN_HEADING}\n- Alice owes a reply\nNo further actions.`, 0, 'stray non-bullet line', 'No further actions.'],
    [`${OPEN_HEADING}\nClosed: E1\nClosed: E2\n- x`, 3, 'second Closed line', 'Closed: E2'],
    // (a single Closed line after the bullets is no longer malformed: test/open-items-trailing-closed)
    [`${OPEN_HEADING}\n- Alice owes a reply\nClosed: E1\nClosed: none`, 3, 'second Closed line', 'Closed: none'],
    [`${OPEN_HEADING}\nClosed: E1, E2 still pending\n- x`, 3, 'Closed value not labels or none', 'Closed: E1, E2 still pending'],
    [`${OPEN_HEADING}\n- E2: Bob answered\n- E2: Bob answered again`, 3, 'duplicate E2 update', '- E2: Bob answered again'],
  ];
  for (const [note, prev, reason, line] of cases) {
    const t = takeOpenItems(note, prev);
    assert.equal(t.malformed, true, note);
    assert.deepEqual(t.shape[0], { reason, line }, note);
    const why = openShapeWhy(t.shape);
    assert.ok(why.includes(`${reason} ${JSON.stringify(line)}`), why);
  }
  // two reasons on one line (a second Closed line that is also not labels) are both named
  const t = takeOpenItems(`${OPEN_HEADING}\nClosed: E1\nClosed: maybe E2`, 3);
  assert.deepEqual(t.shape.map((s) => s.reason), ['second Closed line', 'Closed value not labels or none']);
});

test('shape log: a well-formed section returns exactly the fields it always did', () => {
  assert.deepEqual(takeOpenItems(`Task: t.\n${OPEN_HEADING}\nClosed: none\n- None.`, 2), { note: 'Task: t.', items: [], closed: [], unknown: [], closedLine: true, replaced: new Map(), malformed: false });
  assert.deepEqual(takeOpenItems(`Task: t.\n${OPEN_HEADING}\nClosed: E1, E3\n- E2: Bob answered.\n  Still gated\n- Carol owes x\n## Files to re-read\n- /a`, 3),
    { note: 'Task: t.\n## Files to re-read\n- /a', items: ['Carol owes x'], closed: [1, 3], unknown: [], closedLine: true, replaced: new Map([[2, 'Bob answered. Still gated']]), malformed: false });
  assert.deepEqual(takeOpenItems('Task: t.\n- x'), { note: 'Task: t.\n- x', items: null, closed: [], unknown: [], closedLine: false, replaced: new Map(), malformed: false });
  assert.equal(openShapeWhy(undefined), '');
  assert.equal(openShapeWhy([]), '');
});

test('shape log: long and multi-line offending text is cut to 160 chars and kept on one line; at most two samples', () => {
  const long = `Stray ${'x'.repeat(400)}`;
  const t = takeOpenItems(`${OPEN_HEADING}\n${long}\nsecond stray\nthird stray`, 0);
  const why = openShapeWhy(t.shape);
  const quoted = JSON.parse(why.match(/stray non-bullet line ("(?:[^"\\]|\\.)*")/)[1]);
  assert.equal(quoted.length, 160);
  assert.ok(quoted.endsWith('…'));
  assert.ok(why.includes('"second stray"'));
  assert.ok(!why.includes('third stray'), 'only two samples');
  assert.ok(why.endsWith('(+1 more)'), why);
  // control characters (as a line could carry them) never reach the log: no newline, CR, tab, escape or separator
  const dirty = openShapeWhy([{ reason: 'stray non-bullet line', line: 'a\nb\rc\td\u001b[31me\u2028f\u0085g' }]);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(dirty), dirty);
  assert.ok(!/\\[nrtu]/.test(dirty), `escapes, not spaces: ${dirty}`);
  assert.ok(dirty.includes('"a b c d [31me f g"'), dirty);
});

test('shape log: the log line names the reason and line; the ask names the shape only and wants the list alone', async () => {
  const prev = ['a owes b x', 'c owes d y'];
  const bad = `${BODY}\n${OPEN_HEADING}\n- Alice owes a reply\nNo further actions (marker-7Q).`;
  const good = `${BODY}\n${OPEN_HEADING}\n- Alice owes a reply`;
  const { glm, calls } = glmSeq([bad, good]);
  const logs = [];
  const ms = span();
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev, log: (m) => logs.push(m) });
  assert.equal(calls.length, 2, 'one corrective retry, as before');
  const line = logs.find((l) => l.includes('is not in the asked shape'));
  assert.ok(line, logs.join('\n'));
  assert.ok(line.endsWith(`"${OPEN_HEADING}" is not in the asked shape: stray non-bullet line "No further actions (marker-7Q)."`), line);
  const ask = `Your "${OPEN_HEADING}" section is not in the asked shape: it must hold only "- " bullets (a wrapped bullet indented under it), "- E3: …" updates, and one "Closed:" line with nothing but labels (or "Closed: none"). Rewrite the section in that shape.`;
  assert.ok(lastText(calls[1]).includes(JSON.stringify(`CORRECTION. ${ask} Your notes are kept as they are: answer with the "${OPEN_HEADING}" section alone`).slice(1, -1)), 'the ask is byte-identical');
  assert.ok(!lastText(calls[1]).includes('stray non-bullet line'), 'the reason is never sent to GLM');
  // the retry's error text (it can be thrown) keeps the bare reason, never what GLM wrote
  const retry = logs.find((l) => / retry 1 in /.test(l));
  assert.ok(retry && retry.includes(`(GLM's open items were incomplete ("${OPEN_HEADING}" is not in the asked shape))`), retry);
});

// Only the list was wrong: the notes stay whatever comes back, and only its list is taken.
const openOf = (r) => r.blocks[0].items.find((x) => Array.isArray(x.open))?.open ?? null;
const PREV = ['Alice owes a reply', 'Bob owes the report'];
const WRONG = `${BODY}\n${OPEN_HEADING}\n- Carol owes a review\nNo further actions.`;
const REWRITE = 'Task: another text altogether.\n- a second summary nobody asked for '.padEnd(1500, 'and more of it ');
for (const [name, answer, want, warned] of [
  ['a good list alone', `${OPEN_HEADING}\nClosed: E1\n- E2: Bob sent half of the report\n- Carol owes a second review`, ['Bob sent half of the report', 'Carol owes a second review'], false],
  ['a whole new summary with a good list', `${REWRITE}\n${OPEN_HEADING}\nClosed: E1\n- Carol owes a second review`, ['Bob owes the report', 'Carol owes a second review'], false],
  ['closures and nothing open, although the excerpt reads as having open items', `${OPEN_HEADING}\nClosed: E1\n- none`, ['Bob owes the report'], true],
  ['a list that is still wrong', `${OPEN_HEADING}\nNo list at all.`, null, true],
  ['a long list under another heading', `### Open items\n${'- Dave owes a very long answer to a question\n'.repeat(40)}`, null, true],
]) {
  test(`only the open items were wrong, the correction answers with ${name}: the first notes are published, two calls in all`, async () => {
    const { glm, calls } = glmSeq([WRONG, answer]);
    const logs = [], ms = span();
    const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: PREV, log: (m) => logs.push(m) });
    assert.equal(calls.length, 2, logs.join('\n'));
    assert.ok(r.summary.includes(BODY.trim()), 'the first notes, word for word');
    assert.ok(!/another text altogether|Dave owes/.test(r.summary), 'nothing but the list of the second answer');
    if (want) assert.deepEqual(openOf(r), want);
    else for (const x of PREV) assert.ok(openOf(r).includes(x), 'every carried item stays');
    assert.equal(logs.some((l) => /WARNING open items still incomplete after the correction; keeping the notes/.test(l)), warned, logs.join('\n'));
    assert.equal(logs.some((l) => /corrected open-items list joins the earlier notes/.test(l)), !!want, logs.join('\n'));
  });
}

for (const pickFiles of [3, 0]) test(`notes too short to publish without their wrong list are written again, not the list alone (file picks ${pickFiles})`, async () => {
  const { glm, calls } = glmSeq([`Task: watch.\n${OPEN_HEADING}\n- E2: ${'Bob said yes '.repeat(60)}\n- E2: Bob said no`, `${BODY}\n${OPEN_HEADING}\n- E2: Bob said no`]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, ...(pickFiles ? { pickFiles } : {}), archive: ARCH, openItems: PREV });
  assert.ok(lastText(calls[1]).includes('Rewrite the notes.'));
  assert.ok(r.summary.includes(BODY.trim()));
  assert.deepEqual(openOf(r), ['Alice owes a reply', 'Bob said no']);
});

test('a list that cannot join the notes is not counted as joined: the summary is asked for again', async () => {
  const { glm, calls } = glmSeq([`Task: watch.\n${OPEN_HEADING}\n- E2: ${'Bob said yes '.repeat(60)}\n- E2: Bob said no`, `${OPEN_HEADING}\nClosed: none\n- E2: Bob sent half of the report`,
    `${BODY}\n${OPEN_HEADING}\n- E2: Bob sent half of the report`]);
  const logs = [], ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: { ...glm, attempts: 3 }, layout: 3, pickFiles: 3, archive: ARCH, openItems: PREV, log: (m) => logs.push(m) });
  assert.equal(calls.length, 3, logs.join('\n'));
  assert.ok(r.summary.includes(BODY.trim()));
  assert.deepEqual(openOf(r), ['Alice owes a reply', 'Bob sent half of the report']);
});
