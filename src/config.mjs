// Installer configuration: where the files live on each OS, the config file, and the environment the proxy runs with.
// Precedence: command-line flags > config file > environment. `node src/proxy.mjs` started with an EnvironmentFile and
// no config file (a hand-written systemd unit) reads its environment exactly as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkTrustedFile, createPrivate, readSecretFile, writeFileAtomic } from './safefs.mjs';

export const APP = 'proxy-compacter';
export const DEFAULT_PORT = 8790;
export const DEFAULT_BACKEND = 'claude-cli';
// what the installer offers; agy-cli (src/backends.mjs) is set by hand, in COMPACT_BACKEND or COMPACT_BACKEND_FALLBACK
export const BACKENDS = ['claude-cli', 'codex-cli', 'glm'];
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUILTIN_COMPACTOR = path.join(PKG_ROOT, 'src', 'compactor.mjs');
export const CLI_PATH = path.join(PKG_ROOT, 'bin', 'proxy-compacter.mjs');
export const CONFIG_NAME = 'config.json';
export const KEY_NAME = 'glm-key';
export const CLIENT_KEY_NAME = 'client-key';
// The header a client presents the client key in (Claude Code: ANTHROPIC_CUSTOM_HEADERS); never forwarded upstream.
export const CLIENT_KEY_HEADER = 'x-proxy-compacter-key';
// Each config its own key files: `config.json` keeps `glm-key` (as before) and `client-key`, `team.json` gets
// `team.glm-key` and `team.client-key`. The shared `glm-key` a config of another name used before stays readable as a
// fallback until its install is run again.
export function keyFilesOf(configFile, p = path) {
  const dir = p.dirname(configFile), base = p.basename(configFile);
  const legacy = p.join(dir, KEY_NAME);
  if (base === CONFIG_NAME) return { keyFile: legacy, legacyKeyFile: null, clientKeyFile: p.join(dir, CLIENT_KEY_NAME) };
  const stem = base.replace(/\.json$/i, '');
  return { keyFile: p.join(dir, `${stem}.${KEY_NAME}`), legacyKeyFile: legacy, clientKeyFile: p.join(dir, `${stem}.${CLIENT_KEY_NAME}`) };
}

export const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);
// the path module of a run context: its own (tests render one OS's files on another) or its platform's
export const pathOf = (ctx) => ctx.path || pathFor(ctx.platform);

// The per-user config and data directories. Linux: XDG (a relative XDG value is ignored, as the spec says); macOS:
// ~/Library/Application Support; Windows: %APPDATA% for the config, %LOCALAPPDATA% for the data (archives and rules
// stay on this machine, not in a roaming profile). All of them are inside the user's profile, readable by that user only
// by default.
export function appDirs({ platform = process.platform, env = process.env, home = os.homedir(), p = pathFor(platform) } = {}) {
  if (platform === 'win32') {
    const roaming = env.APPDATA || p.join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
    return { config: p.join(roaming, APP), data: p.join(local, APP) };
  }
  if (platform === 'darwin') {
    const dir = p.join(home, 'Library', 'Application Support', APP);
    return { config: dir, data: p.join(dir, 'data') };
  }
  const xdg = (name, fallback) => (env[name] && p.isAbsolute(env[name]) ? env[name] : p.join(home, ...fallback));
  return { config: p.join(xdg('XDG_CONFIG_HOME', ['.config']), APP), data: p.join(xdg('XDG_DATA_HOME', ['.local', 'share']), APP) };
}

export function validPort(v) {
  const n = Number(v);
  if (!/^\d{1,5}$/.test(String(v ?? '').trim()) || n < 1 || n > 65535) throw new Error(`invalid port "${String(v).slice(0, 20)}" (1-65535)`);
  return n;
}
export function validBackend(v) {
  const b = String(v ?? '').trim().toLowerCase();
  if (!BACKENDS.includes(b)) throw new Error(`unknown backend "${String(v).slice(0, 40)}" (one of ${BACKENDS.join(', ')})`);
  return b;
}

