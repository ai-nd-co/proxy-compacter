// The installer CLI with each OS's service manager mocked: the files it writes (unit, plist, task XML, launcher), the
// commands it runs, config precedence, the GLM key, the routing helpers. A fake proxy answers the health endpoint when
// the mocked service manager "starts" the service.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, envLine, defaultShell, inPackageCache } from '../src/cli.mjs';
import { appDirs, effectiveEnv, BUILTIN_COMPACTOR, mergeSettings, healthProof, keyFilesOf, readClientKey } from '../src/config.mjs';
import { renderUnit, renderPlist, renderTaskXml, renderLauncher, systemdQuote, winQuote, utf16, launchdLabel, MARKER } from '../src/service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const NODE = '/opt/node/bin/node', CLI = '/opt/pc/bin/proxy-compacter.mjs';
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-inst-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const freePort = () => new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const mode = (f) => fs.statSync(f).mode & 0o777;
// Windows has no POSIX modes (the installer sets a user-only ACL there, checked through the mocked icacls)
const assertMode = (f, m) => { if (process.platform !== 'win32') assert.equal(mode(f), m); };
// A Linux or macOS install mocked on a Windows host: the summariser CLI is found by its exec bit, which Windows files
// do not have, and a script is started through its #! line. The ubuntu and macos jobs run these flows on their own OS.
const posixFlow = process.platform === 'win32' && 'a Linux/macOS install mocked on the Windows filesystem (exec bits, #! scripts); run on the ubuntu and macos jobs';
const utf16Text = (f) => fs.readFileSync(f).subarray(2).toString('utf16le');

// --- config ----------------------------------------------------------------------------------------------------------
test('appDirs: XDG on Linux, Application Support on macOS, APPDATA/LOCALAPPDATA on Windows', () => {
  assert.deepEqual(appDirs({ platform: 'linux', env: {}, home: '/home/u' }), { config: '/home/u/.config/proxy-compacter', data: '/home/u/.local/share/proxy-compacter' });
  assert.deepEqual(appDirs({ platform: 'linux', env: { XDG_CONFIG_HOME: '/x/c', XDG_DATA_HOME: '/x/d' }, home: '/home/u' }), { config: '/x/c/proxy-compacter', data: '/x/d/proxy-compacter' });
  // a relative XDG value is ignored (XDG spec)
  assert.equal(appDirs({ platform: 'linux', env: { XDG_CONFIG_HOME: 'rel' }, home: '/home/u' }).config, '/home/u/.config/proxy-compacter');
  assert.deepEqual(appDirs({ platform: 'darwin', env: {}, home: '/Users/u' }), { config: '/Users/u/Library/Application Support/proxy-compacter', data: '/Users/u/Library/Application Support/proxy-compacter/data' });
  assert.deepEqual(appDirs({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, home: 'C:\\Users\\u' }),
    { config: 'C:\\Users\\u\\AppData\\Roaming\\proxy-compacter', data: 'C:\\Users\\u\\AppData\\Local\\proxy-compacter' });
});

test('precedence: flags > config file > environment; no config and no flags leaves the environment as it is', () => {
  const env = { PORT: '8790', COMPACT_BACKEND: 'glm', GLM_MODEL: 'glm-5.4', STORE_DIR: '/srv/store', COMPACTOR: 'src/compactor.mjs', PATH: '/usr/bin', COMPACT_TRIGGER: '400000' };
  assert.deepEqual(effectiveEnv({ env, platform: 'linux' }), env);
  const config = { port: 9100, backend: 'claude-cli', model: 'sonnet', dataDir: '/d', claudeBin: '/opt/claude/bin/claude', env: { COMPACT_TRIGGER: '300000', PORT: '1', 'bad name': 'x', NESTED: { a: 1 } } };
  const a = effectiveEnv({ env, config, platform: 'linux', execPath: '/n/bin/node' });
  assert.equal(a.PORT, '9100', 'named setting beats the config env map and the environment');
  assert.equal(a.COMPACT_TRIGGER, '300000', 'config env map beats the environment');
  assert.equal(a.COMPACT_BACKEND, 'claude-cli');
  assert.equal(a.COMPACT_BACKEND_MODEL, 'sonnet');
  assert.equal(a.GLM_MODEL, 'glm-5.4', 'a CLI model is not a GLM model');
  assert.equal(a.STORE_DIR, '/d/store');
  assert.equal(a.COMPACT_CONTROL_FILE, '/d/control.json');
  assert.equal(a.COMPACTOR, BUILTIN_COMPACTOR, "an installed proxy uses the package's compactor, not a relative env path");
  assert.equal(a.COMPACT_CLAUDE_BIN, '/opt/claude/bin/claude');
  assert.equal(a.PATH, '/n/bin:/opt/claude/bin:/usr/bin', "node's and the CLI's directories go first");
  assert.ok(!('bad name' in a) && !('NESTED' in a));
  const b = effectiveEnv({ env, config, flags: { port: '9200', backend: 'glm', model: 'glm-5.3' }, platform: 'linux', execPath: '/n/bin/node' });
  assert.equal(b.PORT, '9200');
  assert.equal(b.COMPACT_BACKEND, 'glm');
  assert.equal(b.GLM_MODEL, 'glm-5.3', "glm's model goes to GLM_MODEL");
  assert.throws(() => effectiveEnv({ env, flags: { port: '70000' } }), /invalid port/);
  assert.throws(() => effectiveEnv({ env, flags: { backend: 'gpt' } }), /unknown backend/);
  assert.equal(effectiveEnv({ env, config: { dataDir: '/d' }, glmKey: 'k1' }).GLM_API_KEY, 'k1');
  // Windows: Path, ';'
  const w = effectiveEnv({ env: { Path: 'C:\\Windows' }, config: { dataDir: 'C:\\d' }, platform: 'win32', execPath: 'C:\\node\\node.exe' });
  assert.equal(w.Path, 'C:\\node;C:\\Windows');
  assert.equal(w.STORE_DIR, 'C:\\d\\store');
  assert.deepEqual(mergeSettings({ port: 1, model: '' }, { port: null, backend: 'glm' }), { port: 1, backend: 'glm' });
  // a model flag follows the backend named only in the environment, and replaces a spec's own suffix
  const g = effectiveEnv({ env: { COMPACT_BACKEND: 'glm' }, flags: { model: 'glm-5.3' }, platform: 'linux' });
  assert.equal(g.GLM_MODEL, 'glm-5.3');
  assert.equal(g.COMPACT_BACKEND_MODEL, undefined);
  assert.equal(effectiveEnv({ env: {}, flags: { model: 'glm-5.3' }, platform: 'linux' }).GLM_MODEL, 'glm-5.3', 'unset backend = glm');
  const c2 = effectiveEnv({ env: { COMPACT_BACKEND: 'claude-cli:haiku' }, flags: { model: 'opus' }, platform: 'linux' });
  assert.equal(c2.COMPACT_BACKEND, 'claude-cli');
  assert.equal(c2.COMPACT_BACKEND_MODEL, 'opus');
  // Windows: a PATH in the config env replaces the inherited Path (one key), and still gets the prefix
  const w2 = effectiveEnv({ env: { Path: 'C:\\old' }, config: { dataDir: 'C:\\d', env: { PATH: 'C:\\new' } }, platform: 'win32', execPath: 'C:\\node\\node.exe' });
  assert.deepEqual(Object.keys(w2).filter((k) => k.toUpperCase() === 'PATH'), ['PATH']);
  assert.equal(w2.PATH, 'C:\\node;C:\\new');
});

// --- file contents ---------------------------------------------------------------------------------------------------
test('systemd unit: quoted ExecStart, restart, a stop timeout above the drain, default.target', () => {
  const unit = renderUnit({ args: [NODE, CLI, 'run', '--config', '/home/u/.config/proxy-compacter/config.json'] });
  assert.match(unit, /^ExecStart="\/opt\/node\/bin\/node" "\/opt\/pc\/bin\/proxy-compacter\.mjs" "run" "--config" "\/home\/u\/\.config\/proxy-compacter\/config\.json"$/m);
  for (const line of ['Type=simple', 'Restart=always', 'TimeoutStopSec=90', 'WantedBy=default.target', 'After=network-online.target']) assert.ok(unit.includes(`\n${line}\n`), line);
  assert.equal(systemdQuote('/a b/%h/"q"\\x'), '"/a b/%%h/\\"q\\"\\\\x"');
  assert.throws(() => renderUnit({ args: ['a\nb'] }), /line break/);
  // systemd expands $ in arguments but not in the executable path: refused rather than escaped wrongly
  assert.throws(() => renderUnit({ args: ['/opt/n$de/node', 'x'] }), /contains "\$"/);
  assert.ok(unit.includes(MARKER));
});

test('launchd plist: label, arguments, RunAtLoad, KeepAlive, ExitTimeOut, escaped strings', () => {
  const plist = renderPlist({ label: launchdLabel('proxy-compacter'), args: [NODE, CLI, 'run', '--config', '/Users/u/Library/Application Support/proxy-compacter/config.json', '--log-file', '/x/a&b<c>.log'], errLog: '/x/launchd.log' });
  assert.match(plist, /<key>Label<\/key><string>io\.github\.ai-nd-co\.proxy-compacter<\/string>/);
  assert.match(plist, /<array>\n    <string>\/opt\/node\/bin\/node<\/string>\n    <string>\/opt\/pc\/bin\/proxy-compacter\.mjs<\/string>\n    <string>run<\/string>/);
  assert.ok(plist.includes('<string>/Users/u/Library/Application Support/proxy-compacter/config.json</string>'));
  assert.ok(plist.includes('<string>/x/a&amp;b&lt;c&gt;.log</string>'));
  for (const s of ['<key>RunAtLoad</key><true/>', '<key>KeepAlive</key><true/>', '<key>ExitTimeOut</key><integer>90</integer>', '<key>StandardErrorPath</key><string>/x/launchd.log</string>']) assert.ok(plist.includes(s), s);
});

