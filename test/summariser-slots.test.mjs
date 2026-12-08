// At most `maxParallel` summariser calls run at once across conversations (live 2026-12-08: six idle-wake compactions
// at once, two refused by the summariser's request rate limit). All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderStack } from '../src/compactor.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const bodyOf = (sid, k) => ({ metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{}],
  messages: [msg('user', [{ type: 'text', text: `opening ${sid}` }]), msg('assistant', [{ type: 'text', text: 'Ready.' }]),
    ...Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat(),
    msg('user', [{ type: 'text', text: 'next' }])] });

function setup(maxParallel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-slots-'));
  const logs = [];
  let running = 0, peak = 0;
  const gates = [];
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: (m) => logs.push(m), render: renderStack, maxParallel,
    compact: async () => {
      running++; peak = Math.max(peak, running);
      await new Promise((r) => gates.push(r));
      running--;
      const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }];
      return { blocks, summary: renderStack(blocks) };
    } });
  return { t, logs, gates, stats: () => ({ running, peak }) };
}
const tick = () => new Promise((r) => setImmediate(r));
async function until(cond) { for (let i = 0; i < 500 && !cond(); i++) await tick(); assert.ok(cond()); }

test('summariser slots: with a limit of 1 the second conversation waits for the first, then runs', async () => {
  const s = setup(1);
  const keys = ['11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002'];
  const runs = keys.map((sid) => { const b = bodyOf(sid, 12); s.t.onRequest(sid, b); return s.t.onUsage(sid, { cache_read_input_tokens: 1e6 }); });
  await until(() => s.gates.length === 1 && s.logs.some((l) => /waiting for a summariser slot \(1 running, 1 waiting, limit 1\)/.test(l)));
  assert.equal(s.stats().running, 1);
  s.gates.shift()();
  await until(() => s.gates.length === 1);
  s.gates.shift()();
  const [r1, r2] = await Promise.all(runs);
  assert.ok(r1 && r2, s.logs.join('\n'));
  assert.equal(s.stats().peak, 1);
});

test('summariser slots: no limit (0) lets both run at once; a failed call frees its slot', async () => {
  const s = setup(0);
  const keys = ['22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002'];
  const runs = keys.map((sid) => { s.t.onRequest(sid, bodyOf(sid, 12)); return s.t.onUsage(sid, { cache_read_input_tokens: 1e6 }); });
  await until(() => s.gates.length === 2);
  assert.equal(s.stats().peak, 2);
  s.gates.splice(0).forEach((g) => g());
  await Promise.all(runs);
  // a throwing summariser releases its slot
  const t = new Trigger({ store: new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-slots-')), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
    log: () => {}, render: renderStack, maxParallel: 1, compact: async () => { throw new Error('summariser down'); } });
  const sid = '33333333-0000-4000-8000-000000000001';
  t.onRequest(sid, bodyOf(sid, 12));
  await t.onUsage(sid, { cache_read_input_tokens: 1e6 });
  assert.equal(t.slotsActive, 0);
  assert.deepEqual(t.slotQueue, []);
});
