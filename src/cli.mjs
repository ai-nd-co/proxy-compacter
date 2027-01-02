// The `proxy-compacter` command: install the proxy as a per-user service, check it, route Claude Code through it.
// install | uninstall | start | stop | restart | status | doctor | run | env | wrap. Nothing here edits the user's
// Claude Code settings or shell profiles, except `env --persist` after the user confirms at a terminal.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { APP, BACKENDS, CLI_PATH, PKG_ROOT, CONFIG_NAME, CLIENT_KEY_HEADER, DEFAULT_BACKEND, DEFAULT_PORT, KEY_NAME, appDirs, keyFilesOf, effectiveEnv, ensureClientKey, healthProof, loadConfig, pathOf, readClientKey, readKey, saveConfig, validBackend, validPort, writePrivate } from './config.mjs';
import { writeFileAtomic } from './safefs.mjs';
import { DEFAULT_NAME, STOP_TIMEOUT_S, restrictToUser, serviceKind, serviceLayer, validName } from './service.mjs';
import { findOnPath, resolveCommand } from './backends.mjs';

const USAGE = `proxy-compacter <command> [options]

  install    [--backend claude-cli|codex-cli|glm] [--model M] [--port ${DEFAULT_PORT}] [--name N]
             write the config, register the per-user service, start it and check it
  uninstall  [--purge] [--force]   stop and remove the service; --purge also deletes the config and data
  start | stop [--force] | restart   (--force: end a proxy that cannot drain, cutting its open requests)
  status     service state, port, summariser, the last compaction lines
  doctor     node, the summariser CLI and its login, the port, routing
  run        [--config FILE] [--port P] [--backend B] [--model M] [--log-file FILE]   the proxy in the foreground
  env        [--shell bash|zsh|fish|powershell|cmd] [--persist]   the setting that routes Claude Code through the proxy
  wrap -- <claude arguments>   run one claude session through the proxy

Options for every command: --config FILE (default: the config file in this OS's config directory).`;

const OPTIONS = {
  backend: { type: 'string' }, model: { type: 'string' }, port: { type: 'string' }, name: { type: 'string' },
  config: { type: 'string' }, 'log-file': { type: 'string' }, shell: { type: 'string' },
  purge: { type: 'boolean' }, persist: { type: 'boolean' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};
const SHELLS = ['bash', 'zsh', 'fish', 'powershell', 'cmd'];
// what `uninstall --purge` deletes in the data directory
const PURGED = ['store', 'archive', 'control.json', 'proxy.log', 'proxy.log.1', 'launchd.log', 'launch.vbs', 'task.xml'];
const LOG_MAX = 20 * 1024 * 1024;

function askTerminal(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const tty = Boolean(process.stdin.isTTY);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
    let muted = false, done = false;
    // a hidden answer (the key) is not echoed
    if (hidden && tty) rl._writeToOutput = (s) => { if (!muted || /^\r?\n$/.test(s)) rl.output.write(s); };
    const finish = (a) => { if (done) return; done = true; rl.close(); resolve(String(a ?? '').trim()); };
    rl.on('close', () => finish(''));
    rl.question(question, finish);
    muted = true;
  });
}

// The command line of a process, or null when it cannot be read (no such process, or no way to ask on this OS).
function processCommand(pid) {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    const r = process.platform === 'win32'
      ? spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      : spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 && String(r.stdout).trim() ? String(r.stdout) : null;
  } catch { return null; }
}
// Whether `pid` is alive and still a node process (the pid in a stale control file may since belong to another
// program). When its command cannot be read the answer is "alive": a purge or start then waits or refuses.
export function processAlive(pid) {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  const cmd = processCommand(pid);
  return cmd == null || /node|proxy-compacter|proxy\.mjs/i.test(cmd);
}

export function defaultCtx() {
  return {
    platform: process.platform, env: process.env, home: os.homedir(), uid: process.getuid?.() ?? null,
    execPath: process.execPath, cliPath: CLI_PATH, pkgRoot: PKG_ROOT,
    exec: (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: (STOP_TIMEOUT_S + 30) * 1000, ...opts }),
    spawnDetached: (cmd, args) => { const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref(); },
    spawn,
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    warn: (s) => process.stderr.write(`warning: ${s}\n`),
    ask: askTerminal,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    alive: processAlive,
    healthWaitMs: 20_000,
    stopWaitMs: STOP_TIMEOUT_S * 1000,
  };
}

// --- talking to the proxy ------------------------------------------------------------------------------------------
// One request with a wall-clock deadline (a listener that trickles bytes cannot hold it open) and a 64 KB answer cap.
function request(port, { method = 'GET', path, headers = {}, timeout = 3000 }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); req.destroy(); resolve(v); };
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 65536) finish(null); });
      res.on('end', () => finish({ status: res.statusCode, body }));
      res.on('error', () => finish(null));
    });
    const timer = setTimeout(() => finish(null), timeout);
    req.on('error', () => finish(null));
    req.end();
  });
}
// The proxy's own answer, or null. Without a control file (a proxy started by hand) the path is forwarded upstream and
// what answers is not the proxy: only a body that names it counts. With this install's client `key` a fresh nonce is
// sent and `verified` says whether the answer proves the key (HMAC): a name in a body is a claim anyone can make.
export async function health(port, key = null) {
  const nonce = key ? crypto.randomBytes(32).toString('hex') : null;
  const r = await request(port, { path: `/_proxy-compacter/health${nonce ? `?nonce=${nonce}` : ''}` });
  if (r?.status !== 200) return null;
  let o;
  try { o = JSON.parse(r.body); } catch { return null; }
  if (o?.name !== APP) return null;
  const want = key && Buffer.from(healthProof(key, port, nonce));
  const got = Buffer.from(typeof o.proof === 'string' ? o.proof : '');
  return { ...o, verified: Boolean(want && got.length === want.length && crypto.timingSafeEqual(got, want)) };
}
// The client key of a config object (its key file kept beside it, never saved in the config file). Read again while
// there is none: the service of an install made before client keys creates its key when it starts.
const KEYS = new WeakMap();
const keyOf = (cfg) => {
  const k = cfg && KEYS.get(cfg);
  if (!k) return null;
  if (!k.key && k.file) { try { k.key = readClientKey(k.file); } catch { k.key = null; } }
  return k.key || null;
};
const withKey = (cfg, file, key = undefined) => {
  if (cfg) KEYS.set(cfg, { file, key: key !== undefined ? key : (() => { try { return readClientKey(file); } catch { return null; } })() });
  return cfg;
};
// Whether `h` is this config's proxy: it proved this config's client key. `legacy`: a proxy of a version before client
// keys (no `auth` in its answer) also counts when it names this config's control file; used only to find and stop
// such a proxy during an upgrade, never for readiness or routing.
const isMine = (ctx, cfg, h, { legacy = false } = {}) => Boolean(h && (h.verified || (legacy && h.auth === undefined && h.controlFile === controlFileOf(ctx, cfg))));
const otherName = (h) => h.config || h.controlFile || `pid ${h.pid}`;
export function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(1500, () => done(true)); // something accepted the connection and stays silent
    s.on('connect', () => done(true));
    s.on('error', (e) => done(e.code !== 'ECONNREFUSED'));
  });
}
// Claude Code's own connectivity check, sent through the proxy to the upstream API: proves the route end to end
const hello = (port) => request(port, { path: '/api/hello', timeout: 10_000 });