// The config file, or null when there is none. A file that exists but is not valid JSON is an error, never ignored.
// The config has the authority of local code (it names the compactor module, the CLI binaries and their environment):
// on POSIX a file that is someone else's or writable by every user is refused, a group-writable one is warned about.
export function loadConfig(file, warn = (m) => process.stderr.write(`warning: ${m}\n`)) {
  const w = checkTrustedFile(file, 'config file');
  if (w) warn(w);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let cfg;
  try { cfg = JSON.parse(text); } catch (e) { throw new Error(`${file}: not valid JSON (${e.message})`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${file}: expected a JSON object`);
  return cfg;
}

// Written whole to an exclusive temporary file and renamed over the old one, readable by the user only.
export function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, text, { mode: 0o600 });
}
export const saveConfig = (file, cfg) => writePrivate(file, JSON.stringify(cfg, null, 2) + '\n');

export function readKey(file) {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}
// The client key: 64 hex characters (32 random bytes). null when the file is missing; an error when it is a link,
// someone else's, readable by others or malformed (a key another user could read or plant is never used).
export const validClientKey = (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k);
export function readClientKey(file) {
  const text = readSecretFile(file);
  if (text == null) return null;
  const k = text.trim();
  if (!validClientKey(k)) throw new Error(`${file} does not hold a client key (64 hex characters): delete it and run \`proxy-compacter install\``);
  return k;
}
// This config's client key, created when there is none yet: user-only (POSIX mode 600; on Windows `restrict` applies
// the user-only ACL right after it is published, inside the directory install made user-only), and published only if
// no other process made one first (then that one is used).
export function ensureClientKey(file, restrict = () => {}) {
  const have = readClientKey(file);
  if (have) return { key: have, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32).toString('hex');
  if (!createPrivate(file, `${key}\n`)) return { key: readClientKey(file), created: false };
  try { restrict(file); } catch (e) { fs.rmSync(file, { force: true }); throw e; }
  return { key, created: true };
}
// The HMAC a proxy answers a health nonce with: proves it holds the client key without sending it. Bound to the port
// it answers on, so a proof cannot be relayed from another port.
export const healthProof = (key, port, nonce) => crypto.createHmac('sha256', key).update(`proxy-compacter-health:${port}:${nonce}`).digest('hex');

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
// The settings a flag or the config file can carry, merged (later wins). `model` belongs to the backend it ends up
// with, so the merge happens before anything is mapped to the environment.
export function mergeSettings(...layers) {
  const out = {};
  for (const l of layers) if (l) for (const k of ['port', 'backend', 'model', 'dataDir', 'compactor', 'claudeBin', 'codexBin']) if (l[k] != null && l[k] !== '') out[k] = l[k];
  return out;
}

// The environment `run` starts the proxy with. `env`: the process environment (lowest). `config`: the config file
// (its free-form `env` map first, then its named settings). `flags`: the command line (highest). `glmKey`: the key file's
// contents. `clientKey`: the client-key file's contents (an installed proxy then always requires it). Without a config
// file and without flags this is `env` unchanged.
export function effectiveEnv({ env = process.env, config = null, flags = {}, glmKey = null, clientKey = null, platform = process.platform, execPath = process.execPath, p = pathFor(platform) } = {}) {
  const out = { ...env };
  const win = platform === 'win32';
  // Windows names are case-insensitive: a value replaces the inherited `Path` instead of sitting next to it as `PATH`
  const set = (k, v) => {
    if (win) for (const o of Object.keys(out)) if (o !== k && o.toUpperCase() === k.toUpperCase()) delete out[o];
    out[k] = v;
  };
  if (config?.env && typeof config.env === 'object') {
    for (const [k, v] of Object.entries(config.env)) if (ENV_NAME.test(k) && v != null && typeof v !== 'object') set(k, String(v));
  }
  const s = mergeSettings(config, flags);
  if (s.port != null) set('PORT', String(validPort(s.port)));
  if (s.backend) set('COMPACT_BACKEND', validBackend(s.backend));
  if (s.model) {
    // the model belongs to the backend in effect, also one named only in the environment ("glm", "claude-cli:opus");
    // a spec's own ":model" suffix would win over it, so it is dropped
    const spec = String(out.COMPACT_BACKEND || 'glm').trim();
    const name = validBackend(spec.split(':')[0] || 'glm');
    if (spec.includes(':')) set('COMPACT_BACKEND', name);
    set(name === 'glm' ? 'GLM_MODEL' : 'COMPACT_BACKEND_MODEL', String(s.model));
  }
  if (s.dataDir) {
    set('STORE_DIR', p.join(s.dataDir, 'store'));
    set('COMPACT_CONTROL_FILE', p.join(s.dataDir, 'control.json'));
  }
  // an installed proxy compacts with the built-in compactor unless the config names another one
  if (s.compactor) set('COMPACTOR', s.compactor);
  else if (s.dataDir && config?.env?.COMPACTOR == null) set('COMPACTOR', BUILTIN_COMPACTOR);
  if (s.claudeBin) set('COMPACT_CLAUDE_BIN', s.claudeBin);
  if (s.codexBin) set('COMPACT_CODEX_BIN', s.codexBin);
  if (glmKey) set('GLM_API_KEY', glmKey);
  if (config) {
    // an installed proxy never runs open: no key means it refuses to start (proxy.mjs)
    set('COMPACT_REQUIRE_CLIENT_KEY', '1');
    if (clientKey) set('COMPACT_CLIENT_KEY', clientKey);
  }
  // A service starts with a minimal PATH. The CLI binaries are often scripts that start with `#!/usr/bin/env node`:
  // this node's directory and each configured binary's directory go first.
  if (config || Object.keys(flags).length) {
    const sep = win ? ';' : ':';
    const key = win ? (Object.keys(out).find((k) => k.toUpperCase() === 'PATH') || 'Path') : 'PATH';
    const front = [p.dirname(execPath), ...[s.claudeBin, s.codexBin].filter(Boolean).map((b) => p.dirname(b))];
    const rest = String(out[key] || '').split(sep).filter(Boolean);
    out[key] = [...new Set([...front, ...rest])].join(sep);
  }
  return out;
}
