// Summariser backends: who writes the notes. One interface for all of them:
//
//   backend.complete({ system, messages, maxOutput, timeoutMs }) -> { text, thinkingText?, usage?, stop }
//   backend.{ name, model, label, contextTokens, supportsThinking }
//
// `glm` is the HTTP Messages call in compactor.mjs (fetchJson), unchanged: its complete() is built there
// (glmBackend). The others here run the person's own CLI, with their own login, in print mode:
//
//   claude-cli  `claude -p --output-format json`, system prompt from a file, no tools, no MCP servers, no settings
//               files (which could route it back through this proxy), no session saved
//   codex-cli   `codex exec --sandbox read-only --json -o <file> --ephemeral --disable shell_tool --disable
//               unified_exec` in an empty directory: no command tool, no session saved
//   agy-cli     Google Antigravity's `agy --print` with an agent of its own that has no tools; agy always saves the
//               run, so what it saved is removed after each call
//
// Each call gets its own empty working directory (mode 700, removed afterwards: it holds the prompt), the prompt on
// stdin, a minimal environment (childEnv: what the CLI needs to start and find its own login, no credentials of this
// process), and the call's deadline; at the deadline the child's whole process group is killed by pid. Nothing limits
// the backend's thinking: no effort, thinking or output-token setting is passed unless the operator sets one.
// Failures are thrown as errors with a category `code` (CLI_TIMEOUT, CLI_EXIT, CLI_AUTH, CLI_QUOTA, CLI_BAD_OUTPUT,
// CLI_ERROR, CLI_SPAWN, CLI_SETUP) and never carry the child's output, which may quote the material. The isolation flags are
// required: a CLI whose help does not list them is refused (CLI_SETUP) before any conversation text is sent.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLI_BACKENDS = ['claude-cli', 'codex-cli', 'agy-cli'];
export const BACKEND_NAMES = ['glm', ...CLI_BACKENDS];
// the context window assumed when none is configured: a Sonnet-class or GPT-5-class model's
export const DEFAULT_CONTEXT_TOKENS = { 'claude-cli': 200000, 'codex-cli': 200000, 'agy-cli': 200000 };
export const DEFAULT_MODEL = { 'claude-cli': 'sonnet', 'codex-cli': null, 'agy-cli': null };
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const KILL_GRACE_MS = 3000;

// The chunk size (material tokens, compactor's estimate) one call may carry so the call fits the backend's window:
// room is kept for the prompt's own text and for the answer with its thinking. Infinity when the window is unknown.
export const PROMPT_RESERVE_TOKENS = 16000, OUTPUT_RESERVE_TOKENS = 64000;
export function fitChunkTokens(contextTokens) {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(4000, Math.floor((contextTokens - PROMPT_RESERVE_TOKENS - OUTPUT_RESERVE_TOKENS) * 0.85));
}

export const backendError = (code, message, extra = {}) => Object.assign(new Error(message), { name: 'BackendError', code, ...extra });

// --- the prompt as text ------------------------------------------------------------------------------------------
// A CLI takes one prompt, not a message list: the messages are rendered in order, each turn under a role line. A
// single user message (layout 1) is its own text. Tool calls and results (layout 2/3 excerpts) become labelled text.
const flatten = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? b.text : `[${b?.type || 'unknown'} block]`)).join('\n') : '');
export function renderMessages(messages) {
  if (!Array.isArray(messages)) return '';
  if (messages.length === 1 && messages[0]?.role === 'user' && typeof messages[0].content === 'string') return messages[0].content;
  return messages.map((m) => {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m.content) ? m.content : []);
    const body = blocks.map((b) => {
      if (b?.type === 'text') return b.text;
      if (b?.type === 'tool_use') return `[tool call: ${b.name}]\n${JSON.stringify(b.input ?? {})}`;
      if (b?.type === 'tool_result') return `[tool result${b.is_error ? ', error' : ''}]\n${flatten(b.content)}`;
      return `[${b?.type || 'unknown'} block]`;
    }).join('\n\n');
    return `[[${m.role === 'assistant' ? 'assistant' : 'user'} turn]]\n${body}`;
  }).join('\n\n');
}

// --- finding and spawning the binary -----------------------------------------------------------------------------
// No shell: the binary is found on PATH here and spawned with an argument array. On Windows an npm `.cmd` shim is
// read for the script it starts, which is then run with this node; any other `.cmd`/`.bat` goes through cmd.exe with
// every argument quoted, and an argument cmd.exe could misread (a quote, %, a line break) is refused.
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isExec = (p, platform) => {
  if (!isFile(p)) return false;
  if (platform === 'win32') return true;
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
};
// Windows: a bare name tries PATHEXT's extensions only (npm also writes an extensionless sh launcher next to the .cmd,
// which Windows cannot start); a name with an extension is taken as it is. A path is made absolute here, as the child
// runs in its own directory.
export function findOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const win = platform === 'win32';
  const pathext = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const exts = !win ? [''] : (path.extname(name) ? [''] : pathext);
  const withExt = (base) => [...new Set(exts.flatMap((e) => [base + e.toLowerCase(), base + e]))];
  if (/[\\/]/.test(name)) return withExt(path.resolve(name)).find((p) => isExec(p, platform)) || null;
  const dirs = String((win ? env.Path ?? env.PATH : env.PATH) || '').split(win ? ';' : ':').map((d) => d.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const d of dirs) for (const p of withExt(path.resolve(d, name))) if (isExec(p, platform)) return p;
  return null;
}
// the script an npm cmd-shim starts: `"%dp0%\node_modules\pkg\cli.js" %*` (also %~dp0), or the native executable
// a package's bin names (Claude Code 2.1 declares bin/claude.exe)
export function shimScript(cmdPath) {
  let text;
  try { text = fs.readFileSync(cmdPath, 'utf8'); } catch { return null; }
  const m = /"%~?dp0%?\\([^"%]+?\.(?:c|m)?js|[^"%]+?\.exe)"/i.exec(text);
  if (!m) return null;
  const script = path.join(path.dirname(cmdPath), ...m[1].split('\\'));
  return isFile(script) ? script : null;
}
// A batch file that is not an npm shim would need cmd.exe, a shell: it is refused, and the binary is set to the .exe or
// the script itself (COMPACT_CLAUDE_BIN, COMPACT_CODEX_BIN, COMPACT_AGY_BIN).
export function resolveCommand(bin, args, { env = process.env, platform = process.platform } = {}) {
  const found = findOnPath(bin, { env, platform });
  if (!found) throw backendError('CLI_SPAWN', `${bin}: not found on PATH`);
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(found)) {
    const script = shimScript(found);
    if (script) return /\.exe$/i.test(script) ? { command: script, args } : { command: process.execPath, args: [script, ...args] };
    throw backendError('CLI_SPAWN', `${path.basename(found)} is a batch file that is not an npm shim; set the binary to the .exe or the script it runs`);
  }
  if (platform === 'win32' && /\.js$|\.mjs$|\.cjs$/i.test(found)) return { command: process.execPath, args: [found, ...args] };
  return { command: found, args };
}

