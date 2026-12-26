import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compact, compactWithEnv, glmFromEnv, glmUnavailable, resetGlmFallback } from '../src/compactor.mjs';

// GLM model fallback (design decision): glm-5.4 primary, glm-5.3 fallback. A fake GLM only, no network.
const here = path.dirname(fileURLToPath(import.meta.url));
beforeEach(() => resetGlmFallback());

const span = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' },
  { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }];

const fail = (status, text = 'error') => ({ ok: false, status, headers: { get: () => null }, async text() { return text; } });
const okNotes = (body, line = 'notes') => {
  const segs = [...body.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
  const text = segs.map((n) => `=== NOTES ${n} ===\n${line}\n- ${'detail '.repeat(40)}`).join('\n');
  return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } };
};

// answer(model, body, n) -> a fetch response, or throws; records the model of every call
function fakeGlm(answer, opts = {}) {
  const models = [];
  const glm = {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    ...opts,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      models.push(body.model);
      return answer(body.model, body, models.length, init);
    },
  };
  return { glm, models };
}

test('529 overloaded on the primary: the same call is answered by the fallback, logged', async () => {
  const { glm, models } = fakeGlm((m, b) => (m === 'glm-5.4' ? fail(529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"code":"1305"}') : okNotes(b, 'from fallback')));
  const logs = [];
  const { summary, stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3'], 'one attempt: primary, then the fallback at once');
  assert.match(summary, /from fallback/);
  assert.equal(stats.glmCalls, 1);
  assert.deepEqual(stats.models, ['glm-5.3']);
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 529.*retrying this call on glm-5\.3, and calling glm-5\.3 first for the next 15 min/.test(x)), logs.join('\n'));
  assert.ok(logs.some((x) => /answered by glm-5\.3 \(fallback for glm-5\.4\)/.test(x)));
  assert.ok(logs.some((x) => /by glm-5\.3$/.test(x)), 'the part line names the model');
  assert.ok(logs.some((x) => x === 'GLM answered by glm-5.3 in 1 call(s)'));
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 529 \(overloaded_error, code 1305\)\)/.test(x)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('Bearer'), 'no key in the log');
  assert.ok(!logs.join('\n').includes('"Overloaded"'), 'no error body in the switch log');
});

test('a 400 (the request\'s own fault) is not retried on the fallback; a 401 neither', async () => {
  for (const [status, text] of [[400, '{"error":{"message":"max_tokens is too large"}}'], [401, 'invalid api key for model glm-5.4'],
    [403, 'API key suspended: model glm-5.4 is not available'], [400, 'model glm-5.4: tool_choice is not supported']]) {
    resetGlmFallback();
    const { glm, models } = fakeGlm(() => fail(status, text), { attempts: 3 });
    await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), new RegExp(`GLM HTTP ${status}`));
    assert.deepEqual(models, ['glm-5.4'], `${status}: one call, no fallback, no retry`);
  }
});

