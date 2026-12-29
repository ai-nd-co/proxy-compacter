// A span written in several calls (layout 3): each part is shown what the parts before it left open, so an item opened in
// one part and finished in a later one does not stay on the list. All text is invented; no real conversation is used.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact, isOpenItem, OPEN_HEADING, resetGlmFallback } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const round = (id, said) => [msg('assistant', [{ type: 'text', text: `${said} ${'I read the log and compared it with the last one. '.repeat(60)}` }, { type: 'tool_use', id, name: 'Bash', input: { command: `make check #${id}` } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: `check ${id} ran ${'log line '.repeat(330)}` }])];
const span = () => [msg('user', 'opening: you run the build track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'keep the build green' }]),
  ...round('toolu_a', 'The two failing tests come first.'), ...round('toolu_b', 'Alice wants the report.'),
  ...round('toolu_c', 'The tests pass now.'), ...round('toolu_d', 'The report has gone to Alice.')];
const TESTS = 'OWES: agent → Bob: fix the two failing tests. As of 03:07: under diagnosis.';
const REPORT = 'OWES: agent → Alice: the build report. As of 03:09: not sent.';
const OLD = 'WAITS: Carol → A or B for the cache change. As of 01:00: not answered.';
const LATER = 'ASKED: agent → Dave: may the runner be replaced? As of 04:00: no reply.';
const body = (n) => `Task: keep the build green, stretch ${n}.\n- ran the checks and read their logs ${'and wrote down what they said '.repeat(40)}`;
const note = (n, lines) => `${body(n)}\n${OPEN_HEADING}\n${lines.join('\n')}`;

// answers: one per part, a text or a function of the request; every call is recorded, and how many ran at the same time
async function run(answers, { prev = [], layout = 3, concurrency = 2, messages: m = span(), tries = 1, onCall = () => {}, ...more } = {}) {
  const calls = [], logs = [];
  let running = 0, most = 0;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', contextTokens: 100000, attempts: tries, retryBaseMs: 1, async fetch(url, init) {
    onCall(url);
    const k = calls.push(JSON.stringify(JSON.parse(init.body).messages)) - 1;
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 15));
    running--;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: answers[Math.min(k, answers.length - 1)] }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const r = await compact({ messages: m, keepHead: 1, cut: m.length, glm, nativeChunkTokens: 5500, concurrency, layout, log: (l) => logs.push(l),
    ...(layout === 3 ? { archive: { path: '/x/000001-000011.md', turns: 'T1-T10' }, openItems: prev } : {}), ...more });
  return { r, calls, logs, most: () => most, open: r.blocks.at(-1).items.find(isOpenItem) };
}

test('an item the first part opened and the second one finished is not on the list', async () => {
  const { calls, open, logs, r } = await run([note(1, [`- ${TESTS}`, `- ${REPORT}`]), note(2, ['Closed: E1, E2', `- ${LATER}`])]);
  assert.equal(calls.length, 2, 'the span took two calls');
  assert.ok(!calls[0].includes('These items were still open'), 'the first part has nothing before it');
  assert.ok(calls[1].includes(`E1: ${TESTS}`) && calls[1].includes(`E2: ${REPORT}`), 'the second part is shown what the first left open');
  assert.deepEqual(open.open, [LATER]);
  assert.ok(logs.some((l) => l.includes('1 open (0 carried, 0 of them updated, 0 closed, 1 new, 2 opened and finished within the span')), logs.join('\n'));
  assert.equal(r.stats.openItems.finishedWithin, 2);
  assert.ok(r.summary.includes('stretch 1') && r.summary.includes('stretch 2'), 'both notes are kept');
});

test('an update by the second part replaces the first part\'s text, and an item nobody closes stays as it is', async () => {
  const now = 'OWES: agent → Bob: fix the last failing test. As of 03:40: one of two is fixed.';
  const { open } = await run([note(1, [`- ${TESTS}`, `- ${REPORT}`]), note(2, ['Closed: none', `- E1: ${now}`])]);
  assert.deepEqual(open.open, [now, REPORT]);
});

test('the parts are asked in order, not side by side; without the list (layout 2) they still run together', async () => {
  const three = await run([note(1, [`- ${TESTS}`]), note(2, ['Closed: none'])]);
  assert.equal(three.most(), 1);
  const two = await run([body(1), body(2)], { layout: 2 });
  assert.equal(two.calls.length, 2);
  assert.equal(two.most(), 2);
});

test('a later part without a usable list changes nothing: what was open before it stays open', async () => {
  const { open } = await run([note(1, [`- ${TESTS}`]), body(2)]);
  assert.deepEqual(open.open, [TESTS]);
});

