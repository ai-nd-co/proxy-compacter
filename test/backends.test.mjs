// Summariser backends (src/backends.mjs): claude-cli and codex-cli against fake CLIs (small node scripts standing in for
// `claude` and `codex`), never the real ones; and the GLM path byte for byte as before. All fixtures are invented.
import './fixtures/own-tmp.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as compactor from '../src/compactor.mjs';
import { compact, compactWithEnv, summarizerFromEnv, glmFromEnv, cliOnly, contextChunkTokens, GLM_CONTEXT_TOKENS, glmBackend, resetGlmFallback, recompactWithEnv } from '../src/compactor.mjs';
import { claudeCliBackend, codexCliBackend, renderMessages, findOnPath, resolveCommand, shimScript, childEnv, fitChunkTokens,
  parseBackendSpec, parseClaudeJson, parseCodexEvents, resetHelpCache, CODEX_PREFACE } from '../src/backends.mjs';
import { captureGlmRequests, GOLDEN } from './fixtures/glm-golden-scenario.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let root, bin, record;
// the fakes run from a directory whose path has a space in it
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-backends-test-'));
  bin = path.join(root, 'bin dir');
  fs.mkdirSync(bin);
  for (const f of ['fake-claude.mjs', 'fake-codex.mjs']) {
    fs.copyFileSync(path.join(here, 'fixtures', f), path.join(bin, f));
    fs.chmodSync(path.join(bin, f), 0o755);
  }
});
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  record = fs.mkdtempSync(path.join(root, 'rec-'));
  resetHelpCache();
  resetGlmFallback();
});
const CLAUDE = () => path.join(bin, 'fake-claude.mjs');
const CODEX = () => path.join(bin, 'fake-codex.mjs');
// the fakes' own settings pass the child environment's allow list only because COMPACT_BACKEND_ENV names them
const env = (extra = {}) => ({ ...process.env, FAKE_CLI_RECORD: record, COMPACT_BACKEND_ENV: 'FAKE_*', ...extra });
const records = (prefix) => fs.readdirSync(record).filter((f) => f.startsWith(prefix)).map((f) => JSON.parse(fs.readFileSync(path.join(record, f), 'utf8')));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tmpLeft = (prefix) => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`proxy-compacter-${prefix}-`));

const SYSTEM = 'You write handover notes.\nLine two of the system prompt.';
const MSGS = [{ role: 'user', content: 'Summarize this.' }];

// --- claude-cli ---------------------------------------------------------------------------------------------------

test('claude-cli: success: print mode, JSON out, system prompt from a file, no tools/MCP/settings, prompt on stdin', async () => {
  const before = tmpLeft('claude');
  const b = claudeCliBackend({ bin: CLAUDE(), model: 'haiku', env: env() });
  assert.equal(b.name, 'claude-cli');
  assert.equal(b.label, 'claude-cli:haiku');
  assert.equal(b.supportsThinking, true);
  assert.equal(b.contextTokens, 200000);
  const r = await b.complete({ system: SYSTEM, messages: MSGS, maxOutput: 131072, timeoutMs: 20000 });
  assert.match(r.text, /notes from fake claude/);
  assert.equal(r.stop, 'end_turn');
  assert.deepEqual(r.usage, { input_tokens: 120, cache_read_input_tokens: 7, output_tokens: 45 }, 'numbers only');
  const [rec] = records('claude-');
  assert.deepEqual(rec.argv.slice(0, 5), ['-p', '--output-format', 'json', '--model', 'haiku']);
  for (const f of ['--tools=', '--strict-mcp-config', '--setting-sources=', '--safe-mode', '--no-session-persistence', '--disable-slash-commands']) assert.ok(rec.argv.includes(f), f);
  assert.ok(!rec.argv.some((a) => /dangerously/.test(a)), 'no --dangerously-* flag');
  assert.ok(!rec.argv.includes('--effort'), 'thinking/effort left to the backend');
  assert.ok(!rec.argv.includes('--max-tokens') && !rec.argv.some((a) => /thinking/i.test(a)), 'no output or thinking limit');
  assert.equal(rec.system, SYSTEM, 'system prompt passed whole, through a file');
  assert.equal(rec.stdin, 'Summarize this.');
  assert.match(path.basename(rec.cwd), /^proxy-compacter-claude-/, 'its own working dir');
  assert.deepEqual(tmpLeft('claude'), before, 'the working dir (it holds the prompt) is removed');
});

