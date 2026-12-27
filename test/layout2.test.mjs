import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compact, classify, planNative, nativeExcerpt, frameExcerpt, renderStack, validateBlocks, recompactOldest,
  NATIVE_CHUNK_TOKENS } from '../src/compactor.mjs';
import { PROMPT_RESERVE_TOKENS, OUTPUT_RESERVE_TOKENS } from '../src/backends.mjs';

const msg = (role, content) => ({ role, content });
const CHANNEL = '<channel source="watch" watch="hub" ts="2026-10-06T20:00:00Z">\n[hub] coordinator → me: check the path /srv/queue-box\n</channel>';

// A GLM stub for the native path: records requests, answers with notes (or whatever `answer` returns).
function nativeGlm(answer = () => `Task: keep the hub running.\n- NATIVE-NOTES ${'detail '.repeat(40)}`) {
  const calls = [];
  const glm = {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.3', attempts: 4,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      calls.push(body);
      const text = answer(body, calls.length);
      return { ok: true, status: 200, async json() {
        return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } };
      } };
    },
  };
  return { glm, calls };
}

// One tool round with a big result, so a stretch is long enough to be summarized rather than quoted.
const round = (id, out = 'x'.repeat(3000)) => [
  msg('assistant', [{ type: 'thinking', thinking: 'secret', signature: 'SIG' }, { type: 'text', text: `running ${id}` },
    { type: 'tool_use', id, name: 'Bash', input: { command: `ls /srv/${id}` } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: out }]),
];

const conversation = () => [
  msg('user', 'opening request: keep the hub running'),
  msg('assistant', [{ type: 'text', text: 'on it' }]),
  msg('user', [{ type: 'text', text: 'please check the hub' }]),
  ...round('toolu_a'),
  msg('user', [{ type: 'text', text: CHANNEL }]),
  ...round('toolu_b'),
  msg('user', [{ type: 'text', text: 'thanks, now the releases dir' }]),
  ...round('toolu_c'),
  msg('assistant', [{ type: 'text', text: 'done' }]),
];

test('planNative with wholeRounds: a chunk is over the limit only when one round alone is, whatever its tool results weigh', () => {
  const ms = [{ role: 'user', content: 'start' }];
  const items = [];
  // small assistant messages, each followed by a tool result of 40 to 340 tokens; round 7 alone is over the limit
  for (let r = 0; r < 20; r++) {
    ms.push({ role: 'assistant', content: 'a' }, { role: 'user', content: 'r' });
    items.push({ msg: ms.length - 2, kind: 'other', text: 'a'.repeat(35) });
    items.push({ msg: ms.length - 1, kind: 'other', text: 'r'.repeat(r === 7 ? 7000 : 140 + 350 * (r % 4)) });
  }
  const sizeOf = (c) => items.filter((it) => it.msg >= c.from && it.msg < c.to).reduce((n, it) => n + Math.ceil(it.text.length / 3.5), 0);
  const chunks = planNative(ms, items, 1, ms.length, { chunkTokens: 700, wholeRounds: true });
  assert.equal(chunks[0].from, 1);
  assert.equal(chunks.at(-1).to, ms.length);
  for (let i = 1; i < chunks.length; i++) { assert.equal(chunks[i].from, chunks[i - 1].to); assert.equal(ms[chunks[i].from].role, 'assistant'); }
  const over = chunks.filter((c) => sizeOf(c) > 700);
  assert.equal(over.length, 1);
  assert.equal(over[0].to - over[0].from, 2);
});

