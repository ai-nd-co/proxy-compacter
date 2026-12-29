// A main request over the hard cap is never sent on (owner's rule): the real proxy process against a fake local upstream
// and a fake summariser, no network. Each case is one way it used to be let through, or one way the hold could go wrong.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(20); } }

function body({ turns = 21, stream = false, sid = 'nl-1' } = {}) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'context' }] }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ` + 'x'.repeat(400) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
  }
  return JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{ name: 'T' }], messages, stream });
}
// resolves when the answer ended or the connection was cut (cut: true); `events` keeps the raw text as it came
function post(port, payload) {
  const out = { status: null, body: '', cut: false };
  out.done = new Promise((resolve) => {
    const req = out.req = http.request({ host: '127.0.0.1', port, path: '/v1/messages?beta=true', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (res) => {
      out.status = res.statusCode; out.type = res.headers['content-type'];
      res.on('data', (c) => (out.body += c));
      res.on('error', () => {});
      res.on('close', () => { out.cut = !res.complete; resolve(out); });
    });
    req.on('error', () => { out.cut = true; resolve(out); });
    req.end(payload);
  });
  return out;
}
// answer(n, body): { status, json | sse }; `tokens`: what count_tokens says (a number, a function, or null for an error)
async function upstream(t, { answer = null, tokens = null, usage = 1500 } = {}) {
  const seen = [], counts = [];
  const srv = http.createServer((req, res) => {
    const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => {
      const b = JSON.parse(Buffer.concat(c));
      if (req.url.includes('count_tokens')) {
        counts.push({ body: b, auth: req.headers.authorization, url: req.url });
        const v = typeof tokens === 'function' ? tokens(b) : tokens;
        res.writeHead(v == null ? 500 : 200, { 'content-type': 'application/json' }); res.end(v == null ? '{}' : JSON.stringify({ input_tokens: v }));
        return;
      }
      seen.push(b);
      const a = answer?.(seen.length, b);
      if (a) { res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(a.json)); return; }
      if (b.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: usage } } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: usage } }));
    });
  });
  const port = await listen(srv);
  t.after(() => srv.close());
  return { port, seen, counts };
}
async function proxy(t, upPort, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-nl-'));
  const probe = http.createServer(); const port = await listen(probe); probe.close();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: path.join(dir, 'store'),
      COMPACTOR: path.join(here, 'fixtures', 'idle-compactor.mjs'), COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0', COMPACT_TEST_DELAY_MS: '10',
      COMPACT_FRACTION: '0.75', COMPACT_HARD_CAP: '2000', COMPACT_HOLD_RETRY_MS: '50', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { port, proc, dir, log: '' };
  proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('exit', r));
  t.after(async () => { proc.kill('SIGKILL'); await p.exited; fs.rmSync(dir, { recursive: true, force: true }); });
  await until(() => p.log.includes('proxy on'));
  return p;
}
const compacted = (b) => JSON.stringify(b.messages).includes('idle stub:');

test('the summariser fails three times: the request is held and tried again, and only the compacted one is sent', async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 3000) });
  const p = await proxy(t, up.port, { COMPACT_TEST_FAIL: '3' });
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 1, 'nothing was sent before');
  assert.ok(compacted(up.seen[0]));
  assert.equal((p.log.match(/still ~\d+ tokens after try \d+, over hard cap 2000 \(stub failure \d\)/g) || []).length, 3, p.log);
  assert.match(p.log, /ALARM \[compact\] nl-1-[0-9a-f]{10}: still ~/, 'the second failure is an ALARM');
  assert.ok(!/forwarding/.test(p.log));
});

test('a caller that leaves and comes back joins the compaction that is running, and the tries go on being counted', async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 3000) });
  const p = await proxy(t, up.port, { COMPACT_TEST_FAIL: '2', COMPACT_TEST_DELAY_MS: '400' });
  const first = post(p.port, body({ stream: true }));
  await until(() => /after try 1,/.test(p.log));
  assert.equal(first.status ?? null, null, 'held in silence: no status yet');
  first.req.destroy();
  await until(() => /caller disconnected during compaction; not forwarded/.test(p.log));
  const r = await post(p.port, body({ stream: true })).done;
  assert.equal(r.status, 200);
  assert.match(r.body, /event: message_stop\n/);
  assert.match(p.log, /ALARM \[compact\] nl-1-[0-9a-f]{10}: still ~\d+ tokens after try 2,/);
  assert.equal(up.seen.length, 1);
  assert.ok(compacted(up.seen[0]));
});

test('the provider refuses it as too long: compacted and sent again, the refusal never reaches the caller', async (t) => {
  // small by estimate and count_tokens not answering: exactly how one got through
  const up = await upstream(t, { answer: (n, b) => (compacted(b) ? null : { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1000010 tokens > 1000000 maximum' } } }) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '900000' });
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 2);
  assert.ok(!compacted(up.seen[0]) && compacted(up.seen[1]));
  assert.match(p.log, /refused the request as too long \(1000010 tokens\)/);
});

test('another 400 is handed on unchanged', async (t) => {
  const json = { type: 'error', error: { type: 'invalid_request_error', message: 'tools.0: bad' } };
  const up = await upstream(t, { answer: () => ({ status: 400, json }) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '900000' });
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 400);
  assert.deepEqual(JSON.parse(r.body), json);
  assert.equal(up.seen.length, 1);
});

test('an estimate far too high does not hold a request: the provider counts it, with the caller\'s credentials', async (t) => {
  const up = await upstream(t, { tokens: 400, usage: 400 });
  const p = await proxy(t, up.port);
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.ok(!compacted(up.seen[0]), 'sent as it is');
  assert.equal(up.counts.length, 1);
  assert.equal(up.counts[0].auth, 'Bearer test');
  assert.equal(up.counts[0].url, '/v1/messages/count_tokens?beta=true');
  assert.deepEqual(Object.keys(up.counts[0].body).sort(), ['messages', 'model', 'tools'], 'only what count_tokens accepts');
  // the next request is sized from the real count: not counted again
  assert.equal((await post(p.port, body({ turns: 22 })).done).status, 200);
  assert.equal(up.counts.length, 1);
});

test('an estimate just under the cap is counted, and one that is really over is held', async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 2900) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '2800' });   // the estimate is ~2,600
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 1);
  assert.ok(compacted(up.seen[0]));
});

test('the caller leaves a hold: nothing is sent for it, and its retry is served by the same compaction', async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 3000) });
  const p = await proxy(t, up.port, { COMPACT_TEST_DELAY_MS: '1500' });
  const first = post(p.port, body());
  await until(() => p.log.includes('start at'));
  first.req.destroy();
  await until(() => p.log.includes('caller disconnected during compaction; not forwarded'));
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 1);
  assert.equal((p.log.match(/: start at/g) || []).length, 1, 'one compaction for both');
});

test('a stop during the pause between two tries cuts the caller off instead of letting the request go', { skip: process.platform === 'win32' }, async (t) => {
  const up = await upstream(t, { tokens: 3000 });
  const p = await proxy(t, up.port, { COMPACT_TEST_FAIL: '99', COMPACT_HOLD_RETRY_MS: '60000' });
  const pending = post(p.port, body());
  await until(() => /next try in 60 s/.test(p.log));
  p.proc.kill('SIGTERM');
  assert.equal((await pending.done).cut, true);
  await p.exited;
  assert.equal(up.seen.length, 0);
});

// --- found in the audit of this change ------------------------------------------------------------------------------
const refusal = (n, max) => ({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: ${n} tokens > ${max} maximum` } } });

