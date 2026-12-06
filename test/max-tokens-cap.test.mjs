// COMPACT_GLM_MAX_TOKENS: every GLM call (summary, corrections, merge, re-compaction) asks for the model's maximum output
// from the first attempt. At the old fixed 32,000 ceiling every retry asked for the same room and was cut off again
// (live, 2026-11-23 and 2026-11-24).
// Fake GLM only, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compact, glmFromEnv, glmMaxTokensCap, mergeOldest, recompactWithEnv, resetGlmFallback, GLM_MAX_TOKENS_DEFAULT, glmOutputWarnTokens } from '../src/compactor.mjs';

const span = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'do the steps' },
  { role: 'assistant', content: [{ type: 'text', text: `MARK-CAP ${'z'.repeat(4000)}` }] }];

const fixedGlm = (answers, extra = {}) => {
  const calls = [];
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: answers.length, retryBaseMs: 1, ...extra,
    async fetch(url, init) {
      calls.push(JSON.parse(init.body));
      const a = answers[calls.length - 1];
      if (a.status) return { ok: false, status: a.status, headers: { get: () => null }, async text() { return 'SECRET-BODY overloaded'; } };
      const text = `=== NOTES 1 ===\n${a.text ?? `real notes, edited /srv/app/handler-alpha.js\n- ${'detail '.repeat(40)}`}`;
      return { ok: true, status: 200, async json() {
        return { content: [...(a.thinking ? [{ type: 'thinking', thinking: 't'.repeat(a.thinking) }] : []), { type: 'text', text }],
          stop_reason: a.stop ?? 'end_turn', usage: a.usage };
      } };
    } } };
};
const material = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'do the steps' },
  { role: 'assistant', content: [{ type: 'text', text: `MATERIAL-MARK edited /srv/app/handler-alpha.js ${'z'.repeat(4000)}` }] }];

// answers max_tokens `cutTimes` times, then real notes; records every request body
function cutGlm({ cutTimes = 99, attempts = 6, ...extra } = {}) {
  const calls = [];
  const glm = {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts, retryBaseMs: 1, ...extra,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      calls.push(body);
      const cut = calls.length <= cutTimes;
      const segs = [...body.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
      const text = segs.map((k) => `=== NOTES ${k} ===\n${cut ? 'cut off mid' : `real notes for segment ${k}\n- ${'detail '.repeat(40)}`}`).join('\n');
      return { ok: true, status: 200, async json() {
        return { content: [{ type: 'text', text }], stop_reason: cut ? 'max_tokens' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
      } };
    },
  };
  return { glm, calls };
}

test('glmMaxTokensCap: default 131072, whole numbers clamped to [16000, 131072], anything else the default', () => {
  assert.equal(GLM_MAX_TOKENS_DEFAULT, 131072);
  for (const v of [undefined, null, '', '  ', 'abc', '64k', '-5', '1.5e5', '98000.5']) assert.equal(glmMaxTokensCap(v), 131072, String(v));
  assert.equal(glmMaxTokensCap('98000'), 98000);
  assert.equal(glmMaxTokensCap(' 98000 '), 98000);
  assert.equal(glmMaxTokensCap('1000'), 16000);
  assert.equal(glmMaxTokensCap('0'), 16000);
  assert.equal(glmMaxTokensCap('500000'), 131072);
});

test('glmFromEnv: COMPACT_GLM_MAX_TOKENS lowers it, clamped; COMPACT_GLM_OUTPUT_WARN_TOKENS sets the warning line', (t) => {
  const keys = ['COMPACT_GLM_MAX_TOKENS', 'COMPACT_GLM_OUTPUT_WARN_TOKENS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  assert.equal(glmFromEnv().maxTokensCap, 131072);
  assert.equal(glmFromEnv().outputWarnTokens, 64000);
  process.env.COMPACT_GLM_MAX_TOKENS = '98000';
  assert.equal(glmFromEnv().maxTokensCap, 98000);
  process.env.COMPACT_GLM_MAX_TOKENS = '999999';
  assert.equal(glmFromEnv().maxTokensCap, 131072);
  process.env.COMPACT_GLM_MAX_TOKENS = '8000';
  assert.equal(glmFromEnv().maxTokensCap, 16000);
  process.env.COMPACT_GLM_OUTPUT_WARN_TOKENS = '50000';
  assert.equal(glmFromEnv().outputWarnTokens, 50000);
  for (const v of ['', 'x', '0', '-1']) assert.equal(glmOutputWarnTokens(v), 64000, v);
});

test('every call asks for the full max_tokens from the first attempt, whatever the material; retries too', async () => {
  const { glm, calls } = cutGlm({ cutTimes: 0 });
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(calls.map((b) => b.max_tokens), [131072], 'no scaling by material');
  // a retry for another reason (a 529, a starved answer) keeps the same room
  const s = fixedGlm([{ status: 529 }, { text: 'Summary complete.', usage: {} }, { usage: {} }]);
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: s.glm });
  assert.deepEqual(s.calls.map((b) => b.max_tokens), [131072, 131072, 131072]);
  const low = cutGlm({ cutTimes: 0, maxTokensCap: 16000 });
  await compact({ messages: span(), keepHead: 1, cut: 3, glm: low.glm });
  assert.equal(low.calls[0].max_tokens, 16000);
});