const controlFileOf = (ctx, cfg) => pathOf(ctx).join(cfg.dataDir, 'control.json');
async function waitFor(ctx, ms, cond) {
  const end = Date.now() + ms;
  for (;;) { const v = await cond(); if (v || Date.now() >= end) return v; await ctx.sleep(250); }
}
// this install's proxy answering, or null after `ms`
const waitHealthy = (ctx, cfg, ms = ctx.healthWaitMs) => waitFor(ctx, ms, async () => { const h = await health(cfg.port, keyOf(cfg)); return isMine(ctx, cfg, h) ? h : null; });
// This config's proxy, never another's: `answering` (its health on the port names this config's control file), `pid`
// (the process its control file records, while that process lives: a draining proxy has already closed its listener,
// so an unreachable endpoint is no proof it exited), and `other` (another proxy-compacter answering on the port).
function recordedPid(ctx, cfg) {
  try {
    const c = JSON.parse(fs.readFileSync(controlFileOf(ctx, cfg), 'utf8'));
    return Number.isInteger(c?.pid) && c.pid !== process.pid && ctx.alive(c.pid) ? c.pid : null;
  } catch { return null; }
}
async function myProxy(ctx, cfg) {
  const h = await health(cfg.port, keyOf(cfg));
  const answering = isMine(ctx, cfg, h, { legacy: true }) ? h : null;
  const pid = answering?.pid ?? recordedPid(ctx, cfg);
  return { answering, pid, running: Boolean(answering || pid), other: h && !answering ? h : null };
}
// gone: not answering AND its recorded process exited
async function waitDown(ctx, cfg, ms = ctx.stopWaitMs, known = null) {
  // the process seen before the stop (`known`) or first now is followed to its end, even after its control file is gone
  const first = known ?? (await myProxy(ctx, cfg)).pid;
  return waitFor(ctx, ms, async () => !(await myProxy(ctx, cfg)).running && !(first && ctx.alive(first)));
}
// The port free for this config's proxy, or an error naming what holds it.
async function assertPortFree(ctx, cfg) {
  const h = await health(cfg.port, keyOf(cfg));
  if (h && !isMine(ctx, cfg, h, { legacy: true })) throw new Error(`port ${cfg.port} is held by another proxy-compacter (${otherName(h)}), not this config's: stop that one, or choose another port (\`proxy-compacter install --port N\`)`);
  if (!h && await portInUse(cfg.port)) throw new Error(`port ${cfg.port} on 127.0.0.1 is in use by another program: choose another port (\`proxy-compacter install --port N\`)`);
}

// A graceful stop through the control endpoint (the token is in the control file, readable by this user only), sent
// only to the process that wrote the file and answers on this config's port as this install. Returns its pid, or null.
async function controlStop(ctx, cfg) {
  let c;
  try { c = JSON.parse(fs.readFileSync(controlFileOf(ctx, cfg), 'utf8')); } catch { return null; }
  if (!c?.token || c.port !== cfg.port || !Number.isInteger(c.pid)) return null;
  const h = await health(cfg.port, keyOf(cfg));
  if (!h || h.pid !== c.pid || !isMine(ctx, cfg, h, { legacy: true })) return null;
  const r = await request(cfg.port, { method: 'POST', path: '/_proxy-compacter/stop', headers: { 'x-proxy-compacter-token': c.token } });
  return r?.status === 202 ? c.pid : null;
}

// --- paths, config, service ----------------------------------------------------------------------------------------
function locate(ctx, flags) {
  const p = pathOf(ctx);
  const dirs = appDirs({ platform: ctx.platform, env: ctx.env, home: ctx.home, p });
  const configFile = flags.config ? p.resolve(flags.config) : p.join(dirs.config, CONFIG_NAME);
  return { dirs, configFile, defaultConfig: configFile === p.join(dirs.config, CONFIG_NAME), ...keyFilesOf(configFile, p) };
}
function specOf(ctx, cfg, configFile) {
  const p = pathOf(ctx);
  const logFile = p.join(cfg.dataDir, 'proxy.log');
  // systemd keeps the log in the journal; launchd and Task Scheduler have none the proxy can rotate
  const log = serviceKind(ctx.platform) === 'systemd' ? [] : ['--log-file', logFile];
  return { name: cfg.service?.name || DEFAULT_NAME, args: [ctx.execPath, cfg.cliPath || ctx.cliPath, 'run', '--config', configFile, ...log], configFile, dataDir: cfg.dataDir, logFile };
}
function requireConfig(ctx, flags, { manage = false } = {}) {
  const loc = locate(ctx, flags);
  const cfg = withKey(loadConfig(loc.configFile, ctx.warn), loc.clientKeyFile);
  if (!cfg) throw new Error(`not installed: no config at ${loc.configFile} (run \`proxy-compacter install\`)`);
  if (!cfg.dataDir || !cfg.port) throw new Error(`${loc.configFile}: dataDir and port are required`);
  const layer = serviceLayer(ctx, specOf(ctx, cfg, loc.configFile));
  // start/stop/restart act on the service only when this config registered it: a service that now has its name (a
  // hand-written unit, another config's install) is never started or stopped from here
  if (manage) {
    const name = cfg.service?.name || DEFAULT_NAME;
    if (!layer.registered()) throw new Error(`service ${name} is not registered (run \`proxy-compacter install\`)`);
    if (!layer.owned()) throw new Error(`service ${name} was not installed from ${loc.configFile}; not started or stopped from it`);
  }
  return { ...loc, cfg, layer };
}
// The proxy of this config answering without its service (`proxy-compacter run --config FILE`): asked to drain through
// its control endpoint and waited for. Returns true when none runs (any more); false when one still does.
async function stopUnmanaged(ctx, cfg) {
  const m = await myProxy(ctx, cfg);
  if (!m.running) return true;
  // one still answering is asked to drain; one that is draining already is only waited for
  if (m.answering) await controlStop(ctx, cfg);
  return Boolean(await waitDown(ctx, cfg, ctx.stopWaitMs, m.pid));
}
async function stopProxy(ctx, layer, cfg, { force = false } = {}) {
  if (ctx.platform !== 'win32') {
    // systemd and launchd send SIGTERM and wait for the exit (the drain) themselves
    const before = (await myProxy(ctx, cfg)).pid;
    layer.stop();
    if (await waitDown(ctx, cfg, ctx.stopWaitMs, before)) return;
    throw new Error(`the proxy (pid ${(await myProxy(ctx, cfg)).pid}) is still running ${Math.round(ctx.stopWaitMs / 1000)} s after the stop`);
  }
  // Windows: the task's End is a hard kill of the launcher only. The proxy is asked to drain, and the task is ended
  // once that process has exited.
  const pid = await controlStop(ctx, cfg);
  if (pid && await waitFor(ctx, ctx.stopWaitMs, () => !ctx.alive(pid))) { layer.stop(); return; }
  // the process to end: the one that proved this config's key, or the one its control file (user-only) records; never a
  // pid an unproven answer claims
  const m = await myProxy(ctx, cfg);
  const mine = (m.answering?.verified && Number.isInteger(m.answering.pid) ? m.answering.pid : null) ?? recordedPid(ctx, cfg);
  if (!mine) { layer.stop(); if (await waitDown(ctx, cfg, 5000)) return; }
  if (!force) throw new Error(`the proxy${mine ? ` (pid ${mine})` : ''} ${pid ? `is still draining after ${Math.round(ctx.stopWaitMs / 1000)} s` : 'could not be asked to stop (no valid control file)'}; \`--force\` ends it, cutting its open requests`);
  ctx.warn(`ending the proxy (pid ${mine}) without a drain`);
  layer.stop();
  if (mine) ctx.exec('taskkill', ['/PID', String(mine), '/T', '/F']);
  if (!(await waitDown(ctx, cfg, 5000))) throw new Error(`the proxy (pid ${mine}) is still running`);
}
// The config's client key, made now when an install from before client keys has none, and attached to `cfg`: the
// service then starts with this key and the readiness check asks for its proof (never a null key cached before start).
function provisionKey(ctx, cfg, clientKeyFile) {
  const { key, created } = ensureClientKey(clientKeyFile, (f) => restrictToUser(ctx, f));
  withKey(cfg, clientKeyFile, key);
  if (created) ctx.out(`client key saved to ${clientKeyFile} (readable by you only)`);
}
async function startProxy(ctx, layer, cfg) {
  layer.start();
  const h = await waitHealthy(ctx, cfg);
  if (!h) {
    const last = layer.logs(15);
    throw new Error(`the service did not answer on 127.0.0.1:${cfg.port} within ${Math.round(ctx.healthWaitMs / 1000)} s${last.length ? `; its last log lines:\n  ${last.join('\n  ')}` : ''}`);
  }
  return h;
}

