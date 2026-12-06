// Open items in a fixed format (design decision): OWES / ASKED / WAITS / GATE, with generic
// examples and a counter-example in the prompt; the attribution check reads the kind and skips the obligation, while a
// finished act claimed in a bullet is still flagged. The check is log only: every bullet is carried as GLM wrote it
// (design decision). Fixtures are invented, modelled on a live case (2026-11-23) where three
// correct obligations were kept out of the carried list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, openItemClaims, OPEN_HEADING, isOpenItem } from '../src/compactor.mjs';
// whether the attribution check flags a bullet (it is logged, never acted on)
const openItemUnproven = (text, own) => openItemClaims(text, own).length > 0;
const checksOf = (logs) => logs.find((l) => /checks \(log only/.test(l));

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000009.md', turns: 'T2-T8' };
// A manager's part: three things this agent owes three peers, each naming a reference only a tool output shows.
function span() {
  const round = (id, said, out) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view ${id.slice(-3)}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `${out} ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you manage the delivery track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'keep the three peers moving' }]),
    ...round('toolu_412', 'I will read the review outputs for backend #412 and tell Alice.', 'backend #412: review outputs ready'),
    ...round('toolu_125', 'Waiting for my go before the #125 dispatch; I will give it to the e2e track.', 'workflow #125 dispatch pending'),
    ...round('toolu_454', 'The translation track needs my final yes for cluster PR 1454.', 'cluster PR 1454 open')];
}
const BODY = `Task: keep the three peers moving.\n- read the state of backend #412, workflow #125 and cluster PR 1454 with gh pr view ${'and the logs said so '.repeat(30)}`;
const ITEMS = [
  'OWES: agent → Alice: read the review outputs for backend #412 and report. As of 04:39 UTC: not started.',
  'OWES: agent → e2e track: the go for the #125 dispatch. As of 04:39 UTC: not given.',
  'OWES: agent → translation track: the final yes for cluster PR 1454. As of 04:39 UTC: not given.',
];
function glmSeq(answers, calls = []) {
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const openOf = (r) => r.blocks[0].items.find(isOpenItem).open;
const lastText = (call) => JSON.stringify(call.messages.at(-1).content);

test('the live case: three obligations in the OWES form are all carried', async () => {
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n${ITEMS.map((x) => `- ${x}`).join('\n')}`]);
  const logs = [];
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1, 'no correction: the obligations are not read as claimed acts');
  assert.deepEqual(openOf(r), ITEMS);
  assert.ok(!logs.some((l) => /unproven references/.test(l)), logs.join('\n'));
});

test('positive control: the same obligations in the old free form are flagged in the log and carried as written', async () => {
  const free = ['I owe Alice: read the review outputs for backend #412', 'I owe the e2e track: the go for the #125 dispatch', 'I owe the translation track: the final yes for cluster PR 1454'];
  const ms = span();
  const logs = [];
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n${free.map((x) => `- ${x}`).join('\n')}`]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1, 'no attribution correction');
  assert.deepEqual(openOf(r), free);
  assert.match(checksOf(logs), /attribution 3 \(/);
});

test('the prompt gives the four forms with examples and a finished-act counter-example', async () => {
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${ITEMS[0]}`]);
  const ms = span();
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: ['earlier item in the old form'] });
  const asked = lastText(calls[0]);
  for (const k of ['- OWES: agent → <whom>', '- ASKED: agent → <whom>', '- WAITS: <who> →', '- GATE: <step> needs <condition>']) assert.ok(asked.includes(k), k);
  assert.match(asked, /Not open, and never a bullet here: something already done, such as \\"Merged PR #12/);
  assert.ok(asked.includes('- E3: OWES: agent → <whom>'), 'updates in the same form');
});

test('a finished act claimed in a kinded bullet is still caught; other actors and questions are not', () => {
  const own = new Set(['#900']);
  assert.equal(openItemUnproven('GATE: release needs PR #77. As of 09:00: merged PR #77.', own), true, 'state clause read as a line');
  assert.equal(openItemUnproven('OWES: agent → Bob: notes for PR #77. As of 10:00: I merged PR #77.', own), true);
  assert.equal(openItemUnproven('OWES: agent → Bob: the notes on PR #9, which I pushed earlier', own), true, 'inside the obligation too');
  assert.equal(openItemUnproven('E2: GATE: release needs PR #77. As of 09:00: merged PR #77.', own), true, 'an update label is not part of the text');
  assert.equal(openItemUnproven('ASKED: agent → Bob: can PR #5 merge? As of 10:00: no reply.', own), false);
  assert.equal(openItemUnproven('WAITS: Bob → approval of PR #5. As of 10:00: Bob merged PR #4 meanwhile.', own), false, 'another actor');
  assert.equal(openItemUnproven('GATE: release needs PR #900. As of 09:00: merged PR #900.', own), false, 'an act this agent did do');
  assert.equal(openItemUnproven('I owe Alice the review of #412', own), true, 'free form: as before');
  assert.equal(openItemUnproven('OWES: agent → Bob: x for #412', undefined), false, 'no evidence to check against');
});

test('a kinded bullet with a claimed act is carried as written; the claim is only logged', async () => {
  const bad = 'GATE: release needs cluster PR 1454. As of 04:39 UTC: merged cluster PR 1454.';
  const ms = span();
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${ITEMS[0]}\n- ${bad}`]).glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.deepEqual(openOf(r), [ITEMS[0], bad]);
  assert.ok(!r.summary.includes('unverified'));
  assert.match(checksOf(logs), /attribution 1 \(1 PR; would flag "PR 1454" as this agent's act\)/);
});

test('old free-format carried items still carry, close and update', async () => {
  const prev = ['Carol owes this agent the carrier name for the onboarding ticket; asked, no reply', 'this agent owes Dave the export once the job ends'];
  const ms = span();
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- E2: OWES: agent → Dave: the export for backend #412. As of 04:39 UTC: job still running.\n- ${ITEMS[1]}`;
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([answer]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(r), ['OWES: agent → Dave: the export for backend #412. As of 04:39 UTC: job still running.', ITEMS[1]]);
  const keep = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\nClosed: none\n- ${ITEMS[2]}`]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(keep), [...prev, ITEMS[2]], 'carried word for word');
});

// Codex audit of the format change, round 1
test('Codex fr1: a kind cannot shield a finished act; pending states, other actors and unrelated references are not claims', () => {
  const own = new Set(['#900']);
  const cases = [
    ['OWES: agent → Bob: I already merged PR #77. As of 09:00 UTC: done.', true, 'first person with an adverb'],
    ['OWES: agent → Bob: Merged PR #77.', true, 'a bare finished act in the obligation'],
    ["GATE: release needs Bob's approval. As of 09:00 UTC: I merged the following: PR #77.", true, 'a colon does not cut the act from its reference'],
    ["GATE: release needs X. As of 09:00 UTC: Bob's own update: merged PR #77.", false, 'a colon does not cut the act from its actor'],
    ['OWES: agent → Alice: review PR #412. As of 10:42 UTC: I still need to read PR #412.', false, 'a first-person pending state'],
    ['OWES: agent → Alice: review PR #412 now that I merged PR #900. As of 10:42 UTC: pending.', false, 'only the act\'s own reference is checked'],
    ['GATE: release needs PR #77. As of 09:00: merged PR #77.', true, 'a time with a colon'],
    ['OWES: agent → Bob: the notes on PR #9, which I pushed earlier', true, 'a reference before the act'],
    ['GATE: merging PR #41 needs an answer. As of end of excerpt: pending.', false, 'the untimed form'],
  ];
  for (const [t, want, why] of cases) assert.equal(openItemUnproven(t, own), want, `${why}: ${t}`);
});

test('Codex fr1: a wrapped kinded obligation earns no attribution correction in a full reply, and is carried', async () => {
  const wrapped = 'OWES: agent → Alice:\n  I will review backend #412 and report. As of 04:39 UTC: not started.';
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${wrapped}`]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 1, 'no correction');
  assert.deepEqual(openOf(r), ['OWES: agent → Alice: I will review backend #412 and report. As of 04:39 UTC: not started.']);
});