test('the "GLM answered by" line counts every attempt: retries and corrections are calls (live 2026-11-24: "1 call(s)" after 3)', async () => {
  // without a fallback: two 503s, then an answer
  {
    const { glm, models } = fakeGlm((m, b, n) => (n < 3 ? fail(503, 'busy') : okNotes(b)), { fallbackModel: null, attempts: 3 });
    const logs = [];
    const { stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    assert.equal(models.length, 3, 'setup: three requests');
    assert.ok(logs.includes('GLM answered by glm-5.4 in 3 call(s)'), logs.join('\n'));
    assert.equal(stats.glmCalls, 1, 'one pack, as before');
    assert.equal(stats.glmAttempts, 3);
  }
  // with the fallback: one attempt that switched models is one call, as the existing log reads it
  resetGlmFallback();
  {
    const { glm } = fakeGlm((m, b) => (m === 'glm-5.4' ? fail(529, 'overloaded') : okNotes(b)));
    const logs = [];
    await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    assert.ok(logs.includes('GLM answered by glm-5.3 in 1 call(s)'), logs.join('\n'));
  }
});

test('a body saying the model does not exist or is unavailable counts as availability', async () => {
  for (const [status, text] of [[400, '{"error":{"code":"1211","message":"Unknown Model, please check the model code."}}'],
    [404, '{"error":{"message":"The model glm-5.4 does not exist"}}'], [404, '{"error":{"type":"model_not_found","message":"glm-5.4"}}'],
    [400, 'model glm-5.4 is not available right now']]) {
    resetGlmFallback();
    const { glm, models } = fakeGlm((m, b) => (m === 'glm-5.4' ? fail(status, text) : okNotes(b)));
    const { stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
    assert.deepEqual(models, ['glm-5.4', 'glm-5.3'], text);
    assert.deepEqual(stats.models, ['glm-5.3']);
  }
});

test('glmUnavailable: availability errors only', () => {
  assert.equal(glmUnavailable(new Error('fetch failed')), true, 'network error');
  assert.equal(glmUnavailable(Object.assign(new Error('GLM call exceeded 5ms'), { timedOut: true })), true, 'timeout');
  for (const s of [429, 500, 502, 503, 529]) assert.equal(glmUnavailable({ status: s, text: '' }), true, String(s));
  assert.equal(glmUnavailable({ status: 400, text: 'invalid request: messages must alternate' }), false);
  assert.equal(glmUnavailable({ status: 400, text: 'max_tokens exceeds the model limit' }), false);
  assert.equal(glmUnavailable({ status: 403, text: 'forbidden' }), false);
  assert.equal(glmUnavailable({ status: 404, text: 'not found' }), false);
  assert.equal(glmUnavailable({ status: 401, text: 'model not found' }), false, '401 is the key, whatever the body');
  assert.equal(glmUnavailable({ status: 403, text: 'model not available' }), false, '403 too');
  assert.equal(glmUnavailable({ status: 400, text: 'model glm-5.4: tool_choice is not supported' }), false);
  assert.equal(glmUnavailable({ status: 404, text: '{"error":{"type":"model_not_found"}}' }), true);
  assert.equal(glmUnavailable({ thrown: { message: 'socket closed' } }), true);
  assert.equal(glmUnavailable({ status: 400, text: '{"error":{"type":"invalid_request_error","message":"Unknown tool overloadConfig"}}' }), false, 'Codex r2');
  assert.equal(glmUnavailable({ status: 400, text: '{"error":{"type":"overloaded_error","message":"Please retry later"}}' }), true, 'Codex r3');
  assert.equal(glmUnavailable({ status: 400, text: 'The service may be temporarily overloaded' }), true);
});

test('a network error or a timeout on the primary falls back in the same call', async () => {
  {
    const { glm, models } = fakeGlm((m, b) => { if (m === 'glm-5.4') throw new TypeError('fetch failed'); return okNotes(b); });
    const { stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
    assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
    assert.deepEqual(stats.models, ['glm-5.3']);
  }
  resetGlmFallback();
  {
    const { glm, models } = fakeGlm((m, b, n, init) => (m === 'glm-5.4'
      ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      : okNotes(b)));
    const { stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm, glmTimeoutMs: 80 });
    assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
    assert.deepEqual(stats.models, ['glm-5.3']);
  }
});

test('circuit breaker: the fallback is called first inside the window, then the primary again', async () => {
  let down = true;
  const { glm, models } = fakeGlm((m, b) => (m === 'glm-5.4' && down ? fail(529, 'overloaded') : okNotes(b)), { fallbackMs: 150 });
  const logs = [];
  const log = (x) => logs.push(x);
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  // inside the window: no round trip to the primary
  const second = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3']);
  assert.deepEqual(second.stats.models, ['glm-5.3']);
  // a different primary has its own breaker
  const other = fakeGlm((m, b) => okNotes(b), { model: 'glm-x', fallbackModel: 'glm-5.3' });
  await compact({ messages: span(), keepHead: 1, cut: 3, glm: other.glm });
  assert.deepEqual(other.models, ['glm-x']);
  // after the window the primary is tried again, and answers
  down = false;
  await new Promise((r) => setTimeout(r, 200));
  const third = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log });
  assert.deepEqual(models.slice(3), ['glm-5.4']);
  assert.deepEqual(third.stats.models, ['glm-5.4']);
  assert.ok(logs.some((x) => /the glm-5\.3 window for glm-5\.4 is over; trying glm-5\.4 again/.test(x)), logs.join('\n'));
  // and stays on it
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log });
  assert.deepEqual(models.slice(4), ['glm-5.4']);
});