test('a call cut off at max_tokens is not repeated (logged); the material is kept instead', async () => {
  const { glm, calls } = cutGlm({ attempts: 4 });
  const logs = [];
  const { summary, stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(calls.map((b) => b.max_tokens), [131072]);
  assert.ok(logs.some((l) => /cut off at max_tokens 131072, the most a call asks for .*not repeating the same request/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /failed after 1 attempts: GLM hit max_tokens .* verbatim/.test(l)), logs.join('\n'));
  assert.equal(stats.glmAttempts, 1);
  assert.ok(summary.includes('MARK-CAP'), 'the material is kept, not the cut-off notes');
  assert.ok(!summary.includes('cut off mid'));
});

test('merge and re-compaction calls ask for the env max_tokens from the first attempt', async (t) => {
  const keys = ['COMPACT_MERGE', 'GLM_API_KEY', 'GLM_BASE_URL', 'COMPACT_MERGE_ATTEMPTS', 'COMPACT_GLM_MAX_TOKENS', 'COMPACT_RECOMPACT_GLM', 'GLM_MODEL', 'GLM_FALLBACK_MODEL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; resetGlmFallback(); for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  process.env.COMPACT_MERGE = '1'; process.env.GLM_API_KEY = 'k'; process.env.GLM_BASE_URL = 'https://stub.invalid';
  process.env.COMPACT_MERGE_ATTEMPTS = '3';
  const sizes = [];
  globalThis.fetch = async (url, init) => { sizes.push(JSON.parse(init.body).max_tokens); return { ok: true, status: 200, async json() {
    return { content: [{ type: 'text', text: 'Task: cut' }], stop_reason: 'max_tokens', usage: {} }; } }; };
  const block = (i) => ({ header: 'H3', layout: 2, attrs: { archive: `/a/${i}.md`, turns: `T${i}` }, recompacted: 0,
    items: [{ kind: 'work-summary', text: `Task: part ${i}.\n- worked on /srv/app/part${i}.js ${'and checked the build '.repeat(120)}` }] });
  const logs = [];
  await recompactWithEnv({ blocks: [1, 2, 3, 4, 5, 6].map(block), budgetTokens: 1000, log: (x) => logs.push(x) });
  assert.deepEqual(sizes, [131072], 'merge: the full room at once, and a cut-off merge is not repeated');
  assert.ok(logs.some((l) => /folding instead/.test(l)));
  process.env.COMPACT_GLM_MAX_TOKENS = '40000'; delete process.env.COMPACT_MERGE; process.env.COMPACT_RECOMPACT_GLM = '1'; sizes.length = 0;
  await recompactWithEnv({ blocks: [1, 2, 3, 4, 5, 6].map(block), budgetTokens: 10 }).catch(() => {});
  assert.ok(sizes.length >= 1, 're-compaction called GLM');
  assert.ok(sizes.every((x) => x === 40000), JSON.stringify(sizes));
});

// --- every GLM call is logged with its cost and fate; one closing total per compaction (2026-11-24) ----------

// A call's cost line is written as the call returns ("outcome pending"), its outcome line once its fate is known
// (efficiency audit, finding 9): callLines / outcomeLines tell them apart.
const callLines = (logs) => logs.filter((l) => / GLM call \S+ (?!outcome:)\S+: /.test(l));
const outcomeLines = (logs) => logs.filter((l) => / GLM call \S+ outcome: /.test(l));

test('every GLM call gets a cost line as it returns (tokens, thinking/text, stop) and an outcome line (fate and why); a closing total counts the discarded ones', async () => {
  const { glm } = fixedGlm([
    { status: 529 },
    { text: 'edited /srv/app/handler-alpah.js', thinking: 3000, usage: { input_tokens: 2000, output_tokens: 900, cache_read_input_tokens: 500, cache_creation_input_tokens: 40 } },
    { text: 'Summary complete.', usage: { input_tokens: 2100, output_tokens: 400, output_tokens_details: { thinking_tokens: 300 } } },
    { usage: { input_tokens: 2200, output_tokens: 350 } },
  ]);
  const logs = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  const lines = callLines(logs), fates = outcomeLines(logs);
  assert.equal(lines.length, 4, logs.join('\n'));
  // usage the failed call never reported is unknown, not 0
  assert.match(lines[0], /GLM call 1 glm-5\.4: \? in \/ \? out \(thinking \?, text \?; .*HTTP 529, .* s, outcome pending$/);
  assert.match(lines[1], /GLM call 2 glm-5\.4: 2000 in \(500 cached, 40 cache write\) \/ 900 out \(thinking \d+ est, text \d+; notes \d+ chars, budget \d+\), max 131072, stop end_turn, .* s, outcome pending$/);
  assert.match(lines[2], /GLM call 3 glm-5\.4: 2100 in \/ 400 out \(thinking 300, text 100; notes \d+ chars, budget \d+\).*stop end_turn, .* s, outcome pending$/);
  assert.match(lines[3], /GLM call 4 glm-5\.4: 2200 in \/ 350 out \(thinking 0, text 350; .* s, outcome pending$/);
  assert.deepEqual(fates.map((l) => l.replace(/^.* GLM call /, '')), ['1 outcome: discarded (HTTP 529)', '2 outcome: discarded (starved: notes too short)',
    '3 outcome: discarded (starved: notes too short)', '4 outcome: used']);
  // written as each call returns: every call's cost line comes before the next call's retry, not after the retries end
  const at = (l) => logs.indexOf(l);
  for (let i = 1; i <= 3; i++) assert.ok(at(lines[i - 1]) < logs.findIndex((l) => l.includes(`retry ${i} in`)), `call ${i} logged before retry ${i}`);
  assert.ok(at(lines[3]) < at(fates[0]), 'the outcomes follow');
  const total = logs.filter((l) => l.startsWith('GLM total:'));
  assert.deepEqual(total, ['GLM total: 4 call(s), 6300 in (500 cached, 40 cache write) / 1650 out; discarded 3 call(s), 4100 in / 1300 out; usage unknown for 1 call(s)']);
  // no request or answer text, no error body
  for (const l of [...lines, ...fates, ...total]) assert.ok(!/MATERIAL-MARK|SECRET-BODY|handler-al|detail detail/.test(l), l);
});

test('a call that fails the part is logged as discarded and still counted in the total', async () => {
  const { glm } = fixedGlm([{ text: 'Summary complete.', usage: { input_tokens: 10, output_tokens: 7 } }, { status: 400 }]);
  const logs = [];
  // a 4xx fails the compaction (the request's own fault); its calls are still logged and totalled
  await assert.rejects(compact({ messages: material(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), /GLM HTTP 400/);
  const lines = callLines(logs), fates = outcomeLines(logs);
  assert.match(lines[1], /\? in \/ \? out .*HTTP 400, .* s, outcome pending$/);
  assert.match(fates[0], /GLM call 1 outcome: discarded \(starved: notes too short\)$/);
  assert.match(fates[1], /GLM call 2 outcome: discarded \(HTTP 400\)$/);
  assert.ok(logs.includes('GLM total: 2 call(s), 10 in (0 cached, 0 cache write) / 7 out; discarded 2 call(s), 10 in / 7 out; usage unknown for 1 call(s)'), logs.join('\n'));
});

test('WARNING glm-output: over 64000 output tokens (configurable), or cut off at max_tokens; not for an ordinary call', async () => {
  const big = fixedGlm([{ thinking: 9000, usage: { input_tokens: 1, output_tokens: 70000 } }]);
  const logs = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: big.glm, log: (x) => logs.push(x) });
  const w = logs.filter((l) => l.includes('WARNING glm-output'));
  assert.equal(w.length, 1);
  assert.match(w[0], /WARNING glm-output over 64000 tokens: glm-5\.4, 70000 out \(thinking \d+ est, text \d+\), material \d+ chars, call 1/);
  const capped = fixedGlm([{ stop: 'max_tokens', text: 'cut', usage: { input_tokens: 1, output_tokens: 16000 } }], { maxTokensCap: 16000 });
  const logs2 = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: capped.glm, log: (x) => logs2.push(x) });
  assert.ok(logs2.some((l) => /WARNING glm-output hit max_tokens 16000: glm-5\.4, 16000 out .*material \d+ chars/.test(l)), logs2.join('\n'));
  const plain = fixedGlm([{ usage: { input_tokens: 1, output_tokens: 60000 } }]);
  const logs3 = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: plain.glm, log: (x) => logs3.push(x) });
  assert.ok(!logs3.some((l) => l.includes('WARNING glm-output')));
  const lowered = fixedGlm([{ usage: { input_tokens: 1, output_tokens: 60000 } }], { outputWarnTokens: 50000 });
  const logs4 = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: lowered.glm, log: (x) => logs4.push(x) });
  assert.ok(logs4.some((l) => /WARNING glm-output over 50000 tokens/.test(l)));
});