test('Windows: logon task XML for this user without elevation; hidden launcher with quoted arguments', () => {
  const xml = renderTaskXml({ userId: 'CORP\\u&a', command: 'wscript.exe', args: ['//B', '//Nologo', winQuote('C:\\Users\\u\\AppData\\Local\\proxy-compacter\\launch.vbs')] });
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>'));
  assert.ok(xml.includes('<LogonTrigger><Enabled>true</Enabled><UserId>CORP\\u&amp;a</UserId></LogonTrigger>'));
  assert.ok(xml.includes('<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>'));
  assert.ok(xml.includes('<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>'));
  assert.ok(xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'));
  assert.ok(xml.includes('<Command>wscript.exe</Command><Arguments>//B //Nologo &quot;C:\\Users\\u\\AppData\\Local\\proxy-compacter\\launch.vbs&quot;</Arguments>'));
  const buf = utf16(xml);
  assert.deepEqual([...buf.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(buf.subarray(2).toString('utf16le'), xml);
  const vbs = renderLauncher({ args: ['C:\\Program Files\\nodejs\\node.exe', 'C:\\pc\\bin\\proxy-compacter.mjs', 'run', '--config', 'C:\\Users\\u\\AppData\\Roaming\\proxy-compacter\\config.json', '--log-file', 'C:\\dir\\'] });
  assert.ok(vbs.includes('rc = sh.Run("""C:\\Program Files\\nodejs\\node.exe"" ""C:\\pc\\bin\\proxy-compacter.mjs"" ""run"" ""--config"" ""C:\\Users\\u\\AppData\\Roaming\\proxy-compacter\\config.json"" ""--log-file"" ""C:\\dir\\\\""", 0, True)'), vbs);
  assert.ok(vbs.includes('WScript.Quit rc'));
  assert.throws(() => winQuote('a"b'), /double quote/);
  // WScript.Shell.Run expands %NAME% even inside quotes
  assert.throws(() => winQuote('C:\\%USERNAME%\\x'), /contains "%"/);
  assert.ok(xml.includes(MARKER) && vbs.includes(MARKER));
});

// --- install / status / uninstall with the service manager mocked ------------------------------------------------------
// A mocked OS: `exec` records commands; the commands that start the service start a fake proxy on the configured port
// (answering health with this install's control file), the ones that stop it close that proxy.
function fakeOs(t, platform, { home, env = {}, failCreate = false, loggedIn = true } = {}) {
  const calls = [];
  let server = null, configFile = null, alive = false;
  const cfg = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const startProxy = () => {
    const c = cfg();
    // whether the service started with its client key already there (an upgrade from before client keys)
    ctx.keyAtStart = fs.existsSync(keyFilesOf(configFile).clientKeyFile);
    const controlFile = path.join(c.dataDir, 'control.json');
    const token = 'tok-' + Math.random().toString(16).slice(2);
    fs.writeFileSync(controlFile, JSON.stringify({ pid: 4242, port: c.port, token }), { mode: 0o600 });
    server = http.createServer((req, res) => {
      req.resume();
      if (req.url.split('?')[0] === '/_proxy-compacter/health') {
        // like the real proxy: the HMAC of the caller's nonce with this config's client key (ctx.legacyHealth: a proxy of
        // a version before client keys, which names its control file instead)
        const nonce = new URLSearchParams(req.url.split('?')[1] || '').get('nonce');
        const key = readClientKey(keyFilesOf(configFile).clientKeyFile);
        const body = ctx.legacyHealth ? { name: 'proxy-compacter', pid: 4242, port: c.port, controlFile }
          : { name: 'proxy-compacter', pid: 4242, port: c.port, auth: Boolean(key), proof: key && nonce ? healthProof(key, c.port, nonce) : null, stopping: false };
        res.writeHead(200); res.end(JSON.stringify(body)); return;
      }
      if (req.url === '/_proxy-compacter/stop' && req.method === 'POST') {
        const ok = req.headers['x-proxy-compacter-token'] === token;
        calls.push(['POST stop', ok ? 'token ok' : 'bad token']);
        res.writeHead(ok ? 202 : 403); res.end('{}');
        if (ok) setImmediate(() => stopProxy(ctx.drainMs));
        return;
      }
      if (req.url === '/api/hello') { res.writeHead(200); res.end('{"message":"hello"}'); return; }
      res.writeHead(404); res.end();
    });
    server.listen(c.port, '127.0.0.1');
    alive = true;
  };
  // `drain`: the listener closes at once (health stops answering), the process exits only after the drain
  const stopProxy = (drainMs = 0) => {
    if (server) { server.closeAllConnections(); server.close(); server = null; }
    if (!drainMs) { if (alive) calls.push(['exited']); alive = false; return; }
    setTimeout(() => { calls.push(['exited']); alive = false; }, drainMs);
  };
  t.after(stopProxy);
  const starts = { systemd: ['restart'], launchd: ['bootstrap'], win: ['/Run'] };
  const ctx = {
    platform, home, uid: 501, execPath: NODE, cliPath: CLI, path /* the host's: the files are written on this machine */, sleepSync: () => {}, bootstrapFailures: 0, drainMs: 0,
    alive: () => alive,
    env: { PATH: env.PATH || '/nonexistent', ...env },
    calls, out: (s) => calls.push(['out', s]), err: (s) => calls.push(['err', s]), warn: (s) => calls.push(['warn', s]),
    asked: [], ask: async (q, o) => { ctx.asked.push([q, o]); return ctx.answers.shift() ?? ''; }, answers: [], interactive: false,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))), healthWaitMs: 3000, stopWaitMs: 3000,
    spawnDetached: (cmd, args) => { calls.push(['detached', cmd, ...args]); startProxy(); },
    exec(cmd, args) {
      calls.push([cmd, ...args]);
      if (cmd === 'systemctl' && starts.systemd.includes(args[1])) startProxy();
      if (cmd === 'systemctl' && args[1] === 'stop') stopProxy();
      if (cmd === 'systemctl' && args[1] === 'is-active') return { status: server ? 0 : 3, stdout: server ? 'active\n' : 'inactive\n' };
      if (cmd === 'systemctl' && args[1] === 'is-enabled') return { status: 0, stdout: 'enabled\n' };
      if (cmd === 'journalctl') return { status: 0, stdout: 'Started proxy-compacter.service - Claude Code compaction proxy (proxy-compacter).\nproxy on 127.0.0.1\n[compact] s1: GLM call 1 claude-cli:sonnet ok\nnoise\n' };
      if (cmd === 'launchctl' && args[0] === 'bootstrap') { if (ctx.bootstrapFailures > 0) { ctx.bootstrapFailures--; return { status: 5, stderr: 'Bootstrap failed: 5: Input/output error' }; } startProxy(); }
      if (cmd === 'taskkill') stopProxy();
      if (cmd === 'icacls') { if (ctx.icaclsFails) return { status: 5, stderr: 'Access is denied.' }; }
      if (cmd === 'launchctl' && args[0] === 'bootout') { const was = !!server; stopProxy(); return { status: was ? 0 : 3 }; }
      if (cmd === 'launchctl' && args[0] === 'print') return server ? { status: 0, stdout: '\tstate = running\n' } : { status: 113 };
      if (cmd === 'schtasks' && args[0] === '/Create') { if (failCreate) return { status: 1, stderr: 'ERROR: Access is denied.' }; ctx.task = true; }
      if (cmd === 'schtasks' && args[0] === '/Query' && args.includes('/XML')) return ctx.task ? { status: 0, stdout: ctx.taskXml ?? utf16Text(path.join(JSON.parse(fs.readFileSync(configFile, 'utf8')).dataDir, 'task.xml')) } : { status: 1 };
      if (cmd === 'schtasks' && args[0] === '/Query') return ctx.task ? { status: 0, stdout: `TaskName: \\x\nStatus: ${server ? 'Running' : 'Ready'}\n` } : { status: 1 };
      if (cmd === 'schtasks' && args[0] === '/Run') startProxy();
      if (cmd === 'schtasks' && args[0] === '/Delete') ctx.task = false;
      // the CLI login checks: run through the resolved binary
      if (/claude|codex/.test(path.basename(cmd)) || /claude|codex/.test(args[0] || '')) return { status: loggedIn ? 0 : 1 };
      return { status: 0, stdout: '' };
    },
    setConfigFile: (f) => { configFile = f; },
  };
  return ctx;
}
function fakeBin(dir, name, platform = 'linux') {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, platform === 'win32' ? `${name}.exe` : name);
  fs.writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return f;
}
const outText = (ctx) => ctx.calls.filter((c) => c[0] === 'out' || c[0] === 'warn' || c[0] === 'err').map((c) => c.join(': ')).join('\n');
const cmds = (ctx, name) => ctx.calls.filter((c) => c[0] === name).map((c) => c.slice(1).join(' '));