// Whether a CLI backend can start here, checked once at startup without running it: its binary on the PATH the child gets
// (or the path set), and for a script with an `env node` shebang (an npm-installed codex) node on that PATH too. A line
// naming what is missing, or null.
const BIN_ENV = { 'claude-cli': 'COMPACT_CLAUDE_BIN', 'codex-cli': 'COMPACT_CODEX_BIN', 'agy-cli': 'COMPACT_AGY_BIN' };
export function cliProblem(name, bin, { env = process.env, platform = process.platform } = {}) {
  const cenv = childEnv(env);
  const found = findOnPath(bin, { env: cenv, platform });
  if (!found) return `${name}: ${bin} not found on PATH (set ${BIN_ENV[name] || 'the binary'} to its full path)`;
  return nodeMissing(name, found, cenv, platform);
}
// a script started by `#!/usr/bin/env node` (an npm-installed codex) whose child PATH has no node: run by its full path
// it still cannot start, and its --help prints nothing (CLI_SETUP "no help output")
function nodeMissing(name, found, cenv, platform) {
  if (platform === 'win32') return null;
  let head = '';
  try { const fd = fs.openSync(found, 'r'); try { const b = Buffer.alloc(128); head = b.toString('utf8', 0, fs.readSync(fd, b, 0, 128, 0)); } finally { fs.closeSync(fd); } } catch { return null; }
  if (/^#!\s*\S*\benv\s+(?:-\S+\s+)*node\b/.test(head) && !findOnPath('node', { env: cenv, platform })) {
    return `${name}: ${path.basename(found)} is a node script and node is not on the PATH it gets, so every call fails before it starts (CLI_SETUP, no help output); add node's directory to PATH`;
  }
  return null;
}

// children still running, killed when this process exits (a detached child would outlive it)
const live = new Set();
let exitHook = false;
// POSIX: the child leads its own process group, and the whole group is signalled whether or not the leader is still
// there (a descendant may hold the pipes open after it exited). `sync`: from the exit hook, where no timer runs any
// more, so SIGKILL at once. Windows: taskkill /T while the leader lives (a descendant of a leader already gone is not
// reached; see README).
function killTree(child, platform = process.platform, sync = false) {
  if (!child.pid) return;
  if (platform === 'win32') {
    if (child.exitCode != null || child.signalCode != null) return;
    const args = ['/pid', String(child.pid), '/T', '/F'];
    if (sync) spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
    else spawn('taskkill', args, { stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
    return;
  }
  const group = (sig) => { try { process.kill(-child.pid, sig); return true; } catch { return false; } };
  if (sync) { group('SIGKILL'); return; }
  if (!group('SIGTERM')) { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  const t = setTimeout(() => group('SIGKILL'), KILL_GRACE_MS);
  t.unref();
}

// Runs one child to completion: { code, signal, stdout, stderr, timedOut }. Never rejects for the child's own failure. A
// timed-out child's result also has `closed`: a promise, once the child has gone, of a function giving what it had written.
// `lastText`: what stdout says when the child has nothing more to say; one still there `leaveMs` later is stopped, and
// counts as having ended well (its exit code, had it one before that, still decides).
export function runChild({ command, args, windowsVerbatimArguments, stdin = '', cwd, env, timeoutMs, platform = process.platform, lastText = null, leaveMs = 10000 }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        windowsVerbatimArguments: !!windowsVerbatimArguments, detached: platform !== 'win32' });
    } catch (e) {
      reject(backendError('CLI_SPAWN', `could not start ${path.basename(command)} (${e.code || e.name})`));
      return;
    }
    live.add(child);
    if (!exitHook) {
      exitHook = true;
      process.once('exit', () => { for (const c of live) killTree(c, process.platform, true); });
    }
    const out = [], err = [];
    let outBytes = 0, errBytes = 0, timedOut = false, tooBig = false, settled = false, tail = '', leave = null, stopped = false;
    // a child stays in `live` until it has gone, past a timeout too, so the exit hook still takes it
    let gone;
    const closed = new Promise((r) => { gone = r; });
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    child.stdout.on('data', (d) => { outBytes += d.length; if (outBytes > MAX_OUTPUT_BYTES) { tooBig = true; killTree(child, platform); return; }
      out.push(d);
      if (!lastText || leave) return;
      const seen = tail + d.toString('latin1');
      tail = seen.slice(-lastText.length);   // it may be split between two chunks
      if (seen.includes(lastText)) leave = setTimeout(() => { if (child.exitCode == null && child.signalCode == null) stopped = true; killTree(child, platform); }, leaveMs);
    });
    child.stderr.on('data', (d) => { if (errBytes < 65536) { err.push(d); errBytes += d.length; } });
    child.stdin.on('error', () => { /* the child stopped reading: its exit says why */ });
    child.on('error', (e) => {
      live.delete(child);
      if (settled) return;
      settled = true; clearTimeout(timer);
      reject(backendError('CLI_SPAWN', `could not start ${path.basename(command)} (${e.code || e.name})`));
    });
    child.on('close', (code, signal) => {
      live.delete(child);
      clearTimeout(leave);
      if (stopped && !tooBig) { code = 0; signal = null; }
      // whatever the CLI left running in its group goes with it (POSIX)
      if (platform !== 'win32') killTree(child, platform);
      if (settled) gone(() => Buffer.concat(out).toString('utf8'));
      else finish({ code, signal, timedOut, tooBig, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, platform);
      // the deadline is the caller's: it does not wait for the child to go
      finish({ code: null, signal: 'SIGTERM', timedOut: true, tooBig, stdout: '', stderr: '', closed });
    }, Math.max(1, timeoutMs));
    child.stdin.end(stdin);
  });
}