test('Codex fr1: the prompt gives the untimed form and says a kind does not make a finished act open', async () => {
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${ITEMS[0]}`]);
  const ms = span();
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  const asked = lastText(calls[0]);
  assert.ok(asked.includes('As of end of excerpt: <state>') && asked.includes('does not make it open'));
});

// Codex audit of the format change, round 2
test('Codex fr2: contractions, adverbs, conditionals, named actors, per-clause references and the time field', async () => {
  const { openItemClaims } = await import('../src/compactor.mjs');
  const own = new Set(['#900']);
  const cases = [
    ["OWES: agent → Bob: x. As of 09:00 UTC: I've merged PR #77.", true, 'contraction'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: I successfully merged PR #77.', true, 'an -ly adverb'],
    ['ASKED: agent → Bob: if I merged PR #77, would that unblock release? As of end of excerpt: no reply.', false, 'a conditional question'],
    ['GATE: release needs the smoke test. As of 09:00 UTC: merged by Bob in PR #77, smoke test pending.', false, 'a named actor'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: Merged PR #77, then I posted the report on PR #900.', true, 'each act on its own'],
    ['OWES: agent → Alice: after I merged PR #900, review PR #412. As of 09:00 UTC: pending.', false, 'references bound to their clause'],
    ['GATE: deploy needs QA. As of 09:00 UTC, I merged PR #77: QA is still pending.', true, 'only a time field is stripped'],
  ];
  for (const [t, want, why] of cases) assert.equal(openItemUnproven(t, own), want, `${why}: ${t}`);
  assert.deepEqual(openItemClaims('OWES: agent → Alice: review PR #900. As of 09:00 UTC: I merged PR #77.', own).map((f) => f.ref), ['PR #77'], 'the claim, not the first reference');
});

test('Codex fr2: the attribution log names the flagged claim, not the bullet\'s first reference; no correction call', async () => {
  const ms = span();
  const bad = 'OWES: agent → Alice: review backend #412. As of 04:39 UTC: I merged cluster PR 1454.';
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${bad}`, `${BODY}\n${OPEN_HEADING}\n- ${ITEMS[0]}`]);
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1);
  assert.deepEqual(openOf(r), [bad]);
  assert.match(checksOf(logs), /would flag "PR 1454" as this agent's act/);
  assert.doesNotMatch(checksOf(logs), /#412/);
});