test('planNative with wholeRounds: a small last part is evened out over the same number of parts, none over the limit; other plans stay filled up', () => {
  const plan = (sizes, chunkTokens, wholeRounds = true) => {
    const ms = [{ role: 'user', content: 'start' }], items = [];
    for (const n of sizes) { ms.push({ role: 'assistant', content: 'a' }, { role: 'user', content: 'r' }); items.push({ msg: ms.length - 1, kind: 'other', text: 'r'.repeat(Math.floor(n * 3.5)) }); }
    const chunks = planNative(ms, items, 1, ms.length, { chunkTokens, wholeRounds });
    assert.equal(chunks[0].from, 1);
    assert.equal(chunks.at(-1).to, ms.length);
    for (let i = 1; i < chunks.length; i++) { assert.equal(chunks[i].from, chunks[i - 1].to); assert.equal(ms[chunks[i].from].role, 'assistant'); }
    return chunks.map((c) => items.filter((it) => it.msg >= c.from && it.msg < c.to).reduce((n, it) => n + Math.ceil(it.text.length / 3.5), 0));
  };
  // just over one part: two halves, not a full one and a scrap
  assert.deepEqual(plan(Array(103).fill(10), 1000), [520, 510]);
  // one more round than two parts hold: three thirds
  assert.deepEqual(plan(Array(201).fill(10), 1000), [670, 670, 670]);
  // a last part of a tenth of the limit or more stays as it is
  assert.deepEqual(plan(Array(110).fill(10), 1000), [1000, 100]);
  assert.deepEqual(plan(Array(109).fill(10), 1000), [550, 540]);
  // it fits: one part, as before; and without wholeRounds nothing is evened out
  assert.deepEqual(plan(Array(100).fill(10), 1000), [1000]);
  assert.deepEqual(plan(Array(103).fill(10), 1000, false), [1010, 20]);
  // one round over the limit stays a part of its own; the others are not split further for it
  assert.deepEqual(plan([300, 300, 5000, 300, 50], 1000), [600, 5000, 350]);
  assert.deepEqual(plan([5000, 0, 50], 1000), [5000, 50]);
  // any sizes: never more parts than filling up gives, and never a part over the limit that is not one round
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let k = 0; k < 300; k++) {
    const sizes = Array.from({ length: 1 + rnd(60) }, () => rnd(10) ? rnd(300) : 0), limit = 300 + rnd(900) + 0.5;
    let count = 1, sum = 0;
    for (const n of sizes) { if (sum && sum + n > limit) { count++; sum = 0; } sum += n; }
    const got = plan(sizes, limit);
    assert.ok(got.length <= count && got.every((n) => n <= limit), JSON.stringify({ sizes, limit, got, count }));
  }
});

test('planNative: chunks cover the span contiguously and start only at assistant messages', () => {
  const ms = conversation();
  const items = classify(ms, 2, ms.length);
  const chunks = planNative(ms, items, 2, ms.length, { chunkTokens: 900 });
  assert.ok(chunks.length > 1, 'small chunk size splits the span');
  assert.equal(chunks[0].from, 2);
  assert.equal(chunks.at(-1).to, ms.length);
  for (let i = 1; i < chunks.length; i++) {
    assert.equal(chunks[i].from, chunks[i - 1].to);
    assert.equal(ms[chunks[i].from].role, 'assistant');
  }
});

