// Open items age out (design decisionoption A): each carried item has an age, the
// compactions since it was added or last updated; one that reaches COMPACT_OPEN_MAX_AGE (default 3; 0 = off) leaves the
// list and is written, as stored, to that compaction's archive under "## Aged-out open items", and the list carries a
// note naming those archive files and what to search them for. All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { compact, compactWithEnv, dropSuperseded, isOpenItem, openItem, openItemsOf, openMaxAgeFromEnv, openStateOf, renderOpenItems, renderStack,
  validateBlocks, OPEN_HEADING } from '../src/compactor.mjs';
import { AGED_HEADING, agedOutNote, renderAgedSection } from '../src/archive.mjs';
import { RuleStore, Trigger, latestOpenItems, latestOpenState, ruleIdOf } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/arch/s1/000010-000020-aaaaaaaaaaaa.md', turns: 'T10-T19' };
// a part with no open-item cues, so "- none" is accepted in one call
function quiet(tag = 'q') {
  return [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]),
    msg('assistant', [{ type: 'text', text: 'Fixed the test.' }, { type: 'tool_use', id: `toolu_${tag}`, name: 'Bash', input: { command: 'npm test' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: `toolu_${tag}`, content: `pass ${'ok '.repeat(500)}` }])];
}
const BODY = `Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(50)}`;
const NOTHING = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- none`;
const A = 'OWES: agent → Alice: the test report for PR #41. As of 10:42 UTC: not sent.';
const B = 'ASKED: agent → Bob: can the lock ship without the bypass? As of 09:10 UTC: no reply.';
const C = 'WAITS: the owner → A or B for the rate-limit change. As of 11:00 UTC: not answered.';
const D = 'GATE: merging PR #41 needs Bob\'s answer on the fallback test. As of 11:30 UTC: not given.';
function glmSeq(answers, calls = []) {
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } } };
}
const openOf = (r) => r.blocks[0].items.find(isOpenItem);
const run = (answer, opts = {}) => { const ms = quiet(); const logs = []; const { glm, calls } = glmSeq([answer]);
  return compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, log: (m) => logs.push(m), ...opts }).then((r) => ({ r, logs, calls })); };

test('ages: a new item is 0, an "- E n:" update 0, an untouched carried item one older, a closed one gone', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- E3: ${C.replace('not answered', 'asked again')}\n- ${D}`;
  const { r } = await run(answer, { openItems: [A, B, C], openAges: [1, 0, 2], openMaxAge: 3 });
  const it = openOf(r);
  assert.deepEqual(it.open, [A, C.replace('not answered', 'asked again'), D]);
  assert.deepEqual(it.ages, [2, 0, 0]);
  assert.equal(it.text, renderOpenItems(it.open), 'nothing aged out: no note');
  assert.equal(r.openAgeOut, undefined);
  assert.equal(r.stats.openItems.agedOut, 0);
});