test('Linux install: config (600), systemd unit, daemon-reload/enable/restart, health; status; uninstall keeps data, --purge deletes', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const port = await freePort();
  const claude = fakeBin(path.join(home, 'bin'), 'claude');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  ctx.setConfigFile(configFile);
  assert.equal(await main(['install', '--port', String(port)], ctx), 0, outText(ctx));
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.deepEqual({ ...cfg }, { version: 1, port, backend: 'claude-cli', model: null, dataDir: path.join(home, 'data', 'proxy-compacter'), nodePath: NODE, cliPath: CLI, service: { name: 'proxy-compacter', kind: 'systemd' }, claudeBin: claude });
  assert.equal(cfg.env, undefined, 'Linux: re-reads and pins keep their defaults');
  assertMode(configFile, 0o600);
  assertMode(path.join(home, 'data', 'proxy-compacter', 'store'), 0o700);
  const unitFile = path.join(home, 'cfg', 'systemd', 'user', 'proxy-compacter.service');
  assert.ok(fs.readFileSync(unitFile, 'utf8').includes(`ExecStart="${NODE}" "${CLI}" "run" "--config" "${configFile}"\n`), 'systemd logs to the journal: no --log-file');
  assert.deepEqual(cmds(ctx, 'systemctl'), ['--user daemon-reload', '--user enable proxy-compacter.service', '--user restart proxy-compacter.service']);
  assert.ok(ctx.calls.some((c) => c[0] === claude && c[1] === 'auth' && c[2] === 'status'), 'login checked through the found binary');
  assert.match(outText(ctx), /routing check: \/api\/hello through the proxy answered 200/);
  assert.match(outText(ctx), new RegExp(`export ANTHROPIC_BASE_URL=http://127\\.0\\.0\\.1:${port}`));
  assert.equal(ctx.asked.length, 0, 'no key asked for a CLI backend');

  ctx.calls.length = 0;
  assert.equal(await main(['status'], ctx), 0);
  assert.match(outText(ctx), /service {3}proxy-compacter: active \(enabled\)/);
  assert.match(outText(ctx), /answering on http:\/\/127\.0\.0\.1:\d+ \(pid 4242\)/);
  assert.match(outText(ctx), /last compaction lines:\n {2}\[compact\] s1: GLM call 1/);
  assert.doesNotMatch(outText(ctx), /noise|Started proxy-compacter/);

  ctx.calls.length = 0;
  assert.equal(await main(['uninstall'], ctx), 0, outText(ctx));
  assert.deepEqual(cmds(ctx, 'systemctl'), ['--user stop proxy-compacter.service', '--user stop proxy-compacter.service', '--user disable proxy-compacter.service', '--user daemon-reload', '--user reset-failed proxy-compacter.service']);
  assert.ok(!fs.existsSync(unitFile));
  assert.ok(fs.existsSync(configFile) && fs.existsSync(path.join(home, 'data', 'proxy-compacter')), 'data kept without --purge');
  assert.equal(await main(['uninstall', '--purge'], ctx), 0);
  assert.ok(!fs.existsSync(path.join(home, 'cfg', 'proxy-compacter')) && !fs.existsSync(path.join(home, 'data', 'proxy-compacter')));
  assert.ok(fs.existsSync(path.join(home, 'cfg')), 'only the tool directories are deleted');
});

test('install refuses a port another program holds, and a backend CLI that is not on PATH; nothing is registered', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const other = http.createServer((q, s) => s.end('not ours'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  fakeBin(path.join(home, 'bin'), 'claude');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  assert.equal(await main(['install', '--port', String(other.address().port)], ctx), 1);
  assert.match(outText(ctx), /port \d+ on 127\.0\.0\.1 is in use by another program: choose another with --port/);
  assert.equal(cmds(ctx, 'systemctl').length, 0);
  const ctx2 = fakeOs(t, 'linux', { home, env: { ...env, PATH: '/nonexistent' } });
  assert.equal(await main(['install', '--backend', 'codex-cli', '--port', String(await freePort())], ctx2), 1);
  assert.match(outText(ctx2), /codex not found on PATH: install Codex CLI and sign in, or choose another --backend/);
  assert.equal(await main(['install', '--backend', 'gpt'], ctx2), 1);
  assert.match(outText(ctx2), /unknown backend "gpt"/);
  assert.ok(!fs.existsSync(path.join(home, 'cfg', 'systemd')));
});

test('install warns when the CLI is not signed in; a re-install keeps the data dir and restarts the running proxy', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const port = await freePort(), port2 = await freePort();
  fakeBin(path.join(home, 'bin'), 'claude');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env, loggedIn: false });
  ctx.setConfigFile(path.join(home, 'cfg', 'proxy-compacter', 'config.json'));
  assert.equal(await main(['install', '--port', String(port), '--model', 'opus'], ctx), 0, outText(ctx));
  assert.match(outText(ctx), /Claude Code is not signed in: run `claude auth login`/);
  ctx.calls.length = 0;
  assert.equal(await main(['install', '--port', String(port2)], ctx), 0, outText(ctx));
  assert.match(outText(ctx), /stopping the running proxy-compacter first/);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'cfg', 'proxy-compacter', 'config.json'), 'utf8'));
  assert.equal(cfg.port, port2);
  assert.equal(cfg.model, 'opus', 'the model is kept while the backend stays');
  assert.match(outText(ctx), new RegExp(`running on http://127\\.0\\.0\\.1:${port2}`));
});

test('macOS install: LaunchAgent plist, bootstrap in gui/<uid>, log file; uninstall boots it out', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const port = await freePort();
  fakeBin(path.join(home, 'bin'), 'codex');
  const ctx = fakeOs(t, 'darwin', { home, env: { PATH: path.join(home, 'bin') } });
  const base = path.join(home, 'Library', 'Application Support', 'proxy-compacter');
  ctx.setConfigFile(path.join(base, 'config.json'));
  assert.equal(await main(['install', '--backend', 'codex-cli', '--port', String(port)], ctx), 0, outText(ctx));
  const plistFile = path.join(home, 'Library', 'LaunchAgents', 'io.github.ai-nd-co.proxy-compacter.plist');
  const plist = fs.readFileSync(plistFile, 'utf8');
  assert.ok(plist.includes(`<string>--log-file</string>\n    <string>${path.join(base, 'data', 'proxy.log')}</string>`), plist);
  assert.ok(plist.includes(`<string>${path.join(base, 'config.json')}</string>`));
  assert.deepEqual(cmds(ctx, 'launchctl'), ['bootout gui/501/io.github.ai-nd-co.proxy-compacter', 'enable gui/501/io.github.ai-nd-co.proxy-compacter', `bootstrap gui/501 ${plistFile}`]);
  assert.ok(ctx.calls.some((c) => /codex$/.test(c[0]) && c[1] === 'login' && c[2] === 'status'));
  ctx.calls.length = 0;
  assert.equal(await main(['status'], ctx), 0);
  assert.match(outText(ctx), /service {3}proxy-compacter: running/);
  ctx.calls.length = 0;
  assert.equal(await main(['uninstall'], ctx), 0, outText(ctx));
  assert.ok(cmds(ctx, 'launchctl').includes('bootout gui/501/io.github.ai-nd-co.proxy-compacter'));
  assert.ok(!fs.existsSync(plistFile));
});

test('Windows install (glm): key asked hidden, saved with a user-only ACL; logon task from XML; stop drains through the control endpoint', async (t) => {
  const home = tmp(t);
  const port = await freePort();
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u', USERDOMAIN: 'CORP' };
  const ctx = fakeOs(t, 'win32', { home, env });
  ctx.answers.push('zai-test-key');
  const configFile = path.join(home, 'Roaming', 'proxy-compacter', 'config.json');
  ctx.setConfigFile(configFile);
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(port)], ctx), 0, outText(ctx));
  assert.deepEqual(ctx.asked, [['GLM API key (Z.ai): ', { hidden: true }]]);
  const keyFile = path.join(home, 'Roaming', 'proxy-compacter', 'glm-key');
  assert.equal(fs.readFileSync(keyFile, 'utf8'), 'zai-test-key\n');
  const dataDir0 = path.join(home, 'Local', 'proxy-compacter');
  assert.deepEqual(cmds(ctx, 'icacls'), [
    `${path.dirname(keyFile)} /inheritance:r /grant:r u:(OI)(CI)F`, `${dataDir0} /inheritance:r /grant:r u:(OI)(CI)F`, `${keyFile} /inheritance:r /grant:r u:F`,
    `${path.join(path.dirname(keyFile), 'client-key')} /inheritance:r /grant:r u:F`,
  ], 'the directories are made user-only before the keys are written in one');
  assert.doesNotMatch(outText(ctx), /zai-test-key/, 'the key is never printed');
  const dataDir = path.join(home, 'Local', 'proxy-compacter');
  const xml = fs.readFileSync(path.join(dataDir, 'task.xml'));
  assert.deepEqual([...xml.subarray(0, 2)], [0xff, 0xfe]);
  assert.ok(xml.subarray(2).toString('utf16le').includes('<UserId>CORP\\u</UserId>'));
  const vbsBuf = fs.readFileSync(path.join(dataDir, 'launch.vbs'));
  assert.deepEqual([...vbsBuf.subarray(0, 2)], [0xff, 0xfe], 'UTF-16: any path, whatever the code page');
  const vbs = vbsBuf.subarray(2).toString('utf16le');
  assert.ok(vbs.includes(`""${NODE}"" ""${CLI}"" ""run"" ""--config"" ""${configFile}"" ""--log-file"" ""${path.join(dataDir, 'proxy.log')}""`), vbs);
  assert.deepEqual(cmds(ctx, 'schtasks').filter((c) => !c.startsWith('/Query')), [`/Create /TN proxy-compacter /XML ${path.join(dataDir, 'task.xml')} /F`, '/Run /TN proxy-compacter']);
  ctx.calls.length = 0;
  ctx.drainMs = 300; // the listener closes at once, the process exits after its drain
  assert.equal(await main(['stop'], ctx), 0, outText(ctx));
  const order = ctx.calls.filter((c) => c[0] === 'POST stop' || c[0] === 'exited' || (c[0] === 'schtasks' && c[1] === '/End')).map((c) => c.join(' '));
  assert.deepEqual(order, ['POST stop token ok', 'exited', 'schtasks /End /TN proxy-compacter'], 'graceful drain first; the task is ended only after the process exited');
  ctx.drainMs = 0;
  ctx.calls.length = 0;
  assert.equal(await main(['start'], ctx), 0, outText(ctx));
  assert.equal(await main(['uninstall', '--purge'], ctx), 0, outText(ctx));
  assert.ok(cmds(ctx, 'schtasks').includes('/Delete /TN proxy-compacter /F'));
  assert.ok(!fs.existsSync(keyFile) && !fs.existsSync(dataDir));
});

