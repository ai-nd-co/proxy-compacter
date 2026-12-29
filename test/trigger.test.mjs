import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RuleStore, Trigger, ruleIdOf, sessionKey } from '../src/trigger.mjs';
import { applyRule, matchRule } from '../src/substitute.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const a = (t) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: t }] });
const body = (n) => { const m = [u('ctx'), { role: 'system', content: 'md' }]; for (let i = 0; i < n; i++) m.push(a('a' + i + 'x'.repeat(300)), u('q' + i)); return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m }; };

test('sessionKey: session id + first-message hash; odd ids rejected; subagent gets its own key', () => {
  const k = sessionKey(body(2));
  assert.match(k, /^abc-1-[0-9a-f]{10}$/);
  assert.equal(sessionKey(body(9)), k); // same conversation, longer history
  const sub = body(2); sub.messages[0] = u('subagent task');
  assert.notEqual(sessionKey(sub), k);
  assert.match(sessionKey({ metadata: { user_id: JSON.stringify({ session_id: '../x' }) }, messages: [u('x')] }), /^default-/);
});

test('trigger fires once over threshold, persists a rule, and chains on the next compaction', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const calls = [];
  const store = new RuleStore(dir);
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {},
    compact: async ({ messages, keepHead }) => { calls.push(messages.length - keepHead); return { summary: `S${calls.length}` }; } });
  const b1 = body(10);
  t.onRequest('abc-1', b1);
  assert.equal(t.onUsage('abc-1', { input_tokens: 10, cache_read_input_tokens: 500 }), null); // under threshold
  const p = t.onUsage('abc-1', { cache_read_input_tokens: 5000 });
  assert.equal(t.onUsage('abc-1', { cache_read_input_tokens: 5000 }), null); // in flight: no second run
  const r1 = await p;
  assert.equal(r1.summary.slice(r1.header.length + 2), 'S1');
  assert.ok(fs.existsSync(r1._file));
  // reload from disk, apply, then chain
  const store2 = new RuleStore(dir);
  const b2 = body(20);
  const m1 = matchRule(b2.messages, store2.rules('abc-1'));
  assert.equal(m1.prefixLen, r1.prefixLen);
  applyRule(b2.messages, m1);
  const t2 = new Trigger({ store: store2, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S2' }) });
  t2.onRequest('abc-1', b2);
  const r2 = await t2.onUsage('abc-1', { cache_read_input_tokens: 5000 });
  assert.ok(r2.prefixLen > r1.prefixLen);
  assert.equal(r2.summary.slice(r2.header.length + 2), 'S1\n\nS2');
  assert.match(r2.header, /rounds="2"/);
  assert.equal(matchRule(b2.messages, store2.rules('abc-1')).prefixLen, r2.prefixLen);
});

test('a failing compactor schedules a retry and never writes a rule', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, log: () => {}, compact: async () => { throw new Error('429'); } });
  t.onRequest('abc-1', body(10));
  await t.onUsage('abc-1', { cache_read_input_tokens: 5000 });
  assert.equal(fs.readdirSync(dir).length, 0);
  assert.equal(t.onUsage('abc-1', { cache_read_input_tokens: 5000 }), null); // backing off
});

test('blocking fallback compacts an oversized unmatched request once, then the rule matches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let n = 0;
  const b = body(30);
  const big = new Trigger({ store: new RuleStore(dir), trigger: 1e9, fraction: 0.9, hardCap: 1e9, log: () => {}, compact: async () => ({ summary: `S${++n}` }) });
  assert.equal(await big.ensureUnder('abc-1', b), null); // under cap: nothing
  const t = new Trigger({ store: new RuleStore(dir), trigger: 1e9, fraction: 0.9, hardCap: 600, log: () => {}, compact: async () => ({ summary: `S${++n}` }) });
  const r = await t.ensureUnder('abc-1', b);
  assert.ok(r && r.prefixLen > 2);
  assert.ok(t.forwardedEstimate(b.messages, matchRule(b.messages, t.store.rules('abc-1'))) <= 600);
  const before = n;
  assert.equal(await t.ensureUnder('abc-1', b), null); // substituted size under cap now: no further compaction
  assert.equal(n, before);
});

