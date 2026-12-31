// Codex through the real proxy process, against a made-up upstream and a stub summariser on 127.0.0.1; no real call.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeAtEnd, stopAtEnd } from './fixtures/clean-up.mjs';
import { unpairedCalls } from '../src/responses.mjs';
import { agentMessage, assistant, compaction, developer, exec, execOut, fn, fnOut, head, image, reasoning, request, user } from './fixtures/codex-items.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(15); } }

const PATH = '/agent/fern-keeper/backend-api/codex/responses';
const sse = (...events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const created = { type: 'response.created', response: { id: 'r1', usage: null } }, going = { type: 'response.in_progress', response: { id: 'r1', usage: null } };
const done = (tokens) => ({ type: 'response.completed', response: { id: 'r1', usage: { input_tokens: tokens, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: tokens + 5 } } });
const said = { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Готово “ok”' }] } };
// Codex drops its connection once it has read this whole event; the provider's side is still open then
const FINISHED = /event: response\.completed\r?\ndata: [^\n]*\n\r?\n/;
const normal = (tokens) => sse(created, going, said, done(tokens));

// `answer(n, body, req)`: { status, type, chunks, slow, open } or null for a normal answer whose usage is a quarter of the body's bytes
async function upstream(t, answer = null) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const c = []; req.on('data', (x) => c.push(x)); req.on('end', async () => {
      const raw = Buffer.concat(c); let body = null;
      try { body = JSON.parse(raw); } catch { /* a compressed or empty one */ }
      const mine = { url: req.url, headers: req.headers, raw, body };
      seen.push(mine);
      const a = answer?.(seen.length, body, mine) ?? { chunks: [normal(Math.round(raw.length / 4))] };
      res.writeHead(a.status ?? 200, { ...(a.type ? { 'content-type': a.type } : {}), 'x-made-up': 'kept' });   // the real one names no content type
      for (const x of a.chunks) { res.write(x); if (a.slow) await sleep(a.slow); }
      res.on('close', () => { mine.closed = true; });
      if (!a.open && !FINISHED.test(Buffer.concat(a.chunks.map((x) => Buffer.from(x))))) res.end();
    });
  });
  const port = await listen(srv);
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { port, seen, srv };
}
async function proxy(t, up, env = {}, dir = null) {
  dir ??= removeAtEnd(t, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-codex-')));
  const probe = http.createServer(), port = await listen(probe); probe.close();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${up.port}`, STORE_DIR: path.join(dir, 'store'), COMPACTOR: path.join(here, 'fixtures', 'idle-compactor.mjs'),
      COMPACT_TRIGGER: '1000000000', COMPACT_HARD_CAP: '900000', COMPACT_MIN_SPAN: '0', COMPACT_TEST_DELAY_MS: '10', COMPACT_HOLD_RETRY_MS: '50', COMPACT_FRACTION: '0.7', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { port, proc, dir, log: '' };
  proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('exit', (code) => { p.code = code ?? 'killed'; r(); }));
  stopAtEnd(t, p);
  await until(() => p.log.includes('proxy on'));
  p.stop = async () => { proc.kill('SIGKILL'); await p.exited; };
  p.saved = () => (p.log.match(/rule saved prefixLen=/g) || []).length;
  return p;
}
const meta = (o) => ({ 'x-codex-turn-metadata': JSON.stringify({ request_kind: 'turn', ...o }) });
function post(p, items, { thread = 't1', headers = {}, info = {}, url = PATH, payload = null, stays = false } = {}) {
  const out = { status: null, bytes: Buffer.alloc(0), cut: false };
  out.sent = payload ?? Buffer.from(JSON.stringify(request(items)));
  out.done = new Promise((resolve) => {
    const req = out.req = http.request({ host: '127.0.0.1', port: p.port, path: url, method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer made-up-token', 'thread-id': thread, 'session-id': 'shared', ...meta(info), ...headers } }, (res) => {
      out.status = res.statusCode; out.headers = res.headers;
      let finished = false;
      res.on('data', (c) => { out.bytes = Buffer.concat([out.bytes, c]); if (!stays && FINISHED.test(out.bytes)) { finished = true; req.destroy(); } });
      res.on('error', () => {});
      res.on('close', () => { out.cut = !res.complete && !finished; resolve(out); });
    });
    req.on('error', () => { out.cut = true; resolve(out); });
    req.end(out.sent);
  });
  return out;
}
const rounds = (from, to) => Array.from({ length: to - from }, (_, k) => k + from).flatMap((n) => [reasoning(n), exec(`c${n}`), execOut(`c${n}`, `pot ${n} ` + 'x'.repeat(400))]);
const notes = (b) => (JSON.stringify(b.input).match(/idle stub: \d+ messages/g) || []).length;
// a turn that brings the conversation over the trigger, and the end of the compaction it starts
async function turnAndCompact(p, items, opts) { const n = p.saved(); const r = await post(p, items, opts).done; await until(() => p.saved() > n); return r; }
const tailOf = (sent, items, k) => assert.deepEqual(sent.input.slice(-k), JSON.parse(JSON.stringify(items.slice(-k))));

test('a normal turn: the request and the answer pass byte for byte, under the upstream\'s own path', async (t) => {
  const body = normal(100), bytes = Buffer.from(body), cuts = Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1));
  const up = await upstream(t, () => ({ chunks: cuts })), p = await proxy(t, up);
  const r = await post(p, [...head(), assistant('“ü”'), user('x')]).done;
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-made-up'], 'kept');
  assert.equal(r.bytes.toString(), body);
  assert.deepEqual(up.seen[0].raw, r.sent);
  assert.equal(up.seen[0].url, '/backend-api/codex/responses');
  assert.equal(up.seen[0].headers.authorization, 'Bearer made-up-token');
  assert.ok(!('x-reasoning-included' in r.headers));
  // the address without a name, and other paths below it
  await post(p, head(), { url: '/backend-api/codex/responses' }).done;
  await post(p, head(), { url: '/agent/fern-keeper/backend-api/codex/models?client_version=1' }).done;
  assert.deepEqual(up.seen.slice(1).map((x) => x.url), ['/backend-api/codex/responses', '/backend-api/codex/models?client_version=1']);
  assert.ok(!p.log.includes('made-up-token') && !p.log.includes('Water the ferns'), p.log);
  assert.ok(!/ALARM|error/i.test(p.log), p.log);
});

test('the usage is written once, as soon as the last event is read: Codex closes then, and a break after it loses nothing', async (t) => {
  let end = null;
  const last = (type, o) => sse(created, said, { type, response: { ...done(700).response, ...o } });
  const up = await upstream(t, () => ({ chunks: [end] })), dir = removeAtEnd(t, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-codex-')));
  const file = path.join(dir, 'usage.jsonl'), p = await proxy(t, up, { USAGE_LOG: file }, dir);
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  let n = 0;
  // Codex's way, and a client that stays until the provider ends
  end = normal(700);
  await post(p, head()).done;
  n = 1;
  await until(() => lines().length === n);
  await sleep(100);
  assert.ok(!/error/i.test(p.log), p.log);
  for (const [type, o] of [['response.incomplete', {}], ['response.failed', { error: { code: 'server_error', message: 'made up' } }]]) {
    end = last(type, o);
    await post(p, head()).done;
    n++;
    await until(() => lines().length === n);
  }
  // the client stays, and the provider's connection breaks after the last event
  end = normal(700);
  const r = post(p, head(), { stays: true });
  await until(() => r.bytes.length > 0);
  up.srv.closeAllConnections();
  await r.done;
  await sleep(100);
  assert.equal(lines().length, n + 1);
  assert.ok(lines().every((l) => l.usage.input_tokens === 690 && l.usage.cache_read_input_tokens === 10));
});

test('a WebSocket upgrade is answered 426 and never sent on', async (t) => {
  const up = await upstream(t), p = await proxy(t, up);
  const r = await new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: p.port, path: PATH, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==', 'sec-websocket-version': '13' } }, resolve);
    q.on('error', reject); q.end();
  });
  assert.equal(r.statusCode, 426);
  assert.equal(up.seen.length, 0);
});

test('a compressed body is passed on untouched, with one ALARM per thread', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '1', COMPACT_HARD_CAP: '10' });
  const payload = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 200]), headers = { 'content-encoding': 'zstd' };
  for (const thread of ['t1', 't1', 't2']) await post(p, null, { payload, headers, thread }).done;
  assert.ok(up.seen.every((x) => x.raw.equals(payload) && x.headers['content-encoding'] === 'zstd'));
  assert.deepEqual(p.log.match(/ALARM #\d+ responses-t\d: Codex sends compressed/g).map((l) => l.replace(/#\d+/, '#')), ['ALARM # responses-t1: Codex sends compressed', 'ALARM # responses-t2: Codex sends compressed']);
});

test('over the trigger: compacted in the background, the next turn goes out short; three in a row, a restart and a resume between them', async (t) => {
  const up = await upstream(t);
  let p = await proxy(t, up, { COMPACT_TRIGGER: '2500' });
  const dir = p.dir, base = [...head(), ...rounds(0, 12), user('and the moss?', image('QUFB'))];
  await turnAndCompact(p, base);
  assert.equal(notes(up.seen[0].body), 0);
  let items = [...base, assistant('dry'), ...rounds(20, 34)];
  await turnAndCompact(p, items);
  const second = up.seen[1].body;
  assert.equal(notes(second), 1);
  assert.deepEqual(second.input.slice(0, 5), JSON.parse(JSON.stringify(items.slice(0, 5))));
  assert.deepEqual({ ...second, input: null }, { ...request([]), input: null }, 'nothing beside the input changed');
  tailOf(second, items, 25);
  assert.deepEqual(unpairedCalls(second.input), []);
  // a restart, then Codex resumed: the history comes with other metadata
  await p.stop();
  p = await proxy(t, up, { COMPACT_TRIGGER: '2500' }, dir);
  items = [...items.map((x) => ({ ...x, internal_chat_message_metadata_passthrough: { turn_id: 'resumed' } })), assistant('and'), ...rounds(40, 56)];
  await turnAndCompact(p, items, { info: { history_initialization: 'cold_resume' } });
  assert.equal(notes(up.seen[2].body), 2);
  items = [...items, assistant('last'), user('thanks')];
  await post(p, items).done;
  const last = up.seen[3].body;
  assert.equal(notes(last), 3);
  assert.equal(last.input.filter((x) => JSON.stringify(x).includes('attachment 1 (image')).length, 1);
  assert.equal(JSON.stringify(last.input).split('data:image/png;base64,QUFB').length, 2, 'the picture is there once');
  // the same bytes again on the next turn: the provider's cache holds
  await post(p, [...items, assistant('bye'), user('bye')]).done;
  assert.deepEqual(up.seen[4].body.input.slice(0, last.input.length), last.input);
  assert.ok(!p.log.includes('ALARM'), p.log);
});

test('parallel tool calls are never parted, wherever the cut falls', async (t) => {
  const up = await upstream(t);
  const items = [...head(), ...Array.from({ length: 10 }, (_, n) => [reasoning(n), exec(`a${n}`), fn(`b${n}`, { n }), execOut(`a${n}`, 'x'.repeat(300)), fnOut(`b${n}`, 'ok')]).flat(), assistant('so'), user('go on')];
  for (const f of ['0.2', '0.45', '0.6', '0.83']) {
    const p = await proxy(t, up, { COMPACT_TRIGGER: '500', COMPACT_FRACTION: f });
    await turnAndCompact(p, items);
    await post(p, items).done;
    const sent = up.seen.at(-1).body;
    assert.equal(notes(sent), 1);
    assert.deepEqual(unpairedCalls(sent.input), []);
    await p.stop();
  }
});

test('a sub-agent with its parent\'s session id is a conversation of its own; one started with the whole history begins compacted', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '2500', COMPACT_AGENT_NOTE: 'Made-up note for a named agent.' });
  const parent = [...head(), ...rounds(0, 14), user('ask an agent')];
  await turnAndCompact(p, parent);
  const from = { headers: { 'x-codex-parent-thread-id': 't1' }, info: { parent_thread_id: 't1' } };
  // an empty history: nothing of the parent's
  await post(p, [...head().slice(0, 4), agentMessage({ type: 'input_text', text: 'water the moss' }), assistant('ok'), exec('m1'), execOut('m1', 'wet')], { thread: 'new', ...from }).done;
  assert.equal(notes(up.seen[1].body), 0);
  // the parent's whole history: its rule applies at the first request, although this one alone is over the trigger
  const child = [...parent, developer('You are a child agent.'), agentMessage({ type: 'input_text', text: 'look at the fern' })];
  await post(p, child, { thread: 'copy', ...from }).done;
  assert.equal(notes(up.seen[2].body), 1);
  tailOf(up.seen[2].body, child, 2);
  // a user's fork names its origin in the metadata only
  await post(p, [...parent, assistant('hm'), user('other way')], { thread: 'fork', info: { forked_from_thread_id: 't1' } }).done;
  assert.equal(notes(up.seen[3].body), 1);
  await post(p, child, { thread: 'stranger' }).done;
  assert.equal(notes(up.seen[4].body), 0);
  // the operator's note is for the named agent, not for those it starts
  assert.ok(JSON.stringify(up.seen[2].body).includes('Made-up note'), 'the parent\'s summary, as it is');
  await turnAndCompact(p, [...child.slice(0, 5), ...rounds(100, 114), user('x')], { thread: 'copy2', ...from });
  await post(p, [...child.slice(0, 5), ...rounds(100, 114), user('x'), assistant('y'), user('z')], { thread: 'copy2', ...from }).done;
  assert.equal(notes(up.seen.at(-1).body), 1);
  assert.ok(!JSON.stringify(up.seen.at(-1).body).includes('Made-up note'));
});

test('role files changed twice, then compacted: the newest text once, word for word, right after the head', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '2500', COMPACT_FRACTION: '0.9' });
  const news = (word) => developer(`<role-files># YOUR ROLE FILES HAVE CHANGED\n===== /srv/role.md =====\nEnd every answer with ${word}.\n  Keep “this” line.\n</role-files>`);
  const items = [...head(), ...rounds(0, 3), news('FERN'), user('one'), ...rounds(3, 6), news('MOSS'), user('two'), ...rounds(6, 20), user('three')];
  await turnAndCompact(p, items);
  await post(p, [...items, assistant('ok'), user('four')]).done;
  const { input } = up.seen[1].body, all = JSON.stringify(input);
  assert.equal(notes(up.seen[1].body), 1);
  assert.deepEqual(input[5], JSON.parse(JSON.stringify(items.find((x) => JSON.stringify(x).includes('MOSS')))));
  assert.equal(all.split('End every answer').length, 2);
  assert.ok(!all.includes('FERN'));
  assert.ok(JSON.stringify(input[6]).includes('idle stub'));
});