test('an item carried in from an earlier compaction ages once per compaction, however many parts there are; one updated or closed by any part counts once', async () => {
  const opts = { prev: [OLD, REPORT, TESTS], openAges: [1, 1, 1], openMaxAge: 6 };
  const sent = 'OWES: agent → Alice: the second half of the build report. As of 03:20: the first half is sent.';
  const { calls, open, logs } = await run([note(1, ['Closed: none', `- E2: ${sent}`]), note(2, ['Closed: E2, E3', `- ${LATER}`])], opts);
  assert.ok(calls[1].includes(`E2: ${sent}`), 'the second part sees the updated text');
  assert.deepEqual(open.open, [OLD, LATER]);
  assert.deepEqual(open.ages, [2, 0]);
  assert.ok(logs.some((l) => l.includes('2 open (1 carried, 0 of them updated, 2 closed, 1 new)')), logs.join('\n'));
});

test('a second attempt after the later part failed reuses the first part and shows its list again', async () => {
  let broken = true;
  const asked = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', contextTokens: 100000, fallbackModel: null, attempts: 1, retryBaseMs: 1, keepParts: true, async fetch(url, init) {
    const p = JSON.stringify(JSON.parse(init.body).messages); asked.push(p);
    const second = p.includes('These items were still open');
    if (second && broken) return { ok: false, status: 500, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"api_error","message":"x"}}'; } };
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: second ? note(2, ['Closed: E1']) : note(1, [`- ${TESTS}`, `- ${REPORT}`]) }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const go = () => { const m = span(); return compact({ messages: m, keepHead: 1, cut: m.length, glm, nativeChunkTokens: 5500, layout: 3, openItems: [], archive: { path: '/x/000001-000011.md', turns: 'T1-T10' } }); };
  await assert.rejects(go());
  broken = false;
  const r = await go();
  assert.equal(asked.filter((p) => !p.includes('These items were still open')).length, 1, 'the first part was asked for once');
  assert.deepEqual(r.blocks.at(-1).items.find(isOpenItem).open, [REPORT]);
});

test('a promise in the first part does not send back a second part that closes it and lists nothing new', async () => {
  const m = span();
  m[3].content[0].text = `I'll tell Alice when the tests pass. ${m[3].content[0].text}`;
  const { calls, open } = await run([note(1, [`- ${TESTS}`]), note(2, ['Closed: E1', '- none']), note(2, ['Closed: none', '- none'])], { messages: m, tries: 2 });
  assert.equal(calls.length, 2, 'no correction was asked for');
  assert.deepEqual(open.open, []);
  // the same promise in the second part itself still gets its one correction
  const own = span();
  own[7].content[0].text = `I'll tell Alice when the tests pass. ${own[7].content[0].text}`;
  assert.equal((await run([note(1, [`- ${TESTS}`]), note(2, ['Closed: E1', '- none'])], { messages: own, tries: 2 })).calls.length, 3);
});

test('a part without usable notes stops the parts after it', async () => {
  const list = `Short.\n\n## Files to re-read\n${Array.from({ length: 80 }, (_, i) => `- /work/made-up/file-${i}.txt`).join('\n')}`;
  const logs = [], calls = [];
  await assert.rejects(run([list, note(2, ['- none'])], { pickFiles: 5, onCall: (c) => calls.push(c), log: (l) => logs.push(l) }), /no usable summary/);
  assert.equal(calls.length, 1, logs.join('\n'));
});

test('short notes that are accepted after a correction of their list are kept for the next attempt too', async () => {
  resetGlmFallback();   // no part kept by another test
  let broken = true;
  const asked = [], logs = [];
  const prose = `Task: keep the build green.\n- ${'read the log. '.repeat(5)}`;
  const bad = `${prose}\n${OPEN_HEADING}\n- ${TESTS.replace('.', ` ${'and look at the runner again '.repeat(8)}.`)}\nThat is all.`;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', contextTokens: 100000, fallbackModel: null, attempts: 2, retryBaseMs: 1, keepParts: true, async fetch(url, init) {
    const p = JSON.stringify(JSON.parse(init.body).messages); asked.push(p);
    const second = p.includes('These items were still open');
    if (second && broken) return { ok: false, status: 400, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'; } };
    const text = second ? note(2, ['Closed: none']) : asked.length === 1 ? bad : `${OPEN_HEADING}\n- ${TESTS}`;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const go = () => { const m = span(); return compact({ messages: m, keepHead: 1, cut: m.length, glm, nativeChunkTokens: 5500, layout: 3, openItems: [], archive: { path: '/x/000001-000011.md', turns: 'T1-T10' }, log: (l) => logs.push(l) }); };
  await assert.rejects(go());
  const first = asked.filter((p) => !p.includes('These items were still open')).length;
  assert.equal(first, 2, `part 1 and the correction of its list\n${logs.join('\n')}`);
  broken = false;
  const r = await go();
  assert.equal(asked.filter((p) => !p.includes('These items were still open')).length, first, 'part 1 is not asked for again');
  assert.deepEqual(r.blocks.at(-1).items.find(isOpenItem).open, [TESTS]);
  assert.ok(r.summary.includes('read the log. read the log.'));
});
