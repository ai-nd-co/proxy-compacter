// Idle-wake compaction in the Trigger itself: joining a compaction already in flight, the last-seen record, the gates.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IDLE_SEEN_FILE, RuleStore, Trigger, usesHourCache } from '../src/trigger.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const a = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
const body = (n, ttl = '1h') => {
  const m = [u('ctx'), { role: 'system', content: 'md' }];
  for (let i = 0; i < n; i++) m.push(a('a' + i + 'x'.repeat(300)), u('q' + i));
  if (ttl) m.at(-1).content[0].cache_control = { type: 'ephemeral', ttl };
  return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'T' }], messages: m };
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-iwu-'));
const big = () => ({ tokens: 900_000, source: 'usage' });

test('usesHourCache: a 1-hour breakpoint in system, tools or the last messages; the 5-minute default is not', () => {
  assert.equal(usesHourCache(body(3)), true);
  assert.equal(usesHourCache(body(3, null)), false);
  assert.equal(usesHourCache(body(3, '5m')), false);
  assert.equal(usesHourCache({ ...body(3, null), system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral', ttl: '1h' } }] }), true);
  assert.equal(usesHourCache({ ...body(3, null), tools: [{ name: 'T', cache_control: { type: 'ephemeral', ttl: '1h' } }] }), true);
  assert.equal(usesHourCache(null), false);
});

test('off (no idleMinTokens): nothing is recorded, nothing is held', async () => {
  const dir = tmp();
  let calls = 0;
  const t = new Trigger({ store: new RuleStore(dir), compact: async () => { calls++; return { summary: 'S' }; }, log: () => {} });
  assert.equal(t.touchSeen('k', 1000), null);
  assert.equal(t.touchSeen('k', 10_000_000), null);
  assert.equal(await t.idleWake('k', body(10), { idleMs: 10_000_000, context: big }), null);
  assert.equal(calls, 0);
  assert.ok(!fs.existsSync(path.join(dir, IDLE_SEEN_FILE)));
});

test('last-seen: unknown first, then the quiet time; persisted only on send, at most once a minute per key; read back after a restart', () => {
  const dir = tmp();
  const t = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: () => {} });
  const file = path.join(dir, IDLE_SEEN_FILE);
  const T = Date.now() - 86_400_000;   // recent: entries older than 30 days are dropped when the file is written
  assert.equal(t.touchSeen('k', T), null);
  assert.ok(!fs.existsSync(file), 'an arrival is never persisted');
  t.seenSent('k', T);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { k: T });
  assert.equal(t.touchSeen('k', T + 30_000), 30_000);
  t.seenSent('k', T + 30_000);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { k: T }, 'not rewritten within the minute');
  assert.equal(t.touchSeen('k', T + 70_000), 40_000);
  t.seenSent('k', T + 70_000);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { k: T + 70_000 });
  // a restarted proxy: the persisted time, never "unknown = idle"
  const t2 = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: () => {} });
  assert.equal(t2.touchSeen('k', T + 70_000 + 7_200_000), 7_200_000);
  assert.equal(t2.touchSeen('other', T + 9_000_000), null);
  // entries older than 30 days are dropped at the next write
  t2.idleSeen.set('ancient', Date.now() - 31 * 86_400_000);
  t2.seenSent('third', Date.now());
  assert.ok(!('ancient' in JSON.parse(fs.readFileSync(file, 'utf8'))));
  // an unreadable file: nothing counts as idle, logged
  fs.writeFileSync(file, '{broken');
  const logs = [];
  const t3 = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: (m) => logs.push(m) });
  assert.equal(t3.touchSeen('k', 99_000_000), null);
  assert.match(logs.join('\n'), /idle-seen\.json unreadable/);
});

test('gates: not idle, under the threshold, or no valid cut -> not held; at the threshold -> compacted', async () => {
  const dir = tmp();
  let calls = 0;
  const t = new Trigger({ store: new RuleStore(dir), idleMinTokens: 500_000, fraction: 0.75, log: () => {},
    compact: async () => { calls++; return { summary: 'S' }; } });
  assert.equal(await t.idleWake('k', body(10), { idleMs: 3_600_000, context: big }), null, 'exactly the TTL is not more than it');
  assert.equal(await t.idleWake('k', body(10), { idleMs: null, context: big }), null, 'unknown is not idle');
  assert.equal(await t.idleWake('k', body(10), { idleMs: 3_600_001, context: () => ({ tokens: 499_999, source: 'usage' }) }), null);
  assert.equal(await t.idleWake('k', { ...body(1), messages: [u('ctx'), u('x'), u('y')] }, { idleMs: 4e6, context: big }), null, 'no turn boundary');
  assert.equal(calls, 0);
  const r = await t.idleWake('k', body(10), { idleMs: 3_600_001, context: () => ({ tokens: 500_000, source: 'usage' }) });
  assert.equal(r.outcome, 'done');
  assert.equal(calls, 1);
});

