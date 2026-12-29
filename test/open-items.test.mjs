// Open items in layout-3 notes (design decision): the notes end with what is still open,
// the proxy keeps it as a structured list on the block, validates it like the identifiers, and carries it forward until
// a later part closes an item. All fixtures are invented; no real conversation is used.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { compact, compactWithEnv, takeOpenItems, takeFilePicks, openItemCues, renderOpenItems, openItem, openItemsOf, isOpenItem,
  dropSuperseded, foldBlock3, foldOldest, mergeOldest, recompactOldest, renderStack, validateBlocks, OPEN_HEADING, openUnits } from '../src/compactor.mjs';
import { OPEN_SHOWN_DEFAULT, openShownFromEnv, rendersOpenItems } from '../src/archive.mjs';
import { RuleStore, Trigger, latestOpenItems } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000009.md', turns: 'T2-T8' };
const PROMISE = "I'll tell Support in the dev group when the login refusals stop on PR #41.";
const QUESTION = 'Asked Alice in msg 512 whether the manual lock can ship with the bypass out of scope; no reply yet.';
const GATE = "Bob's answer on the fallback test is needed before merging PR #41 (branch feat/login-fallback).";
// A part with a promise to a person, a question with a named owner and a merge gate, among ordinary tool rounds.
function span() {
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 --json state #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'look at the login refusals' }]),
    ...round('toolu_a', PROMISE), ...round('toolu_b', QUESTION), ...round('toolu_c', GATE)];
}
const BODY = `Task: watch the login refusals and the PR #41 review.\n- checked PR #41 three times with gh pr view; state OPEN each time ${'and the log said so '.repeat(30)}`;
const BULLETS = [
  'this agent owes Support (dev group) a message when the login refusals stop; as of the last check they had not stopped',
  'Alice owes this agent an answer (msg 512): can the manual lock ship with the bypass out of scope; no reply yet',
  'merge gate for PR #41 (feat/login-fallback): Bob\'s answer on the fallback test is needed before merging; not given yet',
];
const OPEN_ANSWER = `${BODY}\n${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}`;
// a GLM stub that answers each call with the next text of `answers` (the last one repeats)
function glmSeq(answers, calls = []) {
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const lastText = (call) => JSON.stringify(call.messages.at(-1).content);
const openOf = (r) => r.blocks[0].items.find(isOpenItem);
// a GLM call's cost line (written as it returns) and its outcome line (written once its fate is known)
const callLines = (logs) => logs.filter((l) => / GLM call \S+ (?!outcome:)\S+: /.test(l));
const outcomeLines = (logs) => logs.filter((l) => / GLM call \S+ outcome: /.test(l));

test('takeOpenItems: the section is split off; Closed line, "none", a missing section and wrapped bullets', () => {
  const note = `Task: t.\n- did x\n${OPEN_HEADING}\nClosed: E2, E9\n- Alice owes an answer\n  on the lock\n- Bob owes a review\n## Files to re-read\n- /srv/a.md`;
  const t = takeOpenItems(note, 3);
  assert.deepEqual(t.items, ['Alice owes an answer on the lock', 'Bob owes a review']);
  assert.deepEqual(t.closed, [2]);
  assert.deepEqual(t.unknown, ['E9']);
  assert.equal(t.closedLine, true);
  assert.equal(t.note, `Task: t.\n- did x\n## Files to re-read\n- /srv/a.md`);
  assert.deepEqual(takeFilePicks(t.note).picks, [{ path: '/srv/a.md' }], 'the files section still parses after');
  // files first, open items last: both orders split cleanly
  const other = takeOpenItems(takeFilePicks(`Task: t.\n## Files to re-read\n- /srv/a.md\n## Open items:\n- one`).note);
  assert.deepEqual([other.note, other.items], ['Task: t.', ['one']]);
  assert.deepEqual(takeOpenItems(`Task: t.\n${OPEN_HEADING}\n- none`).items, []);
  assert.deepEqual(takeOpenItems(`Task: t.\n${OPEN_HEADING}\nClosed: none\n- None.`, 2), { note: 'Task: t.', items: [], closed: [], unknown: [], closedLine: true, replaced: new Map(), malformed: false });
  assert.equal(takeOpenItems('Task: t.\n- x').items, null);
});

test('openItemCues: promises, questions waiting on someone and gates in what was written; nothing in plain work', () => {
  assert.deepEqual(openItemCues([PROMISE, 'plain line', GATE, QUESTION]).length, 3);
  assert.ok(openItemCues([PROMISE])[0].includes("I'll tell Support"));
  assert.deepEqual(openItemCues(['Read the file and fixed the test.', 'Build passed.']), []);
  const long = `${'word '.repeat(40)}/srv/some-long-identifier-name waiting for Alice ${'more '.repeat(40)}`;
  for (const tok of openItemCues([long])[0].split(' ')) assert.ok(['word', 'more', '/srv/some-long-identifier-name', 'waiting', 'for', 'Alice'].includes(tok), `whole words only: ${tok}`);
});

test('compact layout 3: the instruction asks for the section; it comes back as the block\'s list, rendered last, not in the notes', async () => {
  const { glm, calls } = glmSeq([OPEN_ANSWER]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 1);
  const asked = lastText(calls[0]);
  assert.ok(asked.includes(`a section \\"${OPEN_HEADING}\\"`) && asked.includes('- OWES: agent → <whom>') && asked.includes('Keep hedges as hedges'));
  assert.ok(!asked.includes('Closed: E2'), 'nothing carried, no Closed line asked');
  const it = openOf(r);
  assert.deepEqual(it.open, BULLETS);
  assert.equal(it.text, renderOpenItems(BULLETS));
  const items = r.blocks[0].items.filter((x) => x.kind !== 'skill');
  assert.equal(items.at(-1), it, 'the list closes the block');
  assert.equal(items.filter((x) => x.kind === 'work-summary' && x.text.includes(OPEN_HEADING)).length, 1, 'once, not also in the notes');
  assert.ok(r.summary.trimEnd().endsWith(`<work-summary>\n${renderOpenItems(BULLETS)}\n</work-summary>\n\n</compacted-history>`));
  assert.ok(r.summary.includes('only the newest block keeps one'), 'the header explains the list');
  assert.deepEqual(r.stats.openItems, { open: 3, carried: 0, updated: 0, closed: 0, added: 3, unique: 3, merged: 0, overflow: 0, missing: false });
  validateBlocks(r.blocks);
  // off unless asked: no instruction, no list, the header as before
  const off = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([OPEN_ANSWER]).glm, layout: 3, archive: ARCH });
  assert.ok(!off.blocks[0].items.some(isOpenItem) && !off.summary.includes('only the newest block keeps one'));
});

test('validation: a missing section is sent back once with a correction; the corrected notes are used', async () => {
  const { glm, calls } = glmSeq([BODY, OPEN_ANSWER]);
  const ms = span();
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 2);
  assert.match(lastText(calls[1]), /CORRECTION\. Your notes have no \\"## Open items\\" section/);
  assert.deepEqual(openOf(r).open, BULLETS);
  assert.ok(logs.some((l) => /notes have no "## Open items" section/.test(l)));
});