const CLI_OF = { 'claude-cli': { bin: 'claude', key: 'claudeBin', label: 'Claude Code', login: ['auth', 'status'], loginHint: 'claude auth login' },
  'codex-cli': { bin: 'codex', key: 'codexBin', label: 'Codex CLI', login: ['login', 'status'], loginHint: 'codex login' } };
// true / false (signed in or not) / null (could not tell); its output is never shown (it can name the account)
function loggedIn(ctx, backend, bin) {
  try {
    const { command, args } = resolveCommand(bin, CLI_OF[backend].login, { env: ctx.env, platform: ctx.platform });
    const r = ctx.exec(command, args, { timeout: 20_000, stdio: ['ignore', 'ignore', 'ignore'] });
    return r.status === 0 ? true : r.status == null ? null : false;
  } catch { return null; }
}
const urlOf = (port) => `http://127.0.0.1:${port}`;
const settingsFile = (ctx) => { const p = pathOf(ctx); return p.join(ctx.env.CLAUDE_CONFIG_DIR || p.join(ctx.home, '.claude'), 'settings.json'); };
function settingsRoute(ctx) {
  try { return JSON.parse(fs.readFileSync(settingsFile(ctx), 'utf8'))?.env?.ANTHROPIC_BASE_URL ?? null; } catch { return null; }
}

// A package started by npx (pnpm dlx, bunx) runs from a cache that a cache cleanup deletes: a service registered from
// there would stop starting. `install` copies such a package into the data directory and registers the copy.
// npm: <cache>/_npx/; pnpm: <cache>/dlx/ (pnpm/ on Linux and macOS, pnpm-cache/ on Windows); bun: its install cache, or a
// bunx-* directory right in a temp directory (Windows; bun reads TMPDIR, TMP, then TEMP, node's os.tmpdir() TEMP first).
export const inPackageCache = (dir, tmps = [os.tmpdir(), process.env.TMPDIR, process.env.TMP, process.env.TEMP]) => typeof dir === 'string'
  && (/[\\/]_npx[\\/]|[\\/]pnpm(?:-cache)?[\\/]dlx[\\/]|[\\/]\.bun[\\/]install[\\/]cache[\\/]/.test(dir)
    || [tmps].flat().filter(Boolean).flatMap((t) => [t, realOr(t)]).some((t) => {
      const base = t.replace(/[\\/]+$/, '');
      return ['/', '\\'].some((sep) => dir.toLowerCase().startsWith(`${base}${sep}bunx-`.toLowerCase()));
    }));