test('claude-cli: recursion guard: ANTHROPIC_BASE_URL (the proxy) and GLM_API_KEY never reach the child', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8790', GLM_API_KEY: 'k', CLAUDECODE: '1' }) });
  await b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 });
  const [rec] = records('claude-');
  assert.equal(rec.baseUrl, false);
  assert.equal(rec.glmKey, false);
  assert.ok(rec.argv.includes('--setting-sources='), 'settings files (whose env could set the base URL) are not loaded');
  assert.equal(childEnv({ anthropic_base_url: 'x', PATH: '/bin' }).anthropic_base_url, undefined, 'any case (Windows env names)');
});

test('child environment: an allow list; credentials and unrelated settings never reach the CLI, named extras do', () => {
  const base = { PATH: '/bin', HOME: '/h', LANG: 'C', LC_ALL: 'C', Path: 'C:\\x', SystemRoot: 'C:\\Windows', CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x',
    HTTPS_PROXY: 'http://p', ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', GLM_API_KEY: 'g', COMPACT_CLIENT_KEY: 'c', AWS_SECRET_ACCESS_KEY: 's',
    GITHUB_TOKEN: 't', OPENAI_API_KEY: 'o', NPM_TOKEN: 'n', SOMETHING_ELSE: 'e' };
  const out = childEnv(base);
  assert.deepEqual(Object.keys(out).sort(), ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HOME', 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'PATH', 'Path', 'SystemRoot'].sort());
  // negative control: the same names pass once the operator names them, except the never-passed ones
  const named = childEnv({ ...base, COMPACT_BACKEND_ENV: 'OPENAI_API_KEY, ANTHROPIC_*, GLM_API_KEY' });
  assert.equal(named.OPENAI_API_KEY, 'o');
  assert.equal(named.ANTHROPIC_API_KEY, 'a');
  assert.equal(named.GLM_API_KEY, undefined, 'GLM_API_KEY never passes');
  assert.equal(childEnv({ ...base, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', COMPACT_BACKEND_ENV: 'ANTHROPIC_*' }).ANTHROPIC_BASE_URL, undefined, 'the base URL never passes');
  assert.equal(named.COMPACT_CLIENT_KEY, undefined);
  assert.equal(named.AWS_SECRET_ACCESS_KEY, undefined);
});

test('claude-cli: timeout: the child and its process group are killed by pid; the error is a timeout', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: 'sleep' }) });
  const t0 = Date.now();
  await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 5000 }), (e) => e.code === 'CLI_TIMEOUT' && e.timedOut === true);
  assert.ok(Date.now() - t0 < 9000, 'returns at the deadline');
  const pids = JSON.parse(fs.readFileSync(path.join(record, 'sleep-pids.json'), 'utf8'));
  for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(pids.filter(alive), [], 'child and grandchild gone');
});

test('claude-cli: non-zero exit, a login error, malformed output and an error result are categories, never the output', async () => {
  for (const [mode, code] of [['exit1', 'CLI_EXIT'], ['auth', 'CLI_AUTH'], ['malformed', 'CLI_BAD_OUTPUT'], ['error', 'CLI_ERROR']]) {
    const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: mode }) });
    await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }), (e) => {
      assert.equal(e.code, code, mode);
      assert.ok(!e.message.includes('SECRET-MATERIAL'), `${mode}: no child output in the error`);
      return true;
    });
  }
});

