// The proxy's loopback guards (client key before the body is read, Host, browser requests, body and concurrency caps,
// health proof), its start-up refusals (cleartext upstreams, a required key that is missing), private files, log
// contents, read roots for re-reads and pins, and contained archive reads. Every check has its negative control.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureReads, capturePinned, expandPinned, insideRoots, pinnedPaths, readRootsOf, roleByHubName } from '../src/trigger.mjs';
import { glmBaseUrl, readArchiveFile, ownerDigestConsented } from '../src/compactor.mjs';
import { appendPrivate, checkTrustedFile, ensurePrivate, writeFileAtomic } from '../src/safefs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const posix = process.platform === 'win32' && 'POSIX modes and links';
const linux = process.platform !== 'linux' && 're-reads and pins are Linux only';
const tmp = (t) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-hard-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const freePort = () => new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const req = (port, p, { method = 'GET', headers = {}, body, setHost = true } = {}) => new Promise((resolve) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, setHost }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); res.on('error', () => resolve({ status: res.statusCode, body: b }));
  });
  r.on('error', (e) => resolve({ status: 'error', code: e.code })); r.end(body);
});
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } }
const KEY = 'a1'.repeat(32);

// A proxy against a recording upstream. `env(d)`: extra settings; the upstream answers JSON, or an Anthropic error.
async function proxy(t, env = () => ({}), { upstream = (q, s, body) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end('{"ok":1}'); } } = {}) {
  const seen = [];
  const up = http.createServer((q, s) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { seen.push({ url: q.url, headers: q.headers, body: b }); upstream(q, s, b); }); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => { up.closeAllConnections(); up.close(); });
  const port = await freePort();
  const d = tmp(t);
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${up.address().port}`, STORE_DIR: path.join(d, 'store'), COMPACTOR: '', COMPACT_CLIENT_KEY: '', COMPACT_REQUIRE_CLIENT_KEY: '', ...env(d) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { proc, port, dir: d, log: '', seen };
  proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('exit', (code) => { p.code = code; r(code); }));
  t.after(() => { if (p.code === undefined) proc.kill('SIGKILL'); });
  await Promise.race([until(() => p.log.includes('proxy on')), p.exited]);
  return p;
}
// a start-up that must be refused: exit 2 and the reason in the log
async function refused(env, why) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], { env: { ...process.env, PORT: String(port), STORE_DIR: '', COMPACTOR: '', COMPACT_CLIENT_KEY: '', COMPACT_REQUIRE_CLIENT_KEY: '', UPSTREAM: '', ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  const code = await new Promise((r) => proc.on('exit', r));
  assert.equal(code, 2, log);
  assert.match(log, why);
}

test('client key: a request without it is refused before its body is read; with it, forwarded without the key header', async (t) => {
  const p = await proxy(t, () => ({ COMPACT_CLIENT_KEY: KEY }));
  assert.match(p.log, /clientKey=required/);
  assert.doesNotMatch(p.log, /WARNING no client key/);
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  for (const headers of [{}, { 'x-proxy-compacter-key': 'b2'.repeat(32) }, { 'x-proxy-compacter-key': KEY.slice(0, 63) }]) {
    const r = await req(p.port, '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).error.type, 'authentication_error');
  }
  assert.equal(p.seen.length, 0, 'no upstream call for an unauthenticated request');
  // the body is never read: a request that announces a huge body is answered at once and its connection closed
  const answer = await new Promise((resolve) => {
    const s = net.connect(p.port, '127.0.0.1', () => s.write(`POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\ncontent-length: 900000000\r\n\r\n{"x":`));
    let got = ''; s.on('data', (c) => (got += c)); s.on('close', () => resolve(got)); s.on('error', () => resolve(got));
  });
  assert.match(answer, /^HTTP\/1\.1 401/);
  // positive control: the right key is served, and the key never reaches the upstream
  const ok = await req(p.port, '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-proxy-compacter-agent': 'greenleaf-release 0a1b2c3d-1111-4222-8333-444455556666', 'x-proxy-compacter-key': KEY, 'x-api-key': 'user-cred' }, body });
  assert.equal(ok.status, 200);
  assert.equal(p.seen.length, 1);
  assert.equal(p.seen[0].headers['x-proxy-compacter-key'], undefined);
  assert.equal(p.seen[0].headers['x-proxy-compacter-agent'], undefined, 'the agent name stays on this machine');
  assert.equal(p.seen[0].headers['x-api-key'], 'user-cred', "the client's own credentials pass as before");
  // Claude Code's connectivity check carries no custom headers: answered by a fresh upstream request without the
  // caller's headers (no credential passes)
  assert.equal((await req(p.port, '/api/hello?x=1', { method: 'HEAD', headers: { authorization: 'Bearer user-token', 'x-other': '1' } })).status, 200);
  const hello = p.seen.at(-1);
  assert.equal(hello.url, '/api/hello');
  assert.equal(hello.headers.authorization, undefined);
  assert.equal(hello.headers['x-other'], undefined);
  assert.equal((await req(p.port, '/api/hello?x=1', { method: 'POST', body: 'x' })).status, 401, 'only a bodiless GET/HEAD of /api/hello');
});

test('without a client key (a hand-configured proxy): served as before, with a warning at start', async (t) => {
  const p = await proxy(t);
  assert.match(p.log, /WARNING no client key \(COMPACT_CLIENT_KEY\)/);
  assert.match(p.log, /clientKey=off/);
  assert.equal((await req(p.port, '/v1/other', { method: 'POST', body: '{}' })).status, 200);
});

test('loopback guards: Host must be this proxy, browser requests are refused, the control endpoint included', async (t) => {
  const p = await proxy(t, (d) => ({ COMPACT_CLIENT_KEY: KEY, COMPACT_CONTROL_FILE: path.join(d, 'control.json') }));
  const k = { 'x-proxy-compacter-key': KEY };
  for (const host of ['evil.example', `evil.example:${p.port}`, '127.0.0.1:1', '']) {
    const r = await req(p.port, '/v1/x', { method: 'POST', headers: { ...k, ...(host ? { host } : {}) }, setHost: false, body: '{}' });
    // (no Host at all: Node's own HTTP/1.1 parser answers 400 first)
    assert.equal(r.status, host ? 421 : 400, host || 'no Host');
  }
  for (const h of [{ origin: 'http://localhost:3000' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-dest': 'empty' }, { 'sec-fetch-user': '?1' }]) {
    assert.equal((await req(p.port, '/v1/x', { method: 'POST', headers: { ...k, ...h }, body: '{}' })).status, 403, JSON.stringify(h));
    assert.equal((await req(p.port, '/_proxy-compacter/health', { headers: h })).status, 403);
  }
  assert.equal(p.seen.length, 0);
  // positive controls: localhost:<port>, and Node's own fetch (it sends only Sec-Fetch-Mode)
  assert.equal((await req(p.port, '/v1/x', { method: 'POST', headers: { ...k, host: `localhost:${p.port}` }, setHost: false, body: '{}' })).status, 200);
  assert.equal((await req(p.port, '/v1/x', { method: 'POST', headers: { ...k, 'sec-fetch-mode': 'cors' }, body: '{}' })).status, 200);
});

test('health proves the client key (HMAC over the caller nonce) and names none of the install files', async (t) => {
  const p = await proxy(t, (d) => ({ COMPACT_CLIENT_KEY: KEY, COMPACT_CONTROL_FILE: path.join(d, 'control.json'), PROXY_COMPACTER_CONFIG: path.join(d, 'config.json') }));
  const nonce = crypto.randomBytes(32).toString('hex');
  const h = JSON.parse((await req(p.port, `/_proxy-compacter/health?nonce=${nonce}`)).body);
  assert.equal(h.proof, crypto.createHmac('sha256', KEY).update(`proxy-compacter-health:${p.port}:${nonce}`).digest('hex'));
  assert.equal(h.auth, true);
  assert.ok(!('controlFile' in h) && !('config' in h), JSON.stringify(h));
  assert.equal(JSON.parse((await req(p.port, '/_proxy-compacter/health?nonce=zz')).body).proof, null, 'a malformed nonce gets no proof');
  assert.equal(JSON.parse((await req(p.port, '/_proxy-compacter/health')).body).proof, null);
});

test('body cap (413, declared or streamed) and concurrency cap (529); no upstream call for either', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = await proxy(t, () => ({ COMPACT_CLIENT_KEY: KEY, COMPACT_MAX_BODY_BYTES: '1000', COMPACT_MAX_REQUESTS: '2' }),
    { upstream: async (q, s) => { await gate; s.end('{}'); } });
  const k = { 'x-proxy-compacter-key': KEY };
  assert.equal((await req(p.port, '/v1/x', { method: 'POST', headers: k, body: 'x'.repeat(1001) })).status, 413);
  // chunked, no length announced: cut once it passes the cap
  const chunked = await new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: p.port, path: '/v1/x', method: 'POST', headers: { ...k, 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', () => resolve('error'));
    for (let i = 0; i < 5; i++) r.write('y'.repeat(400));
    r.end();
  });
  assert.ok(chunked === 413 || chunked === 'error', String(chunked));
  assert.equal(p.seen.length, 0);
  const a = req(p.port, '/v1/a', { method: 'POST', headers: k, body: '{}' });
  const b = req(p.port, '/v1/b', { method: 'POST', headers: k, body: '{}' });
  await until(() => p.seen.length === 2);
  const c = await req(p.port, '/v1/c', { method: 'POST', headers: k, body: '{}' });
  assert.equal(c.status, 529);
  assert.equal(JSON.parse(c.body).error.type, 'overloaded_error');
  release();
  assert.equal((await a).status, 200); assert.equal((await b).status, 200);
  // the slots are free again
  assert.equal((await req(p.port, '/v1/d', { method: 'POST', headers: k, body: '{}' })).status, 200);
});

test('start-up refusals: cleartext remote upstream or GLM endpoint, a required key that is missing or short', async () => {
  await refused({ UPSTREAM: 'http://api.example.com' }, /UPSTREAM must be https:\/\//);
  await refused({ COMPACT_REQUIRE_CLIENT_KEY: '1' }, /COMPACT_REQUIRE_CLIENT_KEY=1 but COMPACT_CLIENT_KEY is not set/);
  await refused({ COMPACT_CLIENT_KEY: 'short' }, /shorter than 32/);
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-hard-gs-'));
  try {
    await refused({ STORE_DIR: store, COMPACTOR: path.join(here, '..', 'src', 'compactor.mjs'), GLM_BASE_URL: 'http://glm.example.com/api' }, /GLM_BASE_URL must be https:\/\//);
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
  assert.throws(() => glmBaseUrl('http://10.1.2.3/x'), /must be https/);
  assert.equal(glmBaseUrl('http://127.0.0.1:9/x'), 'http://127.0.0.1:9/x', 'loopback http is allowed (tests, a local relay)');
  assert.equal(glmBaseUrl(''), 'https://api.z.ai/api/anthropic');
});

test('logs: an upstream error is logged by status and type, never its text; the usage log is private', { skip: posix }, async (t) => {
  const p = await proxy(t, (d) => {
    fs.writeFileSync(path.join(d, 'usage.jsonl'), '', { mode: 0o644 });
    fs.chmodSync(path.join(d, 'usage.jsonl'), 0o644);
    return { COMPACT_CLIENT_KEY: KEY, USAGE_LOG: path.join(d, 'usage.jsonl') };
  }, { upstream: (q, s) => { s.writeHead(400, { 'content-type': 'application/json' }); s.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'the prompt said SECRET-PROSE-123' } })); } });
  assert.match(p.log, /access for group and others removed from .*usage\.jsonl/);
  assert.equal(fs.statSync(path.join(p.dir, 'usage.jsonl')).mode & 0o777, 0o600, 'an existing usage log is narrowed at start');
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal((await req(p.port, '/v1/messages?beta=true&token=q-secret', { method: 'POST', headers: { 'x-proxy-compacter-key': KEY, 'content-type': 'application/json' }, body })).status, 400);
  await until(() => p.log.includes('ERROR #'));
  assert.match(p.log, /ERROR #1 400: invalid_request_error/);
  assert.doesNotMatch(p.log, /SECRET-PROSE-123|q-secret/);
  await until(() => fs.readFileSync(path.join(p.dir, 'usage.jsonl'), 'utf8').includes('"status":400'));
  const usage = fs.readFileSync(path.join(p.dir, 'usage.jsonl'), 'utf8');
  assert.doesNotMatch(usage, /SECRET-PROSE-123|q-secret/);
  assert.match(usage, /"error":"invalid_request_error"/);
});

test('private files: a store that is a link, or someone else\'s, stops the start; modes are narrowed', { skip: posix }, async (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 'real'));
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'store'));
  await refused({ STORE_DIR: path.join(d, 'store') }, /is a symbolic link; refusing/);
  assert.throws(() => ensurePrivate(path.join(d, 'real'), { dir: true, uid: process.getuid() + 1 }), /belongs to uid/);
  fs.chmodSync(path.join(d, 'real'), 0o755);
  assert.equal(ensurePrivate(path.join(d, 'real'), { dir: true }), 'fixed');
  assert.equal(fs.statSync(path.join(d, 'real')).mode & 0o777, 0o700);
  assert.equal(ensurePrivate(path.join(d, 'real'), { dir: true }), 'ok');
  assert.equal(ensurePrivate(path.join(d, 'none')), 'missing');
  // exclusive temporary files: a link planted where a predictable name would be is never written through
  const target = path.join(d, 'victim.txt');
  fs.writeFileSync(target, 'keep');
  const f = path.join(d, 'out.json');
  fs.symlinkSync(target, `${f}.${process.pid}.tmp`);
  writeFileAtomic(f, 'new');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  // appends never follow a link
  fs.symlinkSync(target, path.join(d, 'log.jsonl'));
  assert.throws(() => appendPrivate(path.join(d, 'log.jsonl'), 'x'), (e) => e.code === 'ELOOP' || e.code === 'EMLINK');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  // configuration and code: someone else's or world-writable refused, group-writable warned
  const cfg = path.join(d, 'config.json');
  fs.writeFileSync(cfg, '{}');
  fs.chmodSync(cfg, 0o600);
  assert.equal(checkTrustedFile(cfg, 'config file'), null);
  fs.chmodSync(cfg, 0o620);
  assert.match(checkTrustedFile(cfg, 'config file'), /writable by its group/);
  fs.chmodSync(cfg, 0o602);
  assert.throws(() => checkTrustedFile(cfg, 'config file'), /writable by every user/);
  fs.chmodSync(cfg, 0o600);
  assert.throws(() => checkTrustedFile(cfg, 'config file', { uid: process.getuid() + 1 }), /belongs to uid/);
});

// --- read roots --------------------------------------------------------------------------------------------------------
const msg = (role, content) => ({ role, content });
const readCall = (id, file) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]), msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];

test('read roots: the default is the role directory\'s workspace and the read-first roots; COMPACT_READ_ROOTS replaces it', { skip: process.platform === 'win32' && 'POSIX paths; re-reads and pins are off on Windows' }, () => {
  assert.deepEqual(readRootsOf({ COMPACT_ROLE_DIR: '/w/ws/prompts/tracks', COMPACT_READ_FIRST_ROOTS: 'shop=/srv/shop' }), ['/w/ws', '/srv/shop']);
  assert.deepEqual(readRootsOf({ COMPACT_ROLE_DIR: '/w/roles' }), ['/w/roles'], 'no prompts directory: the role directory itself');
  assert.deepEqual(readRootsOf({ COMPACT_READ_ROOTS: ['/a', 'rel', '/b/'].join(path.delimiter), COMPACT_ROLE_DIR: '/w/ws/prompts/tracks' }), ['/a', '/b']);
  assert.deepEqual(readRootsOf({}), []);
  assert.equal(insideRoots('/a/x', ['/a']), true);
  assert.equal(insideRoots('/ab/x', ['/a']), false, 'a sibling with the same prefix is outside');
  assert.equal(insideRoots('/a/../etc/passwd', ['/a']), false);
  assert.equal(insideRoots('/anything', null), true, 'null: no restriction (direct library use)');
  assert.equal(insideRoots('/a', []), false);
});

test('read roots: re-reads, pins, role by hub name and read-first files outside the roots are refused, by name and by real path', { skip: linux }, (t) => {
  const d = tmp(t);
  const ws = path.join(d, 'ws'), out = path.join(d, 'outside');
  fs.mkdirSync(path.join(ws, 'prompts', 'tracks'), { recursive: true });
  fs.mkdirSync(out);
  const inside = path.join(ws, 'notes.md'); fs.writeFileSync(inside, 'inside\n');
  const secret = path.join(out, 'private.md'); fs.writeFileSync(secret, 'outside\n');
  const link = path.join(ws, 'link.md'); fs.symlinkSync(secret, link);         // inside by name, outside by real path
  const back = path.join(out, 'back.md'); fs.symlinkSync(inside, back);        // outside by name, inside by real path
  const roots = [ws];
  // (the name a file was used by most recently is its name: the link back in is used first here)
  const span = [...readCall('d', back), ...readCall('a', inside), ...readCall('b', secret), ...readCall('c', link)];
  assert.deepEqual(captureReads(span, { max: 10, readRoots: roots }).map((r) => r.path), [inside]);
  // negative control: without roots (a direct library call) every one of them is read
  assert.deepEqual(captureReads(span, { max: 10 }).map((r) => r.path).sort(), [inside, secret].sort());
  // pins
  const PIN = /\.md$/;
  assert.deepEqual(pinnedPaths(span, PIN, [secret], null, roots), [inside]);
  const skipped = [];
  assert.deepEqual(capturePinned([inside, secret], { readRoots: roots, skipped }).map((r) => r.path), [inside]);
  assert.match(skipped.join(), /private\.md \(outside the read roots\)/);
  // role by hub name: a role directory outside the roots is not used
  const role = path.join(ws, 'prompts', 'tracks', 'rover.md');
  fs.writeFileSync(role, `# Rover\n\nRead \`notes.md\` first, then \`${secret}\` before anything else.\n`);
  const body = { messages: [msg('user', 'You are the rover track. Go.')] };
  assert.deepEqual(roleByHubName(body, { roleDir: path.join(ws, 'prompts', 'tracks'), pin: PIN, readRoots: roots }), [role]);
  assert.deepEqual(roleByHubName(body, { roleDir: path.join(ws, 'prompts', 'tracks'), pin: PIN, readRoots: [out] }), []);
  // read-first: the file outside the roots is refused and logged
  const logs = [];
  const plan = expandPinned([role], { pin: PIN, readRoots: roots, log: (m) => logs.push(m) });
  assert.ok(plan.readFirst.includes(inside));
  assert.ok(!plan.readFirst.includes(secret));
  assert.ok(logs.some((l) => l.startsWith('read-first refused (outside the read roots)')), logs.join('\n'));
  assert.ok(expandPinned([role], { pin: PIN, log: () => {} }).readFirst.includes(secret), 'negative control: no roots, read');
});