test('a count belongs to exactly the request it was made for: a smaller one of the same conversation frees nothing', async (t) => {
  const small = (b) => JSON.stringify(b.messages).includes('small one');
  const up = await upstream(t, { tokens: (b) => (small(b) ? 900 : 3000), usage: 900 });
  const p = await proxy(t, up.port, { COMPACT_TEST_FAIL: '99', COMPACT_HOLD_RETRY_MS: '150' });
  const big = post(p.port, body());
  await until(() => /after try 1,/.test(p.log));
  const r = await post(p.port, body().replace('question 20', 'small one 20')).done;   // the same length, another text
  assert.equal(r.status, 200);
  await until(() => /after try 4,/.test(p.log));
  assert.equal(up.seen.length, 1);
  assert.ok(small(up.seen[0]), 'only the small one went out');
  assert.equal(big.status, null, 'still held');
});

test('no count and no real size known: held for a compaction, because the estimate can read half', async (t) => {
  const up = await upstream(t);                                           // count_tokens answers 500
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '4500', COMPACT_TEST_FAIL: '1' });      // the estimate is ~2,600
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 1);
  assert.ok(compacted(up.seen[0]));
  assert.match(p.log, /real size unknown \(count_tokens: HTTP 500\)/);
  assert.match(p.log, /after try 1, .*\(stub failure 1; the provider did not state the size\)/, 'both reasons are named');
});