test('no valid cut is not a failure: the next response retries immediately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let calls = 0;
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, log: () => {}, compact: async () => ({ summary: `S${++calls}` }) });
  t.onRequest('abc-1', body(1));               // too short to cut
  assert.equal(await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }), null);
  t.onRequest('abc-1', body(10));
  const r = await t.onUsage('abc-1', { cache_read_input_tokens: 5000 });
  assert.ok(r && calls === 1);
});

test('hard cap re-checks AFTER substitution: an outgrown tail is compacted again even though a rule matches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let n = 0;
  const t = new Trigger({ store: new RuleStore(dir), trigger: 1e9, fraction: 0.5, hardCap: 1500, log: () => {}, compact: async () => ({ summary: `S${++n}` }) });
  const b1 = body(20); // ~2k est: over the cap, compacted once
  assert.ok(t.forwardedEstimate(b1.messages, null) > 1500);
  await t.ensureUnder('abc-1', b1);
  assert.ok(matchRule(b1.messages, t.store.rules('abc-1')));
  const first = n;
  const b2 = body(40); // same conversation, much longer tail
  assert.ok(matchRule(b2.messages, t.store.rules('abc-1')));
  await t.ensureUnder('abc-1', b2);
  assert.ok(n > first);
  assert.ok(t.forwardedEstimate(b2.messages, matchRule(b2.messages, t.store.rules('abc-1'))) <= 1500);
});

test('blocking and background compactions share one lock; a published rule is never overwritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let running = 0, maxRunning = 0, n = 0;
  const slow = async () => { running++; maxRunning = Math.max(maxRunning, running); await new Promise((r) => setTimeout(r, 30)); running--; return { summary: `S${++n}` }; };
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, fraction: 0.5, hardCap: 100, log: () => {}, compact: slow });
  const b = body(20);
  t.onRequest('abc-1', b);
  await Promise.all([t.onUsage('abc-1', { cache_read_input_tokens: 5000 }), t.ensureUnder('abc-1', b), t.ensureUnder('abc-1', b)]);
  assert.equal(maxRunning, 1);
  const files = fs.readdirSync(path.join(dir, 'abc-1')).filter((f) => f.endsWith('.json'));
  const byPrefix = new Set(files);
  assert.equal(byPrefix.size, files.length);
  // publishing a different rule at an existing prefix returns the existing one
  const store = t.store;
  const existing = store.rules('abc-1')[0];
  const clash = { ...existing, summary: 'DIFFERENT' }; delete clash._file;
  assert.equal(store.publish('abc-1', clash).summary, existing.summary);
});

test('blocking deadline covers waiting behind an active background compaction', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const fallback = new AbortController();
  t.after(() => { finish.resolve(); fallback.abort(); });
  let runs = 0;
  const trigger = new Trigger({ store: new RuleStore(dir), trigger: 10, hardCap: 100, blockingMs: 50, log: () => {},
    compact: async () => { runs++; started.resolve(); await finish.promise; return { summary: 'S' }; } });
  const b = body(20);
  const background = trigger.onUsage('session', { input_tokens: 5000 }, b);
  await started.promise;
  const blocking = trigger.ensureUnder('session', b);
  assert.equal(await Promise.race([blocking, sleep(1000, 'still waiting', { signal: fallback.signal })]), null);
  assert.equal(trigger.inFlight(), 1);
  finish.resolve();
  assert.ok(await background);
  await sleep(0);
  assert.equal(runs, 1, 'the expired waiter starts no round after the lock is released');
});

test('a late answer to an older request keeps the newer calibration', () => {
  const store = new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-')));
  const trigger = new Trigger({ store, trigger: 1e9, log: () => {} });
  trigger.onUsage('session', { input_tokens: 1000 }, body(4), 1000, null, { requestAt: 2000 });
  assert.equal(trigger.st('session').scale, 1);
  trigger.onUsage('session', { input_tokens: 2000 }, body(4), 1000, null, { requestAt: 1000 });
  assert.equal(trigger.st('session').scale, 1, 'the older request does not recalibrate');
  trigger.onUsage('session', { input_tokens: 1500 }, body(4), 1000, null, { requestAt: 3000 });
  assert.equal(trigger.st('session').scale, 1.5);
});