test('validation: "- none" when the material reads as open is sent back once, quoting where to look', async () => {
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- none`, OPEN_ANSWER]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 2);
  const correction = lastText(calls[1]);
  assert.match(correction, /CORRECTION\. Your \\"## Open items\\" section lists nothing new/);
  assert.ok(correction.includes("I'll tell Support"), 'the promise is quoted');
  assert.deepEqual(openOf(r).open, BULLETS);
  // "- none" where nothing reads as open is accepted at once
  const quiet = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
    msg('assistant', [{ type: 'text', text: 'Fixed the test.' }, { type: 'tool_use', id: 'toolu_q', name: 'Bash', input: { command: 'npm test' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_q', content: `pass ${'ok '.repeat(500)}` }])];
  const q = glmSeq([`Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(20)}\n${OPEN_HEADING}\n- none`]);
  const rq = await compact({ messages: quiet, keepHead: 2, cut: quiet.length, glm: q.glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(q.calls.length, 1);
  assert.deepEqual(openOf(rq).open, []);
  assert.ok(rq.summary.includes(`${OPEN_HEADING}\n- none`));
});

test('validation fails open: no section after the correction keeps the notes, carries the earlier items, logs a warning', async () => {
  const { glm, calls } = glmSeq([BODY]);
  const ms = span();
  const logs = [];
  const prev = ['Carol owes this agent the carrier name for the onboarding ticket; asked, no reply'];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev, log: (m) => logs.push(m) });
  assert.equal(calls.length, 2, 'one correction, then accepted');
  assert.deepEqual(openOf(r).open, prev, 'nothing closed, nothing lost');
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')), 'the notes are used');
  assert.ok(logs.some((l) => /WARNING open items still incomplete after the correction/.test(l)));
  assert.ok(logs.some((l) => /WARNING open items: no "## Open items" section/.test(l)));
  assert.equal(r.stats.openItems.missing, true);
  // a correction round that cannot finish keeps the first notes, as attribution does
  let n = 0;
  const flaky = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch() {
    if (n++) return { ok: false, status: 400, async text() { return 'bad request'; }, headers: new Map() };
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: BODY }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const rf = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: flaky, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(rf).open, prev);
});

test('validation: identifiers in the section are checked, log only: the list is carried as written in one call', async () => {
  const bad = OPEN_ANSWER.replace('(feat/login-fallback)', '(feat/login-falback)');
  const { glm, calls } = glmSeq([bad, OPEN_ANSWER]);
  const ms = span();
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1);
  assert.deepEqual(openOf(r).open, [BULLETS[0], BULLETS[1], BULLETS[2].replace('feat/login-fallback', 'feat/login-falback')]);
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): identifiers 1 \(1 path; would flag "feat\/login-falback", nearest "feat\/login-fallback"\)/.test(l)), logs.join('\n'));
});

test('the Closed line is asked for as labels only, a partly done item as an update, and only when items are carried', async () => {
  const LABELS = 'The Closed line holds the labels and nothing else: the reason an item is done goes in the notes above.';
  const PARTLY = 'An item only partly done is still open: write it as a bullet \\"- E3: …\\" with what remains, not on the Closed line.';
  const ms = span();
  const carried = glmSeq([OPEN_ANSWER]);
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: carried.glm, layout: 3, archive: ARCH, openItems: ['Dave owes a decision A/B; asked, no answer'] });
  const asked = lastText(carried.calls[0]);
  assert.ok(asked.includes(`\\"Closed: none\\". ${LABELS} ${PARTLY} Do not copy the others`), 'both sentences follow the Closed line instruction');
  const fresh = glmSeq([OPEN_ANSWER]);
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: fresh.glm, layout: 3, archive: ARCH, openItems: [] });
  const first = lastText(fresh.calls[0]);
  assert.ok(first.includes(OPEN_HEADING) && !first.includes(LABELS) && !first.includes('partly done'), 'no carried items: no Closed line wording');
});

test('carry forward: earlier items are shown labelled; the closed ones go, the rest stay word for word, new ones follow', async () => {
  const prev = ['Dave owes a decision A/B on the rate-limit change; asked, no answer', 'this agent owes Erin the export file once the job ends',
    'precondition for the release: the staging smoke test must pass; not run yet'];
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- ${BULLETS[0]}\n- ${prev[0]}`;
  const { glm, calls } = glmSeq([answer]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev });
  const asked = lastText(calls[0]);
  for (const [i, t] of prev.entries()) assert.ok(asked.includes(`E${i + 1}: ${t}`), `E${i + 1} shown`);
  assert.ok(asked.includes('Closed: E2, E5') && asked.includes('\\"- E3: OWES: agent → <whom>: <what>. As of <time>: <current state>.\\"'), 'the Closed line and labelled updates are asked for');
  assert.deepEqual(openOf(r).open, [prev[0], prev[2], BULLETS[0]], 'E2 closed; a new bullet repeating E1 is not added twice');
  assert.deepEqual(r.stats.openItems, { open: 3, carried: 2, updated: 0, closed: 1, added: 2, unique: 1, merged: 0, overflow: 0, missing: false });
  // no Closed line: everything carried
  const keep = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([OPEN_ANSWER]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(keep).open, [...prev, ...BULLETS]);
  // an identifier only the carried list has is not a corruption, though the span has a near match (feat/login-fallback)
  const carried = 'Dave owes a review of feat/login-fallbak2 before the release; asked, no answer';
  const quoting = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- Dave owes a review of feat/login-fallbak2 before the release; still no answer after PR #41`;
  const q = glmSeq([quoting]);
  const logs = [];
  const rq = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: q.glm, layout: 3, archive: ARCH, openItems: [carried], log: (m) => logs.push(m) });
  assert.equal(q.calls.length, 1);
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): identifiers 0;/.test(l)), 'not flagged');
  assert.deepEqual(openOf(rq).open, ['Dave owes a review of feat/login-fallbak2 before the release; still no answer after PR #41']);
  const unseen = glmSeq([quoting, OPEN_ANSWER]);
  const logs2 = [];
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: unseen.glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs2.push(m) });
  assert.equal(unseen.calls.length, 1);
  assert.ok(logs2.some((l) => /would flag "feat\/login-fallbak2"/.test(l)), 'positive control: without the carried list the same name is flagged');
});