test('claude-cli: a version without the optional flags gets the system prompt on stdin, and no unknown flag', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_HELP: 'nofile' }) });
  await b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 });
  const [rec] = records('claude-');
  assert.deepEqual(rec.argv, ['-p', '--output-format', 'json', '--model', 'sonnet', '--tools=', '--strict-mcp-config', '--setting-sources=', '--no-session-persistence']);
  assert.equal(rec.stdin, `${SYSTEM}\n\nSummarize this.`);
});

test('isolation fails closed: a CLI without the isolation flags, or whose help cannot be read, gets nothing', async () => {
  for (const help of ['minimal', 'empty', 'nopersist']) {
    resetHelpCache();
    const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_HELP: help }) });
    await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }), (e) => e.code === 'CLI_SETUP', help);
  }
  const c = codexCliBackend({ bin: CODEX(), env: env({ FAKE_HELP: 'old' }) });
  await assert.rejects(c.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }), (e) => e.code === 'CLI_SETUP' && /--ignore-user-config/.test(e.message));
  // no session persistence or no way to turn the command tools off: refused, also with the user's config
  for (const [help, flag] of [['noephemeral', '--ephemeral'], ['nodisable', '--disable']]) {
    resetHelpCache();
    await assert.rejects(codexCliBackend({ bin: CODEX(), userConfig: true, env: env({ FAKE_HELP: help }) }).complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }),
      (e) => e.code === 'CLI_SETUP' && e.message.includes(flag), help);
  }
  assert.deepEqual(fs.readdirSync(record), [], 'no call was made');
  resetHelpCache();
  await codexCliBackend({ bin: CODEX(), userConfig: true, env: env({ FAKE_HELP: 'old' }) }).complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 });
  assert.ok(!records('codex-')[0].argv.includes('--ignore-user-config'), 'COMPACT_CODEX_USER_CONFIG=1 runs without it');
});

test('a shared slow help probe: each call waits no longer than its own deadline; the probe still serves the others', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_HELP_DELAY_MS: '1500' }) });
  const t0 = Date.now();
  const long = b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 });
  let shortMs = null;
  const short = b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 50 }).catch((e) => { shortMs = Date.now() - t0; throw e; });
  await assert.rejects(short, (e) => e.code === 'CLI_TIMEOUT' && e.timedOut === true);
  assert.ok(shortMs < 1000, `the 50 ms call rejected after ${shortMs} ms, not at the probe's end`);
  const r = await long;
  assert.match(r.text, /notes from fake claude/, 'the long call got the same probe and answered');
  assert.equal(records('claude-').length, 1, 'only the long call reached the CLI');
});

test('claude-cli: a success result from a run that exited non-zero is not used', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: 'okexit1' }) });
  await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }), (e) => e.code === 'CLI_EXIT');
});

test('timeout: a descendant that outlives the CLI and holds its pipes is killed with the group (POSIX)', { skip: process.platform === 'win32' }, async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: 'orphan' }) });
  let pids = [];
  try {
    await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 5000 }), (e) => e.code === 'CLI_TIMEOUT');
    pids = JSON.parse(fs.readFileSync(path.join(record, 'sleep-pids.json'), 'utf8'));
    for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(pids.filter(alive), []);
  } finally {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('claude-cli: --system-prompt-file is found where claude 2.1 names it, inside --bare\'s text', () => {
  const b = claudeCliBackend({});
  const base = '  --output-format <f>\n  --tools <tools...>\n  --strict-mcp-config  x\n  --setting-sources <s>\n  --no-session-persistence  x';
  const help = `  --bare   Minimal mode ... via: --system-prompt[-file],\n${base}`;
  assert.deepEqual(b.argsFor('/d/s.txt', help), ['-p', '--output-format', 'json', '--model', 'sonnet', '--system-prompt-file', '/d/s.txt', '--tools=', '--strict-mcp-config', '--setting-sources=', '--no-session-persistence']);
  assert.ok(!b.argsFor('/d/s.txt', `  --system-prompt <prompt>\n${base}`).includes('--system-prompt-file'));
});

test('claude-cli: a missing binary is a spawn error; an unsafe model name is refused at config time', async () => {
  const b = claudeCliBackend({ bin: path.join(root, 'no-such-claude'), env: env() });
  await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 2000 }), (e) => e.code === 'CLI_SPAWN');
  assert.throws(() => claudeCliBackend({ model: 'sonnet; rm -rf /' }), /model name not accepted/);
  assert.throws(() => claudeCliBackend({ model: '--dangerously-skip-permissions' }), /model name not accepted/);
});