test('blocking deadline covers successive rounds and releases the caller during a slow round', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const finishSecond = Promise.withResolvers();
  const fallback = new AbortController();
  t.after(() => { finishSecond.resolve(); fallback.abort(); });
  const b = body(50);
  let calls = 0;
  const trigger = new Trigger({ store: new RuleStore(dir), hardCap: 100, blockingMs: 200, log: () => {},
    compact: async () => {
      if (++calls === 2) await finishSecond.promise;
      return { summary: 'S' };
    } });
  const blocking = trigger.ensureUnder('session', b);
  assert.equal(await Promise.race([blocking, sleep(1000, 'still waiting', { signal: fallback.signal })]), null);
  assert.equal(calls, 2, 'the caller timed out during round two');
  assert.equal(trigger.inFlight(), 1, 'the active round keeps the lock');
  const active = trigger.st('session').lock;
  finishSecond.resolve();
  await active;
  assert.equal(calls, 2, 'no round starts after the shared deadline');
  assert.equal(trigger.store.rules('session').length, 2, 'completed rounds are available to a retry');
});

test('publication rejects a shortened prefix and accepts an appended tail with moved cache breakpoints', async () => {
  for (const { after, ruleCount } of [{ after: body(1), ruleCount: 0 }, { after: body(14), ruleCount: 1 }]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const trigger = new Trigger({ store: new RuleStore(dir), trigger: 10, log: () => {},
      compact: async () => { started.resolve(); await finish.promise; return { summary: 'S' }; } });
    const before = body(12);
    trigger.onRequest('session', before, false);
    const pending = trigger.onUsage('session', { input_tokens: 5000 }, before);
    await started.promise;
    after.messages[2].content[1].cache_control = { type: 'ephemeral' };
    trigger.onRequest('session', after, false);
    finish.resolve();
    const published = await pending;
    const rules = trigger.store.rules('session');
    assert.equal(rules.length, ruleCount);
    assert.equal(published, matchRule(after.messages, rules));
  }
});

test('background headroom uses observed growth and duration, bounded by the floor and configured trigger', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const b = body(20);
  for (const { threshold, earlier, later, interval, quiet, restart, early, floor = 900_000 } of [
    { threshold: 1_100_000, earlier: 970_000, later: 1_020_000, interval: 250, restart: true, early: true },
    { threshold: 1_100_000, earlier: 800_000, quiet: 890_000, later: 920_000, interval: 100, early: true },
    { threshold: 800_000, earlier: 799_999, later: 800_001, interval: 1000 },
    // no floor configured: the floor is the trigger itself, so growth never starts a round before it
    { threshold: 1_100_000, earlier: 970_000, quiet: 1_020_000, later: 1_100_001, interval: 250, floor: null },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
    const logs = [];
    const makeTrigger = () => new Trigger({ store: new RuleStore(dir), trigger: threshold, triggerFloor: floor ?? undefined, hardCap: 1_200_000, log: (m) => logs.push(m),
      compact: async () => { now += 1000; return { summary: 'S' }; } });
    let trigger = makeTrigger();
    const first = await trigger.onUsage('session', { input_tokens: threshold + 1 }, b, 0, null, { requestAt: now });
    assert.ok(first, 'the first round establishes a compaction duration');
    if (restart) trigger = makeTrigger();
    const lastCompactionMs = restart ? trigger.store.rules('session')[0].made.ms : undefined;
    const record = (total) => trigger.onUsage('session', { input_tokens: total }, b, 0, ruleIdOf(first), { requestAt: now, lastCompactionMs });
    assert.equal(record(earlier), null);
    if (quiet) {
      now += interval;
      assert.equal(record(quiet), null, 'the projected crossing cannot lower the trigger below its floor');
    }
    now += interval;
    assert.ok(await record(later), `expected a round at ${later.toLocaleString('en-US')} tokens`);
    const started = logs.filter((m) => /starting early/.test(m));
    assert.equal(started.length, early ? 1 : 0);
    if (early) assert.match(started[0], /growth \d+ tok\/s, last compaction \d+ s/);
  }
});

test('rules are identified by prefix length AND hash: a same-length branch publishes its own rule', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  const r1 = store.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'a'.repeat(64), summary: 'S1' });
  const r2 = store.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'b'.repeat(64), summary: 'S2' });
  assert.notEqual(r1, r2);
  assert.equal(r2.summary, 'S2');
  assert.equal(store.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'a'.repeat(64), summary: 'OTHER' }).summary, 'S1');
});