test('carry forward: past the cap nothing is dropped; the newest are rendered, one line counts the rest, all are carried', async () => {
  const prev = Array.from({ length: OPEN_SHOWN_DEFAULT }, (_, i) => `owner ${i} owes item ${i}`);
  const logs = [];
  const { glm, calls } = glmSeq([OPEN_ANSWER]);
  const r = await compact({ messages: span(), keepHead: 2, cut: span().length, glm, layout: 3, archive: ARCH, openItems: prev, log: (m) => logs.push(m) });
  const it = openOf(r);
  // the block's list holds every item, the oldest included
  assert.deepEqual(it.open, [...prev, ...BULLETS]);
  // the rendering: the overflow line, then the newest 40
  const shown = it.text.split('\n').slice(1);
  assert.equal(shown.length, OPEN_SHOWN_DEFAULT + 1);
  assert.match(shown[0], /^- \(\+3 more open item\(s\), older, not shown here: kept in this compaction's stored list and carried into the next compaction\)$/);
  assert.equal(shown[1], '- owner 3 owes item 3');
  assert.deepEqual(shown.slice(-3), BULLETS.map((b) => `- ${b}`));
  assert.ok(logs.some((l) => /WARNING open items: 43 open, over 40; the newest 40 are shown, the 3 older one\(s\) stay in the stored list and are carried/.test(l)), logs.join('\n'));
  assert.equal(r.stats.openItems.overflow, 3);
  // the proxy reads the whole list back, and the next compaction shows GLM every item, the 3 not rendered included
  assert.deepEqual(latestOpenItems(r.blocks), [...prev, ...BULLETS]);
  assert.deepEqual(openItemsOf(r.blocks), [...prev, ...BULLETS]);
  const next = glmSeq([`${BODY}\n${OPEN_HEADING}\nClosed: E1\n- none`]);
  const r2 = await compact({ messages: span(), keepHead: 2, cut: span().length, glm: next.glm, layout: 3, archive: ARCH, openItems: latestOpenItems(r.blocks) });
  assert.ok(lastText(next.calls[0]).includes('E1: owner 0 owes item 0') && lastText(next.calls[0]).includes('E43: '), 'all 43 labelled for GLM');
  assert.deepEqual(openOf(r2).open, [...prev.slice(1), ...BULLETS], 'the oldest, never rendered, could still be closed');
  assert.equal(calls.length, 1);
});

// --- the stack: supersession, fold, merge, re-compaction -----------------------------------------------------------
const block3 = (i, open = null) => ({ header: 'H3', layout: 2, attrs: { archive: `/arch/${i}.md`, turns: `T${i}00-T${i}99` }, recompacted: 0,
  items: [{ kind: 'user', n: 1, text: `owner message ${i}` }, { kind: 'work-summary', first: 1, last: 1, text: `Task: part ${i}.\n- worked on /srv/app/part${i}.js ${'and checked the build. Then more. '.repeat(60)}` },
    ...(open ? [openItem(open)] : [])] });

test('dropSuperseded: only the newest block keeps its list; untouched blocks are the same objects', () => {
  const b0 = block3(0, ['a']), b1 = block3(1), b2 = block3(2, ['a', 'b']);
  const out = dropSuperseded([b0, b1, b2]);
  assert.ok(!out[0].items.some(isOpenItem));
  assert.equal(out[1], b1);
  assert.equal(out[2], b2);
  assert.deepEqual(openItemsOf(out), ['a', 'b']);
  assert.deepEqual(latestOpenItems(out), ['a', 'b'], 'the trigger reads the same list');
  assert.deepEqual(latestOpenItems([b2, { items: [{ kind: 'work-summary', open: ['ok', 3, null], text: 'x' }] }]), ['a', 'b'], 'a malformed stored list is no list, never fatal');
  assert.equal(dropSuperseded([b1])[0], b1);
});

test('fold: an open-items list is kept word for word while the notes are outlined', () => {
  const b = block3(1, BULLETS.map((x) => `${x}. With a second sentence that an outline would drop.`));
  const f = foldBlock3(b);
  assert.ok(f, 'folded');
  assert.equal(f.items.find(isOpenItem), b.items.find(isOpenItem), 'the same item');
  assert.ok(f.header.includes('only the newest block keeps one') && !foldBlock3(block3(2)).header.includes('only the newest block keeps one'), 'the fold header explains a kept list');
  assert.ok(f.items.find((x) => x.kind === 'work-summary' && !isOpenItem(x)).text.length < b.items[1].text.length);
  const r = foldOldest({ blocks: [block3(1, ['old']), block3(2, ['kept'])], budgetTokens: 1, keepNewest: 0 });
  assert.deepEqual(r.blocks.map((x) => x.items.find(isOpenItem)?.open), [['old'], ['kept']]);
});

test('merge: the newest list among the merged blocks is carried as it is, not through the model; a newer block\'s list wins', async () => {
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: merged.\n- after #1, worked on /srv/app/part1.js ${'then the build '.repeat(20)}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  // keepNewest 0 here only to put the list inside the merged set (the newest block normally holds it)
  const r = await mergeOldest({ blocks: [block3(1, ['stale']), block3(2, ['x owes y z']), block3(3)], budgetTokens: 1, keepNewest: 0, glm });
  assert.equal(r.blocks.length, 1);
  const m = r.blocks[0];
  assert.deepEqual(m.items.find(isOpenItem).open, ['x owes y z']);
  const sent = JSON.stringify(calls[0].messages);
  assert.ok(!sent.includes('x owes y z') && !sent.includes('stale'), 'the lists are not material');
  assert.ok(sent.includes('do not write an'), 'the model is told the list is carried');
  assert.ok(renderStack([m]).includes(`${OPEN_HEADING}\n- x owes y z`));
  assert.ok(m.header.includes('only the newest block keeps one'));
  validateBlocks(r.blocks);
  const r2 = await mergeOldest({ blocks: [block3(1, ['older']), block3(2), block3(3, ['newest'])], budgetTokens: 1, keepNewest: 1, glm });
  assert.deepEqual(r2.blocks.map((b) => b.items.find(isOpenItem)?.open ?? null), [null, ['newest']]);
});

test('GLM re-compaction never rewrites an open-items list', async () => {
  const seen = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, retryBaseMs: 1, async fetch(url, init) {
    const b = JSON.parse(init.body);
    seen.push(b.messages[0].content);
    const segs = [...b.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((x) => Number(x[1]));
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: segs.map((n) => `=== NOTES ${n} ===\nTask: part.\n- shorter notes for /srv/app/part1.js ${'x '.repeat(80)}`).join('\n') }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const blocks = [block3(1, ['keep me exactly']), block3(2)];
  const r = await recompactOldest({ blocks, budgetTokens: 1, glm });
  assert.ok(r.stats.recompactedBlocks >= 1);
  assert.deepEqual(r.blocks[0].items.find(isOpenItem), blocks[0].items.find(isOpenItem));
  assert.ok(!seen.join('').includes('keep me exactly'), 'not sent as material to rewrite');
});

// --- through the trigger -------------------------------------------------------------------------------------------
test('trigger: the next compaction gets the stack\'s open list; the new block\'s list supersedes the old one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-open-'));
  const asked = [];
  const answers = [OPEN_ANSWER, `${BODY}\n${OPEN_HEADING}\nClosed: E1, E3\n- Frank owes this agent the log export for PR #41; asked, no reply yet`];
  const { glm, calls } = glmSeq(answers);
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: () => {}, render: renderStack, dedupe: dropSuperseded,
    compact: (a) => { asked.push(a.openItems); return compact({ ...a, glm, layout: 3, log: () => {} }); } });
  const base = span();
  const body = (n) => { const m = [...base]; for (let i = 0; i < n; i++) m.push(msg('assistant', [{ type: 'text', text: `step ${i} ${'z'.repeat(1500)}` }]), msg('user', [{ type: 'text', text: `next ${i}` }]));
    return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m }; };
  const r1 = await t.onUsage('abc-1', { cache_read_input_tokens: 1e6 }, body(4));
  assert.ok(r1);
  assert.deepEqual(asked[0], [], 'nothing carried the first time');
  assert.deepEqual(latestOpenItems(r1.blocks), BULLETS);
  const r2 = await t.onUsage('abc-1', { cache_read_input_tokens: 1e6 }, body(40));
  assert.ok(r2 && r2.blocks.length === 2);
  assert.deepEqual(asked[1], BULLETS, 'the first rule\'s list is carried into the second compaction');
  assert.ok(lastText(calls.at(-1)).includes(`E2: ${BULLETS[1]}`));
  assert.deepEqual(r2.blocks.map((b) => b.items.some(isOpenItem)), [false, true], 'only the newest block keeps a list');
  assert.deepEqual(latestOpenItems(r2.blocks), [BULLETS[1], 'Frank owes this agent the log export for PR #41; asked, no reply yet']);
  assert.equal((r2.summary.match(/<work-summary>\n## Open items/g) || []).length, 1);
});

test('compactWithEnv: on by default with the carried list, off with COMPACT_OPEN_ITEMS=0', async (t) => {
  const bodies = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    bodies.push(JSON.parse(b));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: OPEN_ANSWER }], stop_reason: 'end_turn', usage: {} }));
  }); });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  t.after(() => srv.close());
  const keys = ['GLM_API_KEY', 'GLM_BASE_URL', 'COMPACT_LAYOUT', 'COMPACT_OPEN_ITEMS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, { GLM_API_KEY: 'stub-key', GLM_BASE_URL: `http://127.0.0.1:${port}`, COMPACT_LAYOUT: '3' });
    delete process.env.COMPACT_OPEN_ITEMS;
    const ms = span();
    const on = await compactWithEnv({ messages: ms, keepHead: 2, cut: ms.length, archive: ARCH, openItems: ['Gina owes a reply'] });
    assert.deepEqual(openOf(on).open, ['Gina owes a reply', ...BULLETS]);
    assert.ok(JSON.stringify(bodies[0].messages).includes('E1: Gina owes a reply'));
    process.env.COMPACT_OPEN_ITEMS = '0';
    const off = await compactWithEnv({ messages: ms, keepHead: 2, cut: ms.length, archive: ARCH, openItems: ['Gina owes a reply'] });
    assert.ok(!off.blocks[0].items.some(isOpenItem));
    assert.ok(!JSON.stringify(bodies[1].messages).includes(OPEN_HEADING));
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

// --- Codex round 1 ------------------------------------------------------------------------------------------------
test('Codex r1 #1: a correction answered with only the open-items section never replaces notes that had a summary', async () => {
  const onlyList = `${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}\n${BULLETS.map((b) => `- ${b} (restated)`).join('\n')}`;
  assert.ok(onlyList.length > 600, 'long enough to pass the plain length check');
  const { glm, calls } = glmSeq([BODY, onlyList]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 2);
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')), 'the first notes are kept');
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published, nothing verbatim');
});

test('Codex r1 #2: a wrong name in a restated item changes nothing: the explicit Closed line closes, the restatement is carried as written', async () => {
  const prev = ["merge gate for PR #41 (feat/login-fallback): Bob's answer is needed before merging; not given yet"];
  const bad = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- merge gate for PR #41 (feat/login-falback): Bob answered, the test still runs`;
  const { glm } = glmSeq([bad]);
  const logs = [];
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev, log: (m) => logs.push(m) });
  assert.deepEqual(openOf(r).open, ['merge gate for PR #41 (feat/login-falback): Bob answered, the test still runs']);
  assert.ok(logs.some((l) => /would flag "feat\/login-falback"/.test(l)), 'the wrong name is logged');
});

test('Codex r1 #4: a transport failure after a correction does not spend it: the next call asks again', async () => {
  const calls = [];
  let n = 0;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    n++;
    if (n === 2) return { ok: false, status: 503, async text() { return 'busy'; }, headers: new Map() };
    const text = n === 1 ? BODY : OPEN_ANSWER;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 3);
  assert.match(lastText(calls[2]), /CORRECTION\. Your notes have no/, 'the third call still carries the correction');
  assert.deepEqual(openOf(r).open, BULLETS);
});

test('Codex r1 #5: "Closed: none (E2 …)" closes nothing; a stray sentence is no item and stays in the notes', () => {
  const t = takeOpenItems(`Task: t.\n${OPEN_HEADING}\nClosed: none (E2 still pending)\nNo further actions.`, 3);
  assert.deepEqual([t.closed, t.items], [[], []]);
  assert.equal(t.note, 'Task: t.\nNo further actions.');
});