test('nativeExcerpt: thinking dropped, tool rounds native, preserved items marked once, unpaired calls as text', () => {
  const ms = conversation();
  const items = classify(ms, 2, ms.length);
  const numbered = new Map();
  let n = 0;
  for (const it of items) if (it.kind !== 'other') { n++; for (const p of it.poss) numbered.set(p, { n, kind: it.kind }); }
  assert.equal(n, 3);
  // start mid-round: the first message is a tool_result whose call is outside; end mid-round too
  const from = 4, to = ms.length - 2;
  const ex = nativeExcerpt(ms, from, to, numbered);
  const all = ex.messages.flatMap((m) => m.content);
  assert.ok(!JSON.stringify(ex.messages).includes('SIG') && !all.some((b) => b.type === 'thinking'), 'no thinking');
  assert.match(all[0].text, /^\[output of a call made outside this excerpt\]/);
  assert.ok(all.some((b) => b.type === 'tool_use' && b.id === 'toolu_b'), 'answered call stays native');
  assert.ok(all.some((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_b'));
  assert.ok(all.some((b) => b.type === 'text' && /^\[this agent ran Bash\]/.test(b.text)), 'unanswered call becomes text');
  assert.ok(!all.some((b) => b.type === 'tool_use' && b.id === 'toolu_c'));
  const marks = all.filter((b) => b.type === 'text').flatMap((b) => [...b.text.matchAll(/^\[#(\d+): /gm)].map((x) => +x[1]));
  assert.deepEqual(marks, [2, 3]);
  assert.deepEqual(ex.tools.map((t) => t.name), ['Bash']);
  const framed = frameExcerpt(ex.messages, 'CTX', 'INS');
  assert.equal(framed[0].role, 'user');
  assert.equal(framed[0].content[0].text, 'CTX');
  assert.equal(framed.at(-1).content.at(-1).text, 'INS');
  for (let i = 1; i < framed.length; i++) assert.notEqual(framed[i].role, framed[i - 1].role);
});

test('compact layout 2: preserved messages first and byte-identical, work placed by number, GLM gets native blocks', async () => {
  const ms = conversation();
  const { glm, calls } = nativeGlm();
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 2, nativeChunkTokens: 1200, concurrency: 1 });
  const s = r.summary;
  const pre = s.indexOf('<preserved-messages>');
  const firstWork = s.search(/<work-(summary|detail)/);
  assert.ok(pre > 0 && firstWork > pre, 'preserved section comes before the work');
  assert.ok(s.includes('<user-message n=1>\nplease check the hub\n</user-message>'));
  assert.ok(s.includes(`<channel-notification n=2>\n${CHANNEL}\n</channel-notification>`));
  assert.ok(s.includes('<user-message n=3>\nthanks, now the releases dir\n</user-message>'));
  assert.match(s, /<work-summary during="#1-#3">/);
  assert.match(s, /<work-summary after="#3">/);
  assert.equal(renderStack(r.blocks), s);
  validateBlocks(r.blocks);
  assert.ok(calls.length >= 2);
  for (const body of calls) {
    assert.deepEqual(body.tool_choice, { type: 'none' });
    assert.ok(body.tools.some((t) => t.name === 'Bash'));
    assert.match(body.system, /The material is given to you as the conversation itself/);
    assert.doesNotMatch(body.system, /Only blocks labelled/);
    assert.ok(body.messages.flatMap((m) => m.content).some((b) => b.type === 'tool_use'));
    assert.match(body.messages.at(-1).content.at(-1).text, /^END OF EXCERPT/);
  }
  assert.equal(r.stats.layout, 2);
  assert.equal(r.stats.items.notification, 1);
});

test('compact layout 2: a near-miss identifier is published as written, in one call, and logged (checks are log only)', async () => {
  const ms = conversation();
  const { glm, calls } = nativeGlm(() => `Task: x\n- listed /srv/toolu_bb ${'detail '.repeat(40)}`);
  const logs = [];
  const r = await compact({ messages: ms, keepHead: 2, cut: 9, glm, layout: 2, nativeChunkTokens: 100000, log: (l) => logs.push(l) });
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(calls).includes('CORRECTION'));
  assert.ok(r.summary.includes('/srv/toolu_bb '));
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): identifiers 1 \(1 path; would flag "\/srv\/toolu_bb", nearest "\/srv\/toolu_[ab]"\)/.test(l)), logs.join('\n'));
});

test('compact layout 2: a short stretch is quoted, not summarized', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', 'hi'),
    msg('assistant', [{ type: 'text', text: 'short work' }])];
  const { glm, calls } = nativeGlm();
  const r = await compact({ messages: ms, keepHead: 2, cut: 4, glm, layout: 2 });
  assert.equal(calls.length, 0);
  assert.match(r.summary, /<work-detail during="#1">\n\[this agent wrote\]\nshort work\n<\/work-detail>/);
});

