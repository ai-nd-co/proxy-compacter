// One failed part fails a compaction; the parts already written are kept for the next attempt (their text used to be
// thrown away and asked for again). Made-up text, a fake GLM.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { compact, keepPart, resetGlmFallback } from '../src/compactor.mjs';

beforeEach(() => resetGlmFallback());

const span = () => {
  const m = [{ role: 'user', content: 'head' }];
  for (let i = 0; i < 12; i++) m.push({ role: 'assistant', content: [{ type: 'text', text: `step ${i} ` + `word${i} `.repeat(900) }] }, { role: 'user', content: `go on ${i}` });
  return m;
};
const notes = `Task: count boxes.\n- ${'counted a row of boxes and wrote it down. '.repeat(40)}`;
// answer(call number, prompt) -> null (good notes) or an HTTP status
function fake(answer, extra = {}) {
  const asked = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: null, contextTokens: 100000, attempts: 1, retryBaseMs: 1, keepParts: true, ...extra,
    async fetch(url, init) {
      const p = JSON.stringify(JSON.parse(init.body).messages); asked.push(p);
      const bad = await answer(asked.length, p);
      if (bad) return { ok: false, status: bad, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"api_error","message":"x"}}'; } };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, async json() { return { content: [{ type: 'text', text: notes }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }; } };
    } };
  return { glm, asked };
}
const run = (glm, logs, layout = 2) => { const m = span(); return compact({ messages: m, keepHead: 1, cut: m.length, glm, chunkTokens: 8000, concurrency: 1, layout, ...(layout === 3 ? { archive: { path: '/archive/part.md', turns: 'T1-T24' }, openItems: [] } : {}), log: (x) => logs.push(x) }); };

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