// --- codex-cli ----------------------------------------------------------------------------------------------------

test('codex-cli: success: exec read-only in an empty dir, prompt on stdin, final message from -o, usage from turn.completed', async () => {
  const b = codexCliBackend({ bin: CODEX(), model: 'gpt-5.5', env: env({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8790', GLM_API_KEY: 'k' }) });
  assert.equal(b.label, 'codex-cli:gpt-5.5');
  const r = await b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 });
  assert.match(r.text, /notes from fake codex/);
  assert.equal(r.thinkingText, 'thinking about it');
  assert.deepEqual(r.usage, { input_tokens: 200, cache_read_input_tokens: 50, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 } });
  const [rec] = records('codex-');
  assert.deepEqual(rec.argv.slice(0, 5), ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--json']);
  // the fake's cwd is the real path: on macOS the temp dir is reached through /var -> /private/var
  const cArg = rec.argv[rec.argv.indexOf('-C') + 1];
  assert.ok(rec.cwd === cArg || (process.platform === 'darwin' && rec.cwd === `/private${cArg}`), `${rec.cwd} vs ${cArg}`);
  assert.match(path.basename(rec.cwd), /^proxy-compacter-codex-/);
  assert.equal(fs.existsSync(rec.cwd), false, 'its working dir is removed');
  for (const f of ['--ephemeral', '--ignore-user-config', '-m']) assert.ok(rec.argv.includes(f), f);
  // the command tools are off: a read-only sandbox alone still lets a command read files
  const off = rec.argv.flatMap((a, i) => (a === '--disable' ? [rec.argv[i + 1]] : []));
  assert.deepEqual(off, ['shell_tool', 'unified_exec']);
  assert.ok(!rec.argv.some((a) => /dangerously|reasoning_effort/.test(a)), 'no bypass flag, no effort limit');
  assert.equal(rec.argv.at(-1), '-', 'prompt on stdin');
  assert.equal(rec.stdin, `${CODEX_PREFACE}\n\n${SYSTEM}\n\nSummarize this.`);
  assert.equal(rec.baseUrl, false);
  assert.equal(rec.glmKey, false);
});

test('codex-cli: non-zero exit, a failed turn and malformed output are categories', async () => {
  for (const [mode, code] of [['exit1', 'CLI_EXIT'], ['failed', 'CLI_ERROR'], ['malformed', 'CLI_BAD_OUTPUT']]) {
    const b = codexCliBackend({ bin: CODEX(), env: env({ FAKE_CODEX_MODE: mode }) });
    await assert.rejects(b.complete({ system: SYSTEM, messages: MSGS, timeoutMs: 20000 }), (e) => e.code === code && !e.message.includes('SECRET-MATERIAL'), mode);
  }
});

// --- the prompt, the parsers, spawning on Windows ----------------------------------------------------------------

test('renderMessages: one user string is itself; an excerpt becomes labelled turns with its tool calls and results', () => {
  assert.equal(renderMessages([{ role: 'user', content: 'x' }]), 'x');
  const t = renderMessages([
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'I check' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a.js' }], is_error: true }, { type: 'text', text: 'END' }] },
  ]);
  assert.equal(t, '[[user turn]]\ncontext\n\n[[assistant turn]]\nI check\n\n[tool call: Bash]\n{"command":"ls"}\n\n[[user turn]]\n[tool result, error]\na.js\n\nEND');
});

test('parsers: claude JSON (whole or last line), codex events', () => {
  assert.equal(parseClaudeJson('{"type":"result","result":"x"}').result, 'x');
  assert.equal(parseClaudeJson('warning line\n{"type":"result","result":"y"}').result, 'y');
  assert.equal(parseClaudeJson('nope'), null);
  assert.equal(parseClaudeJson('[1]'), null);
  const ev = parseCodexEvents('noise\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":"9"}}');
  assert.equal(ev.completed, true);
  assert.deepEqual(ev.usage, { input_tokens: 1 }, 'a string count is dropped');
});

test('Windows: an npm .cmd shim runs its script with node, no shell, preferred to npm\'s extensionless launcher; another .bat is refused', () => {
  const dir = path.join(root, 'win bin');
  fs.mkdirSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code'), { recursive: true });
  const script = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  fs.writeFileSync(script, '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\nGOTO start\r\n:start\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
  fs.writeFileSync(path.join(dir, 'codex.bat'), '@echo off\r\nsomething.exe %*\r\n');
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexec node cli.js "$@"\n');
  const wenv = { Path: `C:\\nowhere;"${dir}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(findOnPath('claude', { env: wenv, platform: 'win32' }), path.join(dir, 'claude.cmd'));
  assert.equal(shimScript(path.join(dir, 'claude.cmd')), script);
  assert.deepEqual(resolveCommand('claude', ['-p', '--model', 'sonnet'], { env: wenv, platform: 'win32' }),
    { command: process.execPath, args: [script, '-p', '--model', 'sonnet'] });
  assert.throws(() => resolveCommand('codex', ['exec'], { env: wenv, platform: 'win32' }), (e) => e.code === 'CLI_SPAWN' && /not an npm shim/.test(e.message));
  // npm's shim for a native executable (Claude Code 2.1: bin/claude.exe) runs the .exe itself
  const ndir = path.join(root, 'win native');
  fs.mkdirSync(path.join(ndir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
  const exe = path.join(ndir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  fs.writeFileSync(exe, '');
  fs.writeFileSync(path.join(ndir, 'claude.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
  assert.deepEqual(resolveCommand('claude', ['-p'], { env: { Path: ndir, PATHEXT: '.EXE;.CMD' }, platform: 'win32' }), { command: exe, args: ['-p'] });
  // a .js binary set by path runs with node; a path with spaces is one argument
  assert.deepEqual(resolveCommand(script, ['-p'], { env: wenv, platform: 'win32' }), { command: process.execPath, args: [script, '-p'] });
});

// --- configuration and the compaction path -------------------------------------------------------------------------

const ENV_KEYS = ['COMPACT_BACKEND', 'COMPACT_BACKEND_MODEL', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_BACKEND_CONTEXT_TOKENS', 'COMPACT_BACKEND_EFFORT',
  'COMPACT_CLAUDE_BIN', 'COMPACT_CODEX_BIN', 'COMPACT_CODEX_USER_CONFIG', 'GLM_API_KEY', 'GLM_MODEL', 'GLM_FALLBACK_MODEL', 'COMPACT_LAYOUT',
  'FAKE_CLI_RECORD', 'FAKE_CLAUDE_MODE', 'FAKE_CODEX_MODE', 'COMPACT_MERGE', 'COMPACT_OPEN_ITEMS', 'COMPACT_BACKEND_ENV'];
function withEnv(t, vars) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { COMPACT_BACKEND_ENV: 'FAKE_*' }, vars);
}

test('config: unset or "glm" is glmFromEnv exactly; CLI backends, models, fallback chain, bad names', (t) => {
  withEnv(t, { GLM_API_KEY: 'k' });
  assert.deepEqual(summarizerFromEnv(), glmFromEnv());
  process.env.COMPACT_BACKEND = 'glm';
  assert.deepEqual(summarizerFromEnv({ attempts: 2 }), glmFromEnv({ attempts: 2 }));
  process.env.COMPACT_BACKEND = 'claude-cli';
  let s = summarizerFromEnv();
  assert.equal(s.model, 'claude-cli:sonnet');
  assert.equal(s.fallbackModel, null, 'a CLI primary has no fallback unless one is set');
  assert.equal(cliOnly(s), true);
  assert.equal(s.backends['claude-cli:sonnet'].contextTokens, 200000);
  process.env.COMPACT_BACKEND_MODEL = 'haiku';
  process.env.COMPACT_BACKEND_FALLBACK = 'codex-cli:gpt-5.5';
  s = summarizerFromEnv();
  assert.equal(s.model, 'claude-cli:haiku');
  assert.equal(s.fallbackModel, 'codex-cli:gpt-5.5');
  assert.deepEqual(Object.keys(s.backends).sort(), ['claude-cli:haiku', 'codex-cli:gpt-5.5']);
  assert.equal(cliOnly(s), true);
  process.env.COMPACT_BACKEND_FALLBACK = 'glm';
  s = summarizerFromEnv();
  assert.equal(s.fallbackModel, 'glm-5.4');
  assert.equal(cliOnly(s), false, 'a GLM fallback needs the key');
  process.env.COMPACT_BACKEND = 'glm';
  process.env.COMPACT_BACKEND_FALLBACK = 'claude-cli';
  s = summarizerFromEnv();
  assert.deepEqual([s.model, s.fallbackModel], ['glm-5.4', 'claude-cli:sonnet'], 'glm first, then the CLI');
  process.env.COMPACT_BACKEND_FALLBACK = 'none';
  assert.equal(summarizerFromEnv().fallbackModel, null);
  process.env.COMPACT_BACKEND = 'glm:glm-5.3';
  delete process.env.COMPACT_BACKEND_FALLBACK;
  assert.deepEqual([summarizerFromEnv().model, summarizerFromEnv().fallbackModel], ['glm-5.3', null], 'the suffix is honoured; glm-5.3 is also the fallback, so none');
  process.env.GLM_MODEL = 'glm-5.3';
  process.env.COMPACT_BACKEND = 'glm:glm-5.4';
  assert.deepEqual([summarizerFromEnv().model, summarizerFromEnv().fallbackModel], ['glm-5.4', 'glm-5.3'], 'fallback checked against the effective primary');
  delete process.env.GLM_MODEL;
  process.env.COMPACT_BACKEND = 'gemini';
  assert.throws(() => summarizerFromEnv(), /unknown backend "gemini"/);
  assert.deepEqual(parseBackendSpec('codex-cli:o4'), { name: 'codex-cli', model: 'o4' });
});

test('GLM: the requests the glm backend sends are byte for byte what they were before backends existed', async () => {
  const gold = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  const now = await captureGlmRequests(compactor);
  assert.equal(now.length, gold.length);
  for (let i = 0; i < gold.length; i++) {
    assert.equal(now[i].url, gold[i].url, `request ${i} url`);
    assert.deepEqual(now[i].headers, gold[i].headers, `request ${i} headers`);
    assert.equal(now[i].body, gold[i].body, `request ${i} body bytes`);
  }
});

test('glmBackend: the GLM HTTP call behind the same complete() interface', async () => {
  let seen;
  const b = glmBackend({ baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', async fetch(url, init) {
    seen = JSON.parse(init.body);
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, async json() { return { content: [{ type: 'thinking', thinking: 'th' }, { type: 'text', text: 'notes' }], stop_reason: 'end_turn', usage: { output_tokens: 3 } }; } };
  } });
  assert.deepEqual([b.name, b.model, b.supportsThinking], ['glm', 'glm-5.4', true]);
  const r = await b.complete({ system: 's', messages: MSGS });
  assert.deepEqual(r, { text: 'notes', thinkingText: 'th', usage: { output_tokens: 3 }, stop: 'end_turn' });
  assert.equal(seen.max_tokens, 131072, 'the full output room, as every GLM call');
});

const span3 = (n = 2, size = 300) => {
  const msg = (role, content) => ({ role, content });
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 --json state #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN on /srv/app/a.js ${'log line '.repeat(size)}` }])];
  return [msg('user', 'opening: you run the review track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'watch PR #41' }]),
    ...Array.from({ length: n }, (_, i) => round(`toolu_${i}`, `checking PR #41, round ${i}`)).flat()];
};
const ARCH = { path: '/x/000002-000007.md', turns: 'T2-T6' };

test('compactWithEnv on claude-cli: no GLM key needed, the summary comes from the CLI, the log names the backend', async (t) => {
  withEnv(t, { COMPACT_BACKEND: 'claude-cli', COMPACT_CLAUDE_BIN: CLAUDE(), FAKE_CLI_RECORD: record, ANTHROPIC_BASE_URL: 'http://127.0.0.1:8790' });
  t.after(() => { delete process.env.ANTHROPIC_BASE_URL; });
  const logs = [];
  const r = await compactWithEnv({ messages: [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }],
    keepHead: 1, cut: 3, log: (x) => logs.push(x) });
  assert.match(r.summary, /notes from fake claude/);
  assert.deepEqual(r.stats.models, ['claude-cli:sonnet']);
  assert.ok(logs.some((x) => /GLM call 1 claude-cli:sonnet: 120 in \(7 cached\) \/ 45 out/.test(x)), logs.join('\n'));
  const [rec] = records('claude-');
  assert.equal(rec.baseUrl, false, 'the summary call never goes through the proxy');
  assert.match(rec.stdin, /=== SEGMENT 1/);
});

test('fallback chain: claude-cli fails, the same call is answered by codex-cli', async (t) => {
  withEnv(t, { COMPACT_BACKEND: 'claude-cli', COMPACT_BACKEND_FALLBACK: 'codex-cli', COMPACT_CLAUDE_BIN: CLAUDE(), COMPACT_CODEX_BIN: CODEX(),
    FAKE_CLI_RECORD: record, FAKE_CLAUDE_MODE: 'exit1', COMPACT_LAYOUT: '3', COMPACT_OPEN_ITEMS: '0' });
  const logs = [];
  const r = await compactWithEnv({ messages: span3(), keepHead: 2, cut: span3().length, archive: ARCH, openItems: [], log: (x) => logs.push(x) });
  assert.match(r.summary, /notes from fake codex/);
  assert.deepEqual(r.stats.models, ['codex-cli:default']);
  assert.ok(logs.some((x) => /claude-cli:sonnet unavailable \(BackendError CLI_EXIT\); retrying this call on codex-cli:default/.test(x)), logs.join('\n'));
  assert.equal(records('claude-').length, 1);
  assert.equal(records('codex-').length, 1);
  assert.ok(!logs.join('\n').includes('SECRET-MATERIAL'), 'no child output in the log');
});

test('a CLI that is not logged in is not retried (the fallback, when set, is still tried)', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: 'auth' }) });
  const glm = { model: b.label, backends: { [b.label]: b }, attempts: 3, retryBaseMs: 1 };
  await assert.rejects(compact({ messages: span3(), keepHead: 2, cut: span3().length, glm, layout: 3, archive: ARCH, log: () => {} }), (e) => e.code === 'CLI_AUTH');
  assert.equal(records('claude-').length, 1, 'one call, no retries');
});