test('layout 2 blocks survive re-compaction with their layout and placement', async () => {
  const ms = conversation();
  const { glm } = nativeGlm();
  const a = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 2, nativeChunkTokens: 1200, concurrency: 1 });
  const b = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 2, nativeChunkTokens: 1200, concurrency: 1 });
  const recGlm = {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.3', attempts: 2,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      const segs = [...body.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((x) => +x[1]);
      const text = segs.map((n) => `=== NOTES ${n} ===\nTask: x\n- short ${'d '.repeat(70)}`).join('\n');
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
    },
  };
  const blocks = [...a.blocks, ...b.blocks];
  const out = await recompactOldest({ blocks, budgetTokens: 10, glm: recGlm });
  assert.equal(out.blocks[0].layout, 2);
  const s = renderStack([out.blocks[0]]);
  assert.match(s, /<work-summary during="#1-#3">/);
  assert.ok(s.includes(`<channel-notification n=2>\n${CHANNEL}\n</channel-notification>`));
});

test('NATIVE_CHUNK_TOKENS is a sane default', () => {
  assert.ok(NATIVE_CHUNK_TOKENS >= 5000 && NATIVE_CHUNK_TOKENS <= 60000);
});

test('nativeExcerpt: tool input strings reach the corpus unescaped', () => {
  const ms = [msg('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git commit -m "x\nClaude-Session: abc"' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])];
  const ex = nativeExcerpt(ms, 0, 2, new Map());
  assert.match(ex.corpus, /^Claude-Session: abc"$/m);
});

test('compact layout 2: an earlier compacted block inside the span is carried through', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('user', [{ type: 'text', text: '<compacted-history>KEEP THIS HISTORY</compacted-history>' }]),
    msg('assistant', [{ type: 'text', text: 'done' }])];
  const { glm } = nativeGlm();
  const r = await compact({ messages: ms, keepHead: 2, cut: 4, glm, layout: 2 });
  assert.ok(r.summary.includes('KEEP THIS HISTORY'));
  assert.equal(renderStack(r.blocks), r.summary);
});

test('nativeExcerpt: a recurring tool id is paired per message, and an unanswered repeat becomes text', () => {
  const use = (id) => msg('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }]);
  const res = (id) => msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
  const ex = nativeExcerpt([use('x'), res('x'), use('x')], 0, 3, new Map());
  const kinds = ex.messages.map((m) => m.content.map((b) => b.type).join(','));
  assert.deepEqual(kinds, ['tool_use', 'tool_result', 'text']);
  const dupRes = nativeExcerpt([use('y'), msg('user', [{ type: 'tool_result', tool_use_id: 'y', content: 'a' }, { type: 'tool_result', tool_use_id: 'y', content: 'b' }])], 0, 2, new Map());
  assert.ok(!dupRes.messages.flatMap((m) => m.content).some((b) => b.type === 'tool_use' || b.type === 'tool_result'), 'a duplicated result pairs nothing');
});

test('nativeExcerpt: a huge tool input is capped as a whole, like layout 1', () => {
  const edits = Array.from({ length: 300 }, (_, i) => ({ old_string: `a${i}`, new_string: 'z'.repeat(4000) }));
  const ms = [msg('assistant', [{ type: 'tool_use', id: 't', name: 'MultiEdit', input: { file_path: '/x', edits } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }])];
  const ex = nativeExcerpt(ms, 0, 2, new Map());
  assert.ok(JSON.stringify(ex.messages).length < 20000, `excerpt ${JSON.stringify(ex.messages).length} chars`);
  assert.ok(ex.messages[0].content[0].input.truncated_input);
});

test('nativeExcerpt: raw input strings stay in the corpus when the call becomes text or is capped', () => {
  const unanswered = nativeExcerpt([msg('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git commit -m "x\nClaude-Session: abc"' } }])], 0, 1, new Map());
  assert.equal(unanswered.messages[0].content[0].type, 'text');
  assert.match(unanswered.corpus, /^Claude-Session: abc"$/m);
  const edits = Array.from({ length: 300 }, (_, i) => ({ old_string: `a${i}`, new_string: `line\nMarker-${i} ${'z'.repeat(100)}` }));
  const capped = nativeExcerpt([msg('assistant', [{ type: 'tool_use', id: 't', name: 'MultiEdit', input: { edits } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }])], 0, 2, new Map());
  assert.ok(capped.messages[0].content[0].input.truncated_input);
  assert.match(capped.corpus, /^Marker-0 z/m);
});