// The child's environment: only the names a CLI needs to start, find its own login and reach the network (an allow
// list), never this process's credentials or the rest of its environment. COMPACT_BACKEND_ENV adds names (comma
// separated; `PREFIX_*` for a prefix), e.g. OPENAI_API_KEY for a Codex that logs in with a key. STRIPPED_ENV never passes,
// even when named: ANTHROPIC_BASE_URL may point at this very proxy (a recursion: the summary call would be compacted by
// the proxy it serves), as ANTIGRAVITY_CLOUD_CODE_ENDPOINT may; ANTHROPIC_CUSTOM_HEADERS can carry the client key;
// GLM_API_KEY and the client key are not the child's.
export const STRIPPED_ENV = ['ANTHROPIC_BASE_URL', 'ANTIGRAVITY_CLOUD_CODE_ENDPOINT', 'ANTHROPIC_CUSTOM_HEADERS', 'GLM_API_KEY', 'COMPACT_CLIENT_KEY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];
export const CHILD_ENV = [
  // POSIX
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  // Windows
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'USERNAME',
  'USERDOMAIN', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  // the CLIs' own homes, proxies and certificates
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
];
export function childEnv(base = process.env, extra = {}) {
  const named = String(base.COMPACT_BACKEND_ENV || '').split(',').map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z_][A-Z0-9_()]*\*?$/.test(x));
  const allowed = (k) => {
    const u = k.toUpperCase();
    if (STRIPPED_ENV.includes(u)) return false;
    return CHILD_ENV.includes(u) || u.startsWith('LC_') || named.some((n) => (n.endsWith('*') ? u.startsWith(n.slice(0, -1)) : u === n));
  };
  const env = {};
  for (const [k, v] of Object.entries(base)) if (v != null && allowed(k)) env[k] = v;
  return { ...env, ...extra };
}