test('inside the window, a fallback failure still tries the primary in the same call', async () => {
  let phase = 1;
  const { glm, models } = fakeGlm((m, b) => (phase === 1
    ? (m === 'glm-5.4' ? fail(529) : okNotes(b))
    : (m === 'glm-5.3' ? fail(503) : okNotes(b, 'primary back'))));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  phase = 2;
  const logs = [];
  const { summary, stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3', 'glm-5.4']);
  assert.match(summary, /primary back/);
  assert.deepEqual(stats.models, ['glm-5.4']);
  assert.ok(logs.some((x) => /glm-5\.4 answers again/.test(x)), logs.join('\n'));
  // the primary answered: the breaker is closed, the next call starts on it
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.equal(models[4], 'glm-5.4');
});

test('both models fail: the existing retry and failure path, every attempt trying both', async () => {
  const { glm, models } = fakeGlm(() => fail(529, 'overloaded'), { attempts: 3 });
  const logs = [];
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) }), /part 1\/1 failed after 3 attempts: GLM HTTP 529/);
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3', 'glm-5.4', 'glm-5.3', 'glm-5.4']);
  assert.equal(logs.filter((x) => /retry \d in \d+ms/.test(x)).length, 2, 'the back-off between attempts is unchanged');
  // the same failure as with no fallback configured
  resetGlmFallback();
  const plain = fakeGlm(() => fail(529, 'overloaded'), { attempts: 3, fallbackModel: null });
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm: plain.glm }), /part 1\/1 failed after 3 attempts: GLM HTTP 529/);
  assert.deepEqual(plain.models, ['glm-5.4', 'glm-5.4', 'glm-5.4']);
});

test('no fallback model, or one equal to the primary: one model, no switch', async () => {
  for (const fallbackModel of [null, '', 'glm-5.4']) {
    resetGlmFallback();
    const { glm, models } = fakeGlm(() => fail(529), { fallbackModel, attempts: 1 });
    await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), /GLM HTTP 529/);
    assert.deepEqual(models, ['glm-5.4'], String(fallbackModel));
  }
});

// The one correction left is the open-items one (layout 3): a part whose notes come back without the section.
const repoSpan = () => [
  { role: 'user', content: 'head' },
  { role: 'user', content: 'build the thing' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_RRRRRRRR', name: 'Bash', input: { command: 'cd repos/queue-box && npm run build' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_RRRRRRRR', content: `built repos/queue-box ok\n${'x'.repeat(4000)}` }] },
];
const okText = (text, stop = 'end_turn') => ({ ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: stop, usage: {} }; } });
const NOTES3 = `Task: build the thing.\n- cloned repos/queue-box and ran the build ${'detail '.repeat(40)}`;
const layout3 = { keepHead: 1, cut: 4, layout: 3, archive: { path: '/x/a.md', turns: 'T1-T3' }, openItems: [] };

