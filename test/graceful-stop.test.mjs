// The real proxy process: SIGTERM stops new connections, lets open requests (streams included) finish, then exits 0.
// A drain deadline cuts stragglers; idle keep-alive connections never hold the drain open.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Windows has no SIGTERM (child.kill is a hard kill there); its graceful stop, the control endpoint, is tested in
// platform.test.mjs.
const posix = process.platform === 'win32' ? { skip: 'signals are a hard kill on Windows' } : {};
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); } }

const BIG = 64 * 1024 * 1024; // larger than the socket buffers between upstream, proxy and client
const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const body = (session = 'stop-1', n = 3) => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'context' }] }];
  for (let i = 0; i < n; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ` + 'x'.repeat(400) }] }, { role: 'user', content: [{ type: 'text', text: `q ${i}` }] });
  return JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: session }) }, tools: [{ name: 'T' }], messages, stream: true });
};

async function startProxy(t, upPort, env = {}) {
  const probe = http.createServer(); const port = await listen(probe); probe.close();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-stop-'));
  const store = path.join(root, 'store'), archive = path.join(root, 'archive');
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TRIGGER: '1000000000', COMPACT_HARD_CAP: '1000000000', COMPACT_ARCHIVE_DIR: archive, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { proc, port, store, archive, log: '', code: undefined, signal: undefined };
  proc.stderr.on('data', (c) => (p.log += c));
  // 'close', not 'exit': it comes after the child's last stderr bytes
  p.exited = new Promise((r) => proc.on('close', (code, signal) => { p.code = code; p.signal = signal; r(); }));
  t.after(() => { if (p.code === undefined) proc.kill('SIGKILL'); });
  await until(() => p.log.includes('proxy on'));
  return p;
}

// A streamed request: resolves with status, the bytes received, and whether the response ended or was cut.
function stream(port, b, { agent, onFirst } = {}) {
  return new Promise((resolve) => {
    let got = '', first = true;
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent,
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (res) => {
      res.on('data', (c) => { got += c; if (first) { first = false; onFirst?.(); } });
      res.on('end', () => resolve({ status: res.statusCode, got, ended: true, connection: res.headers.connection }));
      res.on('error', () => resolve({ status: res.statusCode, got, ended: false }));
      res.on('close', () => { if (!res.complete) resolve({ status: res.statusCode, got, ended: false }); });
    });
    req.on('error', (e) => resolve({ status: 'error', code: e.code, got, ended: false }));
    req.end(b);
  });
}

// Upstream that streams `chunks` SSE deltas `gapMs` apart; `hang` never ends the answer.
function slowUpstream({ chunks = 8, gapMs = 150, hang = false } = {}) {
  const st = { requests: 0, closedEarly: 0 };
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      st.requests++;
      if (req.url === '/big') { res.writeHead(200, { 'content-length': BIG }); res.end(Buffer.alloc(BIG, 'b')); return; }
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(200, { 'content-length': 2 }); res.end('ok'); return; }
      res.on('close', () => { if (!res.writableEnded) st.closedEarly++; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(ev({ type: 'message_start', message: { usage: { input_tokens: 10 } } }));
      if (hang) return;
      for (let i = 0; i < chunks; i++) { await sleep(gapMs); if (res.destroyed) return; res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `part${i} ` } })); }
      res.end(ev({ type: 'message_stop' }));
    });
  });
  return { srv, st };
}

test('SIGTERM: an in-flight stream completes, a new connection is refused, exit 0', posix, async (t) => {
  const { srv } = slowUpstream({ chunks: 8, gapMs: 150 });
  const upPort = await listen(srv); t.after(() => srv.close());
  const p = await startProxy(t, upPort);
  let sent = false;
  const inflight = stream(p.port, body(), { onFirst: () => { sent = true; } });
  await until(() => sent);
  const t0 = Date.now();
  p.proc.kill('SIGTERM');
  await until(() => p.log.includes('SIGTERM: no new connections'));
  assert.match(p.log, /draining 1 open request\(s\), deadline 75000 ms/);
  const fresh = await stream(p.port, body('stop-2'));
  assert.equal(fresh.status, 'error');
  assert.equal(fresh.code, 'ECONNREFUSED', 'no new connections after SIGTERM');
  const r = await inflight;
  assert.equal(r.status, 200);
  assert.ok(r.ended, 'the stream ended normally');
  for (let i = 0; i < 8; i++) assert.ok(r.got.includes(`part${i} `), `chunk ${i} delivered`);
  assert.ok(r.got.includes('message_stop'));
  await p.exited;
  assert.equal(p.code, 0);
  assert.ok(Date.now() - t0 < 10_000);
  assert.match(p.log, /stopped: drained/);
});

test('drain deadline: a hung request is cut, its upstream call closed, exit 0', posix, async (t) => {
  const { srv, st } = slowUpstream({ hang: true });
  const upPort = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const p = await startProxy(t, upPort, { COMPACT_DRAIN_MS: '600' });
  let sent = false;
  const hung = stream(p.port, body(), { onFirst: () => { sent = true; } });
  await until(() => sent);
  const t0 = Date.now();
  p.proc.kill('SIGTERM');
  const r = await hung;
  assert.equal(r.ended, false, 'the hung answer is cut, not ended as if complete');
  await p.exited;
  const took = Date.now() - t0;
  assert.equal(p.code, 0);
  assert.ok(took >= 550 && took < 5000, `exited at the deadline (${took} ms)`);
  assert.match(p.log, /drain deadline 600 ms passed with 1 open request\(s\); closing them/);
  await until(() => st.closedEarly === 1);
});

test('idle keep-alive connections close at once and do not hold the drain open', posix, async (t) => {
  const { srv } = slowUpstream({ chunks: 10, gapMs: 150 });
  const upPort = await listen(srv); t.after(() => srv.close());
  const p = await startProxy(t, upPort, { COMPACT_DRAIN_MS: '30000' });
  // An idle pooled connection, the way Claude Code holds them between turns.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const warm = await stream(p.port, JSON.stringify({ model: 'm', messages: [] }), { agent });
  assert.equal(warm.status, 200);
  const idle = Object.values(agent.freeSockets).flat()[0];
  assert.ok(idle, 'a pooled idle socket exists');
  let idleClosedAt = 0; idle.on('close', () => { idleClosedAt = Date.now(); });

  // Alone, an idle connection does not keep the process up.
  const t0 = Date.now();
  p.proc.kill('SIGTERM');
  await p.exited;
  assert.equal(p.code, 0);
  assert.ok(Date.now() - t0 < 3000, `exited at once (${Date.now() - t0} ms), not at the 30 s deadline`);
  assert.match(p.log, /stopped: nothing in flight/);
  await until(() => idleClosedAt > 0);
});

test('an idle keep-alive connection closes at once while another request is still draining', posix, async (t) => {
  const { srv } = slowUpstream({ chunks: 10, gapMs: 150 });
  const upPort = await listen(srv); t.after(() => srv.close());
  const p = await startProxy(t, upPort, { COMPACT_DRAIN_MS: '30000' });
  const sock = net.connect(p.port, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  let idleClosedAt = 0; sock.on('close', () => { idleClosedAt = Date.now(); });
  sock.write(`GET /idle HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nConnection: keep-alive\r\n\r\n`);
  let raw = ''; sock.on('data', (c) => (raw += c));
  await until(() => /\r\n\r\nok$/.test(raw));     // answered; the connection stays open and idle

  let sent = false;
  const inflight = stream(p.port, body(), { onFirst: () => { sent = true; } });
  await until(() => sent);
  const t0 = Date.now();
  p.proc.kill('SIGTERM');
  await until(() => idleClosedAt > 0, 2000);
  const r = await inflight;
  assert.ok(idleClosedAt < Date.now(), 'idle connection closed');
  assert.ok(idleClosedAt - t0 < 1000, `idle connection closed at once (${idleClosedAt - t0} ms)`);
  assert.ok(r.ended && r.got.includes('message_stop'), 'the open request still finished');
  await p.exited;
  assert.equal(p.code, 0);
});

test('a background compaction at stop time is logged and not waited for; nothing half-written', posix, async (t) => {
  const { srv } = slowUpstream({ chunks: 1, gapMs: 10 });
  const upPort = await listen(srv); t.after(() => srv.close());
  const p = await startProxy(t, upPort, { COMPACT_TRIGGER: '5', COMPACT_MIN_SPAN: '0', COMPACT_TEST_DELAY_MS: '20000', COMPACT_DRAIN_MS: '30000',
    COMPACT_LAYOUT: '3' });
  const r = await stream(p.port, body('stop-bg', 20));
  assert.equal(r.status, 200);
  await until(() => /\[compact\] .*: start at/.test(p.log));   // the background compaction is running
  const t0 = Date.now();
  p.proc.kill('SIGTERM');
  await p.exited;
  assert.equal(p.code, 0);
  assert.ok(Date.now() - t0 < 3000, 'not held open by the compaction');
  assert.match(p.log, /stopping with 1 compaction\(s\) in flight; they will be retried after restart/);
  const files = (d) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String) : [];
  assert.ok(!files(p.store).some((f) => f.endsWith('.json') || f.endsWith('.tmp')), `no rule or temp file: ${files(p.store)}`);
  assert.deepEqual(files(p.archive).filter((f) => /\.(md|tmp)$/.test(f)), [], 'no archive written');
});

// Codex r1 High: Node's own idle sweep (server.close) treats an answer that has called end() as done even with bytes
// still queued for a slow reader, and cuts it (shown on Node 22.11 outside this suite: 4 MB of 64 MB delivered). The
// proxy's sweep counts an answer open until it closes. Here: a reader paused across SIGTERM still gets every byte.
test('a slow reader paused across SIGTERM gets the whole answer; the drain waits for it', posix, async (t) => {
  const { srv } = slowUpstream();
  const upPort = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const p = await startProxy(t, upPort, { COMPACT_DRAIN_MS: '30000' });
  let res;
  const got = new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: p.port, path: '/big' }, (r) => {
      res = r; r.pause();
      let n = 0; r.on('data', (c) => (n += c.length));
      r.on('end', () => resolve({ n, ended: true }));
      r.on('close', () => { if (!r.complete) resolve({ n, ended: false }); });
    });
    req.on('error', () => resolve({ n: 0, ended: false }));
  });
  await until(() => res);
  await sleep(300);                                  // buffers full, most of the answer still to come
  p.proc.kill('SIGTERM');
  await until(() => p.log.includes('SIGTERM: no new connections'));
  assert.match(p.log, /draining 1 open request\(s\)/);
  await sleep(200);
  res.resume();
  const r = await got;
  assert.ok(r.ended, 'the answer ended normally');
  assert.equal(r.n, BIG, 'every byte delivered');
  await p.exited;
  assert.equal(p.code, 0);
  assert.match(p.log, /stopped: drained/);
});