// the files a copy needs (the package has no dependencies): the first three must be there, and the copy must hold the
// CLI, the proxy it starts and every module they import (relative imports, followed through the copy)
const PACKAGE_FILES = ['package.json', 'bin', 'src', 'README.md', 'LICENSE'];
const COPY_ENTRIES = [['bin', 'proxy-compacter.mjs'], ['src', 'proxy.mjs'], ['src', 'compactor.mjs']];
// The first module of the copy at `root` that is missing, or null: from each entry, every relative static or dynamic
// import with a literal path, recursively.
function missingModule(p, root) {
  const todo = COPY_ENTRIES.map((f) => p.join(root, ...f)), seen = new Set();
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!plain(f, false)) return f;
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm)) {
      const dep = p.join(p.dirname(f), m[1]);
      // a module outside the package is not part of the copy
      if (p.relative(root, dep).startsWith('..')) return dep;
      todo.push(dep);
    }
  }
  return null;
}
// Copies live in `<dataDir>/package-copy/<version>-<random>`: a new directory each install (an existing copy, which the
// running service may still use, is never written over), marked by a file so that only copies the installer made are
// ever deleted. They are deleted once a newer one answers, or by `uninstall --purge`.
const COPIES = 'package-copy', COPY_MARK = '.proxy-compacter-copy';
function copyName(root) {
  let v = null;
  try { v = JSON.parse(fs.readFileSync(`${root}/package.json`, 'utf8')).version; } catch {}
  const safe = typeof v === 'string' ? v.replace(/[^0-9A-Za-z.+-]/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 64) : '';
  return `${safe || 'current'}-${crypto.randomBytes(4).toString('hex')}`;
}
// the copies directory, or null when it is a link (or not a directory): nothing is written or deleted through a link
function copiesDir(p, dataDir) {
  const dir = p.join(dataDir, COPIES);
  try { return fs.lstatSync(dir).isDirectory() ? dir : null; } catch { return dir; }
}
// The package at `from` copied to the new directory `to` (written beside it first, then renamed in).
function copyPackage(p, from, to) {
  for (const f of PACKAGE_FILES.slice(0, 3)) if (!fs.existsSync(p.join(from, f))) throw new Error(`${p.join(from, f)} is missing: cannot copy the package out of the package cache`);
  if (copiesDir(p, p.dirname(p.dirname(to))) == null) throw new Error(`${p.dirname(to)} is not a plain directory; nothing is copied into it`);
  fs.mkdirSync(p.dirname(to), { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(p.join(p.dirname(to), '.staging-'));
  try {
    fs.writeFileSync(p.join(tmp, COPY_MARK), '');
    // a link would keep the copy depending on the cache (or pull in files from outside the package): refused
    const noLink = (src) => { if (fs.lstatSync(src).isSymbolicLink()) throw new Error(`${src} is a link: cannot copy the package out of the package cache`); return true; };
    PACKAGE_FILES.forEach((f, i) => { if (i < 3 || fs.existsSync(p.join(from, f))) fs.cpSync(p.join(from, f), p.join(tmp, f), { recursive: true, filter: noLink }); });
    const missing = missingModule(p, tmp);
    if (missing) throw new Error(`${p.join(from, p.relative(tmp, missing))} is missing: cannot copy the package out of the package cache`);
    fs.renameSync(tmp, to);
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
}
// The marked copies of `dataDir` deleted, except `keep` (the copy the service starts, compared by real path); the
// directory too when that leaves it empty. Only plain directories with a plain marker file count, and the marker goes
// last, so a copy that cannot be deleted now (a file in use on Windows) is still ours at the next install. Returns the
// copies left behind.
const plain = (f, dir) => { try { const s = fs.lstatSync(f); return dir ? s.isDirectory() : s.isFile(); } catch { return false; } };
// 'yes' / 'no' / 'unknown' (it exists but cannot be inspected): whether `d` is one of the installer's copies
const isCopy = (p, d) => {
  try { if (!fs.lstatSync(d).isDirectory()) return 'no'; return fs.lstatSync(p.join(d, COPY_MARK)).isFile() ? 'yes' : 'no'; } catch (e) { return e.code === 'ENOENT' ? 'no' : 'unknown'; }
};
const realOr = (f) => { try { return fs.realpathSync.native(f); } catch { return f; } };
function removeCopies(p, dataDir, keep = null) {
  const dir = copiesDir(p, dataDir);
  const left = [];
  let names = [];
  try { names = dir ? fs.readdirSync(dir) : []; } catch (e) { if (e.code !== 'ENOENT') left.push(dir); return left; }
  const kept = keep && realOr(keep);
  for (const n of names) {
    const d = p.join(dir, n);
    const c = isCopy(p, d);
    if (c === 'unknown') { left.push(d); continue; }
    if (c === 'no' || (keep && (d === keep || realOr(d) === kept))) continue;
    try {
      for (const e of fs.readdirSync(d)) if (e !== COPY_MARK) fs.rmSync(p.join(d, e), { recursive: true, force: true });
      fs.rmSync(d, { recursive: true, force: true });
    } catch { left.push(d); }
  }
  try { fs.rmdirSync(dir); } catch {}
  return left;
}

// --- commands ------------------------------------------------------------------------------------------------------
async function install(ctx, flags) {
  const kind = serviceKind(ctx.platform);
  if (!kind) throw new Error(`no service support on ${ctx.platform}; run the proxy in the foreground with \`proxy-compacter run\``);
  const { dirs, configFile, defaultConfig, keyFile, legacyKeyFile, clientKeyFile } = locate(ctx, flags);
  const old = withKey(loadConfig(configFile, ctx.warn), clientKeyFile);
  const name = flags.name ?? old?.service?.name ?? DEFAULT_NAME;
  if (!validName(name)) throw new Error(`invalid service name "${String(name).slice(0, 70)}" (letters, digits, . _ -)`);
  const backend = validBackend(flags.backend ?? old?.backend ?? DEFAULT_BACKEND);
  const model = flags.model ?? (old?.backend === backend ? old?.model ?? null : null);
  const port = validPort(flags.port ?? old?.port ?? DEFAULT_PORT);
  const p = pathOf(ctx);
  // An install under another name, or from a config other than the default one, keeps its rules, control file and
  // launcher apart from the default install's (two configs never share a data directory).
  const instance = [name === DEFAULT_NAME ? '' : name, defaultConfig ? '' : `cfg-${crypto.createHash('sha256').update(configFile).digest('hex').slice(0, 10)}`].filter(Boolean).join('-');
  const dataDir = old?.dataDir || (instance ? p.join(dirs.data, instance) : dirs.data);
  // nodePath: the node the service starts with (doctor checks it is still there, e.g. after an nvm upgrade)
  const cfg = { ...old, version: 1, port, backend, model, dataDir, nodePath: ctx.execPath, service: { name, kind } };
  // cliPath: the CLI the service starts; from a package cache, the copy made below
  const copyTo = inPackageCache(ctx.pkgRoot) ? p.join(dataDir, COPIES, copyName(ctx.pkgRoot)) : null;
  cfg.cliPath = copyTo ? p.join(copyTo, 'bin', 'proxy-compacter.mjs') : ctx.cliPath;
  // macOS and Windows: file re-reads and pins off (no descriptor path check there; see rereadSettings in trigger.mjs)
  if (ctx.platform !== 'linux') {
    const { COMPACT_PIN, COMPACT_SKILL_DOCS, ...rest } = old?.env && typeof old.env === 'object' ? old.env : {};
    cfg.env = { ...rest, COMPACT_READS: '0' };
  }
  // a service of this name that was not installed from this config (a hand-written unit) is never touched
  const layer = serviceLayer(ctx, specOf(ctx, cfg, configFile));
  if (layer.registered() && !layer.owned()) throw new Error(`a service named ${name} exists that was not installed from ${configFile}; it is left as it is: choose another --name`);
  // the directories first, user-only, so the key and the control token are private from their first byte (a directory
  // that existed before and is not named for this tool keeps its permissions)
  for (const d of [p.dirname(configFile), dataDir]) {
    const existed = fs.existsSync(d);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (!existed || p.basename(d) === APP) restrictToUser(ctx, d, { dir: true });
  }

  // the summariser: the CLI found now (a service starts with a shorter PATH) and signed in; or the GLM key
  const cli = CLI_OF[backend];
  if (cli) {
    const bin = findOnPath(cli.bin, { env: ctx.env, platform: ctx.platform });
    if (!bin) throw new Error(`${cli.bin} not found on PATH: install ${cli.label} and sign in, or choose another --backend (${BACKENDS.join(', ')})`);
    cfg[cli.key] = bin;
    if (loggedIn(ctx, backend, bin) === false) ctx.warn(`${cli.label} is not signed in: run \`${cli.loginHint}\`; compactions fail until then`);
  } else if (!readKey(keyFile) && legacyKeyFile && readKey(legacyKeyFile)) {
    // this config used the shared key file before: it gets its own copy (the shared one stays for the others)
    writePrivate(keyFile, `${readKey(legacyKeyFile)}\n`);
    try { restrictToUser(ctx, keyFile); } catch (e) { fs.rmSync(keyFile, { force: true }); throw e; }
    ctx.out(`GLM key copied to ${keyFile} (this config's own key file)`);
  } else if (!readKey(keyFile)) {
    // asked even when this shell has GLM_API_KEY: the service does not start from this shell and never sees it
    const key = await ctx.ask('GLM API key (Z.ai): ', { hidden: true });
    if (!key) throw new Error('the glm backend needs a GLM API key');
    if (/\s/.test(key)) throw new Error('the GLM API key contains whitespace');
    writePrivate(keyFile, `${key}\n`);
    try { restrictToUser(ctx, keyFile); } catch (e) { fs.rmSync(keyFile, { force: true }); throw e; }
    ctx.out(`GLM key saved to ${keyFile} (readable by you only)`);
  }

  // the client key every request through the proxy must carry (created once, kept across installs)
  const { key: clientKey, created: keyCreated } = ensureClientKey(clientKeyFile, (f) => restrictToUser(ctx, f));
  withKey(cfg, clientKeyFile, clientKey);
  if (keyCreated) ctx.out(`client key saved to ${clientKeyFile} (readable by you only)`);

  // the port: free, or already this install's proxy (a re-install restarts it with the new settings)
  const previous = old?.dataDir && old?.port ? old : null;
  const mine = previous && isMine(ctx, previous, await health(port, keyOf(previous)), { legacy: true });
  if (!mine) {
    const h = await health(port);
    if (h) throw new Error(`port ${port} on 127.0.0.1 is held by another proxy-compacter (${otherName(h)}): choose another with --port`);
    if (await portInUse(port)) throw new Error(`port ${port} on 127.0.0.1 is in use by another program: choose another with --port`);
  }

  // the copy before the old service stops: a copy that fails leaves the running service as it was
  if (copyTo) {
    copyPackage(p, ctx.pkgRoot, copyTo);
    ctx.out(`copied the package out of the package cache to ${copyTo}; the service starts it from there`);
  }
  if (previous?.service?.name) {
    const before = serviceLayer(ctx, specOf(ctx, previous, configFile));
    if (before.registered() && before.owned()) {
      if ((await myProxy(ctx, previous)).running) { ctx.out(`stopping the running ${previous.service.name} first`); await stopProxy(ctx, before, previous, { force: flags.force }); }
      if (previous.service.name !== name) before.remove();
    }
  }
  fs.mkdirSync(p.join(cfg.dataDir, 'store'), { recursive: true, mode: 0o700 });
  saveConfig(configFile, cfg);
  const mode = layer.register();
  if (mode && mode !== cfg.service.kind) { cfg.service.kind = mode; saveConfig(configFile, cfg); }
  ctx.out(`config ${configFile}; data ${cfg.dataDir}; service ${name} (${cfg.service.kind}${layer.file ? `, ${layer.file}` : ''})`);
  const h = await startProxy(ctx, layer, cfg);
  ctx.out(`running on ${urlOf(port)} (pid ${h.pid}), summariser ${backend}${model ? `:${model}` : ''}`);
  // the other copies are no longer started by anything (only this config's service used them); the one the service
  // starts stays, also when this install ran from that copy itself
  removeCopies(p, cfg.dataDir, p.dirname(p.dirname(cfg.cliPath)));
  const hi = await hello(port);
  if (hi?.status === 200) ctx.out('routing check: /api/hello through the proxy answered 200');
  else ctx.warn(`routing check: /api/hello through the proxy ${hi ? `answered HTTP ${hi.status}` : 'got no answer'}: the proxy runs, but the API may be unreachable from this machine`);
  ctx.out(`\nRoute Claude Code through it:\n  ${envLines(defaultShell(ctx), urlOf(port), clientKeyFile).join('\n  ')}\nor one session: proxy-compacter wrap -- <claude arguments>`);
  return 0;
}

async function uninstall(ctx, flags) {
  const p = pathOf(ctx);
  const { dirs, configFile, keyFile, clientKeyFile } = locate(ctx, flags);
  const cfg = loadConfig(configFile, ctx.warn);
  const name = flags.name ?? cfg?.service?.name ?? DEFAULT_NAME;
  const c = withKey({ port: DEFAULT_PORT, dataDir: dirs.data, ...cfg, service: { ...cfg?.service, name } }, clientKeyFile);
  const layer = serviceLayer(ctx, specOf(ctx, c, configFile));
  if (layer.registered()) {
    // a service this installer did not register from this config (a hand-written unit of the same name) is not touched
    if (!layer.owned()) throw new Error(`service ${name} was not installed from ${configFile}; not stopped, not removed`);
    // a stop that fails leaves everything in place: nothing is removed or purged under a running proxy
    if ((await myProxy(ctx, c)).running) await stopProxy(ctx, layer, c, { force: flags.force });
    layer.remove();
    ctx.out(`service ${name} stopped and removed`);
  } else ctx.out(`no service ${name} registered`);
  if (settingsRoute(ctx) === urlOf(c.port)) ctx.warn(`${settingsFile(ctx)} still sets ANTHROPIC_BASE_URL=${urlOf(c.port)}: Claude Code cannot reach the API until you remove it`);
  if (!flags.purge) { ctx.out(`kept the config (${configFile}) and data (${c.dataDir}); --purge deletes them`); return 0; }
  if (!cfg) { ctx.out(`nothing installed from ${configFile}; nothing purged`); return 0; }
  // a proxy of this config running outside the service still writes its store and archive: stopped first, or no purge
  if (!(await stopUnmanaged(ctx, c))) throw new Error(`a proxy of this config still runs on 127.0.0.1:${c.port} (started with \`proxy-compacter run\`?) and could not be stopped; stop it, then purge`);
  // Only what the installer and the proxy write, by name; the directories go only when that leaves them empty. A
  // config or data directory the user pointed elsewhere (a checkout, the home directory) keeps everything else.
  // the package copies first: one that cannot be deleted (a file in use on Windows) stops the purge with the config
  // kept, so running it again finds them
  const left = removeCopies(p, c.dataDir);
  if (left.length) throw new Error(`could not delete ${left.join(', ')} (a file in use?); nothing else was purged: close what uses it, then purge again`);
  for (const f of PURGED) fs.rmSync(p.join(c.dataDir, f), { recursive: true, force: true });
  for (const f of [configFile, keyFile, clientKeyFile]) fs.rmSync(f, { force: true });
  // (a named install's data sits in a subdirectory of the tool's own data directory, which goes too when empty)
  const parent = p.basename(p.dirname(c.dataDir)) === APP ? [p.dirname(c.dataDir)] : [];
  for (const d of [c.dataDir, ...parent, p.dirname(configFile)]) { try { fs.rmdirSync(d); } catch {} }
  ctx.out('config and data deleted');
  return 0;
}

async function status(ctx, flags) {
  const { configFile, cfg, layer } = requireConfig(ctx, flags);
  const m = await myProxy(ctx, cfg);
  ctx.out(`service   ${cfg.service?.name || DEFAULT_NAME}: ${layer.state()}`);
  ctx.out(`proxy     ${m.answering ? `answering on ${urlOf(cfg.port)} (pid ${m.pid})`
    : m.pid ? `stopping (pid ${m.pid}, no longer listening on ${urlOf(cfg.port)})`
      : `not answering on ${urlOf(cfg.port)}${m.other ? `; the port is held by another proxy-compacter (${otherName(m.other)})` : ''}`}`);
  ctx.out(`summariser ${cfg.backend}${cfg.model ? `:${cfg.model}` : ''}`);
  ctx.out(`config    ${configFile}`);
  const lines = layer.logs(2000).filter((l) => /\[compact\]|GLM (?:call|total)|ALARM/.test(l)).slice(-8);
  ctx.out(lines.length ? `last compaction lines:\n  ${lines.join('\n  ')}` : 'no compaction lines in the log yet');
  return m.answering ? 0 : 3;
}

async function doctor(ctx, flags) {
  const results = [];
  const say = (level, msg) => { results.push(level); ctx.out(`[${level}] ${msg}`); };
  const { configFile, keyFile, legacyKeyFile, clientKeyFile } = locate(ctx, flags);
  let cfg = null;
  try { cfg = loadConfig(configFile, (m) => say('warn', m)); } catch (e) { say('FAIL', e.message); }
  if (cfg) {
    let key = null;
    try { key = readClientKey(clientKeyFile); say(key ? 'ok' : 'warn', key ? `client key in ${clientKeyFile}` : `no client key in ${clientKeyFile}: the service makes one when it starts (\`proxy-compacter restart\`)`); } catch (e) { say('FAIL', e.message); }
    withKey(cfg, clientKeyFile, key);
  }
  const major = Number(process.versions.node.split('.')[0]);
  say(major >= 22 ? 'ok' : 'FAIL', `node ${process.versions.node}${major >= 22 ? '' : ' (22 or newer is needed)'}`);
  if (cfg?.nodePath) {
    const there = fs.existsSync(cfg.nodePath);
    say(there ? 'ok' : 'FAIL', there ? `service node ${cfg.nodePath}` : `the service's node ${cfg.nodePath} no longer exists (a node upgrade?): run \`proxy-compacter install\` again with the node you use now`);
  }
  if (cfg?.cliPath && !fs.existsSync(cfg.cliPath)) say('FAIL', `the service's proxy-compacter ${cfg.cliPath} no longer exists (removed with a package cache or an uninstall?): install it again (\`npm install -g @ai-nd-co/proxy-compacter\`, then \`proxy-compacter install\`)`);
  const kind = serviceKind(ctx.platform);
  if (!kind) say('warn', `no service support on ${ctx.platform}: \`proxy-compacter run\` works in the foreground`);
  else if (kind === 'systemd') {
    const r = ctx.exec('systemctl', ['--user', 'is-system-running']);
    const s = String(r.stdout || '').trim();
    say(['running', 'degraded', 'starting'].includes(s) ? 'ok' : 'FAIL', `systemd --user: ${s || 'not reachable (no user session; on a server run `loginctl enable-linger`)'}`);
  } else say('ok', `service manager: ${kind}`);
  say(cfg ? 'ok' : 'warn', cfg ? `config ${configFile}` : `not installed (no ${configFile})`);
  const backend = (() => { try { return validBackend(flags.backend ?? cfg?.backend ?? DEFAULT_BACKEND); } catch (e) { say('FAIL', e.message); return null; } })();
  const cli = CLI_OF[backend];
  if (cli) {
    const bin = cfg?.[cli.key] && fs.existsSync(cfg[cli.key]) ? cfg[cli.key] : findOnPath(cli.bin, { env: ctx.env, platform: ctx.platform });
    if (!bin) say('FAIL', `${cli.bin} not found on PATH (summariser ${backend})`);
    else {
      say('ok', `${cli.label}: ${bin}`);
      const li = loggedIn(ctx, backend, bin);
      say(li ? 'ok' : li === false ? 'FAIL' : 'warn', `${cli.label} ${li ? 'is signed in' : li === false ? `is not signed in: run \`${cli.loginHint}\`` : 'sign-in state unknown'}`);
    }
  } else if (backend === 'glm') {
    if (readKey(keyFile)) say('ok', `GLM key in ${keyFile}`);
    else if (legacyKeyFile && readKey(legacyKeyFile)) say('warn', `GLM key from the shared ${legacyKeyFile}: run \`proxy-compacter install\` to give this config its own`);
    else say(cfg ? 'FAIL' : 'warn', `no GLM key in ${keyFile}${ctx.env.GLM_API_KEY ? ' (GLM_API_KEY in this shell does not reach the service)' : ''}: run \`proxy-compacter install --backend glm\``);
  }
  const port = (() => { try { return validPort(flags.port ?? cfg?.port ?? DEFAULT_PORT); } catch (e) { say('FAIL', e.message); return null; } })();
  if (port) {
    const h = await health(port, keyOf(cfg));
    const mine = cfg && isMine(ctx, cfg, h);
    if (mine) say('ok', `port ${port}: this install's proxy answers (pid ${h.pid})`);
    else if (await portInUse(port)) say(cfg ? 'FAIL' : 'warn', `port ${port}: in use by ${h ? 'another proxy-compacter' : 'another program'}`);
    else say(cfg ? 'warn' : 'ok', `port ${port}: free${cfg ? ', the proxy is not running (`proxy-compacter start`)' : ''}`);
    if (mine) {
      const hi = await hello(port);
      say(hi?.status === 200 ? 'ok' : 'warn', `routing: /api/hello through the proxy ${hi ? `answered HTTP ${hi.status}` : 'got no answer'}`);
    }
    const url = urlOf(port);
    const routed = ctx.env.ANTHROPIC_BASE_URL === url;
    const keyed = !keyOf(cfg) || headerLines(ctx.env.ANTHROPIC_CUSTOM_HEADERS).some((l) => l.name === CLIENT_KEY_HEADER && l.value === keyOf(cfg));
    say(routed && keyed ? 'ok' : 'warn', routed && keyed ? 'this shell routes Claude Code through the proxy'
      : routed ? `this shell sets ANTHROPIC_BASE_URL but not the client key in ANTHROPIC_CUSTOM_HEADERS: the proxy refuses its requests (\`proxy-compacter env\`)`
        : `this shell does not route Claude Code through the proxy (\`proxy-compacter env\` or \`proxy-compacter wrap -- …\`)`);
    const s = settingsRoute(ctx);
    if (s) say(s === url ? 'ok' : 'warn', `${settingsFile(ctx)} sets ANTHROPIC_BASE_URL=${s}${s === url ? '' : ' (not this proxy)'}`);
  }
  return results.includes('FAIL') ? 1 : 0;
}

export function defaultShell(ctx) {
  if (ctx.platform === 'win32') return 'powershell';
  const s = pathOf(ctx).basename(String(ctx.env.SHELL || ''));
  return SHELLS.includes(s) ? s : 'bash';
}
export function envLine(shell, url) {
  switch (shell) {
    case 'bash': case 'zsh': return `export ANTHROPIC_BASE_URL=${url}`;
    case 'fish': return `set -gx ANTHROPIC_BASE_URL ${url}`;
    case 'powershell': return `$env:ANTHROPIC_BASE_URL = "${url}"`;
    case 'cmd': return `set ANTHROPIC_BASE_URL=${url}`;
    default: throw new Error(`unknown shell "${String(shell).slice(0, 20)}" (one of ${SHELLS.join(', ')})`);
  }
}
// The client key header for Claude Code (ANTHROPIC_CUSTOM_HEADERS, "Name: value" lines), read from the key file when the
// line runs, so the key itself is never printed. It replaces any ANTHROPIC_CUSTOM_HEADERS the shell had.
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export function headerLine(shell, keyFile) {
  switch (shell) {
    case 'bash': case 'zsh': return `export ANTHROPIC_CUSTOM_HEADERS="${CLIENT_KEY_HEADER}: $(cat ${sq(keyFile)})"`;
    case 'fish': return `set -gx ANTHROPIC_CUSTOM_HEADERS "${CLIENT_KEY_HEADER}: "(cat ${sq(keyFile).replace(/'\\''/g, "\\'")})`;
    case 'powershell': return `$env:ANTHROPIC_CUSTOM_HEADERS = "${CLIENT_KEY_HEADER}: " + (Get-Content -Raw -LiteralPath '${String(keyFile).replace(/'/g, "''")}').Trim()`;
    case 'cmd': return `for /f "usebackq delims=" %k in ("${keyFile}") do @set "ANTHROPIC_CUSTOM_HEADERS=${CLIENT_KEY_HEADER}: %k"`;
    default: throw new Error(`unknown shell "${String(shell).slice(0, 20)}" (one of ${SHELLS.join(', ')})`);
  }
}
export const envLines = (shell, url, keyFile) => [envLine(shell, url), ...(keyFile ? [headerLine(shell, keyFile)] : [])];
// ANTHROPIC_CUSTOM_HEADERS as { name, value } lines (names lowercased)
export function headerLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => /^\s*([^:\s]+)\s*:\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => ({ name: m[1].toLowerCase(), value: m[2] }));
}
// `headers` (ANTHROPIC_CUSTOM_HEADERS) with the client key line set to `key`, the other lines kept
export function withKeyHeader(headers, key) {
  const keep = String(headers || '').split(/\r?\n/).filter((l) => l.trim() && headerLines(l)[0]?.name !== CLIENT_KEY_HEADER);
  return [...keep, `${CLIENT_KEY_HEADER}: ${key}`].join('\n');
}

async function envCmd(ctx, flags) {
  const { configFile, clientKeyFile } = locate(ctx, flags);
  const cfg = loadConfig(configFile, ctx.warn);
  const url = urlOf(validPort(flags.port ?? cfg?.port ?? DEFAULT_PORT));
  // an installed proxy requires its client key: the lines set it too (read from the key file, never printed)
  const key = cfg ? readClientKey(clientKeyFile) : null;
  if (cfg && !key) throw new Error(`no client key in ${clientKeyFile}: run \`proxy-compacter install\` (or \`restart\`) first`);
  if (!flags.persist) { for (const l of envLines(flags.shell ?? defaultShell(ctx), url, key ? clientKeyFile : null)) ctx.out(l); return 0; }
  // The one change to the user's Claude Code settings, only with a yes at a terminal; the old file is kept as a copy.
  // It fails closed: every session then goes to this port, with the client key, and none reaches the API while the
  // proxy is stopped (whatever else listens on the port then gets the requests: see README).
  const file = settingsFile(ctx);
  if (!cfg) throw new Error(`--persist needs an installed proxy (its client key): run \`proxy-compacter install\` first`);
  if (!ctx.interactive) throw new Error(`--persist asks before changing ${file}, and there is no terminal to ask at; set ANTHROPIC_BASE_URL and ANTHROPIC_CUSTOM_HEADERS yourself`);
  const read = () => {
    let text = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (text == null) return { text, obj: {} };
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON (${e.message}); not changed`); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${file} is not a JSON object; not changed`);
    return { text, obj };
  };
  read(); // an invalid file is reported before the question
  const a = await ctx.ask(`Set ANTHROPIC_BASE_URL=${url} and the proxy's client key header in ${file}? Every Claude Code session will then go through the proxy, and none can reach the API while it is stopped. [y/N] `);
  if (!/^y(?:es)?$/i.test(a)) { ctx.out('not changed'); return 0; }
  // read again after the answer (the file may have changed meanwhile); that version is the one copied and changed
  const { text, obj } = read();
  if (text != null) { const bak = `${file}.bak-${Date.now()}`; fs.writeFileSync(bak, text, { mode: 0o600, flag: 'wx' }); ctx.out(`previous settings copied to ${bak}`); }
  const prevEnv = obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env) ? obj.env : {};
  obj.env = { ...prevEnv, ANTHROPIC_BASE_URL: url, ANTHROPIC_CUSTOM_HEADERS: withKeyHeader(prevEnv.ANTHROPIC_CUSTOM_HEADERS, key) };
  fs.mkdirSync(pathOf(ctx).dirname(file), { recursive: true });
  // whole or not at all, user-only (it now holds the client key): an exclusive temporary file renamed over it
  writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\n');
  ctx.out(`${file}: ANTHROPIC_BASE_URL=${url}, ANTHROPIC_CUSTOM_HEADERS with the client key`);
  return 0;
}