test('signature provenance persists across a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const s1 = new RuleStore(dir, () => {});
  const r = s1.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'c'.repeat(64), summary: 'S' });
  const k1 = `${'1'.repeat(32)}:${'e'.repeat(16)}`, k2 = `${'2'.repeat(32)}:${'e'.repeat(16)}`;
  s1.addSig(r, k1); s1.addSig(r, k1); s1.addSig(r, k2);
  const s2 = new RuleStore(dir, () => {});
  const [r2] = s2.rules('abc-1');
  assert.deepEqual([...r2._sigs].sort(), [k1, k2]);
});

test('corrupt rule file is quarantined; other rules still load; no store dir is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.mkdirSync(path.join(dir, 'abc-1'));
  fs.writeFileSync(path.join(dir, 'abc-1', '000004.json'), '{not json');
  fs.writeFileSync(path.join(dir, 'abc-1', '000006.json'), JSON.stringify({ keepHead: 2, prefixLen: 6, prefixHash: 'd'.repeat(64), summary: 'S' }));
  fs.writeFileSync(path.join(dir, 'abc-1', '000008.json'), JSON.stringify({ keepHead: 0, prefixLen: 8, prefixHash: 'nothex', summary: '' })); // valid JSON, invalid schema
  const logs = [];
  const store = new RuleStore(dir, (m) => logs.push(m));
  assert.equal(store.rules('abc-1').length, 1);
  assert.ok(logs.some((l) => l.includes('ALARM')));
  assert.equal(fs.readdirSync(path.join(dir, 'abc-1')).filter((f) => f.includes('.corrupt-')).length, 2);
  assert.throws(() => new RuleStore(''));
});

test('a signature is trusted only after it is persisted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const logs = [];
  const store = new RuleStore(dir, (m) => logs.push(m));
  const r = store.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'e'.repeat(64), summary: 'S' });
  assert.equal(store.addSig(r, 'a'.repeat(32)), true);
  // make the journal unwritable: replace it with a directory
  const journal = path.join(dir, 'abc-1', fs.readdirSync(path.join(dir, 'abc-1')).find((f) => f.endsWith('.sigs')));
  fs.rmSync(journal); fs.mkdirSync(journal);
  assert.equal(store.addSig(r, 'b'.repeat(32)), false);
  assert.ok(!r._sigs.has('b'.repeat(32)));
  assert.ok(logs.some((l) => l.includes('journal write failed')));
});

test('a regenerated rule at the same prefix never inherits the old summary\'s signatures; quarantine moves journals too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const s1 = new RuleStore(dir, () => {});
  const r1 = s1.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'f'.repeat(64), summary: 'OLD' });
  s1.addSig(r1, 'c'.repeat(32));
  // simulate loss of the rule file, then regeneration with a different summary
  fs.rmSync(r1._file);
  const s2 = new RuleStore(dir, () => {});
  const r2 = s2.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: 'f'.repeat(64), summary: 'NEW' });
  assert.equal(r2._sigs.size, 0);
  const s3 = new RuleStore(dir, () => {});
  assert.equal(s3.rules('abc-1')[0]._sigs.size, 0); // the OLD journal is not loaded for NEW
  // corrupt the rule: its journal is quarantined with it
  s3.addSig(s3.rules('abc-1')[0], 'd'.repeat(32));
  fs.writeFileSync(r2._file, '{broken');
  const s4 = new RuleStore(dir, () => {});
  assert.equal(s4.rules('abc-1').length, 0);
  const left = fs.readdirSync(path.join(dir, 'abc-1'));
  assert.equal(left.filter((f) => f.endsWith('.sigs')).length, 0); // every journal of that rule file moved aside
  assert.equal(left.filter((f) => f.includes('.sigs.corrupt-')).length, 2);
  assert.ok(s4.everSubstituted('abc-1'));
});

