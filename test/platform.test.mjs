// Platform fixes: the secret-path rule with Windows separators, the portable check that an open descriptor is the
// file at a real path (no /proc), and the proxy's control endpoint (the graceful stop Windows needs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { secretPath, openedIs, changedPaths, rereadSettings } from '../src/trigger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = (t) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-plat-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };

test('secret paths: Windows separators, drive letters and case are caught like POSIX paths', () => {
  for (const p of [
    'C:\\Users\\me\\.ssh\\id_ed25519', 'c:\\users\\me\\.SSH\\config', 'C:\\Users\\me\\.aws\\credentials', 'D:\\work\\app\\.env',
    'D:\\work\\app\\.env.local', 'C:\\Users\\me\\.codex\\auth.json', 'C:\\Users\\me\\.claude\\.credentials.json', 'C:\\Users\\me\\.npmrc',
    'C:\\Users\\me\\.kube\\config', 'C:\\keys\\server.PEM', 'C:\\infra\\prod.tfvars', '\\\\server\\share\\.ssh\\id_rsa', '\\\\?\\C:\\Users\\me\\.gnupg\\x',
    'C:/Users/me/.ssh/id_rsa', '/home/me/.ssh/id_rsa', '/proc/self/environ', '/srv/app/.env',
    // the installer's own key and control token, wherever the OS keeps them
    '/Users/me/Library/Application Support/proxy-compacter/glm-key', '/home/me/team/b.glm-key', 'C:\\Users\\me\\AppData\\Roaming\\proxy-compacter\\glm-key',
    '/home/me/.local/share/proxy-compacter/control.json', '/Users/me/Library/Application Support/proxy-compacter/data/control.json',
    'C:\\Users\\me\\AppData\\Local\\proxy-compacter\\control.json', '/home/me/.local/share/proxy-compacter/pc-two/control.json',
  ]) assert.ok(secretPath(p), p);
  for (const p of ['/home/me/app/control.json', '/home/me/app/glm-keys.md', 'C:\\work\\app\\src\\index.mjs', 'C:\\Users\\me\\notes\\report.md', '/home/me/projects/app/README.md', 'D:\\envoy\\main.go'])
    assert.ok(!secretPath(p), p);
});

test('changed files: a Windows device path is not listed', () => {
  const msgs = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Write', input: { file_path: '/dev/null' } }, { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: '/work/x.md' } }] }];
  assert.deepEqual(changedPaths(msgs), ['/work/x.md']);
});

test('openedIs (portable, without /proc): the file itself passes; another file, a link on the path, a swapped ancestor do not', { skip: process.platform === 'win32' && 'symlinks need developer mode' }, (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 'real'));
  fs.mkdirSync(path.join(d, 'other'));
  const f = path.join(d, 'real', 'a.txt');
  fs.writeFileSync(f, 'one');
  fs.writeFileSync(path.join(d, 'other', 'a.txt'), 'two');
  const fd = fs.openSync(f, 'r');
  t.after(() => fs.closeSync(fd));
  for (const proc of [false, process.platform === 'linux']) assert.equal(openedIs(fd, f, { proc }), true, `proc=${proc}`);
  // an ancestor swapped for a link after the open: the path now resolves elsewhere
  fs.renameSync(path.join(d, 'real'), path.join(d, 'moved'));
  fs.symlinkSync(path.join(d, 'other'), path.join(d, 'real'));
  assert.equal(openedIs(fd, f, { proc: false }), false, 'real path is no longer the path');
  // the link swapped back after a descriptor was opened through it: same real path, different file
  const fd2 = fs.openSync(f, 'r'); // opened through the link: other/a.txt
  t.after(() => fs.closeSync(fd2));
  // same file as the entry at the path, but reached through a link on it: the real path is not the path
  assert.equal(openedIs(fd2, f, { proc: false }), false, 'a link among the ancestors');
  fs.unlinkSync(path.join(d, 'real'));
  fs.renameSync(path.join(d, 'moved'), path.join(d, 'real'));
  assert.equal(fs.realpathSync.native(f), f);
  assert.equal(openedIs(fd2, f, { proc: false }), false, 'device/inode differ');
  assert.equal(openedIs(fd, f, { proc: false }), true);
  // the entry at the path is a link to the same file: not a regular file at that path
  const ln = path.join(d, 'ln.txt');
  fs.symlinkSync(f, ln);
  assert.equal(openedIs(fd, ln, { proc: false }), false);
});

// --- the control endpoint ------------------------------------------------------------------------------------------
const freePort = () => new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const req = (port, p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); res.on('error', () => resolve({ status: res.statusCode, body: b, cut: true })); });
  r.on('error', (e) => resolve({ status: 'error', code: e.code })); r.end(body);
});
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } }

async function proxy(t, upPort, env) {
  const port = await freePort();
  const d = tmp(t);
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: path.join(d, 'store'), COMPACTOR: '', ...env(d) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const p = { proc, port, dir: d, log: '' };
  proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('close', (code) => { p.code = code; r(); }));
  t.after(() => { if (p.code === undefined) proc.kill('SIGKILL'); });
  await until(() => p.log.includes('proxy on'));
  return p;
}

