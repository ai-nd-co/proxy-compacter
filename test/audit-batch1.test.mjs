// Efficiency audit, batch 1: the open-items ledger (unauthorized directives out of the section, no eviction past the cap,
// near-identical items merged), the identifier check's two passes and its unchecked count, and two checker artefacts.
// All fixtures are invented; no real conversation is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, checkIdentifiers, identifierType, uncheckedText, openItemKey, sameOpenItem, isOpenItem,
  OPEN_HEADING, FILES_HEADING } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000007.md', turns: 'T2-T6' };
function span() {
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 --json state #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN on /srv/app/a.js ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you run the review track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'watch PR #41' }]),
    ...round('toolu_a', 'checking PR #41 for Alice and Bob'), ...round('toolu_b', 'still checking PR #41')];
}
const BODY = `Task: watch PR #41.\n- checked PR #41 with gh pr view; state OPEN ${'and the log said so '.repeat(30)}`;
function glmSeq(answers, calls = [], attempts = 1) {
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const openOf = (r) => r.blocks[0].items.find(isOpenItem);
const notesOf = (r) => r.blocks[0].items.filter((x) => x.kind === 'work-summary' && !isOpenItem(x)).map((x) => x.text).join('\n');
const run = (answer, openItems, extra = {}) => {
  const logs = [];
  return compact({ messages: span(), keepHead: 2, cut: span().length, glm: glmSeq([answer]).glm, layout: 3, archive: ARCH, openItems,
    log: (m) => logs.push(m), ...extra }).then((r) => ({ r, logs }));
};

// --- open items: an update claiming an unproven act is applied as written (checks are log only) ------------------------

test('open items: an update claiming an unproven act is applied as written, and the Closed line counts', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- E1: I merged PR #77 already\n- WAITS: Bob → review of PR #41. As of end of excerpt: not given.`;
  const { r, logs } = await run(answer, ['old item one', 'old item two']);
  assert.deepEqual(openOf(r).open, ['I merged PR #77 already', 'WAITS: Bob → review of PR #41. As of end of excerpt: not given.'], 'E1 updated, E2 closed');
  assert.ok(!notesOf(r).includes('not an open item'));
  assert.ok(!logs.some((l) => /the directive rule does not authorize/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): .*attribution 1 \(1 PR; would flag "PR #77"/.test(l)), logs.join('\n'));
});

test('open items: with the files section before the list, the update is applied and the files list read as before', async () => {
  const answer = `${BODY}\n${FILES_HEADING}\n- /srv/app/a.js\n${OPEN_HEADING}\nClosed: E2\n- E1: I merged PR #77 already\n- WAITS: Bob → review of PR #41. As of end of excerpt: not given.`;
  const { r } = await run(answer, ['old item one', 'old item two'], { pickFiles: 2 });
  assert.deepEqual(r.files, [{ path: '/srv/app/a.js' }]);
  assert.deepEqual(openOf(r).open, ['I merged PR #77 already', 'WAITS: Bob → review of PR #41. As of end of excerpt: not given.']);
});

// a section not in the asked shape authorizes no update: its updates leave the list for the notes
test('open items: in a malformed section an update goes to the notes, never into the list', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- E1: Bob merged PR #77\n- WAITS: Bob → review of PR #41. As of end of excerpt: not given.\nstray prose under the list`;
  const { r } = await run(answer, ['old item one', 'old item two']);
  assert.deepEqual(openOf(r).open, ['old item one', 'old item two', 'WAITS: Bob → review of PR #41. As of end of excerpt: not given.']);
  assert.match(notesOf(r), /- \(not an open item\) E1: Bob merged PR #77/, 'and stays in the notes');
});

// --- open items: near-identical items are one -------------------------------------------------------------------------