test('Codex fr2 (invariant 1): an update claiming an unproven act is applied as written, and the notes publish', async () => {
  const { minNoteChars, classify } = await import('../src/compactor.mjs');
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `backend #412 ${'x'.repeat(5000)}` }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const min = minNoteChars(classify(ms, 2, ms.length).filter((i) => i.kind === 'other').map((i) => i.text).join('\n\n').length);
  const update = `E1: OWES: agent → Bob: the notes for backend #412. As of 09:00 UTC: I already merged PR #77 ${'and waited for the build '.repeat(4)}.`;
  const body = 'Task: read.\n- read /srv/toolu_a.md';
  const text = `${body}\n${OPEN_HEADING}\nClosed: none\n- ${update}\n## Files to re-read\n- /srv/toolu_b.md`;
  assert.ok(`${body}\n${OPEN_HEADING}\nClosed: none`.length < min && `${body}\n${OPEN_HEADING}\nClosed: none\n- ${update}`.length >= min, 'setup: publishable only with the update');
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, retryBaseMs: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const prev = ['OWES: agent → Bob: the notes for backend #412. As of 04:00 UTC: not started.'];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: prev });
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published');
  assert.deepEqual(openOf(r), [update.replace(/^E1: /, '')], 'the update is carried as written');
});

// Codex audit of the format change, round 3
test('Codex fr3: actors, clause-level questions, counterfactuals, reference lists, time formats and curly apostrophes', () => {
  const own = new Set(['#900']);
  const cases = [
    ['OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #77 by mistake.', true, '"by mistake" is no actor'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: Bob then merged PR #77.', false, 'the subject is kept across "then"'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #77, so can Bob deploy now?', true, 'a question in another clause'],
    ["OWES: agent → Bob: x. As of 09:00 UTC: I'd have merged PR #77 but CI failed.", false, 'a counterfactual'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #900, PR #77, and PR #78.', true, 'a list of references stays with its verb'],
    ['OWES: agent → Bob: x. As of 10:42Z: merged PR #77.', true, 'a Z time'],
    ['OWES: agent → Bob: x. As of today I merged these PRs: PR #77.', true, 'unparsed time text stays prose'],
    ['OWES: agent → Bob: x. As of 09:00 UTC: I\u2019ve merged PR #77.', true, 'a curly apostrophe'],
  ];
  for (const [t, want, why] of cases) assert.equal(openItemUnproven(t, own), want, `${why}: ${t}`);
});

test('Codex fr3 (invariant 1): a wrapped update claiming an unproven act is applied as written, its lines joined', async () => {
  const { minNoteChars, classify } = await import('../src/compactor.mjs');
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `backend #412 ${'x'.repeat(5000)}` }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const min = minNoteChars(classify(ms, 2, ms.length).filter((i) => i.kind === 'other').map((i) => i.text).join('\n\n').length);
  // continuation lines indented 8 spaces: flattened they would lose 7 chars each, more than the marker adds
  const cont = Array.from({ length: 4 }, (_, i) => `        s${i}`).join('\n');
  const head = `Task: r.\n${OPEN_HEADING}\nClosed: none\n- E1: OWES: agent → Bob: notes for #412. As of 09:00 UTC: I merged PR #77`;
  const pad = 'q'.repeat(Math.max(0, min + 2 - head.length - 1 - cont.length));
  const text = `${head} ${pad}\n${cont}\n## Files to re-read\n- /srv/toolu_b.md`;
  assert.ok(text.split('\n## Files')[0].length >= min && text.split('\n## Files')[0].length < min + 10, 'setup: just publishable');
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, retryBaseMs: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const prev = ['OWES: agent → Bob: the notes for backend #412. As of 04:00 UTC: not started.'];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: prev });
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published');
  assert.deepEqual(openOf(r), [`OWES: agent → Bob: notes for #412. As of 09:00 UTC: I merged PR #77 ${pad} s0 s1 s2 s3`]);
});