test('a span under COMPACT_MIN_SPAN is not compacted', async () => {
  let calls = 0;
  const logs = [];
  const t = new Trigger({ store: new RuleStore(tmp()), idleMinTokens: 1000, minSpan: 1e9, log: (m) => logs.push(m), compact: async () => { calls++; return { summary: 'S' }; } });
  assert.equal(await t.idleWake('k', body(10), { idleMs: 4e6, context: big }), null);
  assert.equal(calls, 0);
  assert.match(logs.join('\n'), /not compacting: only ~\d+ est tokens to compact/);
});

test('a background compaction already in flight is joined, not duplicated', async () => {
  const dir = tmp();
  let calls = 0, release;
  const gate = new Promise((r) => (release = r));
  const logs = [];
  const t = new Trigger({ store: new RuleStore(dir), trigger: 1000, idleMinTokens: 1000, log: (m) => logs.push(m),
    compact: async () => { calls++; await gate; return { summary: `S${calls}` }; } });
  const b = body(10);
  t.onRequest('k', b);
  const bg = t.onUsage('k', { cache_read_input_tokens: 5000 });   // background compaction starts and waits on the gate
  assert.ok(bg && t.st('k').lock);
  let settled = false;
  const held = t.idleWake('k', b, { idleMs: 4e6, context: big }).then((r) => { settled = true; return r; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(settled, false, 'the request waits for the running compaction');
  assert.match(logs.join('\n'), /waiting for the compaction already running; request held/);
  // a parallel request of the same conversation joins the idle-wake hold too
  const parallel = t.idleWake('k', b, { idleMs: 10, context: big });
  release();
  const r = await held;
  assert.equal(r.outcome, 'joined');
  assert.equal((await parallel).outcome, 'joined');
  assert.equal(calls, 1, 'one compaction');
  assert.match(logs.join('\n'), /joined the running compaction, 900000 -> \d+ est tokens, request waited/);
});

test('a compaction that never finishes is bounded by blockingMs and the request is let go', async () => {
  const logs = [];
  const t = new Trigger({ store: new RuleStore(tmp()), idleMinTokens: 1000, blockingMs: 150, log: (m) => logs.push(m),
    compact: () => new Promise(() => {}) });
  const t0 = Date.now();
  const r = await t.idleWake('k', body(10), { idleMs: 4e6, context: big });
  assert.equal(r.outcome, 'failed');
  assert.ok(Date.now() - t0 < 2000);
  assert.match(logs.join('\n'), /idle-wake compaction failed: k after \d+\.\d s \(not done within 0 s\); forwarded uncompacted/);
  assert.equal(t.st('k').idleWake, null);
});

test('with a compaction running, a span too small for the preflight still waits for it (and is then joined)', async () => {
  let calls = 0, release;
  const gate = new Promise((r) => (release = r));
  const logs = [];
  const t = new Trigger({ store: new RuleStore(tmp()), trigger: 1000, idleMinTokens: 1000, log: (m) => logs.push(m),
    compact: async () => { calls++; await gate; return { summary: 'S' }; } });
  const b = body(10);
  t.onRequest('k', b);
  t.onUsage('k', { cache_read_input_tokens: 5000 });
  while (!calls) await new Promise((r) => setTimeout(r, 5));   // the background compaction is in the compactor
  t.minSpan = 1e9;                                   // the preflight alone would say "not compacting"
  let settled = false;
  const held = t.idleWake('k', b, { idleMs: 4e6, context: big }).then((r) => { settled = true; return r; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(settled, false);
  release();
  assert.equal((await held).outcome, 'joined');
  assert.equal(calls, 1);
});

test('neither an idle wake nor a request that joins its hold persists its arrival (a restart mid-hold keeps the retry idle)', () => {
  const dir = tmp(), file = path.join(dir, IDLE_SEEN_FILE);
  const t = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: () => {} });
  const T = Date.now() - 86_400_000;
  t.touchSeen('k', T); t.seenSent('k', T);
  assert.equal(t.touchSeen('k', T + 7_200_000), 7_200_000);         // the wake
  assert.equal(t.touchSeen('k', T + 7_260_000), 60_000);            // a retry joining it, a minute later
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { k: T });
  t.seenSent('k', T + 7_300_000);                                    // the request goes out
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { k: T + 7_300_000 });
});