test('a correction goes to the model whose answer it corrects', async () => {
  // the fallback answers without the open-items section; with no breaker window the correction would otherwise start
  // on the primary again
  const { glm, models } = fakeGlm((m, b, n) => {
    if (m === 'glm-5.4') return fail(529);
    return okText(n === 2 ? NOTES3 : `${NOTES3}\n## Open items\n- none`);
  }, { attempts: 4, fallbackMs: 0 });
  const { summary } = await compact({ messages: repoSpan(), ...layout3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3']);
  assert.ok(summary.includes('cloned repos/queue-box'));
});

test('glmFromEnv: glm-5.4 primary, glm-5.3 fallback, 15 min window; env overrides; empty or equal disables', (t) => {
  const keys = ['GLM_MODEL', 'GLM_FALLBACK_MODEL', 'COMPACT_GLM_FALLBACK_MINUTES', 'GLM_BASE_URL', 'GLM_API_KEY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  let g = glmFromEnv();
  assert.equal(g.model, 'glm-5.4');
  assert.equal(g.fallbackModel, 'glm-5.3');
  assert.equal(g.fallbackMs, 15 * 60000);
  assert.equal(g.baseUrl, 'https://api.z.ai/api/anthropic');
  process.env.GLM_MODEL = 'glm-6'; process.env.GLM_FALLBACK_MODEL = 'glm-5.4'; process.env.COMPACT_GLM_FALLBACK_MINUTES = '3';
  g = glmFromEnv({ attempts: 2 });
  assert.deepEqual([g.model, g.fallbackModel, g.fallbackMs, g.attempts], ['glm-6', 'glm-5.4', 180000, 2]);
  process.env.GLM_FALLBACK_MODEL = '';
  assert.equal(glmFromEnv().fallbackModel, null, 'empty disables');
  process.env.GLM_FALLBACK_MODEL = 'glm-6';
  assert.equal(glmFromEnv().fallbackModel, null, 'equal to the primary disables');
  process.env.COMPACT_GLM_FALLBACK_MINUTES = 'soon';
  assert.equal(glmFromEnv().fallbackMs, 15 * 60000, 'unreadable: the default');
});

test('all three env call sites (summary, merge, re-compaction) take their GLM settings from glmFromEnv', () => {
  const src = fs.readFileSync(path.join(here, '..', 'src', 'compactor.mjs'), 'utf8');
  const fn = (name) => { const at = src.indexOf(`export async function ${name}`); return src.slice(at, src.indexOf('\n}\n', at)); };
  // through summarizerFromEnv (the backend choice), which is glmFromEnv for a GLM setup and builds on it otherwise
  // a compaction may put the chain in another order first (COMPACT_SPARE_FILE), on top of the same settings
  assert.equal((fn('compactWithEnv').match(/= summarizerForCompaction\(/g) || []).length, 1);
  assert.match(src.slice(src.indexOf('export function summarizerForCompaction')).split('\n}\n')[0], /glm = summarizerFromEnv\(\)/);
  assert.equal((fn('recompactWithEnv').match(/= summarizerFromEnv\(/g) || []).length, 2, 'merge and re-compaction');
  assert.equal((src.slice(src.indexOf('export function summarizerFromEnv')).match(/glmFromEnv\(extra\)/g) || []).length >= 2, true);
  assert.equal((src.match(/process\.env\.GLM_MODEL/g) || []).length, 1, 'read in one place only');
  assert.ok(!/model: process\.env/.test(src));
});

test('compactWithEnv: an overloaded glm-5.4 is answered by glm-5.3 by default', async (t) => {
  const keys = ['GLM_MODEL', 'GLM_FALLBACK_MODEL', 'COMPACT_GLM_FALLBACK_MINUTES', 'GLM_BASE_URL', 'GLM_API_KEY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  for (const k of keys) delete process.env[k];
  process.env.GLM_API_KEY = 'env-key';
  const models = [];
  globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); models.push(b.model); return b.model === 'glm-5.4' ? fail(529, 'overloaded') : okNotes(b); };
  const { stats } = await compactWithEnv({ messages: span(), keepHead: 1, cut: 3 });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  assert.deepEqual(stats.models, ['glm-5.3']);
});

test('a primary answer to a call sent before another part tripped the breaker does not close it (Codex r1)', async () => {
  const { glm, models } = fakeGlm((m, b, n) => {
    if (m === 'glm-5.3') return okNotes(b);
    if (n === 1) return new Promise((r) => setTimeout(() => r(okNotes(b, 'slow primary')), 120));
    return fail(529, 'overloaded');
  });
  const a = compact({ messages: span(), keepHead: 1, cut: 3, glm });
  await new Promise((r) => setTimeout(r, 20));
  const b = compact({ messages: span(), keepHead: 1, cut: 3, glm });
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra.stats.models, ['glm-5.4']);
  assert.deepEqual(rb.stats.models, ['glm-5.3']);
  assert.deepEqual(models, ['glm-5.4', 'glm-5.4', 'glm-5.3']);
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.equal(models[3], 'glm-5.3', 'the breaker the later failure opened is still open');
});

test('both failed and the fallback\'s 4xx says overloaded: retried like a 5xx, not terminal (Codex r1)', async () => {
  const { glm, models } = fakeGlm((m, b, n) => (m === 'glm-5.4' ? fail(529, 'overloaded')
    : (n === 2 ? fail(400, '{"error":{"code":"1305","message":"busy"}}') : okNotes(b))), { attempts: 2 });
  const { stats } = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3']);
  assert.deepEqual(stats.models, ['glm-5.3']);
});

test('both failed: the back-off honours the longer Retry-After of the two (Codex r1)', async () => {
  const withRa = (status, ra) => ({ ok: false, status, headers: { get: (h) => (h === 'retry-after' ? ra : null) }, async text() { return 'busy'; } });
  const { glm, models } = fakeGlm((m, b, n) => (n <= 2 ? (m === 'glm-5.4' ? withRa(429, '1') : fail(503)) : okNotes(b)), { attempts: 2 });
  const logs = [];
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /retry 1 in 1000ms/.test(x)), logs.join('\n'));
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3']);
});

test('a correction stays with the model whose answer it corrects, even after an unusable answer from the other (Codex r1)', async () => {
  const { glm, models } = fakeGlm((m, b, n) => {
    if (n === 1) return okText(NOTES3);
    if (n === 2) return fail(529);
    if (n === 3) return okText('cut', 'max_tokens');
    return okText(`${NOTES3}\n## Open items\n- none`);
  }, { attempts: 4, fallbackMs: 0 });
  const { blocks } = await compact({ messages: repoSpan(), ...layout3, glm });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.4', 'glm-5.3', 'glm-5.4']);
  assert.ok(blocks[0].items.some((x) => x.kind === 'work-summary' && Array.isArray(x.open)), 'the corrected answer\'s list');
});

test('without a fallback, a fetch that rejects with a plain object fails as before', async () => {
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 3, retryBaseMs: 1,
    async fetch() { throw { message: 'socket closed', final: true }; } };
  await assert.rejects(compact({ messages: span(), keepHead: 1, cut: 3, glm }), (e) => /socket closed/.test(e.message));
});