test('archive reads: inside the archive directory, regular files only, no link', { skip: posix }, (t) => {
  const d = tmp(t);
  const arch = path.join(d, 'archive'); fs.mkdirSync(arch);
  const a = path.join(arch, 'a.md'); fs.writeFileSync(a, 'archived');
  const out = path.join(d, 'elsewhere.md'); fs.writeFileSync(out, 'not an archive');
  const ln = path.join(arch, 'ln.md'); fs.symlinkSync(out, ln);
  assert.equal(readArchiveFile(a, arch), 'archived');
  assert.equal(readArchiveFile(out, arch), null, 'outside the archive directory');
  assert.equal(readArchiveFile(ln, arch), null, 'a link out of it');
  assert.equal(readArchiveFile(arch, arch), null, 'a directory');
  assert.equal(readArchiveFile(a, null), null, 'no archive directory: nothing is read');
  assert.equal(readArchiveFile('rel.md', arch), null);
  assert.equal(readArchiveFile(out), 'not an archive', 'negative control: a direct call without a directory');
});

test('owner digest consent: GLM primary, or COMPACT_OWNER_DIGEST_BACKEND=glm', () => {
  assert.equal(ownerDigestConsented({}), true);
  assert.equal(ownerDigestConsented({ COMPACT_BACKEND: 'glm:glm-5.3' }), true);
  assert.equal(ownerDigestConsented({ COMPACT_BACKEND: 'claude-cli' }), false);
  assert.equal(ownerDigestConsented({ COMPACT_BACKEND: 'codex-cli:gpt-5.5', COMPACT_OWNER_DIGEST_BACKEND: 'glm' }), true);
  assert.equal(ownerDigestConsented({ COMPACT_BACKEND: 'claude-cli', COMPACT_OWNER_DIGEST_BACKEND: 'yes' }), false);
});