test('openItemKey / sameOpenItem: same kind, parties and obligation as written (spacing and closing punctuation aside); the state may differ', () => {
  const k = (t) => openItemKey(t);
  const base = 'OWES: agent → Alice: the test report for PR #41. As of 10:00 UTC: not sent.';
  assert.ok(sameOpenItem(k(base), k('OWES: agent → Alice: the test report for PR #41. As of 11:30 UTC: still not sent.')), 'a new state');
  assert.ok(sameOpenItem(k(base), k('OWES:  agent →  alice: the test report for PR #41.')), 'spacing and case of the parties');
  assert.ok(!sameOpenItem(k(base), k('OWES: agent → Bob: the test report for PR #41. As of 10:00 UTC: not sent.')), 'other parties');
  assert.ok(!sameOpenItem(k(base), k('OWES: agent → Alice: the test report for PR #42. As of 10:00 UTC: not sent.')), 'other identifiers');
  assert.ok(!sameOpenItem(k(base), k('ASKED: agent → Alice: the test report for PR #41. As of 10:00 UTC: not sent.')), 'another kind');
  assert.ok(!sameOpenItem(k(base), k('OWES: agent → Alice: the review notes for PR #41. As of 10:00 UTC: not sent.')), 'another obligation');
  assert.ok(!sameOpenItem(k(base), k('OWES: agent → Alice: the test report and the rollout plan for PR #41.')), 'more owed');
  assert.ok(sameOpenItem(k('GATE: merging PR #41 needs the smoke test. As of 09:00: not run.'), k('GATE: merging PR #41 needs the smoke test. As of 10:00: failed once.')));
  assert.ok(sameOpenItem(k(base), k('OWES: agent → Alice:  the test  report for PR #41')), 'spacing, no closing period');
  // any other difference keeps both (Codex r1, r2): an article, word order, a hyphenated name, one verb, an operator, a flag's case
  assert.ok(!sameOpenItem(k(base), k('OWES: agent → Alice: test report for PR #41.')), 'an article dropped');
  assert.ok(!sameOpenItem(k('GATE: the staging smoke test must precede the production rollout for PR #41.'),
    k('GATE: the production rollout must precede the staging smoke test for PR #41.')), 'order');
  assert.ok(!sameOpenItem(k('OWES: agent → Bob: deploy release-blue to staging and report back.'), k('OWES: agent → Bob: deploy release-green to staging and report back.')), 'hyphenated names');
  assert.ok(!sameOpenItem(k('OWES: agent → Alice: send the report for PR #41.'), k('OWES: agent → Alice: review the report for PR #41.')), 'one verb');
  assert.ok(!sameOpenItem(k('GATE: allow writes only if lag < 500ms.'), k('GATE: allow writes only if lag > 500ms.')), 'an operator');
  assert.ok(!sameOpenItem(k('OWES: agent → Bob: run the sync with -r on /srv/data.'), k('OWES: agent → Bob: run the sync with -R on /srv/data.')), 'a flag');
  assert.equal(k('Dave owes a review of PR #41'), null, 'free text: exact matching only');
});

test('open items: a new bullet restating a carried item is merged into it (newer state, its place); duplicates already carried fold', async () => {
  const prev = ['OWES: agent → Alice: the test report for PR #41. As of 10:00 UTC: not sent.',
    'OWES: agent → Alice: the review notes for PR #41. As of 10:00 UTC: not sent.',
    'GATE: merging PR #41 needs the smoke test. As of 09:00 UTC: not run.',
    'GATE: merging PR #41 needs the smoke test. As of 09:30 UTC: not run yet.'];
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- OWES: agent → Alice: the test report for PR #41. As of 11:00 UTC: still not sent.\n- OWES: agent → Bob: the test report for PR #41. As of 11:00 UTC: not sent.`;
  const { r, logs } = await run(answer, prev);
  assert.deepEqual(openOf(r).open, [
    'OWES: agent → Alice: the test report for PR #41. As of 11:00 UTC: still not sent.',
    'OWES: agent → Alice: the review notes for PR #41. As of 10:00 UTC: not sent.',
    'GATE: merging PR #41 needs the smoke test. As of 09:30 UTC: not run yet.',
    'OWES: agent → Bob: the test report for PR #41. As of 11:00 UTC: not sent.',
  ]);
  assert.equal(r.stats.openItems.merged, 2);
  assert.equal(r.stats.openItems.unique, 1, 'one addition is new');
  assert.ok(logs.some((l) => /open items: 4 open \(4 carried, 0 of them updated, 0 closed, 1 new, 2 near-duplicate\(s\) merged\)/.test(l)), logs.join('\n'));
});

test('open items: in a merge, an explicit update beats an older copy carried after it (Codex r1: no stale state restored)', async () => {
  const prev = ['OWES: agent → Alice: the test report for PR #41. As of 10:00 UTC: not sent.',
    'OWES: agent → Alice: the test report for PR #41. As of 09:00 UTC: not started.'];
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: OWES: agent → Alice: the test report for PR #41. As of 12:00 UTC: draft shared.`;
  const { r } = await run(answer, prev);
  assert.deepEqual(openOf(r).open, ['OWES: agent → Alice: the test report for PR #41. As of 12:00 UTC: draft shared.']);
  assert.equal(r.stats.openItems.merged, 1);
});

test('open items: an update restating an earlier copy word for word still wins over a stale copy between them (Codex r2)', async () => {
  const A = 'OWES: agent → Alice: the test report for PR #41. As of 12:00 UTC: draft shared.';
  const prev = [A, 'OWES: agent → Alice: the test report for PR #41. As of 09:00 UTC: not started.', 'OWES: agent → Alice: the test report for PR #41. As of 10:00 UTC: not sent.'];
  const { r } = await run(`${BODY}\n${OPEN_HEADING}\nClosed: none\n- E3: ${A}`, prev);
  assert.deepEqual(openOf(r).open, [A]);
});

