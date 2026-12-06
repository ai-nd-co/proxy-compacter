// The per-user service on each OS: a systemd --user unit (Linux), a launchd LaunchAgent (macOS), a Task Scheduler task
// started at logon (Windows; no administrator rights). Every OS command goes through `ctx.exec(cmd, args)`, so tests run
// each platform's layer with the commands recorded instead of run.
import fs from 'node:fs';
import { pathOf } from './config.mjs';

export const DEFAULT_NAME = 'proxy-compacter';
export const validName = (n) => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(n);
export const serviceKind = (platform) => ({ linux: 'systemd', darwin: 'launchd', win32: 'schtasks' })[platform] || null;
export const launchdLabel = (name) => `io.github.ai-nd-co.${name}`;
// Below the systemd/launchd stop timeouts: the proxy drains open requests for COMPACT_DRAIN_MS (75 s by default).
export const STOP_TIMEOUT_S = 90;
// In every file this installer writes: a service file without it (a hand-written unit of the same name) is never
// overwritten or removed.
export const MARKER = 'Written by `proxy-compacter install`';

// --- file contents -------------------------------------------------------------------------------------------------
// systemd: every argument double-quoted; `\` and `"` escaped, `%` (specifiers) doubled. A `$` is refused: systemd
// expands variables in the arguments but not in the executable's path, so no one escape fits both.
export const systemdQuote = (a) => `"${String(a).replace(/[\\"]/g, (c) => `\\${c}`).replace(/%/g, '%%')}"`;
export function renderUnit({ args, description = 'Claude Code compaction proxy (proxy-compacter)' }) {
  if (args.some((a) => /[\n\r]/.test(a))) throw new Error('a service argument contains a line break');
  if (args.some((a) => a.includes('$'))) throw new Error(`a path contains "$", which systemd would expand: ${args.find((a) => a.includes('$'))}`);
  return [
    `# ${MARKER}; removed by \`proxy-compacter uninstall\`.`,
    '[Unit]',
    `Description=${description}`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${args.map(systemdQuote).join(' ')}`,
    'Restart=always',
    'RestartSec=2',
    `TimeoutStopSec=${STOP_TIMEOUT_S}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export const xmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
export function renderPlist({ label, args, errLog }) {
  const str = (s) => `<string>${xmlEscape(s)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    `<!-- ${MARKER} -->`,
    '<dict>',
    `  <key>Label</key>${str(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    ${str(a)}`),
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    `  <key>ExitTimeOut</key><integer>${STOP_TIMEOUT_S}</integer>`,
    '  <key>ProcessType</key><string>Background</string>',
    // the proxy writes its own log (--log-file); this catches only what happens before it opens it
    `  <key>StandardErrorPath</key>${str(errLog)}`,
    `  <key>StandardOutPath</key>${str(errLog)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// Windows command-line quoting for CreateProcess: every argument in double quotes, a run of backslashes before the
// closing quote doubled. Windows paths cannot contain a double quote; an argument with one is refused.
export function winQuote(a) {
  const s = String(a);
  if (/["\r\n]/.test(s)) throw new Error('a service argument contains a double quote or a line break');
  // WScript.Shell.Run expands %NAME% even inside quotes
  if (s.includes('%')) throw new Error(`a path contains "%", which Windows would expand: ${s}`);
  return `"${s.replace(/(\\+)$/, '$1$1')}"`;
}
// The launcher the task runs: wscript starts node with no console window and waits for it, so the task is "Running"
// while the proxy runs and Task Scheduler's restart-on-failure sees its exit code.
export function renderLauncher({ args }) {
  const line = args.map(winQuote).join(' ');
  return [
    `' ${MARKER}; removed by \`proxy-compacter uninstall\`.`,
    'Set sh = CreateObject("WScript.Shell")',
    `rc = sh.Run("${line.replace(/"/g, '""')}", 0, True)`,
    'WScript.Quit rc',
    '',
  ].join('\r\n');
}
export function renderTaskXml({ userId, command, args, description = `Claude Code compaction proxy (proxy-compacter). ${MARKER}.` }) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo><Description>${xmlEscape(description)}</Description></RegistrationInfo>`,
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(userId)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${xmlEscape(userId)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    `  <Actions Context="Author"><Exec><Command>${xmlEscape(command)}</Command><Arguments>${xmlEscape(args.join(' '))}</Arguments></Exec></Actions>`,
    '</Task>',
    '',
  ].join('\r\n');
}
// schtasks /XML and wscript both read UTF-16 with a byte-order mark (any path, whatever the code page)
export const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

// --- the service manager of each OS --------------------------------------------------------------------------------
const tail = (file, n) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n); } catch { return []; } };
const failed = (r, what) => {
  const why = String(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').slice(-3).join(' | ').slice(0, 400);
  return new Error(`${what} failed (exit ${r.status ?? 'none'})${why ? `: ${why}` : ''}`);
};
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rm = (f) => { try { fs.rmSync(f, { force: true }); return true; } catch { return false; } };
const readText = (f) => {
  let b;
  try { b = fs.readFileSync(f); } catch { return null; }
  return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString('utf16le') : b.toString('utf8');
};
const notOurs = (what) => new Error(`${what} exists and was not written by \`proxy-compacter install\` for this config; it is left as it is (choose another --name)`);

// `spec`: { name, args (the proxy command line), configFile, dataDir, logFile }. Returns the OS layer for `ctx.platform`.
// Every layer: register, start, stop, remove, registered, owned (registered by this installer for this config: a
// service of the same name that is not is never overwritten or removed), state, logs.
export function serviceLayer(ctx, spec) {
  const kind = serviceKind(ctx.platform);
  if (kind === 'systemd') return systemdLayer(ctx, spec);
  if (kind === 'launchd') return launchdLayer(ctx, spec);
  if (kind === 'schtasks') return schtasksLayer(ctx, spec);
  throw new Error(`unsupported platform ${ctx.platform}: run the proxy in the foreground with \`proxy-compacter run\``);
}

export function unitDir(ctx) {
  const p = pathOf(ctx);
  // PROXY_COMPACTER_SYSTEMD_DIR: a unit directory the user's systemd reads other than the default (tests use it)
  if (ctx.env.PROXY_COMPACTER_SYSTEMD_DIR) return ctx.env.PROXY_COMPACTER_SYSTEMD_DIR;
  const cfg = ctx.env.XDG_CONFIG_HOME && p.isAbsolute(ctx.env.XDG_CONFIG_HOME) ? ctx.env.XDG_CONFIG_HOME : p.join(ctx.home, '.config');
  return p.join(cfg, 'systemd', 'user');
}

function systemdLayer(ctx, spec) {
  const p = pathOf(ctx);
  const unit = `${spec.name}.service`;
  const file = p.join(unitDir(ctx), unit);
  const sc = (...a) => ctx.exec('systemctl', ['--user', ...a]);
  const must = (r, what) => { if (r.status !== 0) throw failed(r, what); return r; };
  const owned = () => { const t = readText(file); return t != null && t.includes(MARKER) && t.includes(systemdQuote(spec.configFile)); };
  return {
    kind: 'systemd', file, owned,
    register() {
      if (fs.existsSync(file) && !owned()) throw notOurs(file);
      fs.mkdirSync(p.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderUnit({ args: spec.args }));
      must(sc('daemon-reload'), 'systemctl --user daemon-reload (a user systemd session is needed; on a machine without a login session run `loginctl enable-linger`)');
      must(sc('enable', unit), `systemctl --user enable ${unit}`);
    },
    start() { must(sc('restart', unit), `systemctl --user restart ${unit}`); },
    stop() { must(sc('stop', unit), `systemctl --user stop ${unit}`); },
    remove() {
      if (!fs.existsSync(file)) return false;
      if (!owned()) throw notOurs(file);
      sc('stop', unit); sc('disable', unit);
      rm(file);
      sc('daemon-reload'); sc('reset-failed', unit);
      return true;
    },
    registered: () => fs.existsSync(file),
    state() {
      if (!fs.existsSync(file)) return 'not installed';
      const active = String(sc('is-active', unit).stdout || '').trim() || 'unknown';
      const enabled = String(sc('is-enabled', unit).stdout || '').trim() || 'unknown';
      return `${active} (${enabled})`;
    },
    logs(n) {
      const r = ctx.exec('journalctl', ['--user', '-u', unit, '-n', String(n), '--no-pager', '-o', 'cat']);
      return r.status === 0 ? String(r.stdout || '').split('\n').filter(Boolean) : [];
    },
  };
}

function launchdLayer(ctx, spec) {
  const p = pathOf(ctx);
  const label = launchdLabel(spec.name);
  const file = p.join(ctx.home, 'Library', 'LaunchAgents', `${label}.plist`);
  const domain = `gui/${ctx.uid}`;
  const lc = (...a) => ctx.exec('launchctl', a);
  const owned = () => { const t = readText(file); return t != null && t.includes(MARKER) && t.includes(`<string>${xmlEscape(spec.configFile)}</string>`); };
  return {
    kind: 'launchd', file, label, owned,
    register() {
      if (fs.existsSync(file) && !owned()) throw notOurs(file);
      fs.mkdirSync(p.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderPlist({ label, args: spec.args, errLog: p.join(spec.dataDir, 'launchd.log') }));
    },
    start() {
      lc('bootout', `${domain}/${label}`); // a loaded copy would keep the old arguments
      lc('enable', `${domain}/${label}`);
      // right after a bootout the old job can still be unloading (bootstrap fails with an I/O error): retried
      let r;
      for (let i = 0; i < 5; i++) { r = lc('bootstrap', domain, file); if (r.status === 0) return; (ctx.sleepSync || sleepSync)(1000); }
      throw failed(r, `launchctl bootstrap ${domain}`);
    },
    // bootout sends SIGTERM and waits up to ExitTimeOut; KeepAlive does not restart a booted-out job
    stop() { const r = lc('bootout', `${domain}/${label}`); if (r.status !== 0 && lc('print', `${domain}/${label}`).status === 0) throw failed(r, 'launchctl bootout'); },
    remove() {
      if (!fs.existsSync(file)) return false;
      if (!owned()) throw notOurs(file);
      lc('bootout', `${domain}/${label}`);
      rm(file);
      return true;
    },
    registered: () => fs.existsSync(file),
    state() {
      if (!fs.existsSync(file)) return 'not installed';
      const r = lc('print', `${domain}/${label}`);
      if (r.status !== 0) return 'not loaded';
      return `${/^\s*state = (\S+)/m.exec(String(r.stdout || ''))?.[1] || 'loaded'}`;
    },
    logs: (n) => tail(spec.logFile, n),
  };
}

function schtasksLayer(ctx, spec) {
  const p = pathOf(ctx);
  const launcher = p.join(spec.dataDir, 'launch.vbs');
  const xml = p.join(spec.dataDir, 'task.xml');
  const startupDir = p.join(ctx.env.APPDATA || p.join(ctx.home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  const startupFile = p.join(startupDir, `${spec.name}.vbs`);
  const st = (...a) => ctx.exec('schtasks', a);
  const hasTask = () => st('/Query', '/TN', spec.name).status === 0;
  const launch = () => ctx.spawnDetached('wscript.exe', ['//B', '//Nologo', launcher]);
  const wscriptArgs = ['//B', '//Nologo', winQuote(launcher)];
  // the task runs this config's launcher; a Startup entry is this config's launcher
  // the task runs this data directory's launcher, and that launcher starts this config
  const launcherOwned = () => { const t = readText(launcher); return t != null && t.includes(MARKER) && t.includes(spec.configFile); };
  const taskOwned = () => { const r = st('/Query', '/TN', spec.name, '/XML'); const t = String(r.stdout || ''); return r.status === 0 && t.includes(MARKER) && (t.includes(launcher) || t.includes(xmlEscape(launcher))) && launcherOwned(); };
  const startupOwned = () => { const t = readText(startupFile); return t != null && t.includes(MARKER) && t.includes(spec.configFile); };
  const owned = () => (hasTask() ? taskOwned() : true) && (fs.existsSync(startupFile) ? startupOwned() : true);
  return {
    kind: 'schtasks', file: xml, startupFile, owned,
    // A logon task for the current user needs no administrator rights. Where a policy refuses it anyway, the same
    // launcher goes into the user's Startup folder instead (started at logon, not restarted after a crash).
    register() {
      if (hasTask() && !taskOwned()) throw notOurs(`task "${spec.name}"`);
      if (fs.existsSync(startupFile) && !startupOwned()) throw notOurs(startupFile);
      fs.mkdirSync(spec.dataDir, { recursive: true });
      fs.writeFileSync(launcher, utf16(renderLauncher({ args: spec.args })));
      const userId = ctx.env.USERDOMAIN ? `${ctx.env.USERDOMAIN}\\${ctx.env.USERNAME}` : String(ctx.env.USERNAME || '');
      fs.writeFileSync(xml, utf16(renderTaskXml({ userId, command: 'wscript.exe', args: wscriptArgs })));
      const r = st('/Create', '/TN', spec.name, '/XML', xml, '/F');
      if (r.status === 0) { rm(startupFile); return 'schtasks'; }
      ctx.warn?.(`${failed(r, 'schtasks /Create').message}; using the Startup folder instead`);
      fs.mkdirSync(startupDir, { recursive: true });
      fs.copyFileSync(launcher, startupFile);
      return 'startup';
    },
    start() {
      if (hasTask()) { const r = st('/Run', '/TN', spec.name); if (r.status !== 0) throw failed(r, 'schtasks /Run'); return; }
      if (fs.existsSync(startupFile)) { launch(); return; }
      throw new Error(`no task "${spec.name}" and no Startup entry: run \`proxy-compacter install\``);
    },
    // Task Scheduler's End is a hard kill and Windows has no SIGTERM: the caller stops the proxy through its control
    // endpoint first (graceful drain); End then only clears the task's state.
    stop() { if (hasTask()) st('/End', '/TN', spec.name); },
    remove() {
      const task = hasTask();
      if (task && !taskOwned()) throw notOurs(`task "${spec.name}"`);
      if (fs.existsSync(startupFile) && !startupOwned()) throw notOurs(startupFile);
      if (task) { st('/End', '/TN', spec.name); const r = st('/Delete', '/TN', spec.name, '/F'); if (r.status !== 0) throw failed(r, 'schtasks /Delete'); }
      const startup = fs.existsSync(startupFile);
      rm(startupFile); rm(launcher); rm(xml);
      return task || startup;
    },
    registered: () => hasTask() || fs.existsSync(startupFile),
    state() {
      const r = st('/Query', '/TN', spec.name, '/FO', 'LIST');
      if (r.status === 0) return `task ${/^Status:\s*(.+)$/m.exec(String(r.stdout || ''))?.[1]?.trim() || 'registered'}`;
      return fs.existsSync(startupFile) ? 'Startup folder entry' : 'not installed';
    },
    logs: (n) => tail(spec.logFile, n),
  };
}

// A file or directory readable by the user alone: mode 600/700, or on Windows an ACL with inheritance removed and
// full control for the user only (a directory's is inherited by what is created in it, so a secret written there is
// never readable by others, not even for a moment). Throws when that cannot be set.
export function restrictToUser(ctx, target, { dir = false } = {}) {
  if (ctx.platform !== 'win32') { fs.chmodSync(target, dir ? 0o700 : 0o600); return; }
  const user = ctx.env.USERNAME;
  if (!user) throw new Error(`USERNAME is not set; cannot restrict ${target} to this user`);
  const r = ctx.exec('icacls', [target, '/inheritance:r', '/grant:r', `${user}:${dir ? '(OI)(CI)F' : 'F'}`]);
  if (r.status !== 0) throw failed(r, `icacls ${target}`);
}