async function wrap(ctx, flags, claudeArgs) {
  const { configFile, clientKeyFile } = locate(ctx, flags);
  const cfg = loadConfig(configFile, ctx.warn);
  const port = validPort(flags.port ?? cfg?.port ?? DEFAULT_PORT);
  // Claude Code's credentials and conversation go to whatever answers on the port: only to a proxy that proves it holds
  // this install's client key (HMAC over a fresh nonce), never to a listener that merely names itself
  const key = cfg ? readClientKey(clientKeyFile) : null;
  if (!key) throw new Error(`no installed proxy-compacter with a client key (${clientKeyFile}): run \`proxy-compacter install\` (a proxy started by hand: set ANTHROPIC_BASE_URL and ANTHROPIC_CUSTOM_HEADERS yourself)`);
  const h = await health(port, key);
  if (!h?.verified) throw new Error(`no proxy-compacter installed from ${configFile} answers on 127.0.0.1:${port}${h ? ' (what answers there cannot prove this install\'s key)' : ''}: start it with \`proxy-compacter start\``);
  const { command, args } = resolveCommand(ctx.env.PROXY_COMPACTER_CLAUDE || 'claude', claudeArgs, { env: ctx.env, platform: ctx.platform });
  return new Promise((resolve) => {
    const child = ctx.spawn(command, args, { stdio: 'inherit', env: { ...ctx.env, ANTHROPIC_BASE_URL: urlOf(port), ANTHROPIC_CUSTOM_HEADERS: withKeyHeader(ctx.env.ANTHROPIC_CUSTOM_HEADERS, key) } });
    // Ctrl+C reaches claude directly (same terminal); this process waits for it to finish
    const ignore = () => {};
    process.on('SIGINT', ignore);
    child.on('error', (e) => { process.off('SIGINT', ignore); ctx.err(`claude: ${e.message}`); resolve(1); });
    child.on('exit', (code, signal) => { process.off('SIGINT', ignore); resolve(code ?? (signal ? 1 : 0)); });
  });
}