test('control endpoint: health; stop needs the token from the user-only control file, drains an open stream, exits 0', async (t) => {
  const upstreamPaths = [];
  const up = http.createServer((q, s) => {
    upstreamPaths.push(q.url);
    if (q.url === '/slow') { s.writeHead(200); s.write('a'); setTimeout(() => s.end('b'), 600); return; }
    s.end('upstream');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => up.close());
  const p = await proxy(t, up.address().port, (d) => ({ COMPACT_CONTROL_FILE: path.join(d, 'run', 'control.json') }));
  const cf = path.join(p.dir, 'run', 'control.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(cf).mode & 0o777, 0o600);
  const c = JSON.parse(fs.readFileSync(cf, 'utf8'));
  assert.equal(c.pid, p.proc.pid);
  assert.equal(c.port, p.port);
  assert.match(c.token, /^[0-9a-f]{64}$/);
  const h = await req(p.port, '/_proxy-compacter/health');
  assert.equal(h.status, 200);
  // nothing in it names the install's files: identity is the HMAC proof, which needs a client key (none here)
  assert.deepEqual(JSON.parse(h.body), { name: 'proxy-compacter', pid: p.proc.pid, port: p.port, auth: false, proof: null, stopping: false });
  assert.equal((await req(p.port, '/_proxy-compacter/stop', { method: 'POST' })).status, 403);
  assert.equal((await req(p.port, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': 'f'.repeat(64) } })).status, 403);
  assert.equal((await req(p.port, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': c.token, origin: 'http://evil' } })).status, 403, 'a browser request is refused');
  assert.equal((await req(p.port, '/_proxy-compacter/stop', { headers: { 'x-proxy-compacter-token': c.token } })).status, 404, 'GET is not a stop');
  assert.equal((await req(p.port, '/_proxy-compacter/other')).status, 404);
  assert.deepEqual(upstreamPaths, [], 'control requests never go upstream');
  const slow = req(p.port, '/slow');
  await until(() => upstreamPaths.includes('/slow'));
  // two stop requests in one packet (handled in the same tick): one drain, never the second-signal force path that
  // cuts open answers
  const one = `POST /_proxy-compacter/stop HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nx-proxy-compacter-token: ${c.token}\r\ncontent-length: 0\r\n\r\n`;
  const answers = await new Promise((resolve) => {
    let got = '';
    const sock = net.connect(p.port, '127.0.0.1', () => sock.write(one + one));
    sock.on('data', (d) => { got += d; });
    sock.on('close', () => resolve(got));
    sock.on('error', () => resolve(got));
  });
  assert.match(answers, /^HTTP\/1\.1 202/);
  const s = await slow;
  assert.equal(s.status, 200);
  assert.equal(s.body, 'ab', 'the open answer finished');
  await p.exited;
  assert.equal(p.code, 0);
  assert.match(p.log, /control stop: no new connections; draining 1 open request/);
  assert.match(p.log, /stopped: drained/);
  assert.doesNotMatch(p.log, /again while draining/);
  assert.ok(!fs.existsSync(cf), 'control file removed');
});

test('without COMPACT_CONTROL_FILE (a hand-started proxy, e.g. an EnvironmentFile unit) the path is forwarded unchanged', { skip: process.platform === 'win32' && 'stopped with SIGTERM' }, async (t) => {
  const seen = [];
  const up = http.createServer((q, s) => { seen.push(q.url); s.end('from upstream'); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => up.close());
  const p = await proxy(t, up.address().port, () => ({ COMPACT_CONTROL_FILE: '' }));
  const h = await req(p.port, '/_proxy-compacter/health');
  assert.equal(h.body, 'from upstream');
  assert.deepEqual(seen, ['/_proxy-compacter/health']);
  p.proc.kill('SIGTERM');
  await p.exited;
  assert.equal(p.code, 0);
});

test('re-reads and pins: on Linux as configured, inside the read roots; on macOS and Windows off with no override', () => {
  const env = { COMPACT_READS: '3', COMPACT_PIN: 'role\\.md$', COMPACT_READ_ROOTS: '/x' };
  const lin = rereadSettings(env, 'linux');
  assert.equal(lin.reads, 3); assert.ok(lin.pin.test('/x/role.md')); assert.equal(lin.warning, null);
  assert.ok(lin.readRoots.includes(path.resolve('/x')));
  assert.equal(rereadSettings({ COMPACT_READS: '50' }, 'linux').reads, 10);
  assert.match(rereadSettings({ COMPACT_READS: '3' }, 'linux').warning, /no read root is .*no file is re-read/, 'no roots: said so');
  assert.deepEqual(rereadSettings({ COMPACT_READS: '3' }, 'linux').readRoots, []);
  for (const platform of ['darwin', 'win32']) {
    const off = rereadSettings(env, platform);
    assert.equal(off.reads, 0); assert.equal(off.pin, null);
    assert.match(off.warning, /COMPACT_READS\/COMPACT_PIN are off on /);
    const still = rereadSettings({ ...env, COMPACT_ALLOW_UNSAFE_REREAD: '1' }, platform);
    assert.equal(still.reads, 0, 'the old override no longer turns them on'); assert.equal(still.pin, null);
    assert.match(still.warning, /COMPACT_ALLOW_UNSAFE_REREAD is no longer honoured/);
    assert.deepEqual(rereadSettings({}, platform), { reads: 0, pin: null, warning: null }, 'nothing asked, nothing said');
  }
});

test('the proxy takes COMPACT_READS / COMPACT_PIN through rereadSettings', () => {
  const src = fs.readFileSync(path.join(here, '..', 'src', 'proxy.mjs'), 'utf8');
  assert.match(src, /const reread = rereadSettings\(\);/);
  assert.match(src, /reads: reread\.reads,/);
  assert.match(src, /pin: reread\.pin,/);
  assert.doesNotMatch(src, /process\.env\.COMPACT_(?:READS|PIN)/);
});