test('Windows: when a policy refuses the logon task, the launcher goes into the Startup folder', async (t) => {
  const home = tmp(t);
  const port = await freePort();
  const bin = path.join(home, 'bin');
  fakeBin(bin, 'claude', 'win32');
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u', Path: bin, PATHEXT: '.EXE' };
  const ctx = fakeOs(t, 'win32', { home, env, failCreate: true });
  ctx.setConfigFile(path.join(home, 'Roaming', 'proxy-compacter', 'config.json'));
  assert.equal(await main(['install', '--port', String(port)], ctx), 0, outText(ctx));
  const startup = path.join(home, 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'proxy-compacter.vbs');
  assert.ok(fs.existsSync(startup));
  assert.match(outText(ctx), /schtasks \/Create failed \(exit 1\): ERROR: Access is denied\.; using the Startup folder instead/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'Roaming', 'proxy-compacter', 'config.json'), 'utf8')).service.kind, 'startup');
  assert.ok(ctx.calls.some((c) => c[0] === 'detached' && c[1] === 'wscript.exe'));
  assert.equal(await main(['uninstall'], ctx), 0, outText(ctx));
  assert.ok(ctx.calls.some((c) => c[0] === 'POST stop' && c[1] === 'token ok'));
  assert.ok(!fs.existsSync(startup));
});

// --- routing helpers ---------------------------------------------------------------------------------------------------
test('env: one line per shell; the default follows SHELL (PowerShell on Windows)', async (t) => {
  const url = 'http://127.0.0.1:8790';
  assert.equal(envLine('bash', url), 'export ANTHROPIC_BASE_URL=http://127.0.0.1:8790');
  assert.equal(envLine('zsh', url), 'export ANTHROPIC_BASE_URL=http://127.0.0.1:8790');
  assert.equal(envLine('fish', url), 'set -gx ANTHROPIC_BASE_URL http://127.0.0.1:8790');
  assert.equal(envLine('powershell', url), '$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8790"');
  assert.equal(envLine('cmd', url), 'set ANTHROPIC_BASE_URL=http://127.0.0.1:8790');
  assert.throws(() => envLine('tcsh', url), /unknown shell/);
  assert.equal(defaultShell({ platform: 'linux', env: { SHELL: '/usr/bin/fish' }, path: path.posix }), 'fish');
  assert.equal(defaultShell({ platform: 'win32', env: {} }), 'powershell');
  const home = tmp(t);
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg'), SHELL: '/bin/zsh' } });
  assert.equal(await main(['env', '--port', '9001'], ctx), 0);
  assert.equal(outText(ctx), 'out: export ANTHROPIC_BASE_URL=http://127.0.0.1:9001', 'no install: the route only');
  // an installed proxy: the header line reads the key from its file when it runs; the key is never printed
  const cfgDir = path.join(home, 'cfg', 'proxy-compacter');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 1, port: 9001, dataDir: path.join(home, 'd') }), { mode: 0o600 });
  const key = 'd'.repeat(64);
  fs.writeFileSync(path.join(cfgDir, 'client-key'), `${key}\n`, { mode: 0o600 });
  ctx.calls.length = 0;
  assert.equal(await main(['env'], ctx), 0);
  const kf = path.join(cfgDir, 'client-key');
  assert.equal(outText(ctx), `out: export ANTHROPIC_BASE_URL=http://127.0.0.1:9001\nout: export ANTHROPIC_CUSTOM_HEADERS="x-proxy-compacter-key: $(cat '${kf}')"`);
  if (process.platform !== 'win32') {
    // the bash line, run, sets exactly the header Claude Code reads
    const { execFileSync } = await import('node:child_process');
    const got = execFileSync('bash', ['-c', `${ctx.calls.at(-1)[1]}; printf %s "$ANTHROPIC_CUSTOM_HEADERS"`], { encoding: 'utf8' });
    assert.equal(got, `x-proxy-compacter-key: ${key}`);
  }
  assert.doesNotMatch(outText(ctx), new RegExp(key));
});

test('env --persist: needs an installed proxy; refused without a terminal; asks, keeps a copy, adds the route and the client key header; "no" changes nothing', async (t) => {
  const home = tmp(t);
  const settings = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const before = JSON.stringify({ model: 'opus', env: { FOO: '1', ANTHROPIC_CUSTOM_HEADERS: 'x-team: 1\nx-proxy-compacter-key: stale' } }, null, 2);
  fs.writeFileSync(settings, before);
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg') } });
  assert.equal(await main(['env', '--persist'], ctx), 1);
  assert.match(outText(ctx), /--persist needs an installed proxy/, 'no config, no key: nothing persisted');
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
  const cfgDir = path.join(home, 'cfg', 'proxy-compacter');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 1, port: 9002, dataDir: path.join(home, 'd') }), { mode: 0o600 });
  assert.equal(await main(['env', '--persist'], ctx), 1);
  assert.match(outText(ctx), /no client key in .*client-key/, 'a config without its key: refused');
  const key = 'c'.repeat(64);
  fs.writeFileSync(path.join(cfgDir, 'client-key'), `${key}\n`, { mode: 0o600 });
  ctx.calls.length = 0;
  assert.equal(await main(['env', '--persist'], ctx), 1);
  assert.match(outText(ctx), /--persist asks before changing .*settings\.json, and there is no terminal to ask at/);
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
  ctx.interactive = true;
  ctx.answers.push('n');
  assert.equal(await main(['env', '--persist'], ctx), 0);
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
  ctx.answers.push('y');
  assert.equal(await main(['env', '--persist', '--port', '9002'], ctx), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { model: 'opus', env: { FOO: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9002',
    ANTHROPIC_CUSTOM_HEADERS: `x-team: 1\nx-proxy-compacter-key: ${key}` } }, 'other headers kept, a stale key line replaced');
  assertMode(settings, 0o600);
  assert.doesNotMatch(outText(ctx), new RegExp(key), 'the key is never printed');
  const baks = fs.readdirSync(path.dirname(settings)).filter((f) => f.startsWith('settings.json.bak-'));
  assert.equal(baks.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(settings), baks[0]), 'utf8'), before);
  assert.match(ctx.asked.at(-1)[0], /none can reach the API while it is stopped\. \[y\/N\]/);
  // invalid JSON is never overwritten
  fs.writeFileSync(settings, '{oops');
  ctx.answers.push('y');
  assert.equal(await main(['env', '--persist'], ctx), 1);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{oops');
});

test('wrap: starts claude with ANTHROPIC_BASE_URL for that one process and returns its exit code; refuses when nothing listens', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const seen = path.join(home, 'seen.json');
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ url: process.env.ANTHROPIC_BASE_URL, args: process.argv.slice(2) })); process.exit(7);\n`, { mode: 0o755 });
  const port = await freePort();
  const ctx = fakeOs(t, 'linux', { home, env: { PATH: `${bin}:${path.dirname(process.execPath)}`, XDG_CONFIG_HOME: path.join(home, 'cfg'), ANTHROPIC_CUSTOM_HEADERS: 'x-team: 1' } });
  ctx.spawn = spawn;
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ url: process.env.ANTHROPIC_BASE_URL, headers: process.env.ANTHROPIC_CUSTOM_HEADERS, args: process.argv.slice(2) })); process.exit(7);\n`, { mode: 0o755 });
  assert.equal(await main(['wrap', '--port', String(port), '--', '-p', 'hi'], ctx), 1);
  assert.match(outText(ctx), /no installed proxy-compacter with a client key/, 'no install: no key to prove the proxy with');
  const cfgDir = path.join(home, 'cfg', 'proxy-compacter');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 1, port, dataDir: path.join(home, 'd') }), { mode: 0o600 });
  const key = 'e'.repeat(64);
  fs.writeFileSync(path.join(cfgDir, 'client-key'), `${key}\n`, { mode: 0o600 });
  ctx.calls.length = 0;
  assert.equal(await main(['wrap', '--', '-p', 'hi'], ctx), 1);
  assert.match(outText(ctx), new RegExp(`no proxy-compacter installed from .* answers on 127\\.0\\.0\\.1:${port}`));
  // a listener that only claims the name (or the old answer naming files) would receive Claude Code's credentials: refused
  let mode = 'other';
  const srv = http.createServer((q, s) => {
    const nonce = new URLSearchParams(q.url.split('?')[1] || '').get('nonce');
    if (mode !== 'other' && q.url.startsWith('/_proxy-compacter/health')) {
      s.end(JSON.stringify(mode === 'claims' ? { name: 'proxy-compacter', pid: 1, port, auth: true, proof: 'f'.repeat(64), controlFile: path.join(home, 'd', 'control.json') }
        // a proof relayed from the same key's proxy on another port
        : mode === 'relay' ? { name: 'proxy-compacter', pid: 1, port, auth: true, proof: healthProof(key, port + 1, nonce) }
          : { name: 'proxy-compacter', pid: 1, port, auth: true, proof: healthProof(key, port, nonce) }));
      return;
    }
    s.end('something else');
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  t.after(() => srv.close());
  for (mode of ['other', 'claims', 'relay']) {
    assert.equal(await main(['wrap', '--', '-p', 'hi'], ctx), 1, mode);
    assert.ok(!fs.existsSync(seen), mode);
  }
  mode = 'proves';
  assert.equal(await main(['wrap', '--', '-p', 'hi'], ctx), 7);
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { url: `http://127.0.0.1:${port}`, headers: `x-team: 1\nx-proxy-compacter-key: ${key}`, args: ['-p', 'hi'] });
});

