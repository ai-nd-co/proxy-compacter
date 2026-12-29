// At most COMPACT_MAX_PARALLEL summariser requests run at once in a process, across conversations and call kinds (live
// 2026-12-08: six idle-wake compactions at once, two refused by the summariser's request rate limit). Invented fixtures.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compact, renderStack, setSummariserLimit, summariserSlots, OPEN_HEADING } from '../src/compactor.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const NOTES = `Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(50)}\n${OPEN_HEADING}\nClosed: none\n- none`;
const bodyOf = (sid, k) => ({ metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{}],
  messages: [msg('user', [{ type: 'text', text: `opening ${sid}` }]), msg('assistant', [{ type: 'text', text: 'Ready.' }]),
    ...Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(3000)}` }])]).flat(),
    msg('user', [{ type: 'text', text: 'next' }])] });

// a summariser whose every request waits until the test opens its gate; it counts the requests in flight
function gatedGlm() {
  const st = { running: 0, peak: 0, gates: [], fail: false };
  st.glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, retryBaseMs: 1, async fetch() {
    st.running++; st.peak = Math.max(st.peak, st.running);
    await new Promise((r) => st.gates.push(r));
    st.running--;
    if (st.fail) throw new Error('network down');
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: NOTES }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  return st;
}
function proxy(st) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-slots-'));
  return new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: () => {}, render: renderStack, compact: (a) => compact({ ...a, glm: st.glm, layout: 3 }) });
}
const tick = () => new Promise((r) => setImmediate(r));
async function until(cond) { for (let i = 0; i < 2000 && !cond(); i++) await tick(); assert.ok(cond()); }
const run = (t, sid) => { t.onRequest(sid, bodyOf(sid, 12)); return t.onUsage(sid, { cache_read_input_tokens: 1e6 }); };

test('summariser slots: limit 1 lets one request run; the second conversation\'s waits, then runs', async (t) => {
  t.after(() => setSummariserLimit(2));
  setSummariserLimit(1);
  const st = gatedGlm();
  const tr = proxy(st);
  const runs = ['11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002'].map((sid) => run(tr, sid));
  await until(() => st.gates.length === 1 && summariserSlots().waiting === 1);
  assert.deepEqual(summariserSlots(), { limit: 1, active: 1, waiting: 1, background: 0 });
  while (st.gates.length || summariserSlots().waiting) { if (st.gates.length) st.gates.shift()(); await tick(); }
  const [r1, r2] = await Promise.all(runs);
  assert.ok(r1 && r2);
  assert.equal(st.peak, 1);
  assert.deepEqual(summariserSlots(), { limit: 1, active: 0, waiting: 0, background: 0 });
});

test('summariser slots: no limit (0) runs both at once; a failed request frees its slot', async (t) => {
  t.after(() => setSummariserLimit(2));
  setSummariserLimit(0);
  const st = gatedGlm();
  const tr = proxy(st);
  const runs = ['22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002'].map((sid) => run(tr, sid));
  await until(() => st.gates.length === 2);
  assert.equal(st.peak, 2);
  while (st.gates.length) { st.gates.splice(0).forEach((g) => g()); await tick(); }
  const done = await Promise.all(runs);
  assert.ok(done.every(Boolean));
  setSummariserLimit(1);
  const s2 = gatedGlm(); s2.fail = true;
  const r = run(proxy(s2), '33333333-0000-4000-8000-000000000001');
  while (!(await Promise.race([r.then(() => true), tick().then(() => false)]))) if (s2.gates.length) s2.gates.shift()();
  assert.deepEqual(summariserSlots(), { limit: 1, active: 0, waiting: 0, background: 0 }, 'freed after the failure');
});