// The proxy's output into `file`, synchronously (nothing lost at exit), rotated once to `file.1` past 20 MB.
export function redirectOutput(file, max = LOG_MAX) {
  fs.mkdirSync(pathOf({ platform: process.platform }).dirname(file), { recursive: true, mode: 0o700 });
  let fd;
  const open = () => fs.openSync(file, 'a', 0o600);
  try { if (fs.statSync(file).size > max) fs.renameSync(file, `${file}.1`); } catch {}
  fd = open();
  // the current descriptor is kept until the new file is open (a rename refused on Windows, a full disk: no rotation)
  const rotate = () => {
    let next;
    try { fs.renameSync(file, `${file}.1`); next = open(); } catch { return; }
    const old = fd; fd = next;
    try { fs.closeSync(old); } catch {}
  };
  let written = 0;
  const write = (chunk, enc, cb) => {
    const done = typeof enc === 'function' ? enc : cb;
    try {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk;
      fs.writeSync(fd, b);
      written += b.length;
      if (written > 1024 * 1024) { written = 0; if (fs.fstatSync(fd).size > max) rotate(); }
    } catch {}
    if (typeof done === 'function') process.nextTick(done);
    return true;
  };
  process.stdout.write = write;
  process.stderr.write = write;
}

async function run(ctx, flags) {
  const { configFile, keyFile, legacyKeyFile, clientKeyFile } = locate(ctx, flags);
  const cfg = loadConfig(configFile, ctx.warn);
  if (flags.config && !cfg) throw new Error(`${configFile}: not found`);
  const fl = {};
  for (const k of ['port', 'backend', 'model']) if (flags[k] != null) fl[k] = flags[k];
  // an installed proxy always requires its client key; an install from before client keys gets one now
  const clientKey = cfg ? ensureClientKey(clientKeyFile, (f) => restrictToUser(ctx, f)).key : null;
  const env = effectiveEnv({ env: ctx.env, config: cfg, flags: fl, glmKey: cfg ? readKey(keyFile) ?? (legacyKeyFile && readKey(legacyKeyFile)) : null, clientKey, platform: ctx.platform, execPath: ctx.execPath, p: pathOf(ctx) });
  if (cfg?.dataDir) fs.mkdirSync(pathOf(ctx).join(cfg.dataDir, 'store'), { recursive: true, mode: 0o700 });
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  if (cfg) process.env.PROXY_COMPACTER_CONFIG = configFile; // named in its health answer (port conflicts name it)
  if (flags['log-file']) redirectOutput(flags['log-file']);
  await import('./proxy.mjs');
  return undefined; // the server keeps the process running
}