test('over the cap: held without a byte while the summariser fails, sent once and short; a caller that left is not sent', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_HARD_CAP: '2000', COMPACT_TEST_FAIL: '2', COMPACT_TEST_DELAY_MS: '150' });
  const items = [...head(), ...rounds(0, 25), user('go on')];
  const first = post(p, items);
  await until(() => /after try 1,/.test(p.log));
  assert.equal(first.status, null, 'no status yet');
  first.req.destroy();
  await until(() => /caller disconnected during compaction; not forwarded/.test(p.log));
  assert.equal(up.seen.length, 0);
  const r = await post(p, items).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 1);
  assert.equal(notes(up.seen[0].body), 1 + (p.saved() - 1));
  assert.ok(up.seen[0].raw.length < r.sent.length / 2);
});

test('a summariser that fails under the cap: the request goes out as it came', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '1000', COMPACT_TEST_FAIL: '9' });
  const items = [...head(), ...rounds(0, 12), user('go on')];
  await post(p, items).done;
  await until(() => /failed: stub failure 1/.test(p.log));
  const r = await post(p, [...items, assistant('ok'), user('and?')]).done;
  assert.deepEqual(up.seen[1].raw, r.sent);
});

test('Codex\'s own compaction gets the stored summary, starts nothing and is an ALARM; the conversation after it has a new key', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '2500' });
  const items = [...head(), ...rounds(0, 14), user('go on')];
  await turnAndCompact(p, items);
  const long = [...items, assistant('ok'), ...rounds(20, 40), { type: 'compaction_trigger' }];
  await post(p, long, { info: { request_kind: 'compaction' } }).done;
  await sleep(150);
  assert.equal(notes(up.seen[1].body), 1);
  assert.deepEqual(up.seen[1].body.input.at(-1), { type: 'compaction_trigger' });
  assert.equal(p.saved(), 1, 'over the trigger, and still nothing started');
  assert.match(p.log, /ALARM #2 responses-t1-[0-9a-f]{10}: Codex compacts this conversation itself/);
  const after = [...head(), compaction(1), user('next')];
  await turnAndCompact(p, [...after, ...rounds(50, 64), user('x')]);
  await post(p, [...after, ...rounds(50, 64), user('x'), assistant('y'), user('z')]).done;
  const { input } = up.seen.at(-1).body;
  assert.deepEqual(input[5], JSON.parse(JSON.stringify(after[5])), 'the opaque summary stays');
  assert.equal(notes(up.seen.at(-1).body), 1);
  assert.equal(new Set(p.log.match(/session=responses-t1-[0-9a-f]{10}/g)).size, 2);
});

