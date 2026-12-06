// GLM's summary is kept as written (design decision): the identifier and attribution checks
// are log only. They never change the notes or the open items and never cause a GLM call; each part gets one journal
// line with counts and a few samples. COMPACT_CHECKS=off writes nothing. Fake GLM only, no network; invented fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, glmFromEnv, checksLine, isOpenItem, OPEN_HEADING } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000005.md', turns: 'T2-T4' };
const OWNER = '[id 10000001] please merge   the login fix\nand tell Alice';
// a part where this agent only READ PR #77 (gh pr view), never merged it, and worked in repos/queue-box
const span = () => [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: OWNER }]),
  msg('assistant', [{ type: 'text', text: "I'll tell Alice when PR #77 is merged." }, { type: 'tool_use', id: 'toolu_v', name: 'Bash', input: { command: 'cd repos/queue-box && gh pr view 77' } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_v', content: `repos/queue-box PR #77 state OPEN ${'log line '.repeat(300)}` }])];
const BODY = `Task: merge the login fix and tell Alice.\n- worked in repos/queue-bax on PR #77 ${'and read its state '.repeat(12)}\n- I merged PR #77 after the review.`;
const ITEMS = ['OWES: agent → Alice: the news that PR #77 merged. As of 10:00 UTC: I merged PR #77; not told yet.', 'I merged PR #77 and still owe Alice the note'];
const ANSWER = `${BODY}\n${OPEN_HEADING}\nClosed: none\n${ITEMS.map((x) => `- ${x}`).join('\n')}`;
function glmSeq(answers, extra = {}) {
  const calls = [];
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, ...extra, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const run = async (glm, openItems = ['WAITS: Bob → the release date. As of 09:00 UTC: no answer.']) => {
  const logs = [];
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems, ownerMatch: '\\[id 10000001\\]', log: (m) => logs.push(m) });
  return { r, logs, checks: logs.filter((l) => /checks \(log only/.test(l)) };
};
const notesOf = (r) => r.blocks[0].items.filter((x) => x.kind === 'work-summary' && !isOpenItem(x)).map((x) => x.text);

test('a miscopied identifier and an unproven "I merged" line: published byte-identical, exactly one GLM call, one log line', async () => {
  const { glm, calls } = glmSeq([ANSWER, `${BODY.replace('queue-bax', 'queue-box')}\n${OPEN_HEADING}\nClosed: none\n- none`]);
  const { r, logs, checks } = await run(glm);
  assert.equal(calls.length, 1, 'no corrective call');
  assert.deepEqual(notesOf(r), [BODY], 'the notes are GLM\'s text, byte for byte');
  assert.ok(!r.summary.includes('unverified') && !r.summary.includes('left out here') && !r.summary.includes('not an open item'));
  assert.equal(checks.length, 1, logs.join('\n'));
  assert.equal(checks[0], 'part 1/1: checks (log only, notes kept as written): identifiers 1 (1 path; would flag "repos/queue-bax", nearest "repos/queue-box"); attribution 3 (3 PR; would flag "PR #77" as this agent\'s act)');
  // the owner message stays verbatim
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'user' && x.text === OWNER));
});

test('open items with unproven claims are carried as written, next to the carried item', async () => {
  const { glm } = glmSeq([ANSWER]);
  const { r } = await run(glm);
  assert.deepEqual(r.blocks[0].items.find(isOpenItem).open, ['WAITS: Bob → the release date. As of 09:00 UTC: no answer.', ...ITEMS]);
  // and at the next compaction they are carried word for word until a Closed line names them
  const next = glmSeq([`${BODY}\n${OPEN_HEADING}\nClosed: none\n- none`]);
  const { r: r2 } = await run(next.glm, r.blocks[0].items.find(isOpenItem).open);
  assert.deepEqual(r2.blocks[0].items.find(isOpenItem).open, ['WAITS: Bob → the release date. As of 09:00 UTC: no answer.', ...ITEMS]);
  const closing = glmSeq([`${BODY}\n${OPEN_HEADING}\nClosed: E2\n- none`]);
  const { r: r3 } = await run(closing.glm, r.blocks[0].items.find(isOpenItem).open);
  assert.deepEqual(r3.blocks[0].items.find(isOpenItem).open, ['WAITS: Bob → the release date. As of 09:00 UTC: no answer.', ITEMS[1]], 'only an explicit close removes one');
});

test('COMPACT_CHECKS=off writes nothing; the notes are the same', async () => {
  const { glm, calls } = glmSeq([ANSWER], { checks: 'off' });
  const { r, logs } = await run(glm);
  assert.equal(calls.length, 1);
  assert.deepEqual(notesOf(r), [BODY]);
  assert.ok(!logs.some((l) => /checks|would flag|identifier|attribution/.test(l)), logs.join('\n'));
});

test('glmFromEnv: COMPACT_CHECKS is log by default, off only when it says off', (t) => {
  const saved = process.env.COMPACT_CHECKS;
  t.after(() => { if (saved === undefined) delete process.env.COMPACT_CHECKS; else process.env.COMPACT_CHECKS = saved; });
  delete process.env.COMPACT_CHECKS;
  assert.equal(glmFromEnv().checks, 'log');
  for (const [v, want] of [['off', 'off'], [' OFF ', 'off'], ['log', 'log'], ['', 'log'], ['0', 'log']]) {
    process.env.COMPACT_CHECKS = v;
    assert.equal(glmFromEnv().checks, want, JSON.stringify(v));
  }
});

test('checksLine: counts by type, at most three samples, never the sentence a claim stands in', () => {
  const corpus = 'repos/queue-box /srv/a1.md /srv/a2.md /srv/a3.md /srv/a4.md fa3bb6a1c9e3';
  const note = '- read /srv/b1.md /srv/b2.md /srv/b3.md /srv/b4.md in repos/queue-bax\n- I merged PR #12 with the secret plan.\n- Pushed fa3bb6a1dddd.';
  const line = checksLine('part 2/3', [note], [corpus], { ownRefs: new Set(['#900']) });
  assert.match(line, /^part 2\/3: checks \(log only, notes kept as written\): identifiers \d+ \(\d+ path(?:, \d+ \w+)*; would flag ("[^"]+", nearest "[^"]+"; ){2}"[^"]+", nearest "[^"]+"\); attribution 2 \(1 commit, 1 PR; would flag "PR #12", "fa3bb6a1dddd" as this agent's act\)$/);
  assert.ok(!line.includes('secret plan') && !line.includes('with the'), 'no sentence text');
  assert.equal(checksLine('part 1/1', ['- fine'], ['fine'], {}), 'part 1/1: checks (log only, notes kept as written): identifiers 0; attribution not checked (no write evidence)');
  // a long token is cut in the sample
  const long = `/srv/${'x'.repeat(100)}y`;
  const cutLine = checksLine("p", [`- ${long}`], [`/srv/${"x".repeat(100)}z`], {});
  assert.ok(cutLine.length < 280 && !cutLine.includes("x".repeat(40)) && !cutLine.includes("\n") && cutLine.includes("xy\", nearest"), cutLine);
});

test('a check that throws costs its log line, never the compaction', async () => {
  const { glm, calls } = glmSeq([ANSWER]);
  const logs = [];
  const ms = span();
  // a comparison budget no number compares with: the near-match search throws a TypeError
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], identifierMaxComparisons: Symbol('x'), log: (m) => logs.push(m) });
  assert.equal(calls.length, 1);
  assert.deepEqual(notesOf(r), [BODY]);
  assert.ok(logs.includes('part 1/1: checks (log only) failed: TypeError'), logs.join('\n'));
});