test('merge: per-call lines and a closing total, also when the merge fails', async () => {
  const { glm } = fixedGlm([{ status: 503 }, { status: 503 }]);
  const block = (i) => ({ header: 'H3', layout: 2, attrs: { archive: `/a/${i}.md`, turns: `T${i}` }, recompacted: 0,
    items: [{ kind: 'work-summary', text: `Task: part ${i}.\n- worked on /srv/app/part${i}.js ${'and checked the build '.repeat(120)}` }] });
  const logs = [];
  await assert.rejects(mergeOldest({ blocks: [1, 2, 3, 4, 5, 6].map(block), budgetTokens: 1000, keepNewest: 3, glm, log: (x) => logs.push(x) }));
  assert.equal(callLines(logs).filter((l) => /\? in \/ \? out .*HTTP 503, .* s, outcome pending$/.test(l)).length, 2, logs.join('\n'));
  assert.equal(outcomeLines(logs).filter((l) => / GLM call \d outcome: discarded \(HTTP 503\)$/.test(l)).length, 2, logs.join('\n'));
  assert.ok(logs.includes('GLM total: 2 call(s), 0 in (0 cached, 0 cache write) / 0 out; discarded 2 call(s), 0 in / 0 out; usage unknown for 2 call(s)'));
});

// --- the notes' size is limited on the returned text: notes over budget are kept as written, with no further GLM call --