test('Codex r1 #6: plain promises and questions to a named person are cues for the empty-list retry', async () => {
  for (const said of ["I'll send Alice the report tomorrow.", "I'll check with Alice before proceeding.", 'Alice, can you confirm the window?']) {
    const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
      msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'true' } }]),
      msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_x', content: `ok ${'x '.repeat(500)}` }])];
    const { glm, calls } = glmSeq([`Task: t.\n- ran true ${'and it worked '.repeat(20)}\n${OPEN_HEADING}\n- none`]);
    await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [] });
    assert.equal(calls.length, 2, `retried for: ${said}`);
  }
});

test('Codex r1 #7: a name GLM copies from a correction quote is accepted although the excerpt shows the message cut short', async () => {
  const long = `Example Persona [id 10000001]: ${'context '.repeat(400)} still waiting for Alice before touching /srv/ops/runbook-v2.md ${'tail '.repeat(400)}`;
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: `<channel source="watch" watch="hub" ts="t">\n${long}\n</channel>` }]),
    msg('assistant', [{ type: 'text', text: 'Reading /srv/ops/runbook-v1.md.' }, { type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/srv/ops/runbook-v1.md' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_r', content: `runbook ${'step '.repeat(500)}` }])];
  const answer = `Task: t.\n- read /srv/ops/runbook-v1.md ${'and its steps '.repeat(20)}\n${OPEN_HEADING}\n- this agent waits for Alice before touching /srv/ops/runbook-v2.md`;
  const { glm, calls } = glmSeq([`Task: t.\n- read /srv/ops/runbook-v1.md ${'and its steps '.repeat(20)}\n${OPEN_HEADING}\n- none`, answer]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, ownerMatch: '\\[id 10000001\\]', archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [] });
  assert.ok(!JSON.stringify(calls[0].messages).includes('runbook-v2'), 'setup: the excerpt shows the message cut short, without the name');
  assert.ok(lastText(calls[1]).includes('/srv/ops/runbook-v2.md'), 'the quote reached GLM');
  assert.equal(calls.length, 2, 'no identifier correction after');
  assert.deepEqual(openOf(r).open, ['this agent waits for Alice before touching /srv/ops/runbook-v2.md']);
});

test('Codex r1 #8: the instruction forbids #N references in a bullet', async () => {
  const { glm, calls } = glmSeq([OPEN_ANSWER]);
  const ms = span();
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.ok(lastText(calls[0]).includes('never point to a preserved message by its \\"#N\\" number here'));
});

test('Codex r1 #9: two bullets that differ only in case are both kept', async () => {
  const two = `${BODY}\n${OPEN_HEADING}\n- Alice owes a fix to /srv/App/config.yml\n- Alice owes a fix to /srv/app/config.yml`;
  const ms = span();
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `/srv/App/config.yml /srv/app/config.yml ${'log line '.repeat(300)}` }]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([two]).glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(openOf(r).open.length, 2);
});

test('Codex r1 #10: a list whose text an older version rewrote is no list: not carried, not superseding', () => {
  const real = block3(1, ['x owes y']);
  const outlined = block3(2, ['stale owes z']);
  outlined.items[2] = { ...outlined.items[2], text: '## Open items\n- stale' };   // as an old fold would leave it
  assert.ok(!isOpenItem(outlined.items[2]));
  assert.deepEqual(openItemsOf([real, outlined]), ['x owes y']);
  assert.deepEqual(latestOpenItems([real, outlined]), ['x owes y'], 'the trigger reads it the same');
  const out = dropSuperseded([real, outlined]);
  assert.equal(out[0], real, 'the real list is not superseded by a broken one');
  for (const list of [[], ['a'], ['a', 'b c']]) assert.ok(latestOpenItems([{ items: [openItem(list)] }]).length === list.length, 'both renderers agree');
});

// --- Codex round 2 ------------------------------------------------------------------------------------------------
test('Codex r2 #1: a complete first answer whose body is short but whose list is long is published as before', async () => {
  const ms = span();
  const body = `Task: watch PR #41.\n- checked PR #41 three times; state OPEN ${'x '.repeat(10)}`;
  const longList = Array.from({ length: 6 }, (_, i) => `- ${BULLETS[i % 3]} (${i})`).join('\n');
  const { glm, calls } = glmSeq([`${body}\n${OPEN_HEADING}\n${longList}`]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 1);
  assert.equal(openOf(r).open.length, 6);
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'));
  // a first answer that is nothing but the section is still published: its text stays the notes too
  const only = `${OPEN_HEADING}\n${longList}\n${longList.replace(/\((\d)\)/g, '[$1]')}`;
  const ro = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([only]).glm, layout: 3, archive: ARCH, openItems: [] });
  assert.ok(!ro.blocks[0].items.some((x) => x.kind === 'work-detail'));
  assert.equal(openOf(ro).open.length, 12);
});

test('Codex r2 #2 / r3 #1: a Closed line of labels only closes; anything more closes nothing; "- E3: …" updates in place; a stray line voids the Closed line', async () => {
  const t = takeOpenItems(`${OPEN_HEADING}\nClosed: E1\n- E3: Bob answered, gate stays until the test reruns\n- new item`, 3);
  assert.deepEqual(t.closed, [1]);
  for (const line of ['Closed: E1 (answered); E2 still pending', 'Closed: E1, E2 still pending', 'Closed: none (E2 still pending)']) {
    const x = takeOpenItems(`${OPEN_HEADING}\n${line}\n- a`, 3);
    assert.deepEqual([x.closed, x.malformed], [[], true], line);
  }
  assert.deepEqual(takeOpenItems(`${OPEN_HEADING}\n- E3-27: Alice still owes sign-off`, 3).items, ['E3-27: Alice still owes sign-off'], 'not an update of E3');
  assert.deepEqual([...t.replaced], [[3, 'Bob answered, gate stays until the test reruns']]);
  assert.deepEqual(t.items, ['new item']);
  const prev = ['a owes b x', 'c owes d y', "merge gate for PR #41 (feat/login-fallback): Bob's answer needed; not given"];
  const ms = span();
  const upd = `${BODY}\n${OPEN_HEADING}\nClosed: E1, E3\n- E3: merge gate for PR #41 (feat/login-fallback): Bob answered, the test still has to rerun`;
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([upd]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(r).open, ['c owes d y', 'merge gate for PR #41 (feat/login-fallback): Bob answered, the test still has to rerun'], 'E1 closed; E3 updated in place, kept open');
  assert.equal(r.stats.openItems.updated, 1);
  const stray = `${BODY}\n${OPEN_HEADING}\nClosed: E1\nThe gate from E1 still applies.`;
  const rs = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([stray]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(rs).open, prev, 'nothing closed');
});

test('Codex r2 #4: a cue quote never widens the logged identifier check of an answer to no correction', async () => {
  const calls = [];
  const quote = 'waiting for Alice on /srv/ops/runbook-v2.md';
  const long = `Example Persona [id 10000001]: ${'context '.repeat(400)} still ${quote} ${'tail '.repeat(400)}`;
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: `<channel source="watch" watch="hub" ts="t">\n${long}\n</channel>` }]),
    msg('assistant', [{ type: 'text', text: 'Reading /srv/ops/runbook-v1.md.' }, { type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/srv/ops/runbook-v1.md' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_r', content: `runbook ${'step '.repeat(500)}` }])];
  // a FIRST answer naming the hidden v2 path, with a list, is checked without the quotes: flagged in the log, kept
  const first = `Task: t.\n- read /srv/ops/runbook-v1.md and /srv/ops/runbook-v2.md ${'and its steps '.repeat(20)}\n${OPEN_HEADING}\n- Alice owes this agent an answer`;
  const s = glmSeq([first, `Task: t.\n- read /srv/ops/runbook-v1.md ${'and its steps '.repeat(20)}\n${OPEN_HEADING}\n- Alice owes this agent an answer`], calls);
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: s.glm, layout: 3, ownerMatch: '\\[id 10000001\\]', archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [], log: (m) => logs.push(m) });
  assert.equal(calls.length, 1);
  assert.ok(r.summary.includes('/srv/ops/runbook-v2.md'));
  assert.ok(logs.some((l) => /would flag "\/srv\/ops\/runbook-v2\.md"/.test(l)), logs.join('\n'));
});