// --- Codex round 1 on this change ----------------------------------------------------------------------------------
const outcomes = (logs) => logs.filter((l) => / GLM call \S+ outcome: /.test(l)).map((l) => l.replace(/^.* GLM call /, ''));

test('Codex r1 #2: a later correction\'s quote never vouches for the earlier answer that is published', async () => {
  const quote = 'waiting for Alice on /srv/ops/runbook-v2.md';
  const long = `Example Persona [id 10000001]: ${'context '.repeat(400)} still ${quote} ${'tail '.repeat(400)}`;
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: `<channel source="watch" watch="hub" ts="t">\n${long}\n</channel>` }]),
    msg('assistant', [{ type: 'text', text: 'Reading /srv/ops/runbook-v1.md.' }, { type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/srv/ops/runbook-v1.md' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_r', content: `runbook ${'step '.repeat(500)}` }])];
  // the first answer names the hidden v2 path and says "- none"; its correction quotes the v2 path and is refused
  const first = `Task: t.\n- read /srv/ops/runbook-v1.md and /srv/ops/runbook-v2.md ${'and its steps '.repeat(20)}\n${OPEN_HEADING}\n- none`;
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    if (calls.length > 1) return { ok: false, status: 400, headers: { get: () => null }, async text() { return 'refused'; } };
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: first }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, ownerMatch: '\\[id 10000001\\]', archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 2);
  assert.ok(JSON.stringify(calls[1].messages).includes('runbook-v2.md'), 'setup: the correction showed the quote');
  assert.ok(r.summary.includes('/srv/ops/runbook-v2.md'), 'the first answer is published');
  assert.ok(logs.some((l) => /would flag "\/srv\/ops\/runbook-v2\.md"/.test(l)), logs.join('\n'));
});