test('both failed, the second by throwing: the first one\'s Retry-After still sets the back-off (Codex r2)', async () => {
  const withRa = (status, ra) => ({ ok: false, status, headers: { get: (h) => (h === 'retry-after' ? ra : null) }, async text() { return 'busy'; } });
  const { glm, models } = fakeGlm((m, b, n) => {
    if (n === 1) return withRa(429, '1');
    if (n === 2) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return okNotes(b);
  }, { attempts: 2 });
  const logs = [];
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /retry 1 in 1000ms/.test(x)), logs.join('\n'));
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3']);
});

test('a thrown error is logged by its kind, never its message (Codex r2)', async () => {
  const { glm } = fakeGlm((m, b) => { if (m === 'glm-5.4') throw Object.assign(new TypeError('failed with authorization: Bearer k-SECRET'), { cause: { code: 'ECONNRESET' } }); return okNotes(b); });
  const logs = [];
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(TypeError ECONNRESET\)/.test(x)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('SECRET'));
});

test('a timeout is logged as "timed out", whatever the error says (Codex r3)', async () => {
  const { glm } = fakeGlm((m, b) => { if (m === 'glm-5.4') throw Object.assign(new Error('timeout; request body: SECRET'), { timedOut: true }); return okNotes(b); });
  const logs = [];
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(timed out\)/.test(x)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('SECRET'));
});

test('a primary failure from before its recovery does not reopen the breaker (Codex r3)', async () => {
  // A: primary, slow 529 (sent first). B: primary 529 at once -> trips; C (after the window): primary answers -> recovers.
  // Then A's old 529 completes: no new window.
  let n = 0;
  const { glm, models } = fakeGlm((m, b) => {
    if (m === 'glm-5.3') return okNotes(b);
    n++;
    if (n === 1) return new Promise((r) => setTimeout(() => r(fail(529, 'overloaded')), 200));
    if (n === 2) return fail(529, 'overloaded');
    return okNotes(b, 'primary');
  }, { fallbackMs: 40 });
  const a = compact({ messages: span(), keepHead: 1, cut: 3, glm });
  await new Promise((r) => setTimeout(r, 10));
  await compact({ messages: span(), keepHead: 1, cut: 3, glm });               // B: trips
  await new Promise((r) => setTimeout(r, 60));
  const c = await compact({ messages: span(), keepHead: 1, cut: 3, glm });     // C: window over, primary recovers
  assert.deepEqual(c.stats.models, ['glm-5.4']);
  await a;                                                                    // A's old 529, then its fallback
  const d = await compact({ messages: span(), keepHead: 1, cut: 3, glm });
  assert.deepEqual(d.stats.models, ['glm-5.4'], `primary first again: ${models.join(',')}`);
});