test('a refused request is never sent a second time, whatever the count says', async (t) => {
  const up = await upstream(t, { tokens: 100, answer: (n, b) => (compacted(b) ? null : refusal(1000010, 1000000)) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '900000', COMPACT_TEST_FAIL: '99' });   // no compaction ever comes
  const first = post(p.port, body());
  await until(() => /after try 2,/.test(p.log));
  first.req.destroy();
  const again = post(p.port, body());
  await until(() => /after try 4,/.test(p.log));
  assert.equal(again.status, null);
  assert.equal(up.seen.length, 1, 'refused once, sent once');
});

test('a model whose own window is smaller than the cap: its refusal is handed on', async (t) => {
  const up = await upstream(t, { answer: () => refusal(210000, 200000) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '900000' });
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 400);
  assert.match(r.body, /210000 tokens > 200000/);
  assert.equal(up.seen.length, 1);
  assert.match(p.log, /ERROR #1 400/, 'and logged');
});

test('a failed substitution is measured by what it restores, not by the smaller request it replaced', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 3000) });
  const p = await proxy(t, up.port);
  assert.equal((await post(p.port, body()).done).status, 200);
  // a fork of the conversation borrows its summary, and its marker cannot be written
  const store = path.join(p.dir, 'store');
  for (const d of fs.readdirSync(store)) if (fs.statSync(path.join(store, d)).isDirectory()) fs.chmodSync(path.join(store, d), 0o500);
  fs.chmodSync(store, 0o500);
  let r;
  try { r = await post(p.port, body({ sid: 'nl-2' })).done; } finally {
    fs.chmodSync(store, 0o700);
    for (const d of fs.readdirSync(store)) if (fs.statSync(path.join(store, d)).isDirectory()) fs.chmodSync(path.join(store, d), 0o700);
  }
  assert.match(p.log, /substitute failed/, 'the case this is about');
  assert.equal(up.seen.length, 1, 'nothing sent for it');
  assert.equal(r.cut, true, 'cut off, the caller retries');
});

test('a count of 0 is no answer', async (t) => {
  const up = await upstream(t, { tokens: (b) => (compacted(b) ? 700 : 0) });
  const p = await proxy(t, up.port);
  assert.equal((await post(p.port, body()).done).status, 200);
  assert.deepEqual(up.seen.map(compacted), [true]);
});

test('an edited request of the same length is counted, not measured by the one before', async (t) => {
  const small = (b) => JSON.stringify(b.messages).includes('small one');
  const up = await upstream(t, { tokens: (b) => (small(b) ? 900 : compacted(b) ? 700 : 3000), usage: 900 });
  const p = await proxy(t, up.port);
  assert.equal((await post(p.port, body().replace('question 20', 'small one 20')).done).status, 200);
  assert.equal((await post(p.port, body()).done).status, 200);
  assert.ok(small(up.seen[0]) && compacted(up.seen[1]));
});

test('a very long error answer arrives whole', async (t) => {
  const json = { type: 'error', error: { type: 'invalid_request_error', message: 'bad '.repeat(500000) } };
  const up = await upstream(t, { answer: () => ({ status: 400, json }) });
  const p = await proxy(t, up.port, { COMPACT_HARD_CAP: '900000' });
  const r = await post(p.port, body()).done;
  assert.equal(r.status, 400);
  assert.equal(r.cut, false);
  assert.deepEqual(JSON.parse(r.body), json);
});