test('fallback: a retryable primary failure is retried even when the CLI fallback cannot start', async () => {
  const b = claudeCliBackend({ bin: path.join(root, 'no-such-claude'), env: env() });
  let calls = 0;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: b.label, backends: { [b.label]: b }, attempts: 2, retryBaseMs: 1,
    async fetch() { calls++; return { ok: false, status: 529, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"overloaded_error"}}'; } }; } };
  await assert.rejects(compact({ messages: span3(), keepHead: 2, cut: span3().length, glm, layout: 3, archive: ARCH, log: () => {} }), /failed after 2 attempts/);
  assert.equal(calls, 2, 'the GLM primary was tried on both attempts');
});

test('timeout in a compaction: the call fails as a timeout and is retried; the child is gone', async () => {
  const b = claudeCliBackend({ bin: CLAUDE(), env: env({ FAKE_CLAUDE_MODE: 'sleep' }) });
  const glm = { model: b.label, backends: { [b.label]: b }, attempts: 1 };
  const logs = [];
  await assert.rejects(compact({ messages: span3(), keepHead: 2, cut: span3().length, glm, layout: 3, archive: ARCH, glmTimeoutMs: 5000, log: (x) => logs.push(x) }),
    /failed after 1 attempts: claude-cli call timed out/);
  assert.ok(logs.some((x) => /discarded \(timeout\)/.test(x)), logs.join('\n'));
  const pids = JSON.parse(fs.readFileSync(path.join(record, 'sleep-pids.json'), 'utf8'));
  for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(pids.filter(alive), []);
});