test('Codex r2 #7: bullets differing only in a run of spaces are both kept', async () => {
  const two = `${BODY}\n${OPEN_HEADING}\n- Alice owes a fix to /srv/Release Plan.md\n- Alice owes a fix to /srv/Release  Plan.md`;
  const ms = span();
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `/srv/Release Plan.md /srv/Release  Plan.md ${'log line '.repeat(300)}` }]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([two]).glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(openOf(r).open.length, 2);
});

test('Codex r2 #8: typographic apostrophes and plain approval requirements are cues', () => {
  for (const t of ['I’ll send Alice the report tomorrow.', 'Owner approval is required before the rollout.', 'This change requires owner approval.'])
    assert.equal(openItemCues([t]).length, 1, t);
});

test('Codex r2 #9: an open-items correction that cannot complete is logged as such', async () => {
  let n = 0;
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch() {
    if (n++) return { ok: false, status: 400, async text() { return 'bad request'; }, headers: new Map() };
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `${BODY}\n${OPEN_HEADING}\n- none` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const ms = span();
  await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) });
  assert.ok(logs.some((l) => /WARNING open-items correction did not complete/.test(l)), logs.join('\n'));
});

test('Codex r2 #3 / r3 #2: the list counts like the rest of the replacement: a rule it would make grow is refused, never published without it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-open-grow-'));
  const huge = Array.from({ length: 40 }, (_, i) => `owner ${i} owes ${'a long state description '.repeat(60)}`);
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: () => {}, render: renderStack, dedupe: dropSuperseded,
    compact: async () => {
      const block = { header: 'H', layout: 2, attrs: { archive: '/x/a.md', turns: 'T2-T9' }, recompacted: 0,
        items: [{ kind: 'work-summary', text: 'Task: t.\n- short notes' }, openItem(huge)] };
      return { blocks: [block], summary: renderStack([block]) };
    } });
  const m = [msg('user', 'ctx'), msg('assistant', [{ type: 'text', text: 'md' }])];
  for (let i = 0; i < 10; i++) m.push(msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i} ${'x'.repeat(1500)}` }]));
  const body = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m };
  await assert.rejects(t.run('abc-1', body, 1e6), /would grow the request/);
  assert.equal(t.store.rules('abc-1').length, 0, 'nothing published');
});

// --- Codex round 3 ------------------------------------------------------------------------------------------------
test('Codex r3 #1: an ambiguous Closed line gets the one corrective retry, and closes nothing if it stays', async () => {
  const prev = ['a owes b x', 'c owes d y'];
  const amb = `${BODY}\n${OPEN_HEADING}\nClosed: E1, E2 still pending\n- ${BULLETS[0]}`;
  const { glm, calls } = glmSeq([amb]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev });
  assert.equal(calls.length, 2);
  assert.match(lastText(calls[1]), /section is not in the asked shape/);
  assert.deepEqual(openOf(r).open, [...prev, BULLETS[0]]);
});

test('Codex r3 #3: a wrapped update keeps its continuation; a line after a blank is no continuation', () => {
  const t = takeOpenItems(`${OPEN_HEADING}\n- Alice owes a reply\n- E3: Bob answered.\n  The test still must pass before release\n- Carol owes x\n\n  orphan line`, 3);
  assert.deepEqual(t.items, ['Alice owes a reply', 'Carol owes x']);
  assert.equal(t.replaced.get(3), 'Bob answered. The test still must pass before release');
  assert.equal(t.malformed, true, 'the orphan after a blank line is a stray line');
  assert.ok(t.note.includes('orphan line'));
});

test('Codex r3 #5: an answer that only updates a carried item is not empty', async () => {
  const prev = ["merge gate for PR #41 (feat/login-fallback): Bob's answer needed; not given"];
  const upd = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: merge gate for PR #41 (feat/login-fallback): Bob answered, rerun pending`;
  const { glm, calls } = glmSeq([upd]);
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev });
  assert.equal(calls.length, 1, 'no retry');
  assert.deepEqual(openOf(r).open, ['merge gate for PR #41 (feat/login-fallback): Bob answered, rerun pending']);
});

test('Codex r3 #6: a correction that keeps the same short body and adds the item is used', async () => {
  const quiet = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
    msg('assistant', [{ type: 'text', text: "I'll tell Alice when it is done." }, { type: 'tool_use', id: 'toolu_q', name: 'Bash', input: { command: 'true' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'ok' }])];
  const body = `Task: t.\n- ran true and it worked; the agent said it would tell Alice when done ${'.'.repeat(105 - 75)}`.slice(0, 105);
  assert.ok(body.length < 120 && `${body}\n${OPEN_HEADING}\n- none`.length >= 120, 'setup: a first answer that passes, whose body alone is under the minimum');
  const { glm, calls } = glmSeq([`${body}\n${OPEN_HEADING}\n- none`, `${body}\n${OPEN_HEADING}\n- this agent owes Alice a message when it is done`]);
  const r = await compact({ messages: quiet, keepHead: 2, cut: quiet.length, glm, layout: 3, archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [] });
  assert.equal(calls.length, 2);
  assert.deepEqual(openOf(r).open, ['this agent owes Alice a message when it is done']);
});

test('Codex r3 #8: a list-only reply leaves no second copy of the list in the notes', async () => {
  const only = `${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}\n${BULLETS.map((b) => `- ${b} (2)`).join('\n')}`;
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([only]).glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal((r.summary.match(/<work-summary>\n## Open items/g) || []).length, 1);
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.includes('held only an open-items list')));
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'));
});

test('Codex r3 #9: with file picks, the length check is on the text after the file list, before the open-items protocol', async () => {
  const msg2 = (role, content) => ({ role, content });
  const round = (id) => [msg2('assistant', [{ type: 'text', text: `reading ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg2('user', [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(5000) }])];
  const ms = [msg2('user', 'opening'), msg2('assistant', [{ type: 'text', text: 'ok' }]), msg2('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const prev = ['carried item one'];
  // 212 chars once the file list is out (the minimum here is 208), but under it once "Closed: none" and the "E1: "
  // label are read off: the old measurement refused this complete answer
  const lead = `Task: read.\n- read /srv/toolu_a.md\n${OPEN_HEADING}\nClosed: none\n- E1: carried item one, now with its current state `;
  const text = `${lead}${'z'.repeat(212 - lead.length)}\n## Files to re-read\n- /srv/toolu_b.md`;
  const { glm } = glmSeq([text]);
  glm.attempts = 1;
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: prev });
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published');
  assert.deepEqual(r.files, [{ path: '/srv/toolu_b.md' }]);
});

// --- Codex round 4 ------------------------------------------------------------------------------------------------
test('Codex r4 #1: with file picks, a corrected answer that cannot be published never replaces one that can', async () => {
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading ${id}; I'll tell Alice when the files are read` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(5000) }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const body = `Task: read.\n- read /srv/toolu_a.md ${'y'.repeat(200 - 30)}`;   // just under the 208 minimum on its own
  const first = `${body}\n${OPEN_HEADING}\n- none`;
  const second = `${body}\n## Files to re-read\n- /srv/toolu_b.md`;
  const { glm, calls } = glmSeq([first, second]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: [] });
  assert.equal(calls.length, 2);
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published from the first answer');
  assert.deepEqual(openOf(r).open, []);
});

test('Codex r4 #2: a malformed section applies no update: the carried gate stays whole', async () => {
  const prev = ["merge gate for PR #41 (feat/login-fallback): Bob's answer needed, then the staging rerun must pass"];
  const bad = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: Bob replied.\n\n  The staging rerun still must pass`;
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([bad]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(r).open, prev);
});

test('Codex r4 #3: a second Closed line is a conflict: nothing closes; one Closed line may stand anywhere', () => {
  for (const sec of ['Closed: E1\n- a\nClosed: none', '- a\nClosed: E1\nClosed: none', 'Closed: E1\nClosed: E2']) {
    const t = takeOpenItems(`${OPEN_HEADING}\n${sec}`, 2);
    assert.equal(t.malformed, true, sec);
  }
  // a single Closed line after a bullet is no conflict (it was malformed before)
  for (const sec of ['Closed: E1\n- a', '- a\nClosed: E1']) assert.equal(takeOpenItems(`${OPEN_HEADING}\n${sec}`, 2).malformed, false, sec);
});

// --- Codex round 5 ------------------------------------------------------------------------------------------------
const filesSpan = (said = "reading; I'll tell Alice when the files are read") => {
  const round = (id) => [msg('assistant', [{ type: 'text', text: `${said} ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `git log: abc1234def ${'x'.repeat(5000)}` }])];
  return [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
};
const seqFetch = (answers, calls = []) => async (url, init) => {
  calls.push(JSON.parse(init.body));
  const a = answers[Math.min(calls.length - 1, answers.length - 1)];
  if (typeof a === 'number') return { ok: false, status: a, async text() { return 'refused'; }, headers: new Map() };
  return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: a }], stop_reason: 'end_turn', usage: {} }; } };
};
const LIST = `${OPEN_HEADING}\n- this agent owes Alice a message when the files are read`;