test('doctor: reports node, the CLI and its sign-in, the port; fails when the CLI is missing', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  const port = await freePort();
  fakeBin(path.join(home, 'bin'), 'claude');
  const ctx = fakeOs(t, 'linux', { home, env: { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg') } });
  const exec = ctx.exec;
  ctx.exec = (cmd, args) => (cmd === 'systemctl' && args[1] === 'is-system-running' ? { status: 0, stdout: 'running\n' } : exec(cmd, args));
  assert.equal(await main(['doctor', '--port', String(port)], ctx), 0, outText(ctx));
  const out = outText(ctx);
  assert.match(out, /\[ok\] node \d+/);
  assert.match(out, /\[ok\] systemd --user: running/);
  assert.match(out, /\[ok\] Claude Code is signed in/);
  assert.match(out, new RegExp(`\\[ok\\] port ${port}: free`));
  const ctx2 = fakeOs(t, 'linux', { home, env: { PATH: '/nonexistent', XDG_CONFIG_HOME: path.join(home, 'cfg') } });
  assert.equal(await main(['doctor', '--backend', 'codex-cli', '--port', String(port)], ctx2), 1);
  assert.match(outText(ctx2), /\[FAIL\] codex not found on PATH/);
});

test('argument errors exit 2 with the usage', async (t) => {
  const ctx = fakeOs(t, 'linux', { home: '/nonexistent' });
  assert.equal(await main(['install', '--bogus'], ctx), 2);
  assert.equal(await main(['frobnicate'], ctx), 2);
  assert.equal(await main(['status', '--', 'x'], ctx), 2);
  assert.equal(await main(['--help'], ctx), 0);
});

// --- run: the real proxy started from a config file -------------------------------------------------------------------
async function runProxy(t, args, env) {
  const proc = spawn(process.execPath, [path.join(here, '..', 'bin', 'proxy-compacter.mjs'), 'run', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const p = { proc, log: '' };
  proc.stdout.on('data', (c) => (p.log += c)); proc.stderr.on('data', (c) => (p.log += c));
  p.exited = new Promise((r) => proc.on('close', (code) => { p.code = code; r(); }));
  t.after(() => { if (p.code === undefined) proc.kill('SIGKILL'); });
  return p;
}
const until = async (cond, ms = 10000) => { const end = Date.now() + ms; while (!(await cond())) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 50)); } };
const get = (port, p, opts = {}) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, ...opts }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  req.on('error', () => resolve(null)); req.end();
});

test('run: config port beats PORT from the environment, a --port flag beats the config; output goes to --log-file', async (t) => {
  const dir = tmp(t);
  const [cfgPort, envPort, flagPort] = [await freePort(), await freePort(), await freePort()];
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, port: cfgPort, backend: 'claude-cli', dataDir: path.join(dir, 'data') }));
  const env = { ...process.env, PORT: String(envPort), UPSTREAM: 'http://127.0.0.1:9', HOME: dir };
  const log = path.join(dir, 'data', 'proxy.log');
  const a = await runProxy(t, ['--config', configFile, '--log-file', log], env);
  await until(async () => (await get(cfgPort, '/_proxy-compacter/health'))?.status === 200);
  // an installed proxy runs with a client key (made by `run` for a config that has none yet) and proves it
  const key = fs.readFileSync(path.join(dir, 'client-key'), 'utf8').trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  assertMode(path.join(dir, 'client-key'), 0o600);
  const nonce = 'ab'.repeat(16);
  const h = JSON.parse((await get(cfgPort, `/_proxy-compacter/health?nonce=${nonce}`)).body);
  assert.equal(h.auth, true);
  assert.equal(h.proof, healthProof(key, cfgPort, nonce));
  assert.equal(h.controlFile, undefined, 'the answer names none of the install\'s files');
  assert.equal((await get(cfgPort, '/v1/messages', { method: 'POST' })).status, 401, 'no client key: refused');
  assert.equal(await get(envPort, '/'), null, 'nothing on the env port');
  await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes(`proxy on 127.0.0.1:${cfgPort}`));
  assert.ok(fs.readFileSync(log, 'utf8').includes(`compactor=${BUILTIN_COMPACTOR}`));
  assertMode(log, 0o600);
  // stopped the portable way (what Windows uses): the token from the control file
  const tok = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'control.json'), 'utf8')).token;
  assert.equal((await get(cfgPort, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': tok } })).status, 202);
  await a.exited;
  assert.equal(a.code, 0);
  const b = await runProxy(t, ['--config', configFile, '--port', String(flagPort)], env);
  await until(async () => (await get(flagPort, '/_proxy-compacter/health'))?.status === 200);
  const tok2 = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'control.json'), 'utf8')).token;
  await get(flagPort, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': tok2 } });
  await b.exited;
  assert.equal(b.code, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'data', 'control.json')), 'the control file is removed at exit');
});

test('run --config with a missing file fails; a malformed config is an error, never ignored', async (t) => {
  const dir = tmp(t);
  const ctx = fakeOs(t, 'linux', { home: dir });
  assert.equal(await main(['run', '--config', path.join(dir, 'none.json')], ctx), 1);
  assert.match(outText(ctx), /none\.json: not found/);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{');
  assert.equal(await main(['status', '--config', path.join(dir, 'bad.json')], ctx), 1);
  assert.match(outText(ctx), /bad\.json: not valid JSON/);
});

test('macOS: a bootstrap refused while the old job unloads is retried', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const ctx = fakeOs(t, 'darwin', { home, env: { PATH: path.join(home, 'bin') } });
  ctx.setConfigFile(path.join(home, 'Library', 'Application Support', 'proxy-compacter', 'config.json'));
  ctx.bootstrapFailures = 2;
  assert.equal(await main(['install', '--port', String(await freePort())], ctx), 0, outText(ctx));
  assert.equal(cmds(ctx, 'launchctl').filter((c) => c.startsWith('bootstrap')).length, 3);
});

test('Windows: with no control file to drain through, stop refuses; --force ends the proxy by its pid', async (t) => {
  const home = tmp(t);
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' };
  const ctx = fakeOs(t, 'win32', { home, env });
  ctx.answers.push('k');
  ctx.setConfigFile(path.join(home, 'Roaming', 'proxy-compacter', 'config.json'));
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 0, outText(ctx));
  fs.rmSync(path.join(home, 'Local', 'proxy-compacter', 'control.json'));
  ctx.calls.length = 0;
  assert.equal(await main(['stop'], ctx), 1);
  assert.match(outText(ctx), /the proxy \(pid 4242\) could not be asked to stop \(no valid control file\); `--force` ends it, cutting its open requests/);
  assert.deepEqual(cmds(ctx, 'taskkill'), [], 'no hard kill without --force');
  ctx.calls.length = 0;
  assert.equal(await main(['stop', '--force'], ctx), 0, outText(ctx));
  assert.ok(!ctx.calls.some((c) => c[0] === 'POST stop'));
  assert.deepEqual(cmds(ctx, 'taskkill'), ['/PID 4242 /T /F']);
  assert.match(outText(ctx), /ending the proxy \(pid 4242\) without a drain/);
});

test('glm: the key is asked even when this shell has GLM_API_KEY (the service never sees it); empty is refused', async (t) => {
  const home = tmp(t);
  const env = { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data'), GLM_API_KEY: 'from-shell' };
  const ctx = fakeOs(t, 'linux', { home, env });
  ctx.setConfigFile(path.join(home, 'cfg', 'proxy-compacter', 'config.json'));
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 1);
  assert.equal(ctx.asked.length, 1);
  assert.match(outText(ctx), /the glm backend needs a GLM API key/);
  assert.ok(!fs.existsSync(path.join(home, 'cfg', 'proxy-compacter', 'glm-key')));
  ctx.answers.push('stored-key');
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 0, outText(ctx));
  const keyFile = path.join(home, 'cfg', 'proxy-compacter', 'glm-key');
  assert.equal(fs.readFileSync(keyFile, 'utf8'), 'stored-key\n');
  assertMode(keyFile, 0o600);
  // a re-install with the key on file does not ask again
  ctx.asked.length = 0;
  assert.equal(await main(['install', '--port', String(await freePort())], ctx), 0, outText(ctx));
  assert.equal(ctx.asked.length, 0);
});

test('a service of the same name not written by the installer for this config is never stopped, overwritten or removed', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const unitDir = path.join(home, 'cfg', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const hand = '[Service]\nEnvironmentFile=%h/.config/proxy-compacter/env\nExecStart=/usr/bin/node src/proxy.mjs\n';
  fs.writeFileSync(path.join(unitDir, 'proxy-compacter.service'), hand);
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  assert.equal(await main(['uninstall', '--purge'], ctx), 1);
  assert.match(outText(ctx), /service proxy-compacter was not installed from .*config\.json; not stopped, not removed/);
  assert.equal(await main(['install', '--port', String(await freePort())], ctx), 1);
  assert.match(outText(ctx), /a service named proxy-compacter exists that was not installed from .*; it is left as it is: choose another --name/);
  assert.deepEqual(cmds(ctx, 'systemctl'), [], 'not even stopped');
  assert.equal(fs.readFileSync(path.join(unitDir, 'proxy-compacter.service'), 'utf8'), hand);
  assert.ok(!fs.existsSync(path.join(home, 'cfg', 'proxy-compacter', 'config.json')), 'nothing written');
  // a unit written by the installer for ANOTHER config is not this one's either
  const other = fakeOs(t, 'linux', { home, env });
  other.setConfigFile(path.join(home, 'other', 'config.json'));
  assert.equal(await main(['install', '--name', 'pc2', '--config', path.join(home, 'other', 'config.json'), '--port', String(await freePort())], other), 0, outText(other));
  const ctx3 = fakeOs(t, 'linux', { home, env });
  assert.equal(await main(['uninstall', '--name', 'pc2'], ctx3), 1);
  assert.ok(fs.existsSync(path.join(unitDir, 'pc2.service')));
  assert.equal(await main(['uninstall', '--config', path.join(home, 'other', 'config.json')], other), 0, outText(other));
});

test('uninstall --purge deletes only what it wrote: a config placed in a checkout leaves the checkout; no config, nothing purged', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const checkout = path.join(home, 'src', 'proxy-compacter');
  fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'src', 'proxy.mjs'), '// code');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  const configFile = path.join(checkout, 'config.json');
  ctx.setConfigFile(configFile);
  assert.equal(await main(['install', '--config', configFile, '--port', String(await freePort())], ctx), 0, outText(ctx));
  assert.equal(await main(['uninstall', '--purge', '--config', configFile], ctx), 0, outText(ctx));
  assert.ok(!fs.existsSync(configFile));
  assert.equal(fs.readFileSync(path.join(checkout, 'src', 'proxy.mjs'), 'utf8'), '// code', 'the checkout is intact');
  // with no installer config, a hand-made store in the default data dir is not purged
  const store = path.join(home, 'data', 'proxy-compacter', 'store');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'rule.json'), '{}');
  const ctx2 = fakeOs(t, 'linux', { home, env });
  assert.equal(await main(['uninstall', '--purge'], ctx2), 0);
  assert.match(outText(ctx2), /nothing installed from .*; nothing purged/);
  assert.ok(fs.existsSync(path.join(store, 'rule.json')));
});