test('layout 2: a large message kept word for word raises no size alarm for the part around it', async () => {
  const run = async (kept, note) => {
    const ms = [msg('user', 'opening request'), msg('assistant', [{ type: 'text', text: 'on it' }]), msg('user', 'go on'), msg('assistant', Array.from({ length: note }, (_, i) => ({ type: 'text', text: `${i} ${'n'.repeat(1000)}` }))), msg('user', 'k'.repeat(kept)), msg('assistant', [{ type: 'text', text: 'done' }])];
    const { glm } = nativeGlm(() => 'Task: go on.'), logs = [];
    await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: { ...glm, contextTokens: 400000 }, nativeChunkTokens: 5000, layout: 2, archive: { path: '/x/000002-000006.md', turns: 'T2-T3' }, log: (x) => logs.push(x) });
    return logs.filter((l) => /over the summariser's window/.test(l)).length;
  };
  assert.equal(await run(40000, 3), 0);
  assert.equal(await run(100, 40), 1);
});

test('layout 3: a part filled up to the window raises no size alarm; one message run larger than it still does', async () => {
  const ms = [msg('user', 'opening request: keep the hub running'), msg('assistant', [{ type: 'text', text: 'on it' }])];
  for (let i = 0; i < 40; i++) ms.push(...round(`toolu_${i}`, `${i} ${'y'.repeat(700 + i)}`));
  const est = (n) => Math.ceil(n / 3.5);
  const itemsOf = (m) => classify(m, 2, m.length, { skillLoads: true, deliveriesApart: true });
  const plannedOf = (m) => itemsOf(m).reduce((n, it) => n + est(it.text.length), 0);
  const items = itemsOf(ms);
  assert.ok(items.every((it) => it.kind === 'other'));
  // as planNative counts the part, and as the joined text of the prompt reads: the blank lines make the second larger
  const planned = plannedOf(ms), joined = est(items.map((it) => it.text).join('\n\n').length);
  assert.ok(joined > planned, `${joined} > ${planned}`);
  const run = async (ms, tokens) => {
    const { glm, calls } = nativeGlm(() => `Task: keep the hub running.\n${'- looked at a directory and wrote down what is in it\n'.repeat(200)}`);
    const logs = [];
    await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: { ...glm, contextTokens: Math.ceil(tokens / 0.85) + PROMPT_RESERVE_TOKENS + OUTPUT_RESERVE_TOKENS, maxTokensCap: OUTPUT_RESERVE_TOKENS }, layout: 3, archive: { path: '/x/000002-000082.md', turns: 'T2-T81' }, log: (x) => logs.push(x) });
    assert.ok(logs.some((l) => l.includes(`holds about ${tokens} tokens`)), logs.join('\n'));
    return { calls: calls.length, alarms: logs.filter((l) => /over the summariser's window/.test(l)).length };
  };
  assert.deepEqual(await run(ms, planned), { calls: 1, alarms: 0 });
  // one round alone, a hundred tokens larger than the window: it goes in one call, and that is said
  const lone = [...ms.slice(0, 2), msg('assistant', Array.from({ length: 10 }, (_, i) => ({ type: 'text', text: `${i} ${'z'.repeat(2500)}` })))];
  assert.deepEqual(await run(lone, plannedOf(lone) - 100), { calls: 1, alarms: 1 });
});