// Codex audit of the format change, round 4 (fixed after the last local round; GitHub Codex re-checks on the PR)
test('Codex fr4: "by" names an actor only for a subjectless act; coordinated reference lists stay with their verb', () => {
  const own = new Set(['#900']);
  assert.equal(openItemUnproven('OWES: agent → Bob: I merged PR #77 by the deadline. As of 09:00 UTC: done.', own), true);
  assert.equal(openItemUnproven('OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #900, PR #77 and PR #78.', own), true);
  assert.equal(openItemUnproven('GATE: release needs the smoke test. As of 09:00 UTC: merged by Bob in PR #77, smoke test pending.', own), false);
});

// a part where this agent itself merged PR #900, so #900 is its own write and #77 is not
function mergeSpan() {
  const s = span();
  s[3] = msg('assistant', [{ type: 'text', text: 'Merging.' }, { type: 'tool_use', id: 'toolu_412', name: 'Bash', input: { command: 'gh pr merge 900 --squash' } }]);
  s[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_412', content: `merged PR #900; follow-up on PR #77; backend #412 ${'log line '.repeat(300)}` }]);
  return s;
}

test('Codex fr4 (invariant 3): a cross-reference is stripped the same way for concise and full replies', async () => {
  const bullet = 'OWES: agent → Alice: the follow-up. As of 09:00 UTC: I merged PR #900, see NOTES 4 for the follow-up on PR #77.';
  const ms = mergeSpan();
  const full = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${bullet}`]).glm, layout: 3, archive: ARCH, openItems: [] });
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- none`, `${OPEN_HEADING}\n- ${bullet}`]);
  const concise = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 2, 'setup: the concise reply answers a correction');
  assert.equal(openOf(concise).length, openOf(full).length, `same list outcome (full ${JSON.stringify(openOf(full))}, concise ${JSON.stringify(openOf(concise))})`);
});

// GitHub Codex on #39: a question after the act does not hide it; only an act inside the question is asked about
for (const [sep, label] of [[' — ', 'em dash'], [' – ', 'en dash'], [' - ', 'hyphen'], [' and ', '"and"'], [' but ', '"but"'], ['; ', 'semicolon'], [', so ', 'comma + "so"']]) {
  test(`GitHub Codex on #39: "I merged PR #77${sep}can Bob deploy now?" still claims the merge (${label})`, () => {
    const own = new Set(['#900']);
    assert.equal(openItemUnproven(`OWES: agent → Bob: review PR #77. As of 09:00 UTC: I merged PR #77${sep}can Bob deploy now?`, own), true);
  });
}
test('GitHub Codex on #39: an act inside the question itself is asked about, not claimed', () => {
  const own = new Set(['#900']);
  assert.equal(openItemUnproven('ASKED: agent → Bob: have I merged PR #77? As of end of excerpt: no reply.', own), false);
  assert.equal(openItemUnproven('ASKED: agent → Bob: review done — have I merged PR #77? As of end of excerpt: no reply.', own), false);
});