test('a second install under another name gets its own data directory', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  const second = path.join(home, 'second', 'config.json');
  ctx.setConfigFile(second);
  assert.equal(await main(['install', '--name', 'pc-two', '--config', second, '--port', String(await freePort())], ctx), 0, outText(ctx));
  const dd = JSON.parse(fs.readFileSync(second, 'utf8')).dataDir;
  assert.equal(path.dirname(dd), path.join(home, 'data', 'proxy-compacter'));
  assert.match(path.basename(dd), /^pc-two-cfg-[0-9a-f]{10}$/, 'named and from a non-default config');
  assert.equal(await main(['uninstall', '--purge', '--config', second], ctx), 0, outText(ctx));
  assert.ok(!fs.existsSync(path.join(home, 'data', 'proxy-compacter')), 'the emptied parent goes too');
});

test('Windows: when the user-only ACL cannot be set, no key is written', async (t) => {
  const home = tmp(t);
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' };
  const ctx = fakeOs(t, 'win32', { home, env });
  ctx.icaclsFails = true;
  ctx.answers.push('k');
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 1);
  assert.match(outText(ctx), /icacls .*proxy-compacter failed \(exit 5\): Access is denied\./);
  assert.ok(!fs.existsSync(path.join(home, 'Roaming', 'proxy-compacter', 'glm-key')));
  assert.equal(ctx.asked.length, 0, 'refused before the key is even asked');
});

test('health probes have a wall-clock deadline: a listener that trickles bytes cannot hang the CLI', async (t) => {
  const { health } = await import('../src/cli.mjs');
  const srv = http.createServer((q, s) => { s.writeHead(200); const i = setInterval(() => s.write('x'), 200); s.on('close', () => clearInterval(i)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const t0 = Date.now();
  assert.equal(await health(srv.address().port), null);
  assert.ok(Date.now() - t0 < 4500, `took ${Date.now() - t0} ms`);
});

test('macOS and Windows installs turn file re-reads and pins off in the config (a re-install drops a COMPACT_PIN)', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const home = tmp(t);
    const env = platform === 'win32' ? { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' } : {};
    const ctx = fakeOs(t, platform, { home, env });
    const configFile = platform === 'win32' ? path.join(home, 'Roaming', 'proxy-compacter', 'config.json') : path.join(home, 'Library', 'Application Support', 'proxy-compacter', 'config.json');
    ctx.setConfigFile(configFile);
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(configFile), 'glm-key'), 'k\n', { mode: 0o600 });
    fs.writeFileSync(configFile, JSON.stringify({ env: { COMPACT_PIN: 'role\\.md$', COMPACT_READS: '3', COMPACT_TRIGGER: '300000' } }));
    assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 0, outText(ctx));
    assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).env, { COMPACT_READS: '0', COMPACT_TRIGGER: '300000' }, platform);
    await main(['uninstall'], ctx);
  }
});

test("doctor: the node the service starts with must still exist; otherwise it says to run install again", { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const port = await freePort();
  const write = (nodePath) => fs.writeFileSync(configFile, JSON.stringify({ port, backend: 'claude-cli', dataDir: path.join(home, 'data'), nodePath }));
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg') };
  write(path.join(home, 'gone', 'node'));
  const ctx = fakeOs(t, 'linux', { home, env });
  assert.equal(await main(['doctor'], ctx), 1);
  assert.match(outText(ctx), /\[FAIL\] the service's node .*gone\/node no longer exists \(a node upgrade\?\): run `proxy-compacter install` again/);
  write(process.execPath);
  const ctx2 = fakeOs(t, 'linux', { home, env });
  await main(['doctor'], ctx2);
  assert.match(outText(ctx2), new RegExp(`\\[ok\\] service node ${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(outText(ctx2), /no longer exists/);
});

test('install from a package cache (npx): the service starts a copy in the data directory, never the cache', async (t) => {
  const home = tmp(t);
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' };
  const pkg = (version) => {
    const root = path.join(home, 'npm-cache', '_npx', `h${version.replace(/\./g, '')}`, 'node_modules', '@ai-nd-co', 'proxy-compacter');
    for (const d of ['bin', 'src']) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@ai-nd-co/proxy-compacter', version }));
    fs.writeFileSync(path.join(root, 'bin', 'proxy-compacter.mjs'), '// cli');
    fs.writeFileSync(path.join(root, 'src', 'proxy.mjs'), `// proxy ${version}\nimport { x } from './trigger.mjs';\n`);
    fs.writeFileSync(path.join(root, 'src', 'trigger.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(root, 'src', 'compactor.mjs'), '// compactor\n');
    fs.mkdirSync(path.join(root, 'node_modules', 'junk'), { recursive: true });
    return root;
  };
  const ctx = fakeOs(t, 'win32', { home, env });
  ctx.answers.push('k');
  const configFile = path.join(home, 'Roaming', 'proxy-compacter', 'config.json');
  ctx.setConfigFile(configFile);
  const dataDir = path.join(home, 'Local', 'proxy-compacter');
  const copies = path.join(dataDir, 'package-copy');
  // the CLI being run is the package's own bin, as in defaultCtx
  const install = async (root) => { ctx.pkgRoot = root; ctx.cliPath = path.join(root, 'bin', 'proxy-compacter.mjs'); ctx.calls.length = 0; assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 0, outText(ctx)); };
  const launcher = () => fs.readFileSync(path.join(dataDir, 'launch.vbs')).subarray(2).toString('utf16le');

  // the copy the config names: <dataDir>/package-copy/<version>-<random>/bin/proxy-compacter.mjs
  const copyOf = () => { const c = JSON.parse(fs.readFileSync(configFile, 'utf8')).cliPath; return { cli: c, dir: path.dirname(path.dirname(c)) }; };
  const listCopies = () => (fs.existsSync(copies) ? fs.readdirSync(copies).sort() : []);

  await install(pkg('1.0.0'));
  const c1 = copyOf();
  assert.equal(path.dirname(c1.dir), copies);
  assert.match(path.basename(c1.dir), /^1\.0\.0-[0-9a-f]{8}$/);
  assert.ok(launcher().includes(`""${c1.cli}""`), 'the registered launcher starts the copy');
  assert.ok(!launcher().includes('_npx'), 'never the cache');
  assert.match(fs.readFileSync(path.join(c1.dir, 'src', 'proxy.mjs'), 'utf8'), /^\/\/ proxy 1\.0\.0\n/);
  assert.ok(fs.existsSync(c1.cli));
  assert.ok(!fs.existsSync(path.join(c1.dir, 'node_modules')), 'only the package files');
  assert.deepEqual(listCopies(), [path.basename(c1.dir)], 'no staging directory left');
  assert.match(outText(ctx), /copied the package out of the package cache/);
  // the cache cleaned up: the service still has its copy
  fs.rmSync(path.join(home, 'npm-cache'), { recursive: true, force: true });
  ctx.calls.length = 0;
  await main(['doctor'], ctx);
  assert.doesNotMatch(outText(ctx), /proxy-compacter .* no longer exists/);

  // the same version again: a new copy; the one the old service ran from goes once the new service answers
  await install(pkg('1.0.0'));
  const c2 = copyOf();
  assert.notEqual(c2.dir, c1.dir);
  assert.deepEqual(listCopies(), [path.basename(c2.dir)]);
  // a copy that cannot be made leaves the running service and its copy as they were
  const broken = pkg('1.0.1');
  fs.rmSync(path.join(broken, 'src'), { recursive: true });
  ctx.pkgRoot = broken; ctx.cliPath = path.join(broken, 'bin', 'proxy-compacter.mjs'); ctx.calls.length = 0;
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 1);
  assert.match(outText(ctx), /src is missing: cannot copy the package out of the package cache/);
  assert.equal(copyOf().cli, c2.cli);
  assert.ok(!ctx.calls.some((c) => c[0] === 'POST stop'), 'the running service was not stopped');
  assert.deepEqual(listCopies(), [path.basename(c2.dir)], 'no half copy left');
  // a package without its proxy fails after staging began: same outcome
  const noProxy = pkg('1.0.3');
  fs.rmSync(path.join(noProxy, 'src', 'proxy.mjs'));
  ctx.pkgRoot = noProxy; ctx.cliPath = path.join(noProxy, 'bin', 'proxy-compacter.mjs'); ctx.calls.length = 0;
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 1);
  assert.match(outText(ctx), /proxy\.mjs is missing/);
  assert.equal(copyOf().cli, c2.cli);
  assert.deepEqual(listCopies(), [path.basename(c2.dir)], 'the staging directory is removed');
  // a module the proxy imports is missing, or the package holds a link: refused the same way, the old service untouched
  const noDep = pkg('1.0.4');
  fs.rmSync(path.join(noDep, 'src', 'trigger.mjs'));
  const linked = pkg('1.0.5');
  fs.writeFileSync(path.join(home, 'elsewhere.mjs'), '');
  fs.symlinkSync(path.join(home, 'elsewhere.mjs'), path.join(linked, 'src', 'extra.mjs'));
  for (const [root, why] of [[noDep, /trigger\.mjs is missing/], [linked, /extra\.mjs is a link/]]) {
    ctx.pkgRoot = root; ctx.cliPath = path.join(root, 'bin', 'proxy-compacter.mjs'); ctx.calls.length = 0;
    assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 1);
    assert.match(outText(ctx), why);
    assert.ok(!ctx.calls.some((c) => c[0] === 'POST stop'), 'the running service was not stopped');
    assert.equal(copyOf().cli, c2.cli);
    assert.deepEqual(listCopies(), [path.basename(c2.dir)]);
  }
  // install run from the registered copy itself: it stays registered, and stays
  await install(c2.dir);
  assert.equal(copyOf().cli, path.join(c2.dir, 'bin', 'proxy-compacter.mjs'));
  assert.ok(fs.existsSync(c2.cli), 'the copy the service starts is not deleted');
  // installed from a stable place (a global install): it is registered as it is, and the copies go
  const global = path.join(home, 'global', 'proxy-compacter');
  await install(global);
  assert.equal(copyOf().cli, path.join(global, 'bin', 'proxy-compacter.mjs'));
  assert.ok(launcher().includes(`""${path.join(global, 'bin', 'proxy-compacter.mjs')}""`));
  assert.ok(!fs.existsSync(copies));

  // doctor names a CLI that is gone
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.writeFileSync(configFile, JSON.stringify({ ...cfg, cliPath: c1.cli }));
  ctx.calls.length = 0;
  assert.equal(await main(['doctor'], ctx), 1);
  assert.match(outText(ctx), /\[FAIL\] the service's proxy-compacter .* no longer exists/);

  // a purge deletes only the marked copies: a directory there the installer did not write stays
  await install(pkg('1.0.2'));
  const c3 = copyOf();
  fs.mkdirSync(path.join(copies, 'mine'));
  fs.writeFileSync(path.join(copies, 'mine', 'keep.txt'), 'x');
  // nor a link someone put there, even to a directory that looks like a copy (a junction needs no privilege on Windows)
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, '.proxy-compacter-copy'), '');
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'y');
  fs.symlinkSync(outside, path.join(copies, 'lnk'), 'junction');
  assert.equal(await main(['uninstall', '--purge'], ctx), 0, outText(ctx));
  assert.ok(!fs.existsSync(c3.dir));
  assert.equal(fs.readFileSync(path.join(copies, 'mine', 'keep.txt'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'y');
  assert.ok(fs.lstatSync(path.join(copies, 'lnk')).isSymbolicLink(), 'the link itself stays too');
});