test('context fitting: a small window splits layout 3 into several calls, each within the window', async () => {
  // 84,000 tokens: about 4,000 tokens (14,000 chars) of material per call once the prompt and answer are reserved
  const b = claudeCliBackend({ bin: CLAUDE(), contextTokens: 84000, env: env() });
  const glm = { model: b.label, backends: { [b.label]: b }, attempts: 1 };
  assert.equal(contextChunkTokens(glm), fitChunkTokens(84000));
  assert.equal(fitChunkTokens(84000), 4000);
  // GLM has a window too (live 2026-12-06: 7.4M chars in one call, HTTP 400); 0 turns the limit off
  // the window less the prompt and the max_tokens every GLM call asks for (131072 by default)
  assert.equal(contextChunkTokens({ model: 'glm-5.4', apiKey: 'k', baseUrl: 'x' }), Math.floor((GLM_CONTEXT_TOKENS - 16000 - 131072) * 0.85), 'GLM: its default window');
  assert.equal(contextChunkTokens({ model: 'glm-5.4', apiKey: 'k', baseUrl: 'x', contextTokens: 300000, maxTokensCap: 16000 }), fitChunkTokens(300000), 'a smaller max_tokens reserves the CLI 64000');
  assert.equal(contextChunkTokens({ model: 'glm-5.4', apiKey: 'k', baseUrl: 'x', contextTokens: 0 }), Number.POSITIVE_INFINITY, 'GLM: limit off');
  const logs = [];
  const spanMsgs = span3(6, 1000);   // ~9,000 chars of tool output per round
  const r = await compact({ messages: spanMsgs, keepHead: 2, cut: spanMsgs.length, glm, layout: 3, archive: ARCH, log: (x) => logs.push(x) });
  const calls = records('claude-');
  assert.ok(calls.length >= 2, `${calls.length} calls`);
  for (const c of calls) assert.ok(c.stdin.length < 4000 * 3.5 + 12000, `one call's prompt ${c.stdin.length} chars`);
  assert.ok(logs.some((x) => /holds about 4000 tokens of material per call/.test(x)));
  assert.ok(!r.blocks[0].items.some((it) => it.kind === 'work-detail'), 'every chunk summarized');
  assert.ok(r.blocks[0].items.filter((it) => it.kind === 'work-summary').length >= 2);
});

test('merge on a CLI backend: notes that do not fit one call are not merged; the stack is folded instead', async (t) => {
  withEnv(t, { COMPACT_BACKEND: 'claude-cli', COMPACT_BACKEND_CONTEXT_TOKENS: '84000', COMPACT_CLAUDE_BIN: CLAUDE(), FAKE_CLI_RECORD: record, COMPACT_MERGE: '1' });
  const block = (i) => ({ header: 'H3', layout: 2, attrs: { archive: `/a/${i}.md`, turns: `T${i}` }, recompacted: 0,
    items: [{ kind: 'user', n: 1, text: `ask ${i}` }, { kind: 'work-summary', text: `notes ${i} ${'x'.repeat(9000)}` }] });
  const logs = [];
  const r = await recompactWithEnv({ blocks: [block(1), block(2), block(3), block(4), block(5), block(6)], budgetTokens: 3000, log: (x) => logs.push(x) });
  assert.ok(logs.some((x) => /merge failed \(merge: \d+ tokens of notes do not fit one call of the summariser \(about 4000\)\); folding instead/.test(x)), logs.join('\n'));
  assert.equal(records('claude-').length, 0, 'no call made');
  assert.ok(r.blocks);
});
