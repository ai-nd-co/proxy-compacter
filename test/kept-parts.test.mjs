// One failed part fails a compaction; the parts already written are kept for the next attempt (their text used to be
// thrown away and asked for again). Made-up text, a fake GLM.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compact, compactWithEnv, keepPart, resetGlmFallback } from '../src/compactor.mjs';

beforeEach(() => resetGlmFallback());

const span = () => {
  const m = [{ role: 'user', content: 'head' }];
  for (let i = 0; i < 12; i++) m.push({ role: 'assistant', content: [{ type: 'text', text: `step ${i} ` + `word${i} `.repeat(900) }] }, { role: 'user', content: `go on ${i}` });
  return m;
};
const notes = `Task: count boxes.\n- ${'counted a row of boxes and wrote it down. '.repeat(40)}`;
// answer(call number, prompt) -> null (good notes), an HTTP status or the text to answer with
function fake(answer, extra = {}) {
  const asked = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: null, contextTokens: 100000, attempts: 1, retryBaseMs: 1, keepParts: true, ...extra,
    async fetch(url, init) {
      const p = JSON.stringify(JSON.parse(init.body).messages); asked.push(p);
      const bad = await answer(asked.length, p);
      if (typeof bad === 'number') return { ok: false, status: bad, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"api_error","message":"x"}}'; } };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, async json() { return { content: [{ type: 'text', text: bad || notes }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }; } };
    } };
  return { glm, asked };
}
const run = (glm, logs, layout = 2, extra = {}) => { const m = span(); return compact({ messages: m, keepHead: 1, cut: m.length, glm, chunkTokens: 8000, concurrency: 1, layout, ...(layout === 3 ? { archive: { path: '/archive/part.md', turns: 'T1-T24' }, openItems: [] } : {}), ...extra, log: (x) => logs.push(x) }); };

for (const layout of [2, 3]) test(`the second attempt asks only for the part that failed (layout ${layout})`, async () => {
  let broken = true;
  const f = fake((n) => (broken && n === 2 ? 500 : null));
  const logs = [];
  await assert.rejects(run(f.glm, logs, layout), /failed after 1 attempts/);
  const first = f.asked.length;
  assert.ok(first >= 2, `more than one part (${first})`);
  broken = false;
  const r = await run(f.glm, logs, layout);
  assert.equal(new Set(f.asked).size, f.asked.length - 1, 'only the failed part was asked for twice');
  assert.ok(logs.some((x) => /part 1\/\d+: notes kept from the attempt before \(finished\), not asked for again/.test(x)), logs.join('\n'));
  assert.ok(r.summary.includes('counted a row of boxes'));
});

test('a part whose notes turn out too short to use is asked for again, not reused', async () => {
  const list = `Short.\n\n## Files to re-read\n${Array.from({ length: 80 }, (_, i) => `- /work/made-up/file-${i}.txt`).join('\n')}`;
  let broken = true;
  const f = fake((n) => (broken && n === 1 ? list : null));
  const logs = [];
  await run(f.glm, logs, 3, { pickFiles: 5 }).catch(() => {});
  assert.ok(logs.some((x) => /part 1\/\d+: notes too short once the file list is taken out/.test(x)), logs.join('\n'));
  broken = false;
  const before = f.asked.length;
  await run(f.glm, logs, 3, { pickFiles: 5 });
  assert.equal(before, 1, 'the parts after it were not asked: this compaction is refused anyway');
  assert.equal(f.asked[before], f.asked[0], 'part 1 again');
  assert.equal(new Set(f.asked).size, f.asked.length - 1, 'every other part once');
});

test('without keepParts every attempt asks for everything, as before', async () => {
  const f = fake((n) => (n === 2 ? 500 : null), { keepParts: false });
  await assert.rejects(run(f.glm, []));
  const before = f.asked.length;
  await run(f.glm, []);
  assert.ok(f.asked.slice(before).includes(f.asked[0]));
});