test('uninstall --purge: a copy that cannot be inspected stops the purge, and the config stays for a retry', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions that bind (not root)' }, async (t) => {
  const home = tmp(t);
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' };
  const ctx = fakeOs(t, 'win32', { home, env });
  ctx.answers.push('k');
  const configFile = path.join(home, 'Roaming', 'proxy-compacter', 'config.json');
  ctx.setConfigFile(configFile);
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], ctx), 0, outText(ctx));
  const locked = path.join(home, 'Local', 'proxy-compacter', 'package-copy', '1.0.0-deadbeef');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, '.proxy-compacter-copy'), '');
  fs.chmodSync(locked, 0o000);
  t.after(() => { try { fs.chmodSync(locked, 0o700); } catch {} });
  ctx.calls.length = 0;
  assert.equal(await main(['uninstall', '--purge'], ctx), 1);
  assert.match(outText(ctx), /could not delete .*1\.0\.0-deadbeef.*nothing else was purged/);
  assert.ok(fs.existsSync(configFile), 'the config stays, so a second purge finds the copies');
  fs.chmodSync(locked, 0o700);
  assert.equal(await main(['uninstall', '--purge'], ctx), 0, outText(ctx));
  assert.ok(!fs.existsSync(locked) && !fs.existsSync(configFile));
});

test('inPackageCache: npx, pnpm dlx and bunx caches; a global install or a checkout is not one', () => {
  for (const d of ['/home/u/.npm/_npx/0a1b/node_modules/@ai-nd-co/proxy-compacter', 'C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\@ai-nd-co\\proxy-compacter',
    '/home/u/.cache/pnpm/dlx/abc/node_modules/@ai-nd-co/proxy-compacter', '/home/u/.bun/install/cache/@ai-nd-co/proxy-compacter@1.0.0',
    'C:\\Users\\u\\AppData\\Local\\pnpm-cache\\dlx\\abc\\node_modules\\@ai-nd-co\\proxy-compacter']) assert.ok(inPackageCache(d), d);
  assert.ok(inPackageCache('C:\\Users\\u\\AppData\\Local\\Temp\\bunx-1000-@ai-nd-co\\proxy-compacter@next\\node_modules\\@ai-nd-co\\proxy-compacter', ['C:\\Windows\\Temp', 'C:\\Users\\u\\AppData\\Local\\Temp']), 'TMP and TEMP differ: either root counts');
  for (const d of ['/usr/lib/node_modules/@ai-nd-co/proxy-compacter', 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@ai-nd-co\\proxy-compacter', '/home/u/src/proxy-compacter', '/srv/dlx/tools/node_modules/@ai-nd-co/proxy-compacter', '/work/bunx-tools/proxy-compacter', undefined])
    assert.ok(!inPackageCache(d, ['/tmp']), String(d));
  assert.ok(inPackageCache('/tmp/bunx-1000-@ai-nd-co/proxy-compacter@next/node_modules/@ai-nd-co/proxy-compacter', ['/tmp/']), 'bunx right in the temp directory (a trailing separator on the root)');
});

test('start, stop and restart never act on a service of the same name this config did not register (a hand-written unit)', async (t) => {
  const home = tmp(t);
  const unitDir = path.join(home, 'cfg', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const hand = '[Service]\nEnvironmentFile=%h/.config/proxy-compacter/env\nExecStart=/usr/bin/node src/proxy.mjs\n';
  fs.writeFileSync(path.join(unitDir, 'proxy-compacter.service'), hand);
  // a leftover config whose service name now belongs to that unit
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ port: await freePort(), backend: 'claude-cli', dataDir: path.join(home, 'data'), service: { name: 'proxy-compacter', kind: 'systemd' } }));
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') } });
  for (const cmd of ['stop', 'start', 'restart']) {
    assert.equal(await main([cmd, '--config', configFile], ctx), 1, cmd);
    assert.match(outText(ctx), new RegExp(`proxy-compacter ${cmd}: service proxy-compacter was not installed from .*config\\.json; not started or stopped from it`));
  }
  assert.deepEqual(cmds(ctx, 'systemctl'), [], 'not one systemctl call');
  assert.equal(fs.readFileSync(path.join(unitDir, 'proxy-compacter.service'), 'utf8'), hand);
  // with no service at all: refused too, nothing run
  fs.rmSync(path.join(unitDir, 'proxy-compacter.service'));
  assert.equal(await main(['stop', '--config', configFile], ctx), 1);
  assert.match(outText(ctx), /service proxy-compacter is not registered/);
  assert.deepEqual(cmds(ctx, 'systemctl'), []);
});

test('uninstall --purge with this config running in the foreground (`run`, no service): stops it gracefully before deleting anything', async (t) => {
  const home = tmp(t);
  const port = await freePort();
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  const dataDir = path.join(home, 'data', 'proxy-compacter');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, port, backend: 'claude-cli', dataDir, service: { name: 'proxy-compacter', kind: 'systemd' } }));
  const p = await runProxy(t, ['--config', configFile], { ...process.env, UPSTREAM: 'http://127.0.0.1:9', HOME: home });
  await until(async () => (await get(port, '/_proxy-compacter/health'))?.status === 200);
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') } });
  ctx.alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(await main(['uninstall', '--purge'], ctx), 0, outText(ctx));
  // the process itself, not the child 'close' event, which on Windows can follow the exit by a moment
  assert.equal(ctx.alive(p.proc.pid), false, 'the proxy had exited when uninstall returned');
  await p.exited;
  assert.equal(p.code, 0);
  assert.match(p.log, /control stop: no new connections/);
  assert.ok(!fs.existsSync(configFile) && !fs.existsSync(path.join(dataDir, 'store')));
});

test('uninstall --purge refuses while this config\'s proxy runs and cannot be stopped; nothing is deleted', async (t) => {
  const home = tmp(t);
  const port = await freePort();
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  const dataDir = path.join(home, 'data', 'proxy-compacter');
  fs.mkdirSync(path.join(dataDir, 'store'), { recursive: true });
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ port, backend: 'claude-cli', dataDir }));
  // answers as this config's proxy, but its control file is gone: it cannot be asked to stop
  const srv = http.createServer((q, s) => s.end(JSON.stringify({ name: 'proxy-compacter', pid: 999999, port, controlFile: path.join(dataDir, 'control.json') })));
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  t.after(() => srv.close());
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') } });
  assert.equal(await main(['uninstall', '--purge'], ctx), 1);
  assert.match(outText(ctx), /a proxy of this config still runs on 127\.0\.0\.1:\d+ .* could not be stopped; stop it, then purge/);
  assert.ok(fs.existsSync(configFile) && fs.existsSync(path.join(dataDir, 'store')));
});

test('Windows: a second config with the default service name never takes over the first one\'s task or launcher', async (t) => {
  const home = tmp(t);
  const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), USERNAME: 'u' };
  const a = fakeOs(t, 'win32', { home, env });
  const cfgA = path.join(home, 'Roaming', 'proxy-compacter', 'config.json');
  a.setConfigFile(cfgA);
  a.answers.push('ka');
  assert.equal(await main(['install', '--backend', 'glm', '--port', String(await freePort())], a), 0, outText(a));
  const launcherA = path.join(home, 'Local', 'proxy-compacter', 'launch.vbs');
  const before = fs.readFileSync(launcherA);
  // the second config: same default name, same OS (the task "proxy-compacter" exists and runs A's launcher)
  const b = fakeOs(t, 'win32', { home, env });
  b.task = true;
  b.taskXml = utf16Text(path.join(home, 'Local', 'proxy-compacter', 'task.xml'));
  const cfgB = path.join(home, 'team', 'b.json');
  b.setConfigFile(cfgB);
  b.answers.push('kb');
  assert.equal(await main(['install', '--backend', 'glm', '--config', cfgB, '--port', String(await freePort())], b), 1);
  assert.match(outText(b), /a service named proxy-compacter exists that was not installed from .*b\.json/);
  assert.deepEqual(fs.readFileSync(launcherA), before, "A's launcher untouched");
  assert.ok(!cmds(b, 'schtasks').some((c) => c.startsWith('/Create') || c.startsWith('/End') || c.startsWith('/Delete')));
  // a task whose launcher (same path) starts another config is not this config's either
  fs.writeFileSync(launcherA, utf16(renderLauncher({ args: [NODE, CLI, 'run', '--config', cfgB] })));
  a.calls.length = 0;
  assert.equal(await main(['stop'], a), 1);
  assert.match(outText(a), /service proxy-compacter was not installed from .*config\.json; not started or stopped from it/);
  assert.ok(!cmds(a, 'schtasks').some((c) => c.startsWith('/End')));
});