const LONG = `edited /srv/app/handler-alpha.js and ran deploy-check 0d4c3f19e\n- ${'the build was checked again and it passed. '.repeat(70)}`;
const SHORT = `edited /srv/app/handler-alpha.js and ran deploy-check 0d4c3f19e\n- the build passed.\n- ${'detail '.repeat(40)}`;
function notesGlm(text) {
  const calls = [];
  return { calls, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 2, retryBaseMs: 1,
    async fetch(url, init) {
      calls.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() {
        return { content: [{ type: 'thinking', thinking: 'x'.repeat(50) }, { type: 'text', text: `=== NOTES 1 ===\n${text}` }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } };
      } };
    } } };
}
const idMaterial = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'do the steps' },
  { role: 'assistant', content: [{ type: 'text', text: `MATERIAL-MARK edited /srv/app/handler-alpha.js, deploy-check 0d4c3f19e ${'z'.repeat(4000)}` }] }];

test('notes over budget are kept as written: no further GLM call, a WARNING, nothing truncated', async () => {
  const { glm, calls } = notesGlm(LONG);
  const logs = [];
  const { summary } = await compact({ messages: idMaterial(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.equal(calls.length, 1, 'the summary call only');
  assert.ok(summary.includes(LONG.trim()), 'the notes are published as GLM wrote them');
  assert.ok(logs.some((l) => /^part 1\/1: WARNING notes over budget \(\d+ chars, budget \d+\); kept as written$/.test(l)), logs.join('\n'));
  assert.ok(logs.includes('GLM total: 1 call(s), 5 in (0 cached, 0 cache write) / 5 out; discarded 0 call(s), 0 in / 0 out'), logs.join('\n'));
});

test('notes within budget log no over-budget WARNING', async () => {
  const { glm, calls } = notesGlm(SHORT);
  const logs = [];
  await compact({ messages: idMaterial(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.equal(calls.length, 1);
  assert.ok(!logs.some((l) => l.includes('notes over budget')), logs.join('\n'));
});

test('over-budget notes with an open-items section: the section stays as it was and no further call is made', async () => {
  const { glm, calls } = notesGlm(`${LONG}\n## Open items\n- OPEN-KEEP-ME: wait for the review`);
  const { summary } = await compact({ messages: idMaterial(), keepHead: 1, cut: 3, glm });
  assert.equal(calls.length, 1);
  assert.ok(summary.includes('OPEN-KEEP-ME: wait for the review'));
  assert.ok(summary.includes('the build was checked again and it passed.'));
});


test('two required summary packs both run under a per-call and an overall deadline; over-budget notes add no call', async () => {
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); });
  });
  let n = 0;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 1,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      n++;
      await sleep(150, init.signal);
      const segs = [...body.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
      const text = segs.map((k) => `=== NOTES ${k} ===\n${LONG}`).join('\n');
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
    } };
  const msgs = [{ role: 'user', content: 'head' }, { role: 'user', content: 'do the steps' },
    { role: 'assistant', content: [{ type: 'text', text: `edited /srv/app/handler-alpha.js, deploy-check 0d4c3f19e ${'z'.repeat(4000)}` }] },
    { role: 'user', content: 'next step' },
    { role: 'assistant', content: [{ type: 'text', text: `edited /srv/app/handler-alpha.js, deploy-check 0d4c3f19e ${'y'.repeat(4000)}` }] }];
  const logs = [];
  const { summary } = await compact({ messages: msgs, keepHead: 1, cut: 5, glm, chunkTokens: 1500, concurrency: 1,
    glmTimeoutMs: 200, totalTimeoutMs: 600, log: (x) => logs.push(x) });
  assert.equal(n, 2, `one call per pack: ${logs.join('\n')}`);
  assert.ok(summary.includes('the build was checked again'), 'notes kept as written');
  assert.equal(logs.filter((l) => /WARNING notes over budget .*kept as written$/.test(l)).length, 2, logs.join('\n'));
});