test('Codex r5 #5: two updates of one item conflict: the section is malformed and the item kept', async () => {
  const t = takeOpenItems(`${OPEN_HEADING}\nClosed: none\n- E1: staging gate still applies\n- E1: finance approval given`, 1);
  assert.equal(t.malformed, true);
  const prev = ['gate: staging rerun must pass before release'];
  const ms = span();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([`${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: staging gate still applies\n- E1: finance approval given`]).glm, layout: 3, archive: ARCH, openItems: prev });
  assert.deepEqual(openOf(r).open, prev);
});

test('Codex r6 #2: an indented heading is saved and restored whole', async () => {
  const ms = span();
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `git log: abc1234def fix login ${'log line '.repeat(300)}` }]);
  const first = `${BODY}\n- Pushed abc1234def to origin\n  ${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}`;
  const second = `${BODY}\n- git log showed abc1234def`;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, fetch: seqFetch([first, second, second]) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.deepEqual(openOf(r).open, BULLETS);
});

test('Codex r6 #3: a correction that is only a valid list is not discarded with its short body: the list joins the earlier notes', async () => {
  const ms = span();
  const only = `${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}\n${BULLETS.map((b) => `- ${b} (restated)`).join('\n')}`;
  const { glm, calls } = glmSeq([`${BODY}\n${OPEN_HEADING}\n- none`, only]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.equal(calls.length, 2);
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')), 'the earlier body');
  assert.equal(openOf(r).open.length, 6, 'with the corrected list');
});

test('Codex r7 #2: a concise list-only answer to a shape correction is validated and used, not discarded as starved', async () => {
  const ms = span();
  const first = `${BODY}\n${OPEN_HEADING}\n- Alice owes this agent an answer\nAnd a stray sentence.`;
  const second = `${OPEN_HEADING}\n- ${BULLETS[2]}`;
  const { glm, calls } = glmSeq([first, second]);
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: ['earlier item'] });
  assert.equal(calls.length, 2);
  assert.ok(second.length < 170, 'setup: under the minimum');
  assert.deepEqual(openOf(r).open, ['earlier item', BULLETS[2]]);
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')));
});

// --- Codex round 8 ------------------------------------------------------------------------------------------------
test('Codex r8 #1: a concise list that still leaves the notes unpublishable does not end the retries', async () => {
  const ms = filesSpan();
  const files = Array.from({ length: 8 }, () => '- /srv/toolu_b.md').join('\n');
  const first = `Task: read.\n- read /srv/toolu_a.md\n## Files to re-read\n${files}`;
  const second = `${OPEN_HEADING}\n- Alice owes a reply`;
  const third = `Task: read.\n- read /srv/toolu_a.md ${'and its contents '.repeat(12)}\n${LIST}\n## Files to re-read\n- /srv/toolu_b.md`;
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, fetch: seqFetch([first, second, third], calls) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: [] });
  assert.equal(calls.length, 3);
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published');
});

// --- Codex round 9 ------------------------------------------------------------------------------------------------
test('Codex r9 #1: a wrong name only in the list asks for nothing: the notes and the whole list publish from the one call', async () => {
  const ms = span();
  const bad = OPEN_ANSWER.replace('(feat/login-fallback)', '(feat/login-falback)');
  const prev = ['earlier item'];
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch([bad, 400], calls) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev });
  assert.equal(calls.length, 1);
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')), 'published');
  assert.deepEqual(openOf(r).open, [...prev, BULLETS[0], BULLETS[1], BULLETS[2].replace('feat/login-fallback', 'feat/login-falback')]);
});

test('Codex r9 #2: a concise list that presents an unproven act joins the notes as written', async () => {
  const ms = span();
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `git log: abc1234def fix login ${'log line '.repeat(300)}` }]);
  const second = `${OPEN_HEADING}\n- I pushed abc1234def; Alice still owes rollout sign-off`;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch([`${BODY}\n${OPEN_HEADING}\n- none`, second]) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [] });
  assert.deepEqual(openOf(r).open, ['I pushed abc1234def; Alice still owes rollout sign-off']);
});

// --- Codex round 10 -----------------------------------------------------------------------------------------------
const dianaSpan = () => [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
  msg('assistant', [{ type: 'text', text: 'Diana must authorize the launch of build 7.' }, { type: 'tool_use', id: 'toolu_d', name: 'Bash', input: { command: 'git log -1' } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_d', content: `abc1234def build 7 smoke test ${'log line '.repeat(300)}` }])];
const DIANA = 'Diana owes the launch authorization for build 7; not given yet';

test('Codex r10 #1: a wrong name in the list costs no call and no bullet', async () => {
  const ms = filesSpan();
  const first = `Task: read.\n- read /srv/toolu_a.md\n${OPEN_HEADING}\n- this agent owes Alice a message when the files are read; not sent as of the last read of both files, which ended without an error\n- Alice owes a look at /srv/toolu_c.md\n## Files to re-read\n- /srv/toolu_b.md`;
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch([first, first], calls) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: [] });
  assert.equal(calls.length, 1);
  assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), 'published');
  assert.deepEqual(openOf(r).open, ['this agent owes Alice a message when the files are read; not sent as of the last read of both files, which ended without an error',
    'Alice owes a look at /srv/toolu_c.md']);
});

test('Codex r10 #4: a list with an unproven act is carried as written, with no correction call', async () => {
  const ms = dianaSpan();
  const body = `Task: launch build 7.\n- git log -1 listed abc1234def ${'and the build log '.repeat(10)}`;
  const first = `${body}\n${OPEN_HEADING}\n- I pushed abc1234def; ${DIANA}`;
  const second = `${body}\n${OPEN_HEADING}\n- git log showed abc1234def; ${DIANA}`;
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch([first, second], calls) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: { path: '/x/a.md', turns: 'T2-T4' }, openItems: [] });
  assert.equal(calls.length, 1);
  assert.deepEqual(openOf(r).open, [`I pushed abc1234def; ${DIANA}`]);
});

// --- Invariants (manager note after Codex r10): one property-style test each, over the reply shapes the audit used ---
// A part with a cue ("I'll tell Alice"), a sha only a git log shows (abc1234def), two files, and file picks on: the
// minimum after the file list is 170 chars. P is carried in as E1; X is a new item; nobody closes anything unless the
// shape says "Closed: E1".
const P = 'precondition: Carol owes the release sign-off; not given yet';
const X = 'this agent owes Alice a message when the files are read; not sent yet';
const BODY_OK = `Task: read.\n- read /srv/toolu_a.md and /srv/toolu_b.md ${'and their contents '.repeat(10)}`;
const FILES = '\n## Files to re-read\n- /srv/toolu_b.md';
const SHAPES = {
  full_ok: `${BODY_OK}\n${OPEN_HEADING}\nClosed: none\n- ${X}${FILES}`,
  full_attr: `${BODY_OK}\n- Pushed abc1234def\n${OPEN_HEADING}\nClosed: none\n- ${X}${FILES}`,
  short: 'Task: read.\n- read /srv/toolu_a.md',
  below_min: `Task: read.\n- read /srv/toolu_a.md\n${OPEN_HEADING}\n- ${X}${FILES}`,
  list_only: `${OPEN_HEADING}\n- ${X}`,
  list_only_typo: `${OPEN_HEADING}\n- Alice owes a look at /srv/toolu_c.md`,
  list_only_unproven: `${OPEN_HEADING}\n- I pushed abc1234def; ${X}`,
  rewrite_none: `${BODY_OK}\n${OPEN_HEADING}\n- none${FILES}`,
  rewrite_drop: `${BODY_OK}\n${OPEN_HEADING}\n- Alice owes a look at the second file${FILES}`,
  rewrite_close: `${BODY_OK}\n${OPEN_HEADING}\nClosed: E1\n- ${X}${FILES}`,
  rewrite_update_unproven: `${BODY_OK}\n${OPEN_HEADING}\nClosed: none\n- E1: Pushed abc1234def; Carol still owes the sign-off\n- ${X}${FILES}`,
  no_section: `${BODY_OK}${FILES}`,
  typo_list: `${BODY_OK}\n${OPEN_HEADING}\nClosed: none\n- ${X}\n- Alice owes a look at /srv/toolu_c.md${FILES}`,
  malformed: `${BODY_OK}\n${OPEN_HEADING}\n- ${X}\nstray prose under the list${FILES}`,
  // long enough to read (the file list counts), too short to publish once the file list is out, and sent back for its
  // attribution: the shape that makes the earlier publishable answer the only safe one
  files_heavy_attr: `Task: read.\n- Pushed abc1234def\n${OPEN_HEADING}\nClosed: none\n- ${X}\n## Files to re-read\n${Array.from({ length: 6 }, () => '- /srv/toolu_b.md').join('\n')}`,
  full_attr2: `${BODY_OK}\n- Pushed abc1234def\n${OPEN_HEADING}\nClosed: none\n- ${X}\n- Bob owes the release gate review for the second file${FILES}`,
  list_two_unproven: `${OPEN_HEADING}\n- I pushed abc1234def\n- Carol owes the sign-off on the second file`,
  full_two_unproven: `${BODY_OK}\n${OPEN_HEADING}\nClosed: none\n- I pushed abc1234def\n- Carol owes the sign-off on the second file${FILES}`,
  http400: 400,
};
const usableFirst = ['full_attr', 'rewrite_none', 'rewrite_drop', 'no_section', 'typo_list', 'malformed', 'rewrite_update_unproven'];
async function runSeq(seq, prev = [P]) {
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: seq.length, retryBaseMs: 1, fetch: seqFetch(seq.map((n) => SHAPES[n]), calls) };
  const ms = filesSpan();
  return compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: prev });
}