test('slots: a pipelined request whose connection closes gives its slot back; 100-continue is admitted first; control bodies refused', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = await proxy(t, (d) => ({ COMPACT_CLIENT_KEY: KEY, COMPACT_MAX_REQUESTS: '2', COMPACT_CONTROL_FILE: path.join(d, 'control.json') }),
    { upstream: async (q, s) => { await gate; s.end('{}'); } });
  // three pipelined requests on one connection, then the connection is dropped
  const one = `POST /v1/p HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nx-proxy-compacter-key: ${KEY}\r\ncontent-length: 2\r\n\r\n{}`;
  const s = net.connect(p.port, '127.0.0.1', () => s.write(one + one + one));
  await until(() => p.seen.length >= 1);
  s.destroy();
  release();
  // both slots are free again: two requests at once are served
  await new Promise((r) => setTimeout(r, 200));
  const k = { 'x-proxy-compacter-key': KEY };
  const [a, b] = await Promise.all([req(p.port, '/v1/a', { method: 'POST', headers: k, body: '{}' }), req(p.port, '/v1/b', { method: 'POST', headers: k, body: '{}' })]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  // Expect: 100-continue without the key: refused, never invited to send its body
  const answer = await new Promise((resolve) => {
    const c = net.connect(p.port, '127.0.0.1', () => c.write(`POST /v1/x HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nexpect: 100-continue\r\ncontent-length: 5\r\n\r\n`));
    let got = ''; c.on('data', (d) => (got += d)); c.on('close', () => resolve(got)); c.on('error', () => resolve(got));
  });
  assert.match(answer, /^HTTP\/1\.1 401/);
  assert.doesNotMatch(answer, /100 Continue/);
  // a control request with a body
  assert.equal((await req(p.port, '/_proxy-compacter/stop', { method: 'POST', body: 'x'.repeat(10) })).status, 413);
});