test('a request the fallback retried is logged as a call of its own; the answer\'s time is its own', async () => {
  resetGlmFallback();
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', fallbackMs: 0, attempts: 1,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      if (body.model === 'glm-5.4') return { ok: false, status: 529, headers: { get: () => null }, async text() { return '{"error":{"type":"overloaded_error","code":"1305","message":"SECRET-BODY"}}'; } };
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `=== NOTES 1 ===\nreal notes\n- ${'detail '.repeat(40)}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }; } };
    } };
  const logs = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  resetGlmFallback();
  assert.deepEqual(calls, ['glm-5.4', 'glm-5.3']);
  const lines = callLines(logs);
  assert.equal(lines.length, 2, logs.join('\n'));
  // the failed try's fate is known as it is logged: one line
  assert.match(lines[0], /GLM call 1a glm-5\.4: \? in \/ \? out .*HTTP 529 \(overloaded_error, code 1305\), .*discarded \(HTTP 529; retried on the other model\)$/);
  assert.match(lines[1], /GLM call 1 glm-5\.3: 3 in \/ 2 out .*outcome pending$/);
  assert.deepEqual(outcomeLines(logs).map((l) => l.replace(/^.* GLM call /, '')), ['1 outcome: used']);
  assert.ok(!logs.some((l) => l.includes('SECRET-BODY')));
  assert.ok(logs.includes('GLM total: 2 call(s), 3 in (0 cached, 0 cache write) / 2 out; discarded 1 call(s), 0 in / 0 out; usage unknown for 1 call(s)'), logs.join('\n'));
});

test('the ledger line shows only numbers and short categories from a response', async () => {
  const { glm } = fixedGlm([{ stop: 'end_turn', usage: { input_tokens: 'SECRET-IN', output_tokens: 4 } }]);
  const calls = [];
  const g = { ...glm, async fetch(u, i) { calls.push(1); const r = await glm.fetch(u, i); const d = await r.json(); return { ...r, async json() { return { ...d, stop_reason: 'SECRET STOP text' }; } }; } };
  const logs = [];
  await compact({ messages: material(), keepHead: 1, cut: 3, glm: g, log: (x) => logs.push(x) });
  const line = logs.find((l) => / GLM call 1 /.test(l));
  assert.match(line, /: \? in \/ 4 out .*stop \?,/);
  // (the older "N segment(s), X in / Y out" line is not part of this change)
  assert.ok(!logs.filter((l) => / GLM call |^GLM total|WARNING glm-output/.test(l)).some((l) => l.includes('SECRET')));
});

