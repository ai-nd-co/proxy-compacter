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

for (const [name, answer, items] of [['a good list alone', `${OPEN_HEADING}\n- Alice owes a reply`, ['Alice owes a reply']], ['a list that is still wrong', `${OPEN_HEADING}\nNo list at all.`, null]]) {
  test(`only the open items were wrong, the correction answers with ${name}: the first notes are published, two calls in all`, async () => {
    const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- Alice owes a reply\nNo further actions.`, answer]);
    const logs = [], ms = span();
    const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
    assert.equal(calls.length, 2, logs.join('\n'));
    assert.ok(r.summary.includes(BODY.trim().slice(0, 200)), 'the first notes, word for word');
    if (items) for (const x of items) assert.ok(r.summary.includes(x));
    else assert.ok(logs.some((l) => /WARNING open items still incomplete after the correction; keeping the notes/.test(l)), logs.join('\n'));
  });
}