test('INVARIANT 1: open-items validation never blocks or fails a compaction that has a publishable answer', async () => {
  let runs = 0;
  for (const first of usableFirst) for (const second of Object.keys(SHAPES)) for (const third of [null, 'http400', 'short', second]) {
    const seq = [first, second, ...(third ? [third] : [])];
    const r = await runSeq(seq).catch((e) => assert.fail(`${seq.join(' > ')}: ${e.message}`));
    assert.ok(!r.blocks[0].items.some((x) => x.kind === 'work-detail'), `${seq.join(' > ')}: published`);
    assert.ok(openOf(r), `${seq.join(' > ')}: a list`);
    runs++;
  }
  assert.ok(runs > 300, `swept ${runs} sequences`);
});

test('INVARIANT 2: a carried or validated item goes only when a reply explicitly closes it; never by omission, "- none", a short reply or a rewrite', async () => {
  for (const first of usableFirst) for (const second of Object.keys(SHAPES)) {
    const seq = [first, second];
    const open = openOf(await runSeq(seq)).open;
    // only an answer about the list closes: the reply to an open-items correction (first answer had no usable list)
    const explicitClose = second === 'rewrite_close' && ['rewrite_none', 'no_section', 'malformed'].includes(first);
    if (!explicitClose) assert.ok(open.includes(P) || open.some((t) => t.includes('Carol still owes')), `${seq.join(' > ')}: P kept (${JSON.stringify(open)})`);
  }
  // a validated new item survives every later reply to a correction about something else
  for (const second of Object.keys(SHAPES)) {
    const open = openOf(await runSeq(['full_attr', second])).open;
    assert.ok(open.includes(X), `full_attr > ${second}: X kept (${JSON.stringify(open)})`);
    assert.ok(open.includes(P), `full_attr > ${second}: P kept, an attribution rewrite cannot close it (${JSON.stringify(open)})`);
  }
  // an explicit close in a reply that is about the list does close it
  const closed = openOf(await runSeq(['rewrite_close'])).open;
  assert.ok(!closed.includes(P) && closed.includes(X));
  assert.ok(!openOf(await runSeq(['no_section', 'rewrite_close'])).open.includes(P), 'the answer to the list correction may close');
  // a validated item survives a later list correction that leaves it out (Codex r12 #2)
  for (const third of ['list_only', 'rewrite_drop', 'rewrite_none']) {
    const open = openOf(await runSeq(['full_attr2', 'no_section', third])).open;
    assert.ok(open.includes('Bob owes the release gate review for the second file') && open.includes(X), `full_attr2 > no_section > ${third}: validated items kept (${JSON.stringify(open)})`);
  }
});

test('INVARIANT 3: the identifier and attribution checks never change the list, concise or full: what GLM wrote is carried', async () => {
  for (const [seq, want] of [[['typo_list'], 'Alice owes a look at /srv/toolu_c.md'], [['rewrite_none', 'list_only_typo'], 'Alice owes a look at /srv/toolu_c.md'],
    [['malformed', 'typo_list'], 'Alice owes a look at /srv/toolu_c.md'], [['rewrite_none', 'list_only_unproven'], `I pushed abc1234def; ${X}`],
    [['full_two_unproven'], 'I pushed abc1234def'], [['rewrite_none', 'list_two_unproven'], 'I pushed abc1234def'],
    [['rewrite_update_unproven'], 'Pushed abc1234def; Carol still owes the sign-off']]) {
    const open = openOf(await runSeq(seq)).open;
    assert.ok(open.includes(want), `${seq.join(' > ')}: carried as written (${JSON.stringify(open)})`);
  }
  // ... and a first answer that passes the open-items check is the only call, whatever the checks find
  for (const first of ['full_attr', 'typo_list', 'full_two_unproven', 'rewrite_update_unproven']) {
    const calls = [];
    const ms = filesSpan();
    const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 3, retryBaseMs: 1, fetch: seqFetch([SHAPES[first], SHAPES.full_ok], calls) };
    await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' }, openItems: [P] });
    assert.equal(calls.length, 1, `${first}: one call`);
  }
});

// --- GitHub Codex review of #38 (P2 x2, both invariant 2) ---------------------------------------------------------
const LAUNCH = 'Diana owes the launch authorization for build 7; not given yet';

test('GitHub Codex P2 #2: an update claiming an unproven act is applied as written; the restated item stays open', async () => {
  const ms = span();
  ms[4] = msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `git log: abc1234def fix login ${'log line '.repeat(300)}` }]);
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- E1: Pushed abc1234def; Diana still owes the launch authorization\n- ${BULLETS[1]}`;
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmSeq([answer]).glm, layout: 3, archive: ARCH, openItems: [LAUNCH], log: (m) => logs.push(m) });
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): .*attribution 1 \(1 commit; would flag "abc1234def"/.test(l)), logs.join('\n'));
  assert.deepEqual(openOf(r).open, ['Pushed abc1234def; Diana still owes the launch authorization', BULLETS[1]], 'restated in place, open');
});

test('openUnits: a continuation belongs to its bullet; after a blank line it does not', () => {
  assert.deepEqual(openUnits('- a\n  b\n\n  c\nClosed: E1').map((u) => [u.bullet, u.lines.length]), [[true, 2], [false, 1], [false, 1], [false, 1]]);
});

test('GitHub Codex on #38: a retry after a transport failure is no correction: its valid closure is used', async () => {
  const ms = span();
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- ${BULLETS[1]}`;
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch([503, answer], calls) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [LAUNCH] });
  assert.equal(calls.length, 2);
  assert.ok(!lastText(calls[1]).includes('CORRECTION'), 'setup: the retry repeats the original prompt');
  assert.deepEqual(openOf(r).open, [BULLETS[1]], 'E1 closed as the answer says');
});

test('directiveRule: the closures and updates of a well-formed section; a malformed section authorizes nothing', async () => {
  const { directiveRule } = await import('../src/compactor.mjs');
  const t = takeOpenItems(`${OPEN_HEADING}\nClosed: E1, E2\n- E1: restated\n- E3: good`, 3);
  const r = directiveRule(t);
  assert.deepEqual([[...r.closed], [...r.replaced]], [[1, 2], [[1, 'restated'], [3, 'good']]]);
  assert.equal(directiveRule(takeOpenItems(`${OPEN_HEADING}\nClosed: E1\n- a\nstray`, 1)).closed.size, 0);
});

// --- a wrong name changes no directive: GLM's closures and updates apply as written (design decision) ------
const REVIEW = 'Bob owes the release review; not given yet';
const runDrop = async (answers, prev = [LAUNCH, REVIEW]) => {
  const logs = [];
  const ms = span();
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: seqFetch(answers) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: prev, log: (m) => logs.push(m) });
  return { open: openOf(r).open, logs, r };
};
const E2_UPDATE = 'E2: Bob gave the release review; the merge still waits on CI';