// `<bin> --help` (or `<bin> exec --help`), once per binary and process: which optional flags this version has. Run
// like a call (no shell, its own process group, a deadline), never synchronously: the proxy's event loop must not stall.
// One probe per binary is shared by concurrent calls and runs with its own 15 s limit; each caller waits for it no
// longer than its own deadline (Promise.race), and the probe keeps running for the others. A failed probe is not cached
// (the next call tries again).
const HELP_TIMEOUT_MS = 15000;
const helpCache = new Map();
async function helpText(bin, helpArgs, { env, platform, timeoutMs = HELP_TIMEOUT_MS }) {
  // keyed by the file that will run, so a PATH change cannot pair one version's help with another binary
  const c = resolveCommand(bin, helpArgs, { env, platform });
  const key = `${c.command}\0${c.args.join('\0')}`;
  if (!helpCache.has(key)) {
    const p = (async () => {
      const r = await runChild({ ...c, stdin: '', cwd: os.tmpdir(), env, timeoutMs: HELP_TIMEOUT_MS, platform });
      // only a help that ran to its end and exited 0 vouches for the flags
      const text = r.timedOut || r.tooBig || r.code !== 0 ? '' : `${r.stdout}\n${r.stderr}`;
      if (!text.trim()) {
        const why = r.timedOut ? null : nodeMissing(path.basename(bin), c.command, env, platform);
        throw backendError(r.timedOut ? 'CLI_TIMEOUT' : 'CLI_SETUP', why || `${path.basename(bin)}: no help output to check its flags`, r.timedOut ? { timedOut: true } : {});
      }
      return text;
    })();
    helpCache.set(key, p);
    p.catch(() => helpCache.delete(key));
  }
  const shared = helpCache.get(key);
  let timer;
  const own = new Promise((_, reject) => {
    timer = setTimeout(() => reject(backendError('CLI_TIMEOUT', `${path.basename(bin)}: call timed out while its flags were being checked`, { timedOut: true })),
      Math.max(1, timeoutMs));
  });
  try { return await Promise.race([shared, own]); } finally { clearTimeout(timer); }
}
// the time left before `deadline`, or a timeout error when there is none
const remaining = (deadline, name) => {
  const ms = deadline - Date.now();
  if (ms <= 0) throw backendError('CLI_TIMEOUT', `${name} call timed out`, { timedOut: true });
  return ms;
};
export const resetHelpCache = () => helpCache.clear();
const has = (help, flag) => new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, '\\-')}(?=[\\s,=<\\[]|$)`, 'm').test(help);
// --system-prompt-file is not listed as an option of its own in claude's help (2.1.x names it inside --bare's text as
// "--system-prompt[-file]")
const hasSystemFile = (help) => has(help, '--system-prompt-file') || /--system-prompt\[-file\]/.test(help);

// only numbers from a CLI's usage reach the logs and stats
function numericUsage(u) {
  const out = {};
  if (!u || typeof u !== 'object') return out;
  for (const [k, v] of Object.entries(u)) {
    if (!/^[a-z_]{1,48}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}
const AUTH = /not logged in|please run \/login|\blogin\b.*required|invalid api key|authentication|unauthori[sz]ed|\b401\b/i;
// The CLI's own answer that its plan is used up (wording read from the installed CLIs, 2026-12: Claude Code "You've hit
// your limit", "usage limit reached", "credit balance is too low", "out of extra usage"; Codex "You've hit your usage
// limit", usage_limit_reached, "quota exceeded", "credits depleted", "out of credits", "You hit your spend cap"; agy
// "Individual quota reached", "exhausted your capacity"). Read only from the CLI's error text (stderr, an
// error result, an error event), never from an answer, which may quote a conversation about limits. CLI_QUOTA carries
// the reset time when the text states one, never the text itself.
// "hit your <up to three words> limit": none, a plan's ("5-hour", "weekly"), a model's ("Fable", "Opus 4.5"), or both
// ("Opus weekly"); "<period> limit reached" with up to two words before it. A word has dots inside only ("4.5"), so the
// end of an earlier sentence ("Request failed. Weekly limit reached") is not read as a name.
const HIT = /hit your ((?:[\w-]+(?:\.[\w-]+)* ){0,3})limit/i;
const REACHED = /\b((?:[\w-]+(?:\.[\w-]+)* ){0,2})(?:(?:5|five)[- ]hour|weekly|session|daily|monthly|hourly) limit reached/i;
const QUOTA = new RegExp(`${HIT.source}|${REACHED.source}|usage limit|usage_limit_reached|credit balance (?:is )?too low|out of (?:extra )?usage|out of usage credits|quota exceeded|individual quota reached|exhausted your capacity|insufficient_quota|credits depleted|out of credits|spend limit|hit your spend cap`, 'i');
const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
// "You've hit your Fable limit" (Claude Code, seen live 2026-12-23) is one model's limit, not the login's: the other
// models may still answer. A word before "limit" other than these (a plan's period, a plan's or the CLI's name) names a
// model: "Opus 4.5", "Opus weekly"; "5-hour", "weekly", "usage" alone are the plan's.
const PLAN_LIMIT_WORDS = new Set(['usage', 'session', 'weekly', 'daily', 'monthly', 'hourly', '5-hour', 'five-hour', 'spend', 'extra',
  'the', 'your', 'a', 'claude', 'code', 'codex', 'chatgpt', 'pro', 'max', 'plus', 'plan', 'account', 'rate']);
export function quotaScope(text) {
  // "5 hour" is the plan's "5-hour"
  const t = String(text || '').replace(/\b(5|five) hour\b/gi, '$1-hour');
  const m = HIT.exec(t) ?? REACHED.exec(t);
  const words = (m?.[1] || '').trim().split(/\s+/).filter(Boolean);
  return words.some((w) => !PLAN_LIMIT_WORDS.has(w.toLowerCase())) ? 'model' : 'plan';
}
// "…usage limit reached|1767225600" (Claude Code, unix seconds) or "try again in 2 days 3 hours 5 minutes" (Codex)
// or "Resets in 69h8m59s" (agy);
// any other wording (Claude Code's "resets Dec 28, 3am (<zone>)", a clock time) gives null, and the caller's default
// window applies: the window is capped at COMPACT_QUOTA_MINUTES anyway, so a far reset would not change it
export function quotaResetAt(text, now = Date.now()) {
  const t = String(text || '');
  const epoch = /limit reached\|(\d{10})\b/i.exec(t);
  if (epoch) return Number(epoch[1]) * 1000;
  const inPart = /(?:try again|resets) in ((?:\s*(?:,|and)?\s*\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z_]))+)/i.exec(t);
  if (!inPart) return null;
  let ms = 0;
  for (const [, n, u] of inPart[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) ms += Number(n) * (UNIT_MS[u[0].toLowerCase()] ?? 0);
  return ms > 0 ? now + ms : null;
}
const quotaError = (name, text) => {
  const resetAt = quotaResetAt(text);
  // scope 'model': only this model's limit (the CLI's other models are not marked spent)
  return backendError('CLI_QUOTA', `${name} is out of usage`, { ...(resetAt ? { resetAt } : {}), ...(quotaScope(text) === 'model' ? { scope: 'model' } : {}) });
};
function failed(name, r, errorText = '') {
  if (r.timedOut) return backendError('CLI_TIMEOUT', `${name} call timed out`, { timedOut: true });
  if (r.tooBig) return backendError('CLI_BAD_OUTPUT', `${name} wrote more output than a summary can be`);
  if (/Unknown feature flag/i.test(r.stderr.slice(-4000))) return backendError('CLI_SETUP', `${name}: this version does not know a feature the isolation turns off (shell_tool, unified_exec); update it`);
  const err = `${r.stderr.slice(-4000)}\n${String(errorText).slice(-4000)}`;
  if (QUOTA.test(err)) return quotaError(name, err);
  // as for QUOTA: the CLI's own error text only, never stdout, which holds the summary (a conversation about a 401)
  if (AUTH.test(err)) return backendError('CLI_AUTH', `${name} is not logged in (or its login was refused); log in to the CLI and retry`);
  return backendError('CLI_EXIT', `${name} exited with ${r.signal ? `signal ${r.signal}` : `code ${r.code}`}`);
}
const MODEL_OK = /^[A-Za-z0-9][A-Za-z0-9._:/\-\[\]]{0,99}$/;
const EFFORT_OK = /^[a-z]{1,12}$/;

async function withScratch(prefix, fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `proxy-compacter-${prefix}-`));
  const rm = (opts = {}) => fs.promises.rm(dir, { recursive: true, force: true, ...opts }).then(() => true, () => false);
  // Windows keeps the directory of a child that is still going (a timeout): removed later, it holds the prompt
  try { return await fn(dir); } finally { if (!(await rm())) setTimeout(() => rm({ maxRetries: 10, retryDelay: 500 }), KILL_GRACE_MS + 1000).unref(); }
}

// --- claude-cli --------------------------------------------------------------------------------------------------
export function claudeCliBackend({ model = DEFAULT_MODEL['claude-cli'], bin = 'claude', contextTokens = DEFAULT_CONTEXT_TOKENS['claude-cli'],
  effort = null, env = process.env, platform = process.platform } = {}) {
  if (model != null && !MODEL_OK.test(model)) throw new Error(`claude-cli: model name not accepted: ${String(model).slice(0, 40)}`);
  if (effort != null && !EFFORT_OK.test(effort)) throw new Error('claude-cli: effort must be a word (low, medium, high, xhigh, max)');
  const name = 'claude-cli';
  return {
    name, model, label: `${name}:${model || 'default'}`, contextTokens, supportsThinking: true,
    check: () => cliProblem(name, bin, { env, platform }),
    // The argument list, without the prompt (stdin). The flags a version lacks are left out (checked once with --help).
    // Throws CLI_SETUP when this version lacks a flag the isolation needs (--tools, --setting-sources,
    // --no-session-persistence, ...).
    argsFor(systemFile, help) {
      const missing = ['--tools', '--setting-sources', '--strict-mcp-config', '--output-format', '--no-session-persistence'].filter((f) => !has(help, f));
      if (missing.length) throw backendError('CLI_SETUP', `${name}: this claude version has no ${missing.join(', ')}; update Claude Code`);
      const a = ['-p', '--output-format', 'json'];
      if (model) a.push('--model', model);
      if (effort) a.push('--effort', effort);
      if (systemFile && hasSystemFile(help)) a.push('--system-prompt-file', systemFile);
      // no tools at all: the summary is text only
      a.push('--tools=');
      a.push('--strict-mcp-config');
      // no settings files: their env could route this call back through the proxy, their hooks and plugins would run
      a.push('--setting-sources=');
      if (has(help, '--safe-mode')) a.push('--safe-mode');
      // the conversation text is not kept in the CLI's own session files
      a.push('--no-session-persistence');
      if (has(help, '--disable-slash-commands')) a.push('--disable-slash-commands');
      return a;
    },
    async complete({ system = '', messages, timeoutMs = 300000 }) {
      const deadline = Date.now() + timeoutMs;
      const cenv = childEnv(env);
      const help = await helpText(bin, ['--help'], { env: cenv, platform, timeoutMs });
      const args = this.argsFor(system ? '\0' : null, help);   // refuses before anything is written or sent
      return withScratch('claude', async (dir) => {
        const systemFile = path.join(dir, 'system-prompt.txt');
        await fs.promises.writeFile(systemFile, system, { mode: 0o600 });
        const fileOk = hasSystemFile(help);
        const prompt = renderMessages(messages);
        const stdin = fileOk || !system ? prompt : `${system}\n\n${prompt}`;
        const c = resolveCommand(bin, args.map((x) => (x === '\0' ? systemFile : x)), { env: cenv, platform });
        const r = await runChild({ ...c, stdin, cwd: dir, env: cenv, timeoutMs: remaining(deadline, name), platform });
        if (r.timedOut || r.tooBig) throw failed(name, r);
        const res = parseClaudeJson(r.stdout);
        // no result JSON: stdout is no answer, only the CLI's own message
        if (!res) throw r.code !== 0 ? failed(name, r, r.stdout.slice(-4000)) : backendError('CLI_BAD_OUTPUT', `${name} printed no result JSON`);
        if (res.is_error || (res.subtype && res.subtype !== 'success')) {
          // an error result's text is the CLI's own message, not an answer
          if (QUOTA.test(String(res.result || ''))) throw quotaError(name, String(res.result || ''));
          if (AUTH.test(String(res.result || ''))) throw failed(name, r, String(res.result || ''));
          const sub = typeof res.subtype === 'string' && /^[a-z_]{1,40}$/.test(res.subtype) ? res.subtype : 'error';
          throw backendError('CLI_ERROR', `${name} answered with an error (${sub})`);
        }
        // a result is used only from a run that ended well
        if (r.code !== 0) throw failed(name, r);
        if (typeof res.result !== 'string') throw backendError('CLI_BAD_OUTPUT', `${name} result has no text`);
        const stop = typeof res.stop_reason === 'string' && /^[a-z_]{1,32}$/.test(res.stop_reason) ? res.stop_reason : 'end_turn';
        return { text: res.result, usage: numericUsage(res.usage), stop };
      });
    },
  };
}
// `--output-format json` prints one result object; a version that prints lines before it still ends with it
export function parseClaudeJson(stdout) {
  const t = String(stdout || '').trim();
  if (!t) return null;
  const tryParse = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
  const whole = tryParse(t);
  if (whole) return whole.type === 'result' || 'result' in whole ? whole : null;
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { const v = tryParse(lines[i]); if (v?.type === 'result') return v; }
  return null;
}

// --- codex-cli ---------------------------------------------------------------------------------------------------
// Codex has no system-prompt flag: the instructions lead the prompt. `--ignore-user-config` (when this version has it)
// keeps the person's MCP servers and profiles out; COMPACT_CODEX_USER_CONFIG=1 keeps their config (a custom provider).
export const CODEX_PREFACE = 'You are used here as a text summarizer. Do not run commands, read files or use any tool: everything you need is in this message. Answer with the requested notes only.';
export function codexCliBackend({ model = DEFAULT_MODEL['codex-cli'], bin = 'codex', contextTokens = DEFAULT_CONTEXT_TOKENS['codex-cli'],
  effort = null, userConfig = false, env = process.env, platform = process.platform } = {}) {
  if (model != null && !MODEL_OK.test(model)) throw new Error(`codex-cli: model name not accepted: ${String(model).slice(0, 40)}`);
  if (effort != null && !EFFORT_OK.test(effort)) throw new Error('codex-cli: effort must be a word (low, medium, high, xhigh)');
  const name = 'codex-cli';
  return {
    name, model, label: `${name}:${model || 'default'}`, contextTokens, supportsThinking: true,
    check: () => cliProblem(name, bin, { env, platform }),
    // Throws CLI_SETUP when this version lacks a flag the isolation needs (--ephemeral, --disable, and
    // --ignore-user-config unless userConfig).
    argsFor(dir, outFile, help) {
      const need = ['--sandbox', '--skip-git-repo-check', '--json', '--output-last-message', '--ephemeral', '--disable'];
      const missing = need.filter((f) => !has(help, f));
      if (missing.length) throw backendError('CLI_SETUP', `${name}: this codex version has no ${missing.join(', ')}; update Codex`);
      if (!userConfig && !has(help, '--ignore-user-config')) throw backendError('CLI_SETUP', `${name}: this codex version has no --ignore-user-config; update Codex (or set COMPACT_CODEX_USER_CONFIG=1)`);
      // no command tool (a read-only sandbox still lets a command read files): a version that does not know these
      // features refuses to start, which fails the call before any text is summarised
      const a = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--json', '-C', dir, '-o', outFile,
        '--disable', 'shell_tool', '--disable', 'unified_exec'];
      // no session saved
      a.push('--ephemeral');
      if (!userConfig) a.push('--ignore-user-config');
      if (has(help, '--color')) a.push('--color', 'never');
      if (model) a.push('-m', model);
      if (effort) a.push('-c', `model_reasoning_effort="${effort}"`);
      a.push('-');
      return a;
    },
    async complete({ system = '', messages, timeoutMs = 300000 }) {
      const deadline = Date.now() + timeoutMs;
      const cenv = childEnv(env);
      const help = await helpText(bin, ['exec', '--help'], { env: cenv, platform, timeoutMs });
      this.argsFor('-', '-', help);   // refuses before anything is written or sent
      return withScratch('codex', async (dir) => {
        const outFile = path.join(dir, 'last-message.txt');
        const stdin = [CODEX_PREFACE, system, renderMessages(messages)].filter(Boolean).join('\n\n');
        const c = resolveCommand(bin, this.argsFor(dir, outFile, help), { env: cenv, platform });
        const r = await runChild({ ...c, stdin, cwd: dir, env: cenv, timeoutMs: remaining(deadline, name), platform });
        const ev = parseCodexEvents(r.stdout);
        if (r.timedOut || r.tooBig || r.code !== 0) throw failed(name, r, ev.errorText);
        if (ev.failed) throw QUOTA.test(ev.errorText) || AUTH.test(ev.errorText) ? failed(name, r, ev.errorText) : backendError('CLI_ERROR', `${name} turn failed`);
        let text = '';
        try { text = await fs.promises.readFile(outFile, 'utf8'); } catch { text = ''; }
        if (!text.trim()) text = ev.lastMessage || '';
        if (!text.trim()) throw backendError('CLI_BAD_OUTPUT', `${name} wrote no final message`);
        if (!ev.completed) throw backendError('CLI_BAD_OUTPUT', `${name} printed no turn.completed event`);
        return { text, ...(ev.thinking ? { thinkingText: ev.thinking } : {}), usage: ev.usage, stop: 'end_turn' };
      });
    },
  };
}
// `codex exec --json` events, one JSON object per line: usage from turn.completed, reasoning text, the last agent message
export function parseCodexEvents(stdout) {
  // errorText: the messages of error events (the CLI's own, e.g. a usage limit), for classification only, never logged
  const res = { usage: {}, thinking: '', lastMessage: '', completed: false, failed: false, errorText: '' };
  for (const line of String(stdout || '').split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(l); } catch { continue; }
    if (ev?.type === 'turn.completed') {
      res.completed = true;
      const u = numericUsage(ev.usage);
      res.usage = { ...(u.input_tokens != null ? { input_tokens: u.input_tokens } : {}),
        ...(u.cached_input_tokens != null ? { cache_read_input_tokens: u.cached_input_tokens } : {}),
        ...(u.output_tokens != null ? { output_tokens: u.output_tokens } : {}),
        ...(u.reasoning_output_tokens != null ? { output_tokens_details: { reasoning_tokens: u.reasoning_output_tokens } } : {}) };
    } else if (ev?.type === 'turn.failed' || ev?.type === 'error') {
      res.failed = true;
      const m = ev.type === 'error' ? ev.message : ev.error?.message;
      if (typeof m === 'string') res.errorText += `${m.slice(0, 2000)}\n`;
    }
    else if (ev?.type === 'item.completed' && ev.item && typeof ev.item.text === 'string') {
      if (ev.item.type === 'reasoning') res.thinking += (res.thinking ? '\n' : '') + ev.item.text;
      else if (ev.item.type === 'agent_message') res.lastMessage = ev.item.text;
    }
  }
  return res;
}

// --- agy-cli (Google Antigravity) ----------------------------------------------------------------------------------
// agy has no "no tools" flag: the call runs under an agent of its own, a file in the empty working directory, that
// declares no tools and inherits none of the person's customizations (agy exits 1 on an agent it does not find, so the
// default agent, which has tools, never answers). The deny rules are a second lock, and an answer from a run with any
// step but the prompt and the reply is refused. agy cuts one message at about 190 KB without failing, but not the
// agent's own text: the conversation goes there, and only the last text (what to write) is the message.
const AGY_AGENT = 'proxy-compacter-notes', AGY_MESSAGE_MAX = 100000;
const AGY_DENY = JSON.stringify({ permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)', 'browser(*)'] } });
const RUN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function agyInput(system, messages) {
  const list = Array.isArray(messages) ? messages : [], last = list.at(-1);
  const blocks = typeof last?.content === 'string' ? [{ type: 'text', text: last.content }] : Array.isArray(last?.content) ? last.content : [];
  const ask = blocks.at(-1);
  const own = last?.role === 'user' && ask?.type === 'text' && Buffer.byteLength(ask.text) <= AGY_MESSAGE_MAX;
  const before = own ? [...list.slice(0, -1), ...(blocks.length > 1 ? [{ ...last, content: blocks.slice(0, -1) }] : [])] : list;
  const agent = `---\nname: ${AGY_AGENT}\ndescription: writes the requested notes\nexcludeDefaultComponents: true\ninheritCustomizations: false\ntools: []\n---\n`
    + `${system}\n${before.length ? `\n# THE MATERIAL\n\n${renderMessages(before)}\n\n# END OF THE MATERIAL\n` : ''}`;
  return { agent, message: own ? ask.text : 'Write what the end of the material asks for.' };
}
export function agyCliBackend({ model = DEFAULT_MODEL['agy-cli'], bin = 'agy', contextTokens = DEFAULT_CONTEXT_TOKENS['agy-cli'],
  effort = null, env = process.env, platform = process.platform, leaveMs } = {}) {
  if (model != null && !MODEL_OK.test(model)) throw new Error(`agy-cli: model name not accepted: ${String(model).slice(0, 40)}`);
  if (effort != null && !EFFORT_OK.test(effort)) throw new Error('agy-cli: effort must be a word (low, medium, high, xhigh, max)');
  const name = 'agy-cli';
  return {
    name, model, label: `${name}:${model || 'default'}`, contextTokens, supportsThinking: true,
    check: () => cliProblem(name, bin, { env, platform }),
    argsFor(logFile, help) {
      const missing = ['--agent', '--settings', '--no-server', '--input-format', '--output-format', '--log-file', '--print'].filter((f) => !has(help, f));
      if (missing.length) throw backendError('CLI_SETUP', `${name}: this agy version has no ${missing.join(', ')}; update Antigravity`);
      // no shared server: one started elsewhere may be routed through this proxy
      const a = ['--no-server', '--agent', AGY_AGENT, '--settings', AGY_DENY, '--log-file', logFile, '--input-format', 'stream-json', '--output-format', 'stream-json'];
      if (has(help, '--disable-slash-commands')) a.push('--disable-slash-commands');
      if (model) a.push('--model', model);
      if (effort) a.push('--effort', effort);
      a.push('--print=');   // with "=": a bare --print takes the next argument as its prompt
      return a;
    },
    async complete({ system = '', messages, timeoutMs = 300000 }) {
      const deadline = Date.now() + timeoutMs;
      const cenv = childEnv(env);
      const help = await helpText(bin, ['--help'], { env: cenv, platform, timeoutMs });
      this.argsFor('-', help);   // refuses before anything is written or sent
      return withScratch('agy', async (dir) => {
        const agents = path.join(dir, '.agents', 'agents');
        await fs.promises.mkdir(agents, { recursive: true, mode: 0o700 });
        const { agent, message } = agyInput(system, messages);
        await fs.promises.writeFile(path.join(agents, `${AGY_AGENT}.md`), agent, { mode: 0o600 });
        const logFile = path.join(dir, 'agy.log');
        const c = resolveCommand(bin, this.argsFor(logFile, help), { env: cenv, platform });
        const r = await runChild({ ...c, stdin: `${JSON.stringify({ event: 'user', message: { content: message } })}\n`, cwd: dir, env: cenv, timeoutMs: remaining(deadline, name), platform,
          // agy can take most of a minute to close after its answer (inside a JSON string these quotes would be escaped)
          lastText: '"event":"result"', leaveMs });
        const drop = (id) => removeAgyRun(id, { bin, env: cenv, platform });
        // the caller waits for its answer only: the saved run is removed beside it, a timed-out one once its process has gone
        if (r.timedOut) { r.closed.then((text) => drop(parseAgyEvents(text()).id)).catch(() => {}); throw failed(name, r); }
        const ev = parseAgyEvents(r.stdout);
        const ok = r.code === 0 && !r.tooBig && ev.status === 'SUCCESS';
        const why = ok ? '' : `${refusals(ev.errorText)}\n${refusals(r.stderr)}\n${refusals(await agyLogErrors(logFile))}`;
        drop(ev.id);
        if (!ok) {
          const e = failed(name, r, why);
          throw e.code === 'CLI_EXIT' && r.code === 0 ? backendError('CLI_ERROR', `${name} answered with an error`) : e;
        }
        if (ev.broken) throw backendError('CLI_BAD_OUTPUT', `${name} output is not one run with one result`);
        if (ev.tools) throw backendError('CLI_BAD_OUTPUT', `${name} ran a tool; its answer is not used`);
        if (!ev.text.trim()) throw backendError('CLI_BAD_OUTPUT', `${name} result has no text`);
        // text is about 3 characters a token: a prompt this much smaller than what was sent, or no count at all, is not
        // taken as read (this sees a large cut only)
        const read = (ev.usage.input_tokens ?? 0) + (ev.usage.cache_read_input_tokens ?? 0), sent = agent.length + message.length;
        if (!(read > 0 && read >= sent / 6)) throw backendError('CLI_BAD_OUTPUT', `${name} reports ${read} tokens read of a ${sent}-character prompt`);
        return { text: ev.text, usage: ev.usage, stop: 'end_turn' };
      });
    },
  };
}
// the last lines of an error text that say "out of usage" or "not logged in", each from just before the words that say it:
// short enough for failed() to read them all
function refusals(text) {
  return String(text).split('\n').map((l) => { const m = QUOTA.exec(l) ?? AUTH.exec(l); return m ? l.slice(Math.max(0, m.index - 50), m.index + 250) : null; })
    .filter((l) => l != null).slice(-4).join('\n');
}
// what the provider answered to a refused call ("... HTTP 429): Individual quota reached ... Resets in 69h8m59s"), from
// the end of the call's own log
async function agyLogErrors(file) {
  const TAIL = 65536;
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(TAIL), 0, TAIL, Math.max(0, size - TAIL));
    return [...buffer.toString('utf8', 0, bytesRead).matchAll(/HTTP 4\d\d\): ([^\n]{0,300})/g)].map((m) => m[1]).join('\n');
  } catch { return ''; } finally { await fh?.close().catch(() => {}); }
}
// `agy --output-format stream-json`, one JSON object per line: the run's id (init), its steps, the result. `broken`: not
// one run in this order: init, the prompt, the reply (each may be updated many times), one result without an error, and
// nothing after it. `id` is null unless the output names one run only; a run cut off has its id too.
const AGY_EVENTS = new Map([['init', 1], ['result', 4]]), AGY_STEPS = new Map([['user_input', 2], ['agent_response', 3]]);
export function parseAgyEvents(stdout) {
  const res = { id: null, status: null, text: '', usage: {}, tools: false, broken: false, errorText: '' };
  const ids = new Set();
  let at = 0;
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { /* below */ }
    if (!ev || typeof ev !== 'object') { res.broken = true; continue; }
    const step = ev.event === 'step_update', to = step ? AGY_STEPS.get(ev.step_update?.step_type) : AGY_EVENTS.get(ev.event);
    if (step && !to) res.tools = true;
    // one step on, or another update of the prompt or the reply
    if (to && (to === at + 1 || (to === at && (to === 2 || to === 3)))) at = to;
    else if (to || at === 4) res.broken = true;
    if (ev.event === 'init') ids.add(ev.conversation_id);
    else if (ev.event === 'result') {
      const x = ev.result ?? {}, u = numericUsage(x.usage);
      res.status = x.status;
      res.text = typeof x.response === 'string' ? x.response : '';
      if (typeof x.error === 'string') res.errorText = x.error.slice(0, 20000);
      if (x.error || (x.conversation_id != null && !ids.has(x.conversation_id))) res.broken = true;
      res.usage = { ...(u.input_tokens != null ? { input_tokens: u.input_tokens } : {}),
        ...(u.cache_read_tokens != null ? { cache_read_input_tokens: u.cache_read_tokens } : {}),
        ...(u.output_tokens != null ? { output_tokens: u.output_tokens } : {}),
        ...(u.thinking_tokens != null ? { output_tokens_details: { reasoning_tokens: u.thinking_tokens } } : {}) };
    }
  }
  const [id] = ids;
  if (ids.size === 1 && typeof id === 'string' && RUN_ID.test(id)) res.id = id;
  if (!res.id || at !== 4) res.broken = true;
  return res;
}
// Removes one saved run, by its exact id: agy's own command takes the conversation, the folder of its logs (they hold
// the prompt) stays behind and is removed here. Never rejects: what could not be removed is named on stderr.
async function removeAgyRun(id, { bin, env, platform }) {
  if (!id) return;
  let done = false;
  try {
    const r = await runChild({ ...resolveCommand(bin, ['conversations', 'clean', '--yes', id], { env, platform }), cwd: os.tmpdir(), env, timeoutMs: 60000, platform });
    const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
    await fs.promises.rm(path.join(home, '.gemini', 'antigravity-cli', 'brain', id), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    done = r.code === 0;
  } catch { /* said below */ }
  if (!done) console.warn(`WARNING agy-cli: the saved run ${id} may still be on disk (agy conversations clean --yes ${id})`);
}

// --- configuration -----------------------------------------------------------------------------------------------
// "claude-cli", "claude-cli:haiku", "codex-cli:gpt-5.5" -> { name, model }
export function parseBackendSpec(spec, fallbackModel = null) {
  const s = String(spec || '').trim();
  const at = s.indexOf(':');
  const name = (at < 0 ? s : s.slice(0, at)).toLowerCase();
  const model = at < 0 ? fallbackModel : s.slice(at + 1) || fallbackModel;
  if (!BACKEND_NAMES.includes(name)) throw new Error(`COMPACT_BACKEND: unknown backend "${name.slice(0, 40)}" (one of ${BACKEND_NAMES.join(', ')})`);
  return { name, model };
}
const posInt = (v) => (/^\d{1,9}$/.test(String(v ?? '').trim()) && Number(v) > 0 ? Number(v) : null);
// One CLI backend from the environment: COMPACT_BACKEND_CONTEXT_TOKENS (every CLI's window), overridden for one CLI by
// COMPACT_CLAUDE_CONTEXT_TOKENS / COMPACT_CODEX_CONTEXT_TOKENS / COMPACT_AGY_CONTEXT_TOKENS (in a chain their windows
// differ), COMPACT_BACKEND_EFFORT, COMPACT_CLAUDE_BIN, COMPACT_CODEX_BIN, COMPACT_AGY_BIN, COMPACT_CODEX_USER_CONFIG
const CONTEXT_ENV = { 'claude-cli': 'COMPACT_CLAUDE_CONTEXT_TOKENS', 'codex-cli': 'COMPACT_CODEX_CONTEXT_TOKENS', 'agy-cli': 'COMPACT_AGY_CONTEXT_TOKENS' };
export function cliBackendFromEnv(name, model, env = process.env) {
  const ctx = posInt(env[CONTEXT_ENV[name]]) ?? posInt(env.COMPACT_BACKEND_CONTEXT_TOKENS) ?? DEFAULT_CONTEXT_TOKENS[name];
  const effort = (env.COMPACT_BACKEND_EFFORT || '').trim() || null;
  if (name === 'claude-cli') return claudeCliBackend({ model: model ?? DEFAULT_MODEL[name], bin: env.COMPACT_CLAUDE_BIN || 'claude', contextTokens: ctx, effort, env });
  if (name === 'codex-cli') return codexCliBackend({ model: model ?? DEFAULT_MODEL[name], bin: env.COMPACT_CODEX_BIN || 'codex', contextTokens: ctx, effort,
    userConfig: env.COMPACT_CODEX_USER_CONFIG === '1', env });
  if (name === 'agy-cli') return agyCliBackend({ model: model ?? DEFAULT_MODEL[name], bin: env.COMPACT_AGY_BIN || 'agy', contextTokens: ctx, effort, env });
  throw new Error(`not a CLI backend: ${name}`);
}