test('Codex r1 #4: an item an earlier answer validated, carried although the returned list leaves it out, is checked too', async () => {
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading; I'll tell Alice when the files are read ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `git log: abc1234def ${'x'.repeat(5000)}` }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const files = Array.from({ length: 8 }, () => '- /srv/toolu_b.md').join('\n');
  const answers = [`Task: read.\n- read /srv/toolu_a.md\n## Files to re-read\n${files}`,
    `${OPEN_HEADING}\n- Alice owes a look at /srv/toolu_c.md`,
    `Task: read.\n- read /srv/toolu_a.md ${'and its contents '.repeat(12)}\n${OPEN_HEADING}\n- this agent owes Alice a message when the files are read\n## Files to re-read\n- /srv/toolu_b.md`];
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: answers[calls.length - 1] }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 3);
  assert.ok(r.blocks[0].items.find(isOpenItem).open.includes('Alice owes a look at /srv/toolu_c.md'), 'setup: the validated item is carried');
  assert.ok(logs.some((l) => /checks \(log only.*would flag "\/srv\/toolu_c\.md"/.test(l)), logs.join('\n'));
});

test('Codex r1 #5: a correction whose saved list is spliced into the earlier notes is a call used, not discarded', async () => {
  const list = `${OPEN_HEADING}\n${ITEMS.map((x) => `- ${x}`).join('\n')}\n- WAITS: Bob → the release note. As of 10:00 UTC: ${'not given yet, still waiting on it; '.repeat(12)}`;
  const { glm, calls } = glmSeq([BODY, list]);
  const { r, logs } = await run(glm);
  assert.equal(calls.length, 2);
  assert.ok(logs.some((l) => /mostly lists, no summary; keeping the earlier notes/.test(l)), `setup: the earlier notes are kept (${logs.join('\n')})`);
  assert.deepEqual(notesOf(r), [BODY]);
  assert.ok(r.blocks[0].items.find(isOpenItem).open.includes(ITEMS[0]), 'the correction\'s list is published');
  assert.deepEqual(outcomes(logs), ['1 outcome: used', '2 outcome: used']);
});

test('Codex r1 #6: a logger that throws on the checks line and on its failure line leaves the answer intact', async () => {
  const { glm, calls } = glmSeq([ANSWER]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [],
    log: (m) => { if (/checks \(log only/.test(m)) throw new Error('journal full'); } });
  assert.equal(calls.length, 1);
  assert.deepEqual(notesOf(r), [BODY]);
});