test('a wrong name in the notes leaves the notes and every closure and update as written', async () => {
  const answer = `${BODY}\n- the branch is feat/login-falback\n${OPEN_HEADING}\nClosed: E1\n- ${E2_UPDATE}\n- ${BULLETS[0]}`;
  const { open, logs, r } = await runDrop([answer]);
  assert.ok(logs.some((l) => /would flag "feat\/login-falback"/.test(l)), logs.join('\n'));
  assert.deepEqual(open, [E2_UPDATE.slice(4), BULLETS[0]], 'E1 closed, E2 updated, the new item added');
  assert.ok(!logs.some((l) => /are ignored|dropped/.test(l)), 'nothing ignored or dropped');
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.includes('- the branch is feat/login-falback')), 'the line is kept as written');
  assert.ok(logs.includes('GLM answered by m in 1 call(s)'));
});

test('an update naming a wrong name is applied as written; a closed and restated item stays open, restated', async () => {
  const inList = `${BODY}\n${OPEN_HEADING}\nClosed: E1\n- E1: Diana gave the launch authorization for feat/login-falback\n- ${E2_UPDATE}`;
  const both = `${BODY}\n- the branch is feat/login-falback\n${OPEN_HEADING}\nClosed: E1\n- E1: Diana gave the launch authorization for feat/login-falback\n- ${E2_UPDATE}`;
  for (const answer of [inList, both]) {
    const { open, logs } = await runDrop([answer]);
    assert.deepEqual(open, ['Diana gave the launch authorization for feat/login-falback', E2_UPDATE.slice(4)], logs.join('\n'));
    assert.ok(logs.includes('GLM answered by m in 1 call(s)'), 'no correction call');
  }
});

test('a new item naming a wrong name is carried as written beside the explicit closure and update', async () => {
  const answer = `${BODY}\n- the branch is feat/login-falback\n${OPEN_HEADING}\nClosed: E1\n- ${E2_UPDATE}\n- merge gate for PR #41 (feat/login-falback): Diana answered`;
  const { open, logs } = await runDrop([answer]);
  assert.deepEqual(open, [E2_UPDATE.slice(4), 'merge gate for PR #41 (feat/login-falback): Diana answered'], logs.join('\n'));
});

test('a dropped line in the section that is no bullet voids every directive, as a malformed section does', async () => {
  const answer = `${BODY}\n- the branch is feat/login-falback\n${OPEN_HEADING}\nClosed: E1\n- ${E2_UPDATE}\nsee feat/login-falback for the rest`;
  const { open, logs } = await runDrop([answer]);
  assert.deepEqual(open, [LAUNCH, REVIEW], `nothing closed or updated (${logs.join('\n')})`);
});

test('Codex r1: a heading that ends the section keeps a Closed line below it out of the section', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\n## Status for feat/login-falback\nClosed: E1\n- none`;
  const { open } = await runDrop([answer]);
  assert.ok(open.includes(LAUNCH), `E1 stays (${JSON.stringify(open)})`);
});

// --- the cost log names the call whose notes are published (live 2026-11-24: a pruned answer counted as discarded) ---
const usageFetch = (answers, calls = []) => async (url, init) => {
  calls.push(JSON.parse(init.body));
  const a = answers[Math.min(calls.length - 1, answers.length - 1)];
  if (typeof a === 'number') return { ok: false, status: a, async text() { return 'refused'; }, headers: new Map() };
  return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: a }], stop_reason: 'end_turn', usage: { input_tokens: 100 * calls.length, output_tokens: 10 * calls.length } }; } };
};

test('cost log: a wrong name costs no call; the one answer, published as written, is the call used', async () => {
  const ms = span();
  const bad = `${BODY}\n- worked on feat/login-falback\n${OPEN_HEADING}\n${BULLETS.map((b) => `- ${b}`).join('\n')}`;
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: usageFetch([bad, bad]) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (x) => logs.push(x) });
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.includes('- worked on feat/login-falback')), 'published as written');
  const lines = callLines(logs);
  assert.equal(lines.length, 1, logs.join('\n'));
  assert.match(lines[0], /GLM call 1 m: 100 in \/ 10 out .*outcome pending$/);
  assert.deepEqual(outcomeLines(logs), ['part 1/1: GLM call 1 outcome: used']);
  assert.ok(logs.includes('GLM total: 1 call(s), 100 in (0 cached, 0 cache write) / 10 out; discarded 0 call(s), 0 in / 0 out'), logs.join('\n'));
});

test('cost log: a final answer that cannot be published leaves every call discarded', async () => {
  const ms = span();
  // too short to publish, both times
  const bad = `Task: x.\n${OPEN_HEADING}\n- none`;
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: usageFetch([bad, bad]) };
  await assert.rejects(compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (x) => logs.push(x) }));
  assert.equal(callLines(logs).length, 2, logs.join('\n'));
  const fates = outcomeLines(logs);
  assert.equal(fates.length, 2, logs.join('\n'));
  assert.ok(fates.every((l) => /discarded \(starved: notes too short\)$/.test(l)), fates.join('\n'));
  assert.ok(logs.includes('GLM total: 2 call(s), 300 in (0 cached, 0 cache write) / 30 out; discarded 2 call(s), 300 in / 30 out'), logs.join('\n'));
});

test('cost log: an earlier answer kept as the best so far is the call used; the later one is discarded', async () => {
  const ms = span();
  // "- none" although the part reads as open: answer 1 is kept as the fallback; its correction is refused (HTTP 400)
  const bad = `${BODY}\n${OPEN_HEADING}\n- none`;
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, fetch: usageFetch([bad, 400]) };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (x) => logs.push(x) });
  assert.ok(r.blocks[0].items.some((x) => x.kind === 'work-summary' && x.text.startsWith('Task: watch')), 'published');
  const lines = callLines(logs);
  assert.equal(lines.length, 2, logs.join('\n'));
  assert.match(lines[0], /GLM call 1 m: 100 in \/ 10 out .*outcome pending$/);
  assert.match(lines[1], /GLM call 2 m: \? in \/ \? out .*HTTP 400, .*outcome pending$/);
  assert.deepEqual(outcomeLines(logs), ['part 1/1: GLM call 1 outcome: used', 'part 1/1: GLM call 2 outcome: discarded (HTTP 400)']);
  assert.ok(logs.includes('GLM total: 2 call(s), 100 in (0 cached, 0 cache write) / 10 out; discarded 1 call(s), 0 in / 0 out; usage unknown for 1 call(s)'), logs.join('\n'));
});

test('COMPACT_OPEN_SHOWN: how many are rendered; a list stored under another number is still read whole', async () => {
  assert.deepEqual([undefined, '', '0', '-1', '1.5', 'all', '1001', '99999'].map((v) => openShownFromEnv(v ?? '')), Array(8).fill(OPEN_SHOWN_DEFAULT));
  assert.deepEqual(['1', ' 150 ', '1000'].map(openShownFromEnv), [1, 150, 1000]);
  const list = Array.from({ length: 90 }, (_, i) => `owner ${i} owes item ${i}`);
  const aged = [{ path: '/x/000001-000002.md', count: 2, after: 6 }];
  const saved = process.env.COMPACT_OPEN_SHOWN;
  try {
    process.env.COMPACT_OPEN_SHOWN = '60';
    const { glm } = glmSeq([OPEN_ANSWER]);
    const r = await compact({ messages: span(), keepHead: 2, cut: span().length, glm, layout: 3, archive: ARCH, openItems: list });
    assert.equal(openOf(r).text.split('\n').length, 1 + 1 + 60);
    for (const now of ['150', '40', '1', '60']) {
      process.env.COMPACT_OPEN_SHOWN = now;
      assert.deepEqual(latestOpenItems(r.blocks), [...list, ...BULLETS], `read at ${now}`);
      assert.deepEqual(openItemsOf(r.blocks), [...list, ...BULLETS]);
    }
  } finally { if (saved === undefined) delete process.env.COMPACT_OPEN_SHOWN; else process.env.COMPACT_OPEN_SHOWN = saved; }
  for (const shown of [1, 40, 89, 90, 200]) for (const a of [[], aged]) assert.ok(rendersOpenItems(renderOpenItems(list, a, shown), list, a), `shown ${shown}`);
  // anything else is no list: a line changed, a count that does not fit, the note missing
  const text = renderOpenItems(list, aged, 40);
  for (const bad of [text.replace('item 89', 'item 88'), text.replace('(+50 more', '(+49 more'), text.replace('(+50 more', '(+90 more'), text.replace('(+50 more', '(+0 more'), renderOpenItems(list, [], 40), '', null]) {
    assert.equal(rendersOpenItems(bad, list, aged), false);
  }
  // an item whose own words are the counting line is an item like any other
  const odd = ['(+1 more open item(s), older, not shown here: as the agent wrote it', 'owner 1 owes item 1'];
  assert.ok(rendersOpenItems(renderOpenItems(odd), odd));
});