test('journal: a partial record stops trust at that point, and a failed write freezes the journal', async () => {
  const { readJournal } = await import('../src/trigger.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const f = path.join(dir, 'j.sigs');
  const env = ':' + 'e'.repeat(16);
  const A = 'a'.repeat(32) + env, B = 'b'.repeat(32) + env, C = 'c'.repeat(32) + env;
  fs.writeFileSync(f, `${A}\n${'d'.repeat(10)}${B}\n${C}\n`); // fragment + B concatenated, then C
  const r = readJournal(f);
  assert.deepEqual([...r.sigs], [A]);            // C is not trusted: it may depend on the lost B
  assert.equal(r.broken, true);
  fs.writeFileSync(f, `${A}\n${'e'.repeat(7)}`);   // trailing partial write
  assert.deepEqual([...readJournal(f).sigs], [A]);
  assert.equal(readJournal(f).broken, true);
  // runtime: after a failed append, nothing more is trusted for that rule
  const store = new RuleStore(dir, () => {});
  const rule = store.publish('abc-1', { keepHead: 2, prefixLen: 6, prefixHash: '9'.repeat(64), summary: 'S' });
  store.addSig(rule, A);
  const jf = path.join(dir, 'abc-1', fs.readdirSync(path.join(dir, 'abc-1')).find((x) => x.endsWith('.sigs')));
  fs.rmSync(jf); fs.mkdirSync(jf);
  assert.equal(store.addSig(rule, B), false);
  fs.rmdirSync(jf);                                 // the disk recovers ...
  assert.equal(store.addSig(rule, C), false);       // ... but the journal stays frozen
  assert.ok(!rule._sigs.has(C));
});

test('stores written before the SUBSTITUTED marker get it on first load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.mkdirSync(path.join(dir, 'abc-1'));
  fs.writeFileSync(path.join(dir, 'abc-1', '000006-xxxx.json.corrupt-1'), '{');
  const store = new RuleStore(dir, () => {});
  assert.equal(store.everSubstituted('abc-1'), false);
  store.rules('abc-1');
  assert.equal(store.everSubstituted('abc-1'), true);
});

test('journal: records are bound to an environment; older bare keys are tolerated but never trusted', async () => {
  const { readJournal } = await import('../src/trigger.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const f = path.join(dir, 'j.sigs');
  fs.writeFileSync(f, `${'a'.repeat(32)}\n${'b'.repeat(32)}:${'1'.repeat(16)}\n`);
  const r = readJournal(f);
  assert.equal(r.broken, false);
  assert.deepEqual([...r.sigs], [`${'b'.repeat(32)}:${'1'.repeat(16)}`]);
});

test('matchAny finds a rule from another conversation key (a fork, or count_tokens without metadata)', async () => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  const b = body(10);
  store.publish('parent-1', { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(b.messages, 8), summary: 'S' });
  const hit = store.matchAny(b.messages, 'fork-2');
  assert.equal(hit.session, 'parent-1');
  assert.equal(hit.rule.prefixLen, 8);
  assert.equal(store.matchAny(body(3).messages, 'fork-2'), null);
});

test('SUBSTITUTED marker: written for a borrowing conversation; recognised across a first-message change by session id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  store.markSubstituted('sess-9-aaaaaaaaaa');
  assert.ok(store.everSubstituted('sess-9-aaaaaaaaaa'));
  assert.ok(store.everSubstituted('sess-9-bbbbbbbbbb'), 'same Claude session id, different first message');
  assert.ok(!store.everSubstituted('sess-10-aaaaaaaaaa'));
  assert.ok(!store.everSubstituted('default-aaaaaaaaaa'));
});

test('a legacy rule (no stored toolRefs) passes its derived references on to the next rule', async () => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  const b = body(20);
  b.messages[4] = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'tool_reference', tool_name: 'mcp__watch__watch_start' }] }] };
  store.publish('abc-1', { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(b.messages, 8), summary: 'LEGACY' });
  const t = new Trigger({ store, trigger: 10, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S2' }) });
  t.onRequest('abc-1', b);
  const r2 = await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, b);
  assert.ok(r2.toolRefs.includes('mcp__watch__watch_start'));
});

test('a marker that cannot be written makes substitution fail (so the proxy strips thinking instead)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  fs.writeFileSync(path.join(dir, 'blocked'), 'a file where the session directory should be');
  assert.throws(() => store.markSubstituted('blocked'), /not substituting/);
});

test('the compactor is told how many attachments earlier rounds already carry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const seen = [];
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const b = body(20);
  b.messages[3] = { role: 'user', content: [{ type: 'text', text: 'look' }, img] };
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, fraction: 0.5, log: () => {}, compact: async (a) => { seen.push(a.attachmentOffset); return { summary: `S${seen.length}` }; } });
  t.onRequest('abc-1', b); await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, b);
  const b2 = body(40); b2.messages[3] = b.messages[3];
  t.onRequest('abc-1', b2); await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, b2);
  assert.deepEqual(seen, [0, 1]);
});