test('buffered bytes: past the process-wide budget a request gets 529 and the budget is given back', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = await proxy(t, () => ({ COMPACT_CLIENT_KEY: KEY, COMPACT_MAX_BUFFERED_BYTES: '3000', COMPACT_MAX_BODY_BYTES: '2500' }),
    { upstream: async (q, s) => { await gate; s.end('{}'); } });
  const k = { 'x-proxy-compacter-key': KEY };
  const a = req(p.port, '/v1/a', { method: 'POST', headers: k, body: 'x'.repeat(2000) });
  await until(() => p.seen.length === 1);
  const b = await req(p.port, '/v1/b', { method: 'POST', headers: k, body: 'y'.repeat(2000) });
  assert.equal(b.status, 529);
  release();
  assert.equal((await a).status, 200);
  assert.equal((await req(p.port, '/v1/c', { method: 'POST', headers: k, body: 'z'.repeat(2000) })).status, 200, 'the budget came back');
});

test('client key files: a link, someone else\'s, readable by others or malformed is never used; creation never clobbers', { skip: posix }, async (t) => {
  const { readClientKey, ensureClientKey } = await import('../src/config.mjs');
  const d = tmp(t);
  const f = path.join(d, 'client-key');
  assert.equal(readClientKey(f), null);
  const made = ensureClientKey(f);
  assert.equal(made.created, true);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(ensureClientKey(f), { key: made.key, created: false }, 'an existing key is kept');
  fs.chmodSync(f, 0o644);
  assert.throws(() => readClientKey(f), /readable or writable by others/);
  fs.chmodSync(f, 0o600);
  const planted = path.join(d, 'planted');
  fs.writeFileSync(planted, `${'c'.repeat(64)}\n`, { mode: 0o600 });
  const ln = path.join(d, 'other.client-key');
  fs.symlinkSync(planted, ln);
  assert.throws(() => readClientKey(ln), /symbolic link/);
  const bad = path.join(d, 'bad.client-key');
  fs.writeFileSync(bad, 'not-a-key\n', { mode: 0o600 });
  assert.throws(() => readClientKey(bad), /does not hold a client key/);
  assert.equal(readClientKey(f), made.key, 'positive control');
});