test('GLM: each config file has its own key; purging one keeps the other\'s; a config that used the shared glm-key still runs and gets its own copy', async (t) => {
  const { keyFilesOf } = await import('../src/config.mjs');
  assert.deepEqual(keyFilesOf('/c/proxy-compacter/config.json', path.posix), { keyFile: '/c/proxy-compacter/glm-key', legacyKeyFile: null, clientKeyFile: '/c/proxy-compacter/client-key' });
  assert.deepEqual(keyFilesOf('/c/team/b.json', path.posix), { keyFile: '/c/team/b.glm-key', legacyKeyFile: '/c/team/glm-key', clientKeyFile: '/c/team/b.client-key' });
  const home = tmp(t);
  const dir = path.join(home, 'team');
  const env = { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const a = fakeOs(t, 'linux', { home, env });
  a.setConfigFile(path.join(dir, 'a.json'));
  a.answers.push('key-a');
  assert.equal(await main(['install', '--backend', 'glm', '--name', 'pa', '--config', path.join(dir, 'a.json'), '--port', String(await freePort())], a), 0, outText(a));
  const b = fakeOs(t, 'linux', { home, env });
  b.setConfigFile(path.join(dir, 'b.json'));
  b.answers.push('key-b');
  assert.equal(await main(['install', '--backend', 'glm', '--name', 'pb', '--config', path.join(dir, 'b.json'), '--port', String(await freePort())], b), 0, outText(b));
  assert.equal(b.asked.length, 1, "b is asked for its own key, not handed a's");
  assert.equal(await main(['uninstall', '--purge', '--config', path.join(dir, 'a.json')], a), 0, outText(a));
  assert.ok(!fs.existsSync(path.join(dir, 'a.glm-key')));
  assert.equal(fs.readFileSync(path.join(dir, 'b.glm-key'), 'utf8'), 'key-b\n', "b's key survives a's purge");
  await main(['uninstall', '--purge', '--config', path.join(dir, 'b.json')], b);
  // migration: a config named other.json that used the shared glm-key
  const legacy = fakeOs(t, 'linux', { home, env });
  const cfgL = path.join(dir, 'other.json');
  legacy.setConfigFile(cfgL);
  assert.ok(!fs.existsSync(dir), 'the emptied config directory went with the purge');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'glm-key'), 'shared-key\n', { mode: 0o600 });
  const port = await freePort();
  fs.writeFileSync(cfgL, JSON.stringify({ version: 1, port, backend: 'glm', dataDir: path.join(home, 'legacy-data'), service: { name: 'pl', kind: 'systemd' } }));
  // before a re-install, `run` still finds the shared key
  const p = await runProxy(t, ['--config', cfgL], { ...process.env, UPSTREAM: 'http://127.0.0.1:9', HOME: home, GLM_API_KEY: '' });
  await until(async () => (await get(port, '/_proxy-compacter/health'))?.status === 200);
  assert.doesNotMatch(p.log, /GLM_API_KEY not set/);
  const tok = JSON.parse(fs.readFileSync(path.join(home, 'legacy-data', 'control.json'), 'utf8')).token;
  await get(port, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': tok } });
  await p.exited;
  assert.equal(await main(['install', '--config', cfgL, '--port', String(await freePort())], legacy), 0, outText(legacy));
  assert.equal(legacy.asked.length, 0, 'not asked again');
  assert.equal(fs.readFileSync(path.join(dir, 'other.glm-key'), 'utf8'), 'shared-key\n');
  assertMode(path.join(dir, 'other.glm-key'), 0o600);
  assert.ok(fs.existsSync(path.join(dir, 'glm-key')), 'the shared key stays for whoever else uses it');
  assert.equal(await main(['uninstall', '--purge', '--config', cfgL], legacy), 0);
  assert.ok(!fs.existsSync(path.join(dir, 'other.glm-key')) && fs.existsSync(path.join(dir, 'glm-key')));
});

// a real `run` proxy of `configFile` whose upstream holds every answer for `holdMs`
async function drainingProxy(t, home, holdMs) {
  const up = http.createServer((q, s) => { q.resume(); s.writeHead(200); s.write('a'); setTimeout(() => s.end('b'), holdMs); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => { up.closeAllConnections(); up.close(); });
  const port = await freePort();
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  const dataDir = path.join(home, 'data', 'proxy-compacter');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, port, backend: 'claude-cli', dataDir }));
  const p = await runProxy(t, ['--config', configFile], { ...process.env, UPSTREAM: `http://127.0.0.1:${up.address().port}`, HOME: home });
  await until(async () => (await get(port, '/_proxy-compacter/health'))?.status === 200);
  const key = fs.readFileSync(path.join(path.dirname(configFile), 'client-key'), 'utf8').trim();
  const open = get(port, '/v1/other', { headers: { 'x-proxy-compacter-key': key } });
  await new Promise((r) => setTimeout(r, 150));
  // stopped: the listener closes at once, the open answer keeps the process draining
  const tok = JSON.parse(fs.readFileSync(path.join(dataDir, 'control.json'), 'utf8')).token;
  assert.equal((await get(port, '/_proxy-compacter/stop', { method: 'POST', headers: { 'x-proxy-compacter-token': tok } })).status, 202);
  await until(async () => (await get(port, '/_proxy-compacter/health')) === null);
  const ctx = fakeOs(t, 'linux', { home, env: { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') } });
  ctx.alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return { p, ctx, configFile, dataDir, open };
}

test('uninstall --purge waits for a proxy that is draining (listener closed, process alive) before deleting anything', async (t) => {
  const home = tmp(t);
  const { p, ctx, configFile, dataDir, open } = await drainingProxy(t, home, 1200);
  assert.equal(await main(['uninstall', '--purge'], ctx), 0, outText(ctx));
  assert.equal(ctx.alive(p.proc.pid), false, 'the process had exited when the purge ran');
  assert.equal((await open).body, 'ab', 'its open answer finished');
  await p.exited;
  assert.match(p.log, /stopped: drained/);
  assert.ok(!fs.existsSync(configFile) && !fs.existsSync(path.join(dataDir, 'store')));
});

test('uninstall --purge refuses while a draining proxy outlives the wait; nothing is deleted', async (t) => {
  const home = tmp(t);
  const { p, ctx, configFile, dataDir, open } = await drainingProxy(t, home, 2500);
  ctx.stopWaitMs = 300;
  assert.equal(await main(['uninstall', '--purge'], ctx), 1);
  assert.match(outText(ctx), /a proxy of this config still runs .* could not be stopped; stop it, then purge/);
  assert.ok(fs.existsSync(configFile) && fs.existsSync(path.join(dataDir, 'store')));
  await open;
  await p.exited;   // Windows cannot delete the folder while the proxy still has its files open
});

test('start/restart/status: another config\'s proxy on this port is a conflict naming it, never "already running"', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const port = await freePort();
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  ctx.setConfigFile(path.join(home, 'cfg', 'proxy-compacter', 'config.json'));
  assert.equal(await main(['install', '--port', String(port)], ctx), 0, outText(ctx));
  assert.equal(await main(['stop'], ctx), 0, outText(ctx));
  const other = http.createServer((q, s) => s.end(JSON.stringify({ name: 'proxy-compacter', pid: 77, port, controlFile: '/elsewhere/control.json', config: '/elsewhere/team.json' })));
  await new Promise((r) => other.listen(port, '127.0.0.1', r));
  t.after(() => other.close());
  for (const cmd of ['start', 'restart']) {
    ctx.calls.length = 0;
    assert.equal(await main([cmd], ctx), 1, cmd);
    assert.match(outText(ctx), new RegExp(`port ${port} is held by another proxy-compacter \\(/elsewhere/team\\.json\\), not this config's`), cmd);
    assert.doesNotMatch(outText(ctx), /already running/);
    assert.ok(!cmds(ctx, 'systemctl').some((c) => c.includes('restart')), `${cmd}: the service was not started into a taken port`);
  }
  ctx.calls.length = 0;
  assert.equal(await main(['status'], ctx), 3);
  assert.match(outText(ctx), /not answering on .*; the port is held by another proxy-compacter \(\/elsewhere\/team\.json\)/);
});

test('start/restart of an install from before client keys: the key is made before the service starts, and its proof is awaited', { skip: posixFlow }, async (t) => {
  const home = tmp(t);
  fakeBin(path.join(home, 'bin'), 'claude');
  const env = { PATH: path.join(home, 'bin'), XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_DATA_HOME: path.join(home, 'data') };
  const ctx = fakeOs(t, 'linux', { home, env });
  const configFile = path.join(home, 'cfg', 'proxy-compacter', 'config.json');
  ctx.setConfigFile(configFile);
  ctx.healthWaitMs = 1500;
  assert.equal(await main(['install', '--port', String(await freePort())], ctx), 0, outText(ctx));
  const keyFile = path.join(home, 'cfg', 'proxy-compacter', 'client-key');
  for (const cmd of ['start', 'restart']) {
    assert.equal(await main(['stop'], ctx), 0, outText(ctx));
    fs.rmSync(keyFile);
    ctx.calls.length = 0;
    assert.equal(await main([cmd], ctx), 0, `${cmd}: ${outText(ctx)}`);
    assert.equal(ctx.keyAtStart, true, `${cmd}: the key existed when the service started`);
    assert.match(outText(ctx), /client key saved to .*client-key/);
    assert.match(outText(ctx), /running on http:\/\/127\.0\.0\.1:\d+ \(pid 4242\)/);
  }
});