test('a rule that would leave a call without its output: the original goes out', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '2500' });
  const items = [...head(), ...rounds(0, 14), user('go on')];
  await turnAndCompact(p, items);
  const r = await post(p, [...items, assistant('ok'), exec('lost'), user('stop')]).done;
  assert.deepEqual(up.seen[1].raw, r.sent);
  assert.match(p.log, /ALARM #2 substitute failed \(Error\); forwarding original/);
});

test('a request of another kind, or one without a thread, passes untouched even over the cap', async (t) => {
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '10', COMPACT_HARD_CAP: '20' });
  const items = [...head(), ...rounds(0, 5), user('x')];
  for (const o of [{ info: { request_kind: 'made_up' } }, { thread: '' }]) {
    const r = await post(p, items, o).done;
    assert.equal(r.status, 200);
    assert.deepEqual(up.seen.at(-1).raw, r.sent);
  }
  assert.equal(p.saved(), 0);
});

const tooLong = { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' };
const REFUSALS = {
  'an HTTP 400': { status: 400, type: 'application/json', chunks: [JSON.stringify({ error: { type: 'invalid_request_error', ...tooLong } })] },
  'response.failed in a 200': { chunks: [sse(created, going, { type: 'response.failed', response: { id: 'r1', usage: null, error: tooLong } })] },
  'an error event in a 200, cut into single bytes': { chunks: [...Buffer.from(sse(created, { type: 'error', error: { type: 'invalid_request_error', ...tooLong } }))].map((b) => Buffer.from([b])) },
};
const long = () => [...head(), ...rounds(0, 14), user('go on')];

for (const [name, refusal] of Object.entries(REFUSALS)) test(`too long for the model (${name}): compacted and sent again, the client sees only the answer`, async (t) => {
  const up = await upstream(t, (n) => (n === 1 ? refusal : null)), p = await proxy(t, up);
  const r = await post(p, long()).done;
  assert.equal(r.status, 200);
  assert.equal(r.bytes.toString(), normal(Math.round(up.seen[1].raw.length / 4)));
  assert.equal(up.seen.length, 2);
  assert.equal(notes(up.seen[1].body), 1);
  assert.match(p.log, /refused the request as too long/);
});

test('too long and not substitutable: the connection is cut, so Codex tries again instead of marking its history full', async (t) => {
  const items = [...long(), exec('lost'), user('stop')];
  for (const refusal of Object.values(REFUSALS)) {
    const up = await upstream(t, (n) => (n > 1 ? refusal : null)), p = await proxy(t, up, { COMPACT_TRIGGER: '2000' });
    await turnAndCompact(p, long());
    const r = await post(p, items).done;
    assert.ok(r.cut);
    assert.equal(r.status, null);
    assert.equal(r.bytes.length, 0);
    assert.equal(up.seen.length, 2);
    assert.match(p.log, /ALARM #2 .*could not be substituted; connection cut/);
    await p.stop();
  }
});

test('too long for Codex\'s own compaction: passed on byte for byte, Codex shortens it itself', async (t) => {
  const refusal = REFUSALS['response.failed in a 200'], up = await upstream(t, () => refusal), p = await proxy(t, up);
  const r = await post(p, [...long(), { type: 'compaction_trigger' }], { info: { request_kind: 'compaction' } }).done;
  assert.equal(r.bytes.toString(), refusal.chunks[0]);
  assert.equal(up.seen.length, 1);
});

const parted = sse(created, going, { type: 'error', error: { type: 'invalid_request_error', code: 'validation_error', message: 'No tool output found for custom tool call call_lost_nine.' } });
test('a compacted request refused for a call without its pair: ALARM, the original once; over the cap or refused again, the refusal goes on', async (t) => {
  let refuse = (n) => n === 2;
  const up = await upstream(t, (n) => (refuse(n) ? { chunks: [parted] } : null)), p = await proxy(t, up, { COMPACT_TRIGGER: '2000' });
  await turnAndCompact(p, long());
  const items = [...long(), assistant('ok'), user('and?')];
  const r = await post(p, items).done;
  assert.equal(up.seen.length, 3);
  assert.equal(notes(up.seen[1].body), 1);
  assert.deepEqual(up.seen[2].raw, r.sent);
  assert.equal(r.bytes.toString(), normal(Math.round(r.sent.length / 4)));
  assert.match(p.log, /ALARM #2 \S+: the provider refused the compacted request \(validation_error:/);
  assert.ok(!p.log.includes('call_lost_nine'), 'the text of the refusal is not logged');
  refuse = () => true;
  const again = await post(p, items).done;
  assert.equal(again.bytes.toString(), parted);
  assert.equal(up.seen.length, 5);
  await p.stop();
  const small = await proxy(t, up, { COMPACT_HARD_CAP: '2000' }, p.dir);
  const over = await post(small, items).done;
  assert.equal(over.bytes.toString(), parted);
  assert.equal(up.seen.length, 6);
  assert.match(small.log, /the original is over the hard cap/);
});

test('every other stream goes out byte for byte, wherever it is cut', async (t) => {
  const streams = {
    normal: normal(50),
    'CRLF and a comment': ': hi\n\n'.replaceAll('\n', '\r\n') + normal(50).replaceAll('\n', '\r\n'),
    'another error': sse(created, going, { type: 'response.failed', response: { id: 'r1', error: { code: 'server_error', message: 'made up' } } }),
    'only the first events': sse(created, going),
    'nothing': '',
    'no stream at all': '{"made":"up"}',
    'an error after the answer began': sse(created, going, said, { type: 'error', error: tooLong }),
  };
  let now;
  const up = await upstream(t, () => ({ chunks: now })), p = await proxy(t, up);
  for (const [name, text] of Object.entries(streams)) {
    const b = Buffer.from(text);
    for (const size of [1, 7, 64, b.length || 1]) {
      now = []; for (let i = 0; i < b.length; i += size) now.push(b.subarray(i, i + size));
      const r = await post(p, long()).done;
      assert.equal(r.status, 200, name);
      assert.equal(r.bytes.toString(), text, `${name}, ${size}`);
      assert.ok(!r.cut);
    }
  }
  assert.equal(up.seen.length, 4 * Object.keys(streams).length);
});

test('the answer is passed on as soon as its first real event is there, not at its end', async (t) => {
  const up = await upstream(t, () => ({ slow: 400, chunks: [sse(created, going), sse(said), sse(done(50))] })), p = await proxy(t, up);
  const r = post(p, long());
  await until(() => r.bytes.length > 0);
  assert.equal(r.bytes.toString(), sse(created, going, said));
  await r.done;
  assert.equal(r.bytes.toString(), sse(created, going, said, done(50)));
});

test('the usage of the stream decides the next compaction, though the provider names no content type', async (t) => {
  const up = await upstream(t, () => ({ chunks: [normal(9000)] })), p = await proxy(t, up, { COMPACT_TRIGGER: '8000' });
  await turnAndCompact(p, long());
  assert.match(p.log, /start at ~90\d\d tokens/);
});

test('files changed and a skill read through exec come back after a compaction', async (t) => {
  const root = fs.realpathSync(removeAtEnd(t, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-codex-')))), skill = path.join(root, '.codex', 'skills', 'prune');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: prune\n---\nCut above the second leaf.\n');
  const up = await upstream(t), p = await proxy(t, up, { COMPACT_TRIGGER: '2000', COMPACT_READ_ROOTS: root });
  const items = [...head(), exec('p1', 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: beds/moss.md\\n@@\\n-a\\n+b\\n*** End Patch"))'), execOut('p1', 'done'),
    exec('p2', `tools.exec_command({cmd:"cat ${skill}/SKILL.md"})`), execOut('p2', 'shown'), ...rounds(0, 14), user('go on')];
  await turnAndCompact(p, items);
  const skills = process.platform === 'linux';   // elsewhere the proxy has no read roots: nothing is read from disk
  assert.match(p.log, skills ? /1 changed files, .* 1 skills/ : /1 changed files, .* 0 skills/);
  await post(p, [...items, assistant('ok'), user('and?')]).done;
  const sent = JSON.stringify(up.seen[1].body.input);
  assert.ok(sent.includes('/srv/ferns/beds/moss.md'));
  assert.equal(sent.includes('Cut above the second leaf.'), skills);
});

test('the provider is asked for an uncompressed answer: a refusal has to be readable', async (t) => {
  const up = await upstream(t), p = await proxy(t, up);
  await post(p, head(), { headers: { 'accept-encoding': 'gzip, br' } }).done;
  assert.equal(up.seen[0].headers['accept-encoding'], 'identity');
});

test('over the cap with nothing left to compact: sent on with an ALARM, and a refusal goes to Codex, whose own compaction is what is left', async (t) => {
  const refusals = Object.values(REFUSALS);
  let refusal = null;
  const up = await upstream(t, () => refusal), p = await proxy(t, up, { COMPACT_HARD_CAP: '3000' });
  // one call with a huge output: there is no place to cut
  const items = [...head(), exec('big'), execOut('big', 'x'.repeat(30000))];
  const r = await post(p, items).done;
  assert.equal(r.status, 200);
  assert.deepEqual(up.seen[0].raw, r.sent);
  assert.match(p.log, /ALARM #1 \S+: over the hard cap and nothing is left to compact/);
  for (refusal of refusals) {
    const n = up.seen.length, x = await post(p, items).done;
    assert.equal(x.status, refusal.status ?? 200);
    assert.equal(x.bytes.toString(), Buffer.concat(refusal.chunks.map((c) => Buffer.from(c))).toString());
    assert.equal(up.seen.length, n + 1);
  }
  // the same once compactions have used up every place
  refusal = null;
  await post(p, [...head(), ...rounds(0, 8), exec('big'), execOut('big', 'x'.repeat(30000))], { thread: 't2' }).done;
  assert.ok(notes(up.seen.at(-1).body) >= 1);
  assert.match(p.log, /ALARM #5 \S+: over the hard cap and nothing is left to compact/);
});

test('a request the provider refused as too long is held for a compaction again when the client comes back with it', async (t) => {
  const up = await upstream(t, (n) => (n === 1 ? REFUSALS['response.failed in a 200'] : null)), p = await proxy(t, up, { COMPACT_TEST_FAIL: '1', COMPACT_HOLD_RETRY_MS: '60000' });
  const items = long(), first = post(p, items);
  await until(() => /after try 1,/.test(p.log));
  first.req.destroy();
  await until(() => /caller disconnected during compaction/.test(p.log));
  const r = await post(p, items).done;
  assert.equal(r.status, 200);
  assert.equal(up.seen.length, 2);
  assert.equal(notes(up.seen[1].body), 1);
});

test('nothing of an answer that was replaced counts, and its stream is closed', async (t) => {
  const refused = sse(created, { type: 'response.failed', response: { ...done(5000).response, error: tooLong } });
  const up = await upstream(t, (n) => (n === 1 ? { chunks: [refused], open: true } : null)), dir = removeAtEnd(t, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-codex-')));
  const file = path.join(dir, 'usage.jsonl'), p = await proxy(t, up, { USAGE_LOG: file }, dir);
  const r = await post(p, long()).done;
  assert.equal(r.status, 200);
  await until(() => up.seen[0].closed);
  await until(() => fs.existsSync(file));
  await sleep(50);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].applied);
  assert.ok(!/upstream (?:response )?error/.test(p.log), p.log);
});

test('a stream that never comes to its first real event is not held without end', async (t) => {
  const text = sse(created) + ': wait\n\n'.repeat(10000), up = await upstream(t, () => ({ chunks: [text], open: true })), p = await proxy(t, up);
  const r = post(p, long());
  await until(() => r.bytes.length === text.length, 5000);
  assert.equal(r.bytes.toString(), text);
  r.req.destroy();
});