test('the compactor gets a logger whose lines reach the proxy log, prefixed with the conversation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const logs = [];
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, fraction: 0.5, log: (m) => logs.push(m),
    compact: async ({ log }) => { log('retry 1: GLM wrote identifiers the material does not contain'); return { summary: 'S' }; } });
  const b = body(10);
  t.onRequest('abc-1', b); await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, b);
  assert.ok(logs.some((l) => l === '[compactor] abc-1: retry 1: GLM wrote identifiers the material does not contain'));
});

test('summaryThinkingKeys: every block recorded under any summary of this Claude session; null once a journal is frozen', async () => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  const store = new RuleStore(dir, () => {});
  const b = body(10);
  const r1 = store.publish('sess-7-aaaaaaaaaa', { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(b.messages, 8), summary: 'S' });
  store.addSig(r1, `${'k'.repeat(32)}:${'1'.repeat(16)}`);
  store.publish('sess-8-aaaaaaaaaa', { keepHead: 2, prefixLen: 6, prefixHash: prefixHash(b.messages, 6), summary: 'T' });
  const keys = store.summaryThinkingKeys('sess-7-bbbbbbbbbb');    // the conversation after Claude Code's compaction
  assert.deepEqual([...keys], ['k'.repeat(32)]);
  assert.deepEqual([...store.summaryThinkingKeys('sess-8-bbbbbbbbbb')], [], 'another session\'s blocks are not this one\'s');
  r1._journalBroken = true;
  assert.equal(store.summaryThinkingKeys('sess-7-bbbbbbbbbb'), null);
  const partial = store.summaryThinkingKeys('sess-7-bbbbbbbbbb', { partial: true });   // what was recorded, marked frozen
  assert.deepEqual([...partial], ['k'.repeat(32)]);
  assert.equal(partial.frozen, true);
  assert.equal(store.summaryThinkingKeys('sess-8-bbbbbbbbbb', { partial: true }).frozen, undefined, 'only the session with the frozen journal');
});

test('the rule-saved log line names the GLM model(s) that answered, when the compactor reports them', async () => {
  for (const [models, want] of [[['glm-5.3'], /rule saved .* ms, GLM glm-5\.3$/], [['glm-5.4', 'glm-5.3'], /, GLM glm-5\.4 and glm-5\.3$/], [undefined, /rule saved .* ms$/]]) {
    const logs = [];
    const t = new Trigger({ store: new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'))), trigger: 1000, fraction: 0.5, log: (x) => logs.push(x),
      compact: async () => ({ summary: 'S', ...(models ? { stats: { models } } : {}) }) });
    t.onRequest('abc-1', body(10));
    assert.ok(await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }));
    const line = logs.find((x) => /rule saved/.test(x));
    assert.match(line, want, line);
  }
});

test('a real size saved before its estimate was kept still sizes the first request after a restart', () => {
  const h = 'a'.repeat(64);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  fs.writeFileSync(path.join(dir, 'calibration.json'), JSON.stringify({ session: { scale: 1.5, applied: h, at: Date.now(), usage: { at: Date.now(), total: 600_000, appliedHash: h } } }));
  const trigger = new Trigger({ store: new RuleStore(dir), trigger: 1e9, hardCap: 950_000, log: () => {} });
  assert.equal(trigger.st('session').usageSample.est, 400_000);
  assert.equal(trigger.sizeOf('session', 410_000, h), 615_000);
  assert.equal(trigger.boundOf('session', 410_000, h), 707_500, 'far under the cap: nobody has to be asked');
  assert.equal(trigger.boundOf('session', 410_000, 'b'.repeat(64)), 1_230_000, 'another rule: no real size known');
  assert.equal(trigger.boundOf('session', 100_000, h), 300_000, 'a rewind is not held for what the longer one was');
  // twenty large pictures in place of twenty small ones: 28k tokens more, of which the estimate sees 1,400
  trigger.st('session').usageSample = { est: 923_000, total: 923_000, appliedHash: h };
  trigger.st('session').scale = 1;
  assert.ok(trigger.boundOf('session', 924_400, h) > trigger.hardCap, 'close to the cap: the provider is asked');
});

test('a refusal outlives a smaller count of the same request that arrives later', () => {
  const trigger = new Trigger({ store: new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'))), trigger: 1e9, log: () => {} });
  trigger.noteCount('fp', 1_000_010);
  assert.equal(trigger.noteCount('fp', 940_000), 1_000_010, 'and decides');
  assert.equal(trigger.counted.get('fp'), 1_000_010);
});
