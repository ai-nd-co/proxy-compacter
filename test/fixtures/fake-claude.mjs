#!/usr/bin/env node
// A stand-in for the `claude` CLI in print mode (test/backends.test.mjs). FAKE_CLAUDE_MODE: ok (default) | sleep |
// orphan | exit1 | okexit1 | auth | malformed | error | quota | quota-model | quota-epoch | quota-text (FAKE_QUOTA_TEXT as the error result) | okexit1-usage | okexit1-auth | auth-stderr. FAKE_CLI_RECORD: a directory each run writes <pid>.json into (argv, cwd, stdin, the
// env names that matter, the system prompt file's text). FAKE_HELP=minimal prints a help without the optional flags.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const argv = process.argv.slice(2);
// FAKE_HELP: (default) every flag | nofile: no --system-prompt-file and none of the optional ones | nopersist: no
// --no-session-persistence | minimal: no --tools or --setting-sources (an old version) | empty: prints nothing
const HELP = {
  full: '  -p, --print\n  --output-format <format>\n  --model <model>\n  --system-prompt-file <file>\n  --tools <tools...>\n  --strict-mcp-config   x\n  --setting-sources <sources>\n  --safe-mode   x\n  --no-session-persistence   x\n  --disable-slash-commands   x\n  --effort <level>',
  nofile: '  -p, --print\n  --output-format <format>\n  --model <model>\n  --tools <tools...>\n  --strict-mcp-config   x\n  --setting-sources <sources>\n  --no-session-persistence   x',
  // a version with every isolation flag but --no-session-persistence
  nopersist: '  -p, --print\n  --output-format <format>\n  --model <model>\n  --tools <tools...>\n  --strict-mcp-config   x\n  --setting-sources <sources>',
  minimal: '  -p, --print\n  --output-format <format>\n  --model <model>\n  --strict-mcp-config',
  empty: '',
};
// FAKE_HELP_DELAY_MS: the help answers only after this long (a slow first probe)
if (argv.includes('--help')) {
  const h = HELP[process.env.FAKE_HELP || 'full'];
  setTimeout(() => { if (h) console.log(h); process.exit(0); }, Number(process.env.FAKE_HELP_DELAY_MS || 0));
}
if (!argv.includes('--help')) main();
function main() {
const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const sp = argv.indexOf('--system-prompt-file');
  const rec = { argv, cwd: process.cwd(), stdin, system: sp >= 0 ? fs.readFileSync(argv[sp + 1], 'utf8') : null,
    baseUrl: 'ANTHROPIC_BASE_URL' in process.env, glmKey: 'GLM_API_KEY' in process.env, pid: process.pid };
  if (process.env.FAKE_CLI_RECORD) fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, `claude-${process.pid}.json`), JSON.stringify(rec));
  if (mode === 'sleep') {
    // a grandchild in the same process group: the timeout must take it too
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (process.env.FAKE_CLI_RECORD) fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, 'sleep-pids.json'), JSON.stringify([process.pid, g.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'orphan') {
    // the leader exits at once; a grandchild keeps its stdout open and lives on (the deadline must still take it)
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (process.env.FAKE_CLI_RECORD) fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, 'sleep-pids.json'), JSON.stringify([g.pid]));
    process.exit(0);
  }
  if (mode === 'okexit1') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'half an answer' })); process.exit(1); }
  if (mode === 'exit1') { process.stderr.write('something broke: SECRET-MATERIAL\n'); process.exit(1); }
  if (mode === 'auth') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
  if (mode === 'malformed') { console.log('this is not json SECRET-MATERIAL'); process.exit(0); }
  // out of usage, as Claude Code words it (its error result); the epoch form is the older one
  if (mode === 'quota') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm (SECRET-MATERIAL)" })); process.exit(1); }
  // one model's own limit, as seen live (2026-12-23): the other models may still answer
  if (mode === 'quota-model') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your Fable limit · resets Dec 28, 3am (Asia/Tokyo)\nSwitch to another model to continue." })); process.exit(1); }
  if (mode === 'quota-text') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: process.env.FAKE_QUOTA_TEXT })); process.exit(1); }
  if (mode === 'quota-epoch') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${process.env.FAKE_RESET_EPOCH}` })); process.exit(1); }
  // an answer that talks about usage limits, from a run that then failed: not an out-of-usage answer
  if (mode === 'okexit1-usage') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'the agent hit your usage limit check' })); process.exit(1); }
  // an answer about a login bug, from a run that then failed: not a login failure of the CLI
  if (mode === 'okexit1-auth') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'fixed the authentication check; the app no longer returns 401 Unauthorized' })); process.exit(1); }
  if (mode === 'auth-stderr') { process.stderr.write('Invalid API key · Please run /login\n'); process.exit(1); }
  if (mode === 'error') { console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'SECRET-MATERIAL' })); process.exit(0); }
  const segs = [...stdin.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
  const text = process.env.FAKE_TEXT || (segs.length ? segs.map((n) => `=== NOTES ${n} ===\nnotes from fake claude\n- ${'detail '.repeat(40)}`).join('\n')
    : `Task: watch PR #41.\n- notes from fake claude; checked PR #41 with gh pr view; state OPEN ${'and the log said so '.repeat(30)}`);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn', num_turns: 1,
    usage: { input_tokens: 120, cache_read_input_tokens: 7, output_tokens: 45, service_tier: 'standard' } }));
});
}
