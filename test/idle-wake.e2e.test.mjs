// Idle-wake compaction against the real proxy process and a fake local upstream (no GLM, no network): a main
// conversation quiet longer than COMPACT_IDLE_SECS and at least COMPACT_IDLE_MIN_TOKENS big is compacted before its
// next request goes out, and nothing of that request reaches the upstream until the compaction has settled.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sessionKey } from '../src/trigger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// the state files are written in the background: there before the process is stopped (a hard kill on Windows) or read
const stateWritten = (store) => until(() => ['idle-seen.json', 'calibration.json'].every((f) => fs.existsSync(path.join(store, f))));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); } }

// A main-thread request; `hour`: its cache breakpoint asks for the 1-hour TTL (Claude Code's main threads do, its
// subagents do not). `turns` grows the conversation like the next request of the same session.
function body({ turns = 20, hour = true, sid = 'iw-1', first = 'context' } = {}) {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: first }] },
    { role: 'system', content: [{ type: 'text', text: 'claude.md' }] },
  ];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ` + 'x'.repeat(400) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
  }
  if (hour) messages.at(-1).content[0].cache_control = { type: 'ephemeral', ttl: '1h' };
  return JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{ name: 'T' }], messages, stream: false });
}

function post(port, payload, { abortAfterMs, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test', ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    if (abortAfterMs) setTimeout(() => req.destroy(), abortAfterMs);
    req.end(payload);
  });
}

// Fake upstream: records each request's raw bytes and whether the compactor's mark existed when it arrived; answers
// with `usageTokens` of input (or `usageTokens(n)` for the n-th request) so the proxy knows the real context.
// `delayMs(n)`: how long the n-th answer waits (ms, or a promise it waits for).
async function upstream(t, mark, usageTokens = 5000, delayMs = () => 0) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push({ raw, body: JSON.parse(raw), markAtArrival: fs.existsSync(mark), at: Date.now() });
      const d = delayMs(seen.length);
      await (typeof d === 'number' ? sleep(d) : d);
      res.writeHead(200, { 'content-type': 'application/json' });
      const tokens = typeof usageTokens === 'function' ? usageTokens(seen.length) : usageTokens;
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: tokens } }));
    });
  });
  const port = await listen(srv);
  t.after(() => srv.close());
  return { port, seen };
}

async function proxy(t, upPort, store, env) {
  const probe = http.createServer(); const port = await listen(probe); probe.close();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'idle-compactor.mjs'), COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0',
      COMPACT_FRACTION: '0.75', COMPACT_IDLE_SECS: '1', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { port, proc, log: '' };
  proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('exit', r));
  t.after(() => proc.kill('SIGKILL'));
  await until(() => p.log.includes('proxy on'));
  return p;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-iw-'));
const count = (log, re) => (log.match(re) || []).length;

test('idle and over the threshold: the request is held, compacted, then forwarded once on the compacted conversation', async (t) => {
  // the compaction ends when the test opens the gate, never by the clock: a slow machine cannot end it early
  const dir = tmp(), mark = path.join(dir, 'mark'), gate = path.join(dir, 'gate');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '700', COMPACT_TEST_MARK: mark, COMPACT_TEST_GATE: gate });
  assert.match(p.log, /idleWake=1000@1s/);
  assert.equal((await post(p.port, body({ turns: 20 }))).status, 200);   // first request: nothing known, never idle
  assert.equal(up.seen.length, 1);
  assert.ok(!p.log.includes('idle-wake compaction:'), 'the first request is not an idle wake');
  await sleep(1300);                                                      // quiet longer than COMPACT_IDLE_SECS
  const t0 = Date.now();
  const pending = post(p.port, body({ turns: 21 }));
  await until(() => p.log.includes('request held'));
  await sleep(300);                                                       // mid-compaction
  assert.equal(up.seen.length, 1, 'nothing reached the upstream while the compaction ran');
  // the same conversation without the 1-hour breakpoint (any main request of the key) waits too
  const sameKey = post(p.port, body({ turns: 21, hour: false }));
  await until(() => p.log.includes('request joins the running compaction'));
  await sleep(300);
  assert.equal(up.seen.length, 1, 'a same-key request does not bypass the hold');
  fs.writeFileSync(gate, '');
  const r = await pending;
  assert.equal(r.status, 200);
  assert.equal((await sameKey).status, 200);
  assert.match(p.log, /request waited \d+\.\d s for the running compaction \(done\)/, 'it joined the running compaction');
  assert.equal(up.seen.length, 3, 'each forwarded exactly once');
  assert.ok(up.seen.slice(1).every((x) => x.markAtArrival), 'both reached the upstream only after the compaction finished');
  assert.ok(up.seen.slice(1).every((x) => JSON.stringify(x.body.messages).includes('idle stub:')), 'both on the compacted conversation');
  assert.ok(up.seen[1].at - t0 >= 700, 'it waited for the compaction');
  assert.ok(JSON.stringify(up.seen[1].body.messages).includes('idle stub:'), 'on the compacted conversation');
  assert.ok(up.seen[1].body.messages.length < JSON.parse(body({ turns: 21 })).messages.length);
  assert.match(p.log, /idle-wake compaction: iw-1-[0-9a-f]{10} idle 0 min, context 5000 \(usage\), threshold 1000, fraction 0\.75; request held/);
  assert.match(p.log, /idle-wake compaction: iw-1-[0-9a-f]{10} done in \d+\.\d s, 5000 -> \d+ est tokens, request waited \d+\.\d s/);
  assert.equal(count(p.log, /\[compact\] iw-1-[0-9a-f]{10}: start at/g), 1, 'one compaction');
  // the next request right after is not idle: forwarded under the new rule, no second compaction
  await post(p.port, body({ turns: 22 }));
  assert.equal(count(p.log, /\[compact\] iw-1-[0-9a-f]{10}: start at/g), 1);
  assert.ok(JSON.stringify(up.seen.at(-1).body.messages).includes('idle stub:'));
});

test('under the threshold, not idle, or a subagent (no 1-hour cache): forwarded unchanged, no compaction', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '100000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark });
  // under the threshold (usage says 5000)
  await post(p.port, body({ turns: 20 }));
  await sleep(1300);
  const under = body({ turns: 21 });
  await post(p.port, under);
  assert.equal(up.seen[1].raw, under, 'under the threshold: byte-identical');
  const q = await proxy(t, up.port, path.join(dir, 'store2'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark, COMPACT_IDLE_SECS: '30' });
  // not idle (30 s window)
  await post(q.port, body({ sid: 'iw-2', turns: 20 }));
  await sleep(200);
  const notIdle = body({ sid: 'iw-2', turns: 21 });
  await post(q.port, notIdle);
  assert.equal(up.seen.at(-1).raw, notIdle, 'not idle: byte-identical');
  const r = await proxy(t, up.port, path.join(dir, 'store3'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark });
  // a subagent: idle and big, but its cache breakpoints use the default 5-minute TTL
  await post(r.port, body({ sid: 'iw-3', turns: 20, hour: false, first: 'subagent task' }));
  await sleep(1300);
  const sub = body({ sid: 'iw-3', turns: 21, hour: false, first: 'subagent task' });
  await post(r.port, sub);
  assert.equal(up.seen.at(-1).raw, sub, 'subagent: byte-identical');
  for (const x of [p, q, r]) assert.ok(!x.log.includes('idle-wake compaction'), x.log);
  assert.ok(!fs.existsSync(mark), 'no compaction ran');
  assert.ok(!fs.existsSync(path.join(dir, 'store3', 'idle-seen.json')), 'a subagent is not even recorded');
});

test('a failed compaction is retried once; a second failure forwards the request unchanged and says so', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '200', COMPACT_TEST_FAIL: '99', COMPACT_TEST_MARK: mark });
  await post(p.port, body({ turns: 20 }));
  await sleep(1300);
  const b = body({ turns: 21 });
  const r = await post(p.port, b);
  assert.equal(r.status, 200, 'the request is never failed because of this feature');
  assert.equal(up.seen.length, 2);
  assert.equal(up.seen[1].raw, b, 'forwarded as it would have been: byte-identical');
  assert.match(p.log, /idle-wake compaction: iw-1-[0-9a-f]{10} attempt 1 failed \(stub failure 1\); retrying once/);
  assert.match(p.log, /idle-wake compaction failed: iw-1-[0-9a-f]{10} after \d+\.\d s \(stub failure 2\); the request goes on uncompacted unless it is over the hard cap/);
  assert.equal(count(p.log, /\[compact\] iw-1-[0-9a-f]{10}: start at/g), 2, 'exactly two attempts');
});

test('one failure then success: the retry compacts and the request goes out compacted', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '100', COMPACT_TEST_FAIL: '1', COMPACT_TEST_MARK: mark });
  await post(p.port, body({ turns: 20 }));
  await sleep(1300);
  await post(p.port, body({ turns: 21 }));
  assert.equal(up.seen.length, 2);
  assert.equal(up.seen[1].markAtArrival, true);
  assert.ok(JSON.stringify(up.seen[1].body.messages).includes('idle stub:'));
  assert.ok(!p.log.includes('forwarded uncompacted'));
});

test('a caller that gives up while held is not forwarded; its retry joins the same compaction and goes out compacted', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '1500', COMPACT_TEST_MARK: mark });
  await post(p.port, body({ turns: 20 }));
  await sleep(1300);
  const first = await post(p.port, body({ turns: 21 }), { abortAfterMs: 300 });   // a client timeout mid-hold
  assert.equal(first.status, 'aborted');
  const retry = await post(p.port, body({ turns: 21 }));                          // arrives while the compaction runs
  assert.equal(retry.status, 200);
  await until(() => /caller disconnected during idle-wake compaction; not forwarded/.test(p.log));
  assert.equal(up.seen.length, 2, 'the abandoned attempt never reached the upstream; the retry did, once');
  assert.equal(up.seen[1].markAtArrival, true);
  assert.ok(JSON.stringify(up.seen[1].body.messages).includes('idle stub:'));
  assert.match(p.log, /request waited \d+\.\d s for the running compaction \(done\)/);
  assert.equal(count(p.log, /\[compact\] iw-1-[0-9a-f]{10}: start at/g), 1, 'joined, not duplicated');
});

test('restart: a persisted last-seen time keeps idle detection; with no record the first request is not idle', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
  const up = await upstream(t, mark);
  const env = { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark };
  const a = await proxy(t, up.port, store, env);
  await post(a.port, body({ turns: 20 }));
  await stateWritten(store);
  const seenFile = path.join(store, 'idle-seen.json');
  const rec = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  assert.equal(Object.keys(rec).length, 1);
  assert.match(Object.keys(rec)[0], /^iw-1-[0-9a-f]{10}$/);
  a.proc.kill('SIGTERM'); await a.exited;
  // a restarted proxy with the record: the conversation's quiet time counts from before the restart
  const b = await proxy(t, up.port, store, env);
  await sleep(1300);
  await post(b.port, body({ turns: 21 }));
  assert.match(b.log, /idle-wake compaction: iw-1-[0-9a-f]{10} idle 0 min, context 5000 \(usage\)/, 'after a restart: the persisted real context');
  assert.equal(up.seen.at(-1).markAtArrival, true);
  b.proc.kill('SIGTERM'); await b.exited;
  // with no record: the first request after the restart is not idle
  fs.rmSync(seenFile); fs.rmSync(mark);
  const c = await proxy(t, up.port, store, env);
  await sleep(1300);
  const n = up.seen.length;
  await post(c.port, body({ sid: 'iw-1', turns: 23 }));
  assert.ok(!c.log.includes('idle-wake compaction'), 'no record: not idle');
  assert.ok(!fs.existsSync(mark));
  assert.equal(up.seen.length, n + 1);
});

test('env unset (feature off): an idle, big main conversation is forwarded byte-identical and nothing is recorded', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
  const up = await upstream(t, mark, 5_000_000);
  const p = await proxy(t, up.port, store, { COMPACT_IDLE_MIN_TOKENS: '', COMPACT_HARD_CAP: '1000000000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark });
  assert.ok(!p.log.includes('idleWake='), 'the startup line is as before');
  const b1 = body({ turns: 20 }), b2 = body({ turns: 21 });
  await post(p.port, b1);
  await sleep(1300);
  await post(p.port, b2);
  // negative control for the hold test above: without the feature the same timeline reaches the upstream uncompacted
  assert.equal(up.seen[0].raw, b1);
  assert.equal(up.seen[1].raw, b2);
  assert.equal(up.seen[1].markAtArrival, false);
  assert.ok(!p.log.includes('idle-wake'));
  assert.ok(!fs.existsSync(path.join(store, 'idle-seen.json')), 'no last-seen file');
});

test('a restart during the hold: the retry is still an idle wake and is compacted before it goes out', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
  const up = await upstream(t, mark);
  // last request two hours ago (persisted by an earlier process): older than the once-a-minute throttle
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'idle-seen.json'), JSON.stringify({ [sessionKey(JSON.parse(body()))]: Date.now() - 7_200_000 }));
  const a = await proxy(t, up.port, store, { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '5000', COMPACT_TEST_MARK: mark });
  const lost = post(a.port, body({ turns: 21 }));
  await until(() => a.log.includes('request held'));
  const joined = post(a.port, body({ turns: 21 }));          // a retry that joins the hold
  await sleep(200);
  a.proc.kill('SIGKILL'); await a.exited;                    // the proxy dies mid-hold
  assert.equal((await lost).status, 'aborted');
  assert.equal((await joined).status, 'aborted');
  assert.equal(up.seen.length, 0, 'the held requests never reached the upstream');
  const b = await proxy(t, up.port, store, { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark });
  await post(b.port, body({ turns: 21 }));                   // the client's retry, right away
  assert.match(b.log, /idle-wake compaction: iw-1-[0-9a-f]{10} idle 120 min/, 'neither held arrival was persisted');
  assert.equal(up.seen.length, 1);
  assert.equal(up.seen[0].markAtArrival, true);
  assert.ok(JSON.stringify(up.seen[0].body.messages).includes('idle stub:'));
});

test('an idle wake over the hard cap whose wait runs out is still held until the compaction is there', async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark');
  const up = await upstream(t, mark);
  const p = await proxy(t, up.port, path.join(dir, 'store'), { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '2500',
    COMPACT_TEST_MARK: mark, COMPACT_TOTAL_TIMEOUT_MS: '500', COMPACT_HARD_CAP: '2000', COMPACT_HOLD_RETRY_MS: '100' });
  await post(p.port, body({ turns: 3 }));                    // small: under the hard cap, nothing compacted
  await sleep(1300);
  const r = await post(p.port, body({ turns: 21 }));         // idle, and over the hard cap
  assert.equal(r.status, 200);
  assert.match(p.log, /idle-wake compaction failed: iw-1-[0-9a-f]{10} after \d+\.\d s \(not done within 1 s\)/);
  assert.ok(up.seen.at(-1).markAtArrival, 'sent only once the compaction had finished');
  assert.ok(JSON.stringify(up.seen.at(-1).body.messages).includes('idle stub:'), 'on the compacted conversation');
});

// Live: every idle wake missed had a proxy restart between the conversation's previous request and the wake. The real
// context was in memory only, so the first request after the restart was sized by the estimate, which runs well below
// it, and a conversation big enough to compact was let through at full size.
test('restart between requests: the wake is sized by the persisted real context and compacted; without it the estimate misses', async (t) => {
  const run = async (dropCalibration) => {
    const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
    const up = await upstream(t, mark, 50_000);   // the real context: far over the estimate of the request (~3k)
    const env = { COMPACT_IDLE_MIN_TOKENS: '20000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark };
    const a = await proxy(t, up.port, store, env);
    await post(a.port, body({ turns: 20 }));
    await stateWritten(store);
    a.proc.kill('SIGTERM'); await a.exited;
    if (dropCalibration) fs.rmSync(path.join(store, 'calibration.json'));
    const b = await proxy(t, up.port, store, env);
    await sleep(1300);                                                   // the wake, quiet longer than COMPACT_IDLE_SECS
    await post(b.port, body({ turns: 21 }));
    return { log: b.log, up };
  };
  const fixed = await run(false);
  assert.match(fixed.log, /idle-wake compaction: iw-1-[0-9a-f]{10} idle 0 min, context 50000 \(usage\), threshold 20000/);
  assert.equal(fixed.up.seen.at(-1).markAtArrival, true, 'compacted before it went out');
  assert.ok(JSON.stringify(fixed.up.seen.at(-1).body.messages).includes('idle stub:'));
  // negative control: the same timeline with the persisted context gone sizes the wake by the estimate and misses it
  const lost = await run(true);
  assert.ok(!lost.log.includes('idle-wake compaction'), 'estimate under the threshold: not compacted');
  assert.equal(lost.up.seen.at(-1).markAtArrival, false);
  assert.ok(!JSON.stringify(lost.up.seen.at(-1).body.messages).includes('idle stub:'));
});

const posix = process.platform === 'win32' ? { skip: 'signals are a hard kill on Windows' } : {};
test('a graceful stop writes the last send and real context held back by the throttles, an answer finished in the drain included; a hard kill keeps the older ones', posix, async (t) => {
  const run = async (signal) => {
    const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
    // the second answer is released only once the proxy drains for the stop; its usage (7000) is over the background
    // trigger (6000), which must not start a compaction while stopping
    let release; const gate = new Promise((r) => (release = r));
    const up = await upstream(t, mark, (n) => (n === 1 ? 5000 : 7000), (n) => (n === 2 ? gate : 0));
    const a = await proxy(t, up.port, store, { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TRIGGER: '6000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark });
    await post(a.port, body({ turns: 20 }));
    await sleep(300);                                                    // the two sends apart in time
    await stateWritten(store);
    const second = post(a.port, body({ turns: 21 }));                    // within the minute: kept in memory
    await until(() => up.seen.length === 2);
    a.proc.kill(signal);
    if (signal === 'SIGTERM') { await until(() => a.log.includes('draining 1 open request')); release(); }
    const answer = await second; await a.exited; release();
    if (signal === 'SIGTERM') {
      assert.match(a.log, /stopped: drained/);
      assert.ok(!/compaction\(s\) in flight|\[compact\] .*start at/.test(a.log), 'no compaction started while stopping');
    }
    if (signal === 'SIGTERM') assert.equal(answer.status, 200, 'drained: the answer reached the caller');
    const seen = Object.values(JSON.parse(fs.readFileSync(path.join(store, 'idle-seen.json'), 'utf8')))[0];
    const calib = Object.values(JSON.parse(fs.readFileSync(path.join(store, 'calibration.json'), 'utf8')))[0];
    return { seen, total: calib.usage.total, sends: up.seen.map((x) => x.at) };
  };
  const term = await run('SIGTERM');
  assert.equal(term.total, 7000, 'the last real context');
  assert.ok(term.seen >= term.sends[1] - 150 && term.seen <= term.sends[1], 'the last send');
  assert.ok(term.seen > term.sends[0] + 150, 'not the first send');
  // negative control: without the stop's flush the files keep the first request's values
  const kill = await run('SIGKILL');
  assert.equal(kill.total, 5000);
  assert.ok(kill.seen < kill.sends[1] - 200);
});

test('the launcher\'s agent header, through the real proxy: the main conversation gets its role file, a subagent of the same session does not', { skip: process.platform !== 'linux' && 're-reads and pins are Linux only' }, async (t) => {
  const dir = fs.realpathSync(tmp()); const mark = path.join(dir, 'mark'); const store = path.join(dir, 'store');
  const tracks = path.join(dir, 'ws', 'prompts', 'tracks'); fs.mkdirSync(tracks, { recursive: true });
  const role = path.join(tracks, 'greenleaf-release.md'); fs.writeFileSync(role, '# Release\n');
  const up = await upstream(t, mark, 90000);
  const p = await proxy(t, up.port, store, { COMPACT_TEST_MARK: mark, COMPACT_TRIGGER: '1000', COMPACT_IDLE_SECS: '3600', COMPACT_HARD_CAP: '1000000000',
    COMPACT_READS: '3', COMPACT_PIN: '/prompts/tracks/[^/]+[.]md$', COMPACT_ROLE_DIR: tracks });
  const sid = '0a1b2c3d-1111-4222-8333-444455556666'; const headers = { 'x-proxy-compacter-agent': `greenleaf-release ${sid}` };
  const main = JSON.parse(body({ sid, first: 'converted' }));
  // its own messages: a conversation that shares the main one's messages counts as its continuation and takes its pins
  const sub = JSON.parse(body({ sid, first: 'Check the build', hour: false }).replaceAll('answer ', 'build step ').replaceAll('question ', 'build result '));
  for (const b of [main, sub]) {
    const key = sessionKey(b);
    assert.equal((await post(p.port, JSON.stringify(b), { headers })).status, 200);
    await until(() => p.log.includes(`[compact] ${key}: rule saved`));
    assert.equal(p.log.includes(`[compact] ${key}: role file by agent header: greenleaf-release -> ${role}`), b === main);
    assert.equal(p.log.includes(`[compact] ${key}: WARNING no role file found`), b === sub);
  }
});

test('a stop while a state file is still being written on a slow disk: the newest versions are on disk, no older one lands later', posix, async (t) => {
  const dir = tmp(), mark = path.join(dir, 'mark'), store = path.join(dir, 'store');
  const up = await upstream(t, mark, (n) => (n === 1 ? 5000 : 7000));
  const slow = new URL('./fixtures/slow-rename.mjs', import.meta.url).href;
  const a = await proxy(t, up.port, store, { COMPACT_IDLE_MIN_TOKENS: '1000', COMPACT_TEST_DELAY_MS: '10', COMPACT_TEST_MARK: mark,
    NODE_OPTIONS: `--import ${slow}`, TEST_RENAME_DELAY_MS: '3000' });
  await post(a.port, body({ turns: 20 }));
  await sleep(500);                                                      // the two sends apart in time
  await post(a.port, body({ turns: 21 }));                               // within the minute: kept in memory
  assert.ok(!fs.existsSync(path.join(store, 'idle-seen.json')) && !fs.existsSync(path.join(store, 'calibration.json')), 'both answers came before any file');
  a.proc.kill('SIGTERM'); await a.exited;
  assert.match(a.log, /stopped: /);
  const read = (f) => Object.values(JSON.parse(fs.readFileSync(path.join(store, f), 'utf8')))[0];
  assert.equal(read('calibration.json').usage.total, 7000);
  assert.ok(read('idle-seen.json') >= up.seen[1].at - 150 && read('idle-seen.json') > up.seen[0].at + 150, 'the last send, not the first');
  assert.deepEqual(fs.readdirSync(store).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
});