// GitHub Codex on #39 at 4512ba2: someone else's quoted first-person report is not this agent's act
test('GitHub Codex on #39: a quoted report by someone else keeps the obligation carried (through compact)', async () => {
  const item = 'OWES: agent → Alice: review backend #412. As of 04:39 UTC: Bob reported "I merged cluster PR 1454"; review still pending.';
  const ms = span();
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${item}`]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 1, 'no attribution correction');
  assert.deepEqual(openOf(r), [item]);
});
for (const [q, label] of [['"I merged PR #77"', 'straight quotes'], ['“I merged PR #77”', 'curly quotes'], ['«I merged PR #77»', 'guillemets'], ['`I merged PR #77`', 'backticks']]) {
  test(`GitHub Codex on #39: Bob reported ${q} is Bob's (${label})`, () => {
    assert.equal(openItemUnproven(`OWES: agent → Alice: review PR #77. As of 09:00 UTC: Bob reported ${q}; review still pending.`, new Set(['#900'])), false);
  });
}
test('GitHub Codex on #39: control - the agent\'s own unquoted or unattributed claim is still flagged', () => {
  const own = new Set(['#900']);
  assert.equal(openItemUnproven('OWES: agent → Alice: review PR #77. As of 09:00 UTC: I merged PR #77; review still pending.', own), true);
  assert.equal(openItemUnproven('OWES: agent → Alice: review PR #77. As of 09:00 UTC: "I merged PR #77"; review pending.', own), true, 'a quote with no speaker');
  assert.equal(openItemUnproven('OWES: agent → Alice: review PR #77. As of 09:00 UTC: I merged PR #77 and Bob confirmed it.', own), true, 'a reporting verb after the act');
});

// A finding never changes an item (design decision): every bullet is carried as GLM wrote it.
function span77() {
  const s = span();
  s[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_412', content: `PR #77 open; backend #412 ready ${'log line '.repeat(300)}` }]);
  return s;
}
async function publish(bullet) {
  const ms = span77();
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${bullet}`]).glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  return { r, open: openOf(r), logs };
}
for (const [label, bullet, obligation] of [
  ['a question with "and"', 'ASKED: agent → Bob: have I already merged PR #77 and sent the report? As of end of excerpt: no reply.', 'ASKED: agent → Bob: have I already merged'],
  ['a quoted report', 'OWES: agent → Alice: review PR #77. As of 09:00 UTC: Bob reported "I merged PR #77"; review still pending.', 'OWES: agent → Alice: review PR #77.'],
  ['an act followed by a question', 'OWES: agent → Bob: review PR #77. As of 09:00 UTC: I merged PR #77 — can Bob deploy now?', 'OWES: agent → Bob: review PR #77.'],
]) {
  test(`a finding never drops a kinded obligation: ${label} (through compact)`, async () => {
    const { open } = await publish(bullet);
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.ok(open[0].startsWith(obligation), `the obligation is carried: ${open[0]}`);
  });
}

for (const bullet of ['OWES: agent → Alice: review PR #77. As of 09:00 UTC: I merged PR #77; review still pending.',
  'OWES: agent → Bob: the notes on PR #77, which I merged earlier. As of 09:00 UTC: not sent.',
  'I merged PR #77 and still owe Alice the review']) {
  test(`an unproven claim is carried as written and logged, never rewritten: ${bullet.slice(0, 40)}`, async () => {
    const { r, open, logs } = await publish(bullet);
    assert.deepEqual(open, [bullet]);
    assert.ok(!r.summary.includes('unverified'));
    assert.match(checksOf(logs), /attribution 1 \(1 PR; would flag "PR #77" as this agent's act\)/);
  });
}

// GitHub Codex on #39 at 0b418a3: an act's references end where a new subject takes over
test('GitHub Codex on #39: "I merged PR #900 and Bob opened PR #77" binds only #900 to the agent (through compact)', async () => {
  const bullet = 'OWES: agent → Bob: review PR #77. As of 09:00 UTC: I merged PR #900 and Bob opened PR #77; review still pending.';
  const ms = span77();
  ms[3] = msg('assistant', [{ type: 'text', text: 'Merging.' }, { type: 'tool_use', id: 'toolu_412', name: 'Bash', input: { command: 'gh pr merge 900 --squash' } }]);
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_412', content: `merged PR #900; PR #77 opened by Bob; backend #412 ${'log line '.repeat(300)}` }]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\n- ${bullet}`]).glm, layout: 3, archive: ARCH, openItems: [] });
  assert.deepEqual(openOf(r), [bullet], 'carried as written, the state not neutralized');
});
test('GitHub Codex on #39: reference lists, a role subject and the same subject going on', async () => {
  const { openItemClaims } = await import('../src/compactor.mjs');
  const own = new Set(['#900']);
  const refs = (t) => openItemClaims(t, own).map((f) => f.ref);
  assert.deepEqual(refs('OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #1, #2 and #3.'), ['PR #1', '#2', '#3'], 'a list: all three');
  assert.deepEqual(refs('OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #900, then Support closed PR #77.'), [], 'a role takes over');
  assert.deepEqual(refs('OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #900 and opened PR #77.'), ['PR #77'], 'the agent goes on');
  assert.deepEqual(refs('OWES: agent → Bob: x. As of 09:00 UTC: I merged PR #900 and Bob opened PR #77.'), [], 'Bob takes over');
});