export async function main(argv, ctx = defaultCtx()) {
  const [cmd, ...rest] = argv;
  const dd = rest.indexOf('--');
  const own = dd < 0 ? rest : rest.slice(0, dd);
  const tail = dd < 0 ? [] : rest.slice(dd + 1);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { ctx.out(USAGE); return cmd ? 0 : 2; }
  let flags;
  try { ({ values: flags } = parseArgs({ args: own, options: OPTIONS, strict: true, allowPositionals: false })); } catch (e) { ctx.err(`${e.message}\n\n${USAGE}`); return 2; }
  if (flags.help) { ctx.out(USAGE); return 0; }
  const commands = {
    install, uninstall, status, doctor, run, env: envCmd, wrap: (c, f) => wrap(c, f, tail),
    start: async (c, f) => {
      const { cfg, layer, clientKeyFile } = requireConfig(c, f, { manage: true });
      const m = await myProxy(c, cfg);
      if (m.answering?.verified) { c.out(`already running on ${urlOf(cfg.port)} (pid ${m.pid})`); return 0; }
      if (m.answering) throw new Error(`a proxy of an earlier version (pid ${m.pid}) answers for this config on ${urlOf(cfg.port)}: \`proxy-compacter restart\` replaces it`);
      if (m.pid) throw new Error(`this config's proxy (pid ${m.pid}) is still stopping; start it again once it has exited`);
      await assertPortFree(c, cfg);
      provisionKey(c, cfg, clientKeyFile);
      const h = await startProxy(c, layer, cfg); c.out(`running on ${urlOf(cfg.port)} (pid ${h.pid})`); return 0;
    },
    stop: async (c, f) => { const { cfg, layer } = requireConfig(c, f, { manage: true }); await stopProxy(c, layer, cfg, { force: f.force }); c.out('stopped'); return 0; },
    restart: async (c, f) => {
      const { cfg, layer, clientKeyFile } = requireConfig(c, f, { manage: true });
      if ((await myProxy(c, cfg)).running) await stopProxy(c, layer, cfg, { force: f.force });
      await assertPortFree(c, cfg);
      provisionKey(c, cfg, clientKeyFile);
      const h = await startProxy(c, layer, cfg); c.out(`running on ${urlOf(cfg.port)} (pid ${h.pid})`); return 0;
    },
  };
  if (!Object.hasOwn(commands, cmd)) { ctx.err(`unknown command "${String(cmd).slice(0, 40)}"\n\n${USAGE}`); return 2; }
  if (tail.length && cmd !== 'wrap') { ctx.err(`${cmd} takes no arguments after --`); return 2; }
  try { return await commands[cmd](ctx, flags); } catch (e) { ctx.err(`proxy-compacter ${cmd}: ${e.message}`); return 1; }
}