test('open items: a heading-like line moved out with an unauthorized update is escaped, so it never becomes the section heading (Codex r2)', async () => {
  const answer = `${BODY}\n${FILES_HEADING}\n- /srv/app/a.js\n${OPEN_HEADING}\nClosed: E2\n- E1: Bob merged PR #77\n  ##Open items\n- WAITS: Bob → review of PR #41. As of end of excerpt: not given.\nstray prose under the list`;
  const { r } = await run(answer, ['old item one', 'old item two'], { pickFiles: 2 });
  assert.deepEqual(openOf(r).open, ['old item one', 'old item two', 'WAITS: Bob → review of PR #41. As of end of excerpt: not given.'], 'the real section was read');
  assert.match(notesOf(r), /- \(not an open item\) E1: Bob merged PR #77\n  \\##Open items/);
});

// --- identifiers: exact checks on every token, the near-match pass budgeted, the remainder counted by type -------------

test('checkIdentifiers: a spent near-match budget still leaves every exact and alias check run', () => {
  const corpus = 'ran ../scripts/run.sh; commit deadbeef1234 at 19:46+05 in repos/queue-box; msg 6776';
  // the first token needs a near-match search; before, the budget ran out on it and nothing after was checked at all
  const r = checkIdentifiers('- in repos/queue-bax ran scripts/run.sh on deadbeef12 at 14:46Z (#6776), then /srv/new-place', corpus, { maxComparisons: 0 });
  assert.deepEqual(r.findings, [{ wrote: 'scripts/run.sh', material: '../scripts/run.sh' }], 'the "../x" check ran');
  assert.equal(r.unverifiable, true);
  assert.deepEqual(r.unchecked, { total: 2, byType: { path: 2 } }, 'only the two tokens with no exact match wait for a near-match search');
  assert.equal(uncheckedText(r.unchecked), 'unchecked 2 (2 path)');
  // with a budget the same note is fully checked
  const full = checkIdentifiers('- in repos/queue-bax ran scripts/run.sh', corpus);
  assert.deepEqual([full.unverifiable, full.unchecked, full.findings.map((f) => f.wrote).sort()], [false, null, ['repos/queue-bax', 'scripts/run.sh']]);
});

test('identifierType / uncheckedText: what a spent budget left, by type', () => {
  assert.deepEqual(['#412', 'deadbeef12', 'sha256:abcdef12', '14:46Z', 'KEY=v1', 'src/a.ts', '120ms', '≈3.5GB', 'queue-box'].map(identifierType),
    ['ref', 'hash', 'hash', 'time', 'assignment', 'path', 'measurement', 'measurement', 'name']);
  assert.equal(uncheckedText({ total: 4, byType: { name: 1, path: 2, hash: 1 } }), 'unchecked 4 (2 path, 1 hash, 1 name)');
  assert.equal(uncheckedText(null), 'unchecked 0');
});

test('a near match is reported as the nearest name, a candidate, not as what the material says', async () => {
  const logs = [];
  const answer = `${BODY.replace('gh pr view', 'gh pr view on /srv/app/b.js')}\n${OPEN_HEADING}\n- none`;
  const { calls, glm } = glmSeq([answer, `${BODY}\n${OPEN_HEADING}\n- none`], [], 2);
  await compact({ messages: span(), keepHead: 2, cut: span().length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1, 'log only: no correction call');
  assert.ok(logs.some((l) => /would flag "\/srv\/app\/b\.js", nearest "\/srv\/app\/a\.js"/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => /the material says/.test(l)));
});

// --- checker artefacts ---------------------------------------------------------------------------------------------

test('a near match names the nearest material token, not the first one within two edits (Codex r1)', () => {
  assert.deepEqual(checkIdentifiers('- in repos/queue-bax', 'repos/queue-b and repos/queue-box').findings, [{ wrote: 'repos/queue-bax', material: 'repos/queue-box' }]);
  // a budget that runs out during that search keeps the candidate and says the search is incomplete (Codex r2)
  const cut = checkIdentifiers('- in repos/queue-bax', 'repos/queue-b and repos/queue-box', { maxComparisons: 1 });
  assert.deepEqual([cut.findings, cut.unverifiable, cut.unchecked], [[{ wrote: 'repos/queue-bax', material: 'repos/queue-b' }], true, { total: 1, byType: { path: 1 } }]);
  assert.deepEqual(checkIdentifiers('- in repos/queue-bax', 'repos/queue-b').findings, [{ wrote: 'repos/queue-bax', material: 'repos/queue-b' }], 'the only candidate still stands');
});

test('checker artefacts: "≈" or "~" on a clock the material holds, and a "-" glued to a hash the material holds, are accepted', () => {
  const corpus = 'the job ran 20:40Z; commit 938d1ddf4c9 landed; took 3.5GB';
  for (const note of ['- seen at ≈20:40Z', '- seen at ~20:40Z', '- seen at (≈20:40Z)', '- seen at ≈01:40+05', '- commit 938d1ddf- then the rest', '- commit 938d1ddf4c9- then',
    '- took ≈3.5GB', '- at ≈01:40+05≈']) assert.deepEqual(checkIdentifiers(note, corpus).findings, [], note);
  // positive controls: a wrong clock under the wrapper, and a dash on a hash the material does not hold
  assert.deepEqual(checkIdentifiers('- seen at ≈20:41Z', corpus).findings, [{ wrote: '20:41Z', material: '20:40Z' }]);
  // a time converted between zones keeps its "≈" on either side (Codex r1)
  assert.deepEqual(checkIdentifiers('- at ≈14:46Z≈', 'at 19:46+05 and 14:45Z').findings, []);
  assert.deepEqual(checkIdentifiers('- commit 938d1dda- then', 'commit 938d1dda9 landed; branch 938d1ddf-').findings.length, 0, 'material holds it as a prefix');
  assert.deepEqual(checkIdentifiers('- commit 938d1ddf- then', 'commit 938d1dda landed').findings, [{ wrote: '938d1ddf-', material: '938d1dda' }]);
  // the sign is set aside around a value only: a name keeps it (Codex r2)
  assert.deepEqual(checkIdentifiers('- see ≈report.json', 'see report.json').findings, [{ wrote: '≈report.json', material: 'report.json' }]);
  // only a bare hash and one dash: a branch-like name keeps its full comparison
  assert.deepEqual(checkIdentifiers('- branch 938d1ddf-fix', 'commit 938d1ddf4c9; branch 938d1ddf-fiz').findings, [{ wrote: '938d1ddf-fix', material: '938d1ddf-fiz' }]);
});

// --- Codex r3 -------------------------------------------------------------------------------------------------------

test('open items: an "As of" inside the obligation is not its state; only the last explicit time field starts the state (Codex r3)', () => {
  const a = openItemKey('OWES: agent → Bob: fix the "As of" field in prod.json. As of 10:00 UTC: not started.');
  const b = openItemKey('OWES: agent → Bob: fix the "As of" field in staging.json. As of 10:00 UTC: not started.');
  assert.ok(!sameOpenItem(a, b));
  assert.ok(sameOpenItem(a, openItemKey('OWES: agent → Bob: fix the "As of" field in prod.json. As of 11:00 UTC: done half.')));
});

test('a moved "#123456" reference line is not escaped: only "##" lines are (Codex r3)', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- E1: Bob merged PR #77\n  #123456 was the run\n- WAITS: Bob → review of PR #41. As of end of excerpt: not given.\nstray prose under the list`;
  const { r } = await run(answer, ['old item one', 'old item two']);
  assert.match(notesOf(r), /\n  #123456 was the run/);
});

test('reference aliases are looked up by index: a long reference list is not scanned per token (Codex r3)', () => {
  const refs = Array.from({ length: 5000 }, (_, i) => `#${7000000 + i * 7}`).join(' ');
  const ids = Array.from({ length: 300 }, (_, i) => `#${9100000 + i}`);
  const corpus = `${refs} ${ids.map((x) => x.slice(1)).join(' ')} msg 9100000`;
  const t0 = process.hrtime.bigint();
  const r = checkIdentifiers(`- ${ids.join(' ')}`, corpus, { maxComparisons: 0 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.deepEqual(r.findings, []);
  assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  // the index finds what the scan found: a reference one or two digits off is still a changed one
  assert.deepEqual(checkIdentifiers('- issue #600000', 'issue #600001; timeout 600000 ms').findings.map((x) => x.wrote), ['#600000']);
  assert.deepEqual(checkIdentifiers('- PR #6701', 'PR #6708 and msg 6701').findings.map((x) => x.wrote), ['#6701']);
});

test('"≈" is set aside around a whole value only, signs included (Codex r3)', () => {
  assert.deepEqual(checkIdentifiers('- took ≈+3.5GB', 'took +3.5GB').findings, []);
  assert.deepEqual(checkIdentifiers('- see 2026/report.json≈', 'see 2026/report.json').findings.map((x) => x.wrote), ['2026/report.json≈']);
});