test('ages: text that only repeats a carried item word for word is no update; a near-duplicate with a new state is', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: ${A}\n- ${B}\n- ${C.replace('11:00', '12:00')}`;
  const { r } = await run(answer, { openItems: [A, B, C], openAges: [1, 1, 1], openMaxAge: 5 });
  const it = openOf(r);
  assert.deepEqual(it.open, [A, B, C.replace('11:00', '12:00')]);
  assert.deepEqual(it.ages, [2, 2, 0]);
});

test('age-out: items reaching the threshold leave the list, the note points to this archive, the log says so', async () => {
  const { r, logs } = await run(NOTHING, { openItems: [A, B, C], openAges: [2, 0, 2], openMaxAge: 3 });
  const it = openOf(r);
  assert.deepEqual(it.open, [B]);
  assert.deepEqual(it.ages, [1]);
  assert.deepEqual(it.agedOut, [{ path: ARCH.path, count: 2, after: 3 }]);
  const note = `2 older open item(s) with no update for 3 compactions were moved to ${ARCH.path} under "${AGED_HEADING}". If a person, ticket, PR or promise comes up that is not in this list, Grep that file for the name.`;
  assert.equal(it.text, `${OPEN_HEADING}\n- ${B}\n${note}`);
  assert.ok(r.summary.includes(it.text), 'the note is in the rendered summary');
  assert.deepEqual(r.openAgeOut.aged, [A, C], 'as stored, in list order');
  assert.equal(r.openAgeOut.after, 3);
  assert.equal(r.openAgeOut.item, it);
  assert.deepEqual(r.openAgeOut.fallback.open, [A, B, C]);
  assert.deepEqual(r.openAgeOut.fallback.ages, [3, 1, 3]);
  assert.equal(r.openAgeOut.fallback.agedOut, undefined);
  assert.ok(logs.some((l) => l === 'open items: 1 open (3 carried, 0 of them updated, 0 closed, 0 new, 2 aged out (age >= 3) to 000010-000020-aaaaaaaaaaaa.md)'), logs.join('\n'));
  assert.equal(r.stats.openItems.agedOut, 2);
  validateBlocks(r.blocks);
  // one below the threshold stays
  const { r: below } = await run(NOTHING, { openItems: [A], openAges: [1], openMaxAge: 3 });
  assert.deepEqual([openOf(below).open, openOf(below).ages, below.openAgeOut], [[A], [2], undefined]);
});

test('age-out: everything aged out renders "- none" with the note; the note is carried by a later round', async () => {
  const { r } = await run(NOTHING, { openItems: [A], openAges: [2], openMaxAge: 3 });
  const it = openOf(r);
  assert.ok(it.text.startsWith(`${OPEN_HEADING}\n- none\n1 older open item(s)`));
  const s = openStateOf(r.blocks);
  assert.deepEqual(s, { open: [], ages: [], agedOut: [{ path: ARCH.path, count: 1, after: 3 }] });
  // next round: nothing ages out, the record and the note are carried unchanged
  const { r: r2 } = await run(`${BODY}\n${OPEN_HEADING}\n- ${D}`, { openItems: s.open, openAges: s.ages, openAgedOut: s.agedOut, openMaxAge: 3 });
  assert.deepEqual(openOf(r2).agedOut, s.agedOut);
  assert.equal(openOf(r2).text, `${OPEN_HEADING}\n- ${D}\n${agedOutNote(s.agedOut)}`);
});

test('note: several archive files are listed newest last; past five, one grep line names the rest', () => {
  const e = (i, after = 3) => ({ path: `/arch/s1/00000${i}.md`, count: i, after });
  assert.equal(agedOutNote([e(1), e(2)]), [
    `3 older open item(s) with no update for 3 compactions were moved under "${AGED_HEADING}" in these archive files, newest last:`,
    '/arch/s1/000001.md', '/arch/s1/000002.md',
    'If a person, ticket, PR or promise comes up that is not in this list, Grep those files for the name.'].join('\n'));
  const seven = [1, 2, 3, 4, 5, 6, 7].map((i) => e(i));
  const lines = agedOutNote(seven).split('\n');
  assert.equal(lines[0], `28 older open item(s) with no update for 3 compactions were moved under "${AGED_HEADING}" in these archive files, newest last:`);
  assert.deepEqual(lines.slice(1, 6), [3, 4, 5, 6, 7].map((i) => `/arch/s1/00000${i}.md`));
  assert.equal(lines[6], `Older ones are in 2 more archive file(s) of this conversation: grep -l "${AGED_HEADING}" '/arch/s1'/*.md lists them.`);
  assert.equal(lines.length, 8);
  assert.match(agedOutNote([e(1, 3), e(2, 4)]), /no update for 3 or more compactions/, 'a threshold changed between rounds');
  // Codex r1 #7: the grep names the directories of the files not listed, each quoted (spaces, a moved archive dir)
  const moved = [{ path: '/old dir/a 1.md', count: 1, after: 3 }, ...[2, 3, 4, 5, 6].map((i) => e(i))];
  assert.match(agedOutNote(moved), /grep -l "## Aged-out open items" '\/old dir'\/\*\.md lists them\.$/m);
  // Codex r2 #6: nothing in a directory expands in a POSIX shell, a quote in it included
  const odd = [{ path: "/srv/it's $x/a.md", count: 1, after: 3 }, ...[2, 3, 4, 5, 6].map((i) => e(i))];
  assert.ok(agedOutNote(odd).includes(`grep -l "## Aged-out open items" '/srv/it'\\''s $x'/*.md lists them.`));
});

test('COMPACT_OPEN_MAX_AGE=0: the list, its text and the summary are exactly what they were without age-out', async () => {
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: E2\n- E3: ${C.replace('not answered', 'asked again')}\n- ${D}`;
  const base = await run(answer, { openItems: [A, B, C] });
  const off = await run(answer, { openItems: [A, B, C], openAges: [9, 9, 9], openMaxAge: 0 });
  assert.equal(JSON.stringify(off.r.blocks), JSON.stringify(base.r.blocks));
  assert.equal(off.r.summary, base.r.summary);
  assert.deepEqual(Object.keys(openOf(off.r)), ['kind', 'open', 'text'], 'the stored shape of before the feature');
  assert.equal(openOf(off.r).text, `${OPEN_HEADING}\n${[A, C.replace('not answered', 'asked again'), D].map((t) => `- ${t}`).join('\n')}`);
  assert.deepEqual(off.r.stats, { ...base.r.stats, ms: off.r.stats.ms });
  assert.equal(off.r.openAgeOut, undefined);
  assert.deepEqual(off.logs.filter((l) => l.startsWith('open items:')), base.logs.filter((l) => l.startsWith('open items:')));
  // env parsing: unset or empty 3, an integer as given, garbage 3
  assert.deepEqual([undefined, '', '0', '5', 'x', '-1', '2.5', ' ', ' 4 ', '1e1', '0x2'].map(openMaxAgeFromEnv), [3, 3, 0, 5, 3, 3, 3, 3, 4, 3, 3]);
});

test('old shape: a list without ages loads in the compactor and the trigger, every item 0; malformed ages are 0', () => {
  const old = { header: 'H', layout: 2, attrs: { archive: '/arch/x.md', turns: 'T0-T9' }, items: [{ kind: 'work-summary', open: [A, B], text: renderOpenItems([A, B]) }] };
  assert.deepEqual(openStateOf([old]), { open: [A, B], ages: [0, 0], agedOut: [] });
  assert.deepEqual(latestOpenState([old]), { open: [A, B], ages: [0, 0], agedOut: [] });
  assert.deepEqual(latestOpenItems([old]), [A, B]);
  const bad = { ...old, items: [{ ...old.items[0], ages: [1] }] };
  assert.deepEqual(latestOpenState([bad]).ages, [0, 0]);
  assert.deepEqual(openStateOf([bad]).ages, [0, 0]);
  // blank items are dropped with their ages
  const blank = openItem([A, '  ', B], { ages: [4, 5, 6] });
  assert.deepEqual(latestOpenState([{ items: [blank] }]), { open: [A, B], ages: [4, 6], agedOut: [] });
  assert.deepEqual(openStateOf([{ items: [blank] }]), { open: [A, B], ages: [4, 6], agedOut: [] });
});

test('new shape: both readers accept a list with a note; one whose note or record does not match is no list', () => {
  const agedOut = [{ path: '/arch/s1/000001.md', count: 2, after: 3 }];
  const it = openItem([A], { ages: [1], agedOut });
  assert.ok(isOpenItem(it));
  assert.deepEqual(latestOpenItems([{ items: [it] }]), [A]);
  assert.deepEqual(latestOpenState([{ items: [it] }]), { open: [A], ages: [1], agedOut });
  assert.deepEqual(openItemsOf([{ items: [it] }]), [A]);
  for (const broken of [{ ...it, agedOut: [{ ...agedOut[0], count: 3 }] }, { ...it, agedOut: [{ path: 'rel.md', count: 2, after: 3 }] }, { ...it, agedOut: 'x' },
    { ...it, text: renderOpenItems([A]) }]) {
    assert.ok(!isOpenItem(broken));
    assert.deepEqual(latestOpenItems([{ items: [broken] }]), []);
  }
  // the older list in the stack is not taken instead of a newer, unreadable one: dropSuperseded removes it first
  assert.deepEqual(dropSuperseded([{ header: 'H', items: [openItem([B])] }, { header: 'H', items: [it] }]).map((b) => b.items.length), [0, 1]);
});

test('compactWithEnv: the carried ages and record reach the compactor; COMPACT_OPEN_MAX_AGE sets the threshold, default 3', async (t) => {
  const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: NOTHING }], stop_reason: 'end_turn', usage: {} }));
  }); });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  t.after(() => srv.close());
  const keys = ['GLM_API_KEY', 'GLM_BASE_URL', 'COMPACT_LAYOUT', 'COMPACT_OPEN_ITEMS', 'COMPACT_OPEN_MAX_AGE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, { GLM_API_KEY: 'stub-key', GLM_BASE_URL: `http://127.0.0.1:${port}`, COMPACT_LAYOUT: '3' });
    delete process.env.COMPACT_OPEN_ITEMS; delete process.env.COMPACT_OPEN_MAX_AGE;
    const ms = quiet();
    const prevAged = [{ path: '/arch/s1/000001.md', count: 1, after: 3 }];
    const on = await compactWithEnv({ messages: ms, keepHead: 2, cut: ms.length, archive: ARCH, openItems: [A, B], openAges: [2, 1], openAgedOut: prevAged, archivesAgedOut: true });
    assert.deepEqual([openOf(on).open, openOf(on).ages], [[B], [2]]);
    assert.deepEqual(openOf(on).agedOut, [...prevAged, { path: ARCH.path, count: 1, after: 3 }]);
    // Codex r1 #3: a caller that does not say it archives aged-out items (a proxy without this feature) gets no age-out
    const old = await compactWithEnv({ messages: ms, keepHead: 2, cut: ms.length, archive: ARCH, openItems: [A, B], openAges: [2, 1] });
    assert.deepEqual(Object.keys(openOf(old)), ['kind', 'open', 'text']);
    assert.deepEqual(openOf(old).open, [A, B]);
    process.env.COMPACT_OPEN_MAX_AGE = '0';
    const off = await compactWithEnv({ messages: ms, keepHead: 2, cut: ms.length, archive: ARCH, openItems: [A, B], openAges: [2, 1], archivesAgedOut: true });
    assert.deepEqual(Object.keys(openOf(off)), ['kind', 'open', 'text']);
    assert.deepEqual(openOf(off).open, [A, B]);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

// --- through the trigger: the archive section, the fail-safe ------------------------------------------------------
const OPEN3 = `${BODY}\n${OPEN_HEADING}\n- ${A}\n- ${B}\n- ${C}`;
function rig({ answers, maxAge = 3, logs = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-ageout-'));
  const asked = [];
  const { glm } = glmSeq(answers);
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: (m) => logs.push(m), render: renderStack, dedupe: dropSuperseded,
    compact: (a) => { asked.push({ open: a.openItems, ages: a.openAges, agedOut: a.openAgedOut }); return compact({ ...a, glm, layout: 3, openMaxAge: maxAge, log: (m) => logs.push(m) }); } });
  const base = quiet('t');
  const body = (n) => { const m = [...base]; for (let i = 0; i < n; i++) m.push(msg('assistant', [{ type: 'text', text: `step ${i} ${'z'.repeat(1500)}` }]), msg('user', [{ type: 'text', text: `next ${i}` }]));
    return { metadata: { user_id: JSON.stringify({ session_id: 'age-1' }) }, tools: [{}], messages: m }; };
  return { t, dir, asked, logs, body, // `seen`: the rule this request was answered under, as the proxy reports it
    round: (n, seen) => t.onUsage('age-1', { cache_read_input_tokens: 1e6 }, body(n), 0, seen ? ruleIdOf(seen) : undefined) };
}
const archiveOf = (rule) => rule.blocks.at(-1).attrs.archive;
// every index row's line number points at its own turn heading
function assertIndex(text) {
  const lines = text.split('\n');
  const rows = [...text.matchAll(/^\| (T\d+) \| \w+ \| .* \| (\d+) \|$/gm)];
  assert.ok(rows.length > 0);
  for (const [, turn, line] of rows) assert.ok(lines[Number(line) - 1].startsWith(`## ${turn} · `), `${turn} at line ${line}`);
}

test('trigger: an item untouched for three compactions moves, word for word, to that round\'s archive after the turns; the index still holds', async () => {
  const g = rig({ answers: [OPEN3, NOTHING] });
  const sizes = [4, 30, 90, 250];
  const rules = [];
  for (const n of sizes) { const r = await g.round(n); assert.ok(r, `round for ${n}: ${g.logs.slice(-6).join(" / ")}`); rules.push(r); }
  assert.deepEqual(g.asked.map((a) => a.ages), [[], [0, 0, 0], [1, 1, 1], [2, 2, 2]], 'ages carried from rule to rule');
  const last = rules.at(-1);
  const st = latestOpenState(last.blocks);
  assert.deepEqual(st.open, []);
  const file = archiveOf(last);
  assert.deepEqual(st.agedOut, [{ path: file, count: 3, after: 3 }]);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith(renderAgedSection([A, B, C], 3)), 'the section closes the archive');
  assert.ok(text.includes(`\n${AGED_HEADING}\n\nThese open items had no update for 3 compactions`));
  assert.ok(text.includes(`\n- ${A}\n- ${B}\n- ${C}\n`));
  assertIndex(text);
  assert.ok(last.summary.includes(`${OPEN_HEADING}\n- none\n3 older open item(s) with no update for 3 compactions were moved to ${file} under "${AGED_HEADING}".`));
  // the earlier archives have no such section
  for (const r of rules.slice(0, -1)) assert.ok(!fs.readFileSync(archiveOf(r), 'utf8').includes(AGED_HEADING));
  assert.ok(g.logs.some((l) => / 3 aged out \(age >= 3\) to [\w-]+\.md\)$/.test(l)));
  // the next round carries the record and the note
  const next = await g.round(600, last);
  assert.ok(next);
  assert.deepEqual(g.asked.at(-1).agedOut, [{ path: file, count: 3, after: 3 }]);
  assert.deepEqual(latestOpenState(next.blocks).agedOut, [{ path: file, count: 3, after: 3 }]);
  assert.ok(next.summary.includes(`moved to ${file} under`));
  assert.ok(last.summary.includes(`## Open items leaving the list\n`) && last.summary.includes(`\n- ${A}\n- ${B}\n- ${C}`), 'shown in full once');
  assert.ok(!next.summary.includes('## Open items leaving the list'), 'and gone the round after');
});

test('trigger: when the archive cannot be written with the section, nothing ages out; the archive is still written', async (t) => {
  const logs = [];
  const g = rig({ answers: [OPEN3, NOTHING], logs });
  for (const n of [4, 30, 90]) assert.ok(await g.round(n));
  const write = fs.writeFileSync;
  t.after(() => { fs.writeFileSync = write; });
  fs.writeFileSync = function (p, data, ...rest) {
    if (typeof data === 'string' && data.includes(AGED_HEADING)) { const e = new Error('no space'); e.code = 'ENOSPC'; throw e; }
    return write.call(this, p, data, ...rest);
  };
  const r = await g.round(250);
  fs.writeFileSync = write;
  assert.ok(r, 'the rule is published');
  const st = latestOpenState(r.blocks);
  assert.deepEqual(st.open, [A, B, C], 'every item kept');
  assert.deepEqual(st.ages, [3, 3, 3], 'still old: they age out the next round');
  assert.deepEqual(st.agedOut, []);
  assert.ok(!r.summary.includes(AGED_HEADING));
  assert.ok(!r.summary.includes('## Open items leaving the list'), 'nothing left, so nothing is shown as leaving');
  const text = fs.readFileSync(archiveOf(r), 'utf8');
  assert.ok(!text.includes(AGED_HEADING));
  assertIndex(text);
  assert.ok(logs.some((l) => /open items: the archive could not be written with the aged-out section \(ENOSPC\); the 3 item\(s\) that would age out stay on the list this round/.test(l)), logs.join('\n'));
  assert.ok(!fs.readdirSync(path.dirname(archiveOf(r))).some((f) => f.endsWith('.tmp')));
  // next round, with the disk back: they go
  const r2 = await g.round(600);
  assert.deepEqual(latestOpenState(r2.blocks).open, []);
  assert.ok(fs.readFileSync(archiveOf(r2), 'utf8').endsWith(renderAgedSection([A, B, C], 3)));
});

test('trigger: an archive file that already exists without this round\'s section keeps the items', async () => {
  const logs = [];
  const g = rig({ answers: [OPEN3, NOTHING], logs });
  for (const n of [4, 30, 90]) assert.ok(await g.round(n));
  // learn the next archive's name without publishing: a dry compaction whose archive write we intercept
  const link = fs.linkSync;
  let target = null;
  fs.linkSync = function (from, to) { target = to; throw Object.assign(new Error('stop'), { code: 'EIO' }); };
  try { await g.round(250); } catch {}
  fs.linkSync = link;
  assert.ok(target, 'the archive name was seen');
  // the plain archive (no section) sits there, as an earlier attempt would have left it
  fs.writeFileSync(target, 'an earlier copy\n');
  const r = await g.round(250);
  assert.ok(r);
  assert.equal(archiveOf(r), target);
  assert.deepEqual(latestOpenState(r.blocks).open, [A, B, C]);
  assert.equal(fs.readFileSync(target, 'utf8'), 'an earlier copy\n', 'an existing archive is never rewritten');
  assert.ok(logs.some((l) => /open items: the archive file exists already without this round's aged-out section; the 3 item\(s\)/.test(l)));
});

// --- Codex round 1 ------------------------------------------------------------------------------------------------
test('Codex r1 #5: a near-duplicate that loses the merge does not make the kept, unchanged text young', async () => {
  // E1 restated word for word (an update, highest rank) and a bullet with the same obligation and a newer state: E1's text
  // is kept, and nothing that was kept changed
  const answer = `${BODY}\n${OPEN_HEADING}\nClosed: none\n- E1: ${A}\n- ${A.replace('not sent', 'half sent')}`;
  const { r } = await run(answer, { openItems: [A], openAges: [2], openMaxAge: 3 });
  assert.deepEqual(openOf(r).open, []);
  assert.deepEqual(r.openAgeOut.aged, [A]);
  // the newer state winning (a bullet over an untouched carried copy) is an update
  const { r: r2 } = await run(`${BODY}\n${OPEN_HEADING}\nClosed: none\n- ${A.replace('not sent', 'half sent')}`, { openItems: [A], openAges: [2], openMaxAge: 3 });
  assert.deepEqual([openOf(r2).open, openOf(r2).ages], [[A.replace('not sent', 'half sent')], [0]]);
});

test('Codex r1 #2/#8: age-out turned off after it ran stores the list as before the feature: no ages, no note; the log says so', async () => {
  const agedOut = [{ path: '/arch/s1/000001.md', count: 2, after: 3 }];
  const answer = `${BODY}\n${OPEN_HEADING}\n- ${D}`;
  const off = await run(answer, { openItems: [B], openAges: [1], openAgedOut: agedOut, openMaxAge: 0 });
  const base = await run(answer, { openItems: [B] });
  assert.deepEqual(Object.keys(openOf(off.r)), ['kind', 'open', 'text']);
  assert.equal(JSON.stringify(off.r.blocks), JSON.stringify(base.r.blocks));
  assert.ok(off.logs.includes('open items: age-out is off; the note pointing to 2 aged-out item(s) in 1 archive file(s) is dropped'), off.logs.join('\n'));
  assert.ok(!base.logs.some((l) => /age-out is off/.test(l)));
});

test('Codex r1 #1: a Windows archive path is a valid record for both readers', () => {
  const agedOut = [{ path: 'C:\\Users\\u\\archive\\s1\\000001.md', count: 1, after: 3 }];
  const it = openItem([A], { ages: [0], agedOut });
  assert.ok(isOpenItem(it));
  assert.deepEqual(latestOpenState([{ items: [it] }]).agedOut, agedOut);
  const many = [...agedOut, ...[2, 3, 4, 5, 6].map((i) => ({ path: `C:\\Users\\u\\archive\\s1\\00000${i}.md`, count: 1, after: 3 }))];
  assert.ok(agedOutNote(many).includes('grep -l "## Aged-out open items" \'C:\\Users\\u\\archive\\s1\'/*.md'));
  for (const bad of ['rel\\a.md', 'a.md', '/x/"q".md']) assert.ok(!isOpenItem({ ...openItem([A]), agedOut: [{ path: bad, count: 1, after: 3 }] }), bad);
});

test('Codex r1 #4: an archive another writer created first is never replaced; without this round\'s section the items stay', async (t) => {
  const logs = [];
  const g = rig({ answers: [OPEN3, NOTHING], logs });
  for (const n of [4, 30, 90]) assert.ok(await g.round(n));
  const link = fs.linkSync;
  t.after(() => { fs.linkSync = link; });
  let target = null;
  // the other writer wins the race between the existence check and the link
  fs.linkSync = function (from, to) { target = to; fs.writeFileSync(to, 'the other writer\'s plain copy\n'); return link.call(this, from, to); };
  const r = await g.round(250);
  fs.linkSync = link;
  assert.ok(r && target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'the other writer\'s plain copy\n', 'not replaced');
  assert.deepEqual(latestOpenState(r.blocks).open, [A, B, C]);
  assert.ok(logs.some((l) => /exists already without this round's aged-out section; the 3 item\(s\)/.test(l)));
  assert.ok(!fs.readdirSync(path.dirname(target)).some((f) => f.endsWith('.tmp')), 'no temporary file left');
});

// --- Codex round 2 ------------------------------------------------------------------------------------------------
test('Codex r2 #1 / r3 / r4: without hard links nothing ages out; the plain archive is renamed into place whole, never over another writer\'s file', async (t) => {
  const link = fs.linkSync;
  t.after(() => { fs.linkSync = link; });
  const noLinks = () => { throw Object.assign(new Error('no hard links'), { code: 'EPERM' }); };
  // alone: no section (it could only be installed by a link), the items stay, the plain archive is whole
  const glogs = [];
  const g = rig({ answers: [OPEN3, NOTHING], logs: glogs });
  for (const n of [4, 30, 90]) assert.ok(await g.round(n));
  fs.linkSync = noLinks;
  const r = await g.round(250);
  fs.linkSync = link;
  assert.deepEqual(latestOpenState(r.blocks).open, [A, B, C]);
  const plainText = fs.readFileSync(archiveOf(r), 'utf8');
  assert.ok(!plainText.includes(AGED_HEADING));
  assertIndex(plainText);
  assert.ok(glogs.some((l) => /could not be written with the aged-out section \(EPERM\); the 3 item\(s\)/.test(l)), glogs.slice(-4).join('\n'));
  assert.ok(!fs.readdirSync(path.dirname(archiveOf(r))).some((f) => f.endsWith('.tmp')));
  // another writer creates the file first: it stays, the items stay
  const logs = [];
  const h = rig({ answers: [OPEN3, NOTHING], logs });
  for (const n of [4, 30, 90]) assert.ok(await h.round(n));
  let target = null;
  fs.linkSync = function (from, to) { target = to; fs.writeFileSync(to, 'the other writer\'s plain copy\n'); return noLinks(); };
  const r2 = await h.round(250);
  fs.linkSync = link;
  assert.ok(r2 && target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'the other writer\'s plain copy\n');
  assert.deepEqual(latestOpenState(r2.blocks).open, [A, B, C]);
  assert.ok(!fs.readdirSync(path.dirname(target)).some((f) => f.endsWith('.tmp')));
});

test('Codex r2 #2: an unreadable thing at the archive path (a dangling link) means no rule, never one naming a missing archive', async (t) => {
  const logs = [];
  const g = rig({ answers: [OPEN3, NOTHING], logs });
  for (const n of [4, 30, 90]) assert.ok(await g.round(n));
  const link = fs.linkSync;
  t.after(() => { fs.linkSync = link; });
  let target = null;
  // first learn the name (refuse the link once), then leave a dangling link there
  fs.linkSync = function (from, to) { target = to; throw Object.assign(new Error('stop'), { code: 'EIO' }); };
  assert.equal(await g.round(250), null);
  fs.linkSync = link;
  try { fs.symlinkSync(path.join(path.dirname(target), 'nowhere.md'), target); } catch (e) { t.skip(`no symlinks here (${e.code})`); return; }
  const before = g.t.store.matchAny(g.body(250).messages, 'age-1')?.rule;
  assert.equal(await g.round(250), null, 'not published');
  assert.equal(g.t.store.matchAny(g.body(250).messages, 'age-1')?.rule, before, 'the earlier rule stays');
  assert.ok(logs.some((l) => /could not be created or read; rule not saved/.test(l)), logs.slice(-5).join('\n'));
});

test('Codex r2 #5: a pointer note that alone would grow the request makes nothing age out, instead of refusing the compaction', async () => {
  const logs = [];
  const huge = [1, 2, 3, 4, 5].map((i) => ({ path: `/arch/${String(i).repeat(1)}${'p'.repeat(150000)}.md`, count: 1, after: 3 }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-ageout-grow-'));
  const { glm } = glmSeq([OPEN3, NOTHING]);
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: (m) => logs.push(m), render: renderStack, dedupe: dropSuperseded,
    compact: async (a) => {
      const r = await compact({ ...a, glm, layout: 3, openMaxAge: 3, log: (m) => logs.push(m) });
      if (!r.openAgeOut) return r;
      // the aged list with an oversized note (five very long archive paths); the fallback list stays small
      const big = openItem(r.openAgeOut.item.open, { ages: r.openAgeOut.item.ages, agedOut: [...huge, ...r.openAgeOut.item.agedOut] });
      const blocks = [{ ...r.blocks[0], items: r.blocks[0].items.map((x) => (x === r.openAgeOut.item ? big : x)) }];
      return { ...r, blocks, summary: renderStack(blocks), openAgeOut: { ...r.openAgeOut, item: big } };
    } });
  const base = quiet('g');
  const body = (n) => { const m = [...base]; for (let i = 0; i < n; i++) m.push(msg('assistant', [{ type: 'text', text: `step ${i} ${'z'.repeat(1500)}` }]), msg('user', [{ type: 'text', text: `next ${i}` }]));
    return { metadata: { user_id: JSON.stringify({ session_id: 'grow-1' }) }, tools: [{}], messages: m }; };
  for (const n of [4, 30, 90]) assert.ok(await t.onUsage('grow-1', { cache_read_input_tokens: 1e6 }, body(n)));
  const r = await t.onUsage('grow-1', { cache_read_input_tokens: 1e6 }, body(250));
  assert.ok(r, logs.slice(-4).join('\n'));
  assert.deepEqual(latestOpenState(r.blocks).open, [A, B, C]);
  assert.ok(!r.summary.includes('pppppppppp'));
  assert.ok(!fs.readFileSync(archiveOf(r), 'utf8').includes(AGED_HEADING), 'nothing aged out, so no section');
  assert.ok(logs.some((l) => /open items: the list with the pointer note would grow the request; the 3 item\(s\) that would age out stay on the list this round/.test(l)));
});

const LEAVING = '## Open items leaving the list';
test('audit r1 P1: a section no request was answered with yet goes on to the next summary; once answered with, it goes', async () => {
  const g = rig({ answers: [OPEN3, NOTHING] });
  let last = null;
  for (const n of [4, 30, 90, 250]) last = await g.round(n, last);
  assert.ok(last.summary.includes(LEAVING));
  const second = await g.round(600);   // compacted again before any request went out with `last`
  assert.ok(second.summary.includes(LEAVING), 'the agent has not seen it: shown still');
  assert.equal(second.blocks.filter((b) => b.items.some((it) => it.leaving)).length, 1, 'in the newest block only');
  assert.deepEqual(second.blocks.at(-1).items.find((it) => it.leaving).leaving, [A, B, C]);
  assert.equal(renderStack(second.blocks).split(A).length, 2, 'once');
  const third = await g.round(1300, second);
  assert.ok(third && !third.summary.includes(LEAVING), 'answered with: gone');
});

test('audit r1 P1: several compactions inside one held request lose nothing', async () => {
  const g = rig({ answers: [OPEN3, NOTHING] });
  let last = null;
  for (const n of [4, 30]) last = await g.round(n, last);   // the items are one compaction old when the request is held
  const before = g.asked.length, body = g.body(600);
  g.t.hardCap = 1;
  const r = await g.t.ensureUnder('age-1', body, () => 1e6 - g.asked.length, Infinity);
  assert.ok(r, g.logs.slice(-5).join(' / '));
  assert.ok(g.asked.length - before >= 3, `${g.asked.length - before} compactions in the hold`);
  assert.deepEqual(latestOpenState(r.blocks).open, [], 'all left the list before the last of them');
  assert.deepEqual(g.asked.at(-1).open, []);
  for (const t of [A, B, C]) assert.ok(renderStack(r.blocks).includes(t), t);
});