test('keepPart: a running part is joined, a failed one is forgotten, an old one is asked for again', async () => {
  let calls = 0, open;
  const gate = new Promise((r) => (open = r));
  const slow = async () => { calls++; await gate; return 'text'; };
  const a = keepPart('k1', slow), b = keepPart('k1', slow);
  open();
  assert.deepEqual([await a, await b], [{ r: 'text', reused: null }, { r: 'text', reused: 'running' }]);
  assert.equal(calls, 1);
  await assert.rejects(keepPart('k2', async () => { throw new Error('no'); }), /no/);
  assert.equal((await keepPart('k2', async () => 'now')).reused, null);
  assert.equal((await keepPart('k1', async () => 'new', { now: Date.now() + 3 * 3600_000 })).r, 'new');
});

test('through compactWithEnv, as the proxy calls it: kept after a failure, written anew after a success', async (t) => {
  const asked = [];
  let broken = true;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      asked.push(JSON.stringify(JSON.parse(b).messages));
      const bad = broken && asked.length === 2;
      res.writeHead(bad ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(bad ? { type: 'error', error: { type: 'invalid_request_error', message: 'x' } }
        : { content: [{ type: 'text', text: notes }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const env = { GLM_API_KEY: 'k', GLM_BASE_URL: `http://127.0.0.1:${srv.address().port}`, GLM_FALLBACK_MODEL: 'off', COMPACT_LAYOUT: '2', COMPACT_CHUNK_TOKENS: '8000', COMPACT_NATIVE_CHUNK_TOKENS: '8000', COMPACT_CONCURRENCY: '1', COMPACT_BACKENDS: '', COMPACT_BACKEND: '' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; srv.close(); srv.closeAllConnections?.(); });
  const m = span(), go = () => compactWithEnv({ messages: m, keepHead: 1, cut: m.length, log: () => {} });
  await assert.rejects(go());
  const first = new Set(asked).size;
  assert.ok(first >= 2);
  broken = false;
  await go();
  const total = new Set(asked).size;
  assert.equal(asked.length, total + 1, 'only the failed part was asked for twice');
  const n = asked.length;
  await go();
  assert.equal(asked.length, n, 'a completed one that could not be saved: once more from the same parts');
  await go();
  assert.equal(asked.length - n, total, 'and only once: then everything is written anew');
});

test('a joined part that fails is asked for by the one that joined', async () => {
  let fail;
  const a = keepPart('j', () => new Promise((_, no) => { fail = no; })), b = keepPart('j', async () => 'own');
  fail(new Error('its deadline'));
  await assert.rejects(a, /its deadline/);
  assert.equal((await b).r, 'own');
});

test('keepPart: a span of 80 parts keeps its first ones until the retry has all of them, however many attempts that takes', async () => {
  const t0 = Date.now(), at = (h) => ({ now: t0 + h * 3600_000 });
  let asked = 0;
  const part = (i, h) => keepPart(`long ${i}`, async () => { asked++; return i; }, at(h));
  for (let i = 0; i < 71; i++) await part(i, 0);          // the first attempt ends at its deadline
  for (let i = 0; i < 80; i++) await part(i, 0.5);
  assert.equal(asked, 80, 'each part once');
  // used again within two hours each time, so still there after three
  for (const h of [1.5, 3]) for (let i = 0; i < 80; i++) await part(i, h);
  assert.equal(asked, 80);
  await part(0, 5.5);
  assert.equal(asked, 81, 'unused for longer than two hours: asked for again');
});

for (const layout of [2, 3]) test(`an answer of which nothing is left is asked for again, not reused (layout ${layout})`, async () => {
  let broken = true;
  const f = fake((n) => (broken && n === 1 ? '(see NOTES 1) '.repeat(60) : null));
  const logs = [];
  await run(f.glm, logs, layout, { openItems: undefined }).catch(() => {});
  broken = false;
  const before = f.asked.length;
  const r = await run(f.glm, logs, layout, { openItems: undefined });
  assert.equal(f.asked.slice(before).filter((p) => p === f.asked[0]).length, 1, logs.join('\n'));
  assert.ok(r.summary.includes('counted a row of boxes'));
});