test('connectivity checks: pipelined and dropped, or stalled upstream, never use up their budget', async (t) => {
  let stall = true;
  const p = await proxy(t, () => ({ COMPACT_CLIENT_KEY: KEY }), { upstream: (q, s) => { if (stall && q.url === '/api/hello') return; s.end('{}'); } });
  // 3 connections x 4 pipelined checks against an upstream that never answers, all dropped: 12 > the budget of 8
  for (let i = 0; i < 3; i++) {
    const one = `HEAD /api/hello HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\n\r\n`;
    const s = net.connect(p.port, '127.0.0.1', () => s.write(one.repeat(4)));
    await new Promise((r) => setTimeout(r, 100));
    s.destroy();
  }
  await new Promise((r) => setTimeout(r, 200));
  stall = false;
  const r = await req(p.port, '/api/hello', { method: 'HEAD' });
  assert.equal(r.status, 200, 'the budget came back');
});

test('connectivity check deadline: an upstream that never answers gets a 502 and the budget comes back', async (t) => {
  const p = await proxy(t, () => ({ COMPACT_CLIENT_KEY: KEY }), { upstream: () => {} });
  const t0 = Date.now();
  const r = await req(p.port, '/api/hello', { method: 'HEAD' });
  assert.equal(r.status, 502);
  assert.ok(Date.now() - t0 >= 9000 && Date.now() - t0 < 15000, `answered at the deadline (${Date.now() - t0} ms)`);
});
