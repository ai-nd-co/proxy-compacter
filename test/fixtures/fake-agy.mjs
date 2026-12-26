#!/usr/bin/env node
// A stand-in for `agy --print= --input-format stream-json --output-format stream-json` (test/agy-backend.test.mjs).
// FAKE_AGY_MODE: ok (default) | tool | cut | nousage | error | quota (the refusal is in the log file only, as agy writes
// it, after another refusal) | quota-stderr | quota-stderr-long | auth-stderr-long | quota-error-long | exit1 | okexit1 (an answer, then exit 1) | malformed | two-runs | two-results |
// noprompt | sleep (after the init event) | linger (after the result) | latefail (exit 1 a little after the result). FAKE_CLEAN: slow | fail. FAKE_HELP: one flag the help leaves out. Like agy it saves the run under HOME;
// `conversations clean --yes <id>` removes the conversation and leaves the brain folder.
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2), mode = process.env.FAKE_AGY_MODE || 'ok';
const ID = '11111111-2222-4333-8444-555555555555';
const home = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'antigravity-cli');
const note = (name, o) => fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, `${name}-${process.pid}.json`), JSON.stringify(o));
if (argv.includes('--help')) {
  console.log(['--agent <name>', '--settings <json>', '--no-server', '--input-format <f>', '--output-format <f>', '--log-file <f>', '--disable-slash-commands', '--model <m>', '--effort <e>', '-p, --print [prompt]']
    .filter((l) => !process.env.FAKE_HELP || !l.includes(process.env.FAKE_HELP)).map((l) => `  ${l}`).join('\n'));
  process.exit(0);
}
if (argv[0] === 'conversations') {
  note('clean', { argv });
  if (process.env.FAKE_CLEAN === 'fail') process.exit(1);
  if (process.env.FAKE_CLEAN === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
  fs.rmSync(path.join(home, 'conversations', `${argv.at(-1)}.db`), { force: true });
  process.exit(0);
}
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const opt = (f) => argv[argv.indexOf(f) + 1];
  const agent = fs.readFileSync(path.join('.agents', 'agents', `${opt('--agent')}.md`), 'utf8');
  note('agy', { argv, cwd: process.cwd(), stdin, agent, pid: process.pid, endpoint: 'ANTIGRAVITY_CLOUD_CODE_ENDPOINT' in process.env });
  fs.mkdirSync(path.join(home, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(home, 'conversations', `${ID}.db`), 'x');
  fs.mkdirSync(path.join(home, 'brain', ID), { recursive: true });
  fs.writeFileSync(path.join(home, 'brain', ID, 'log'), 'x');
  const ev = (o) => fs.writeSync(1, `${JSON.stringify(o)}\n`);
  if (mode === 'malformed') { ev('SECRET-MATERIAL'); process.exit(0); }
  ev({ event: 'init', conversation_id: ID });
  if (mode === 'sleep') { setInterval(() => {}, 1000); return; }
  if (mode === 'exit1') { process.stderr.write('agy failed SECRET-MATERIAL\n'); process.exit(1); }
  if (mode !== 'noprompt') ev({ event: 'step_update', step_update: { step_type: 'user_input' } });
  if (mode === 'quota') {
    fs.writeFileSync(opt('--log-file'), 'E transport error (NotFound, HTTP 404): no such thing\nE error generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. SECRET-MATERIAL. Resets in 69h8m59s.: RESOURCE_EXHAUSTED\n');
    ev({ event: 'result', result: { status: 'ERROR', response: '' } });
    process.exit(0);
  }
  if (mode === 'quota-stderr') { process.stderr.write('Error: You have exhausted your capacity on this model. SECRET-MATERIAL\n'); ev({ event: 'result', result: { status: 'ERROR' } }); process.exitCode = 0; return; }
  if (mode.endsWith('-stderr-long')) {
    const said = mode.startsWith('quota') ? 'Individual quota reached. SECRET-MATERIAL. Resets in 3h0m0s.' : 'Error: not logged in';
    process.stderr.write(`${said}\n${'at some line of a trace\n'.repeat(400)}`); ev({ event: 'result', result: { status: 'ERROR' } }); process.exitCode = 0; return;
  }
  if (mode === 'quota-error-long') { ev({ event: 'result', result: { status: 'ERROR', error: `${'some detail; '.repeat(300)}Individual quota reached. SECRET-MATERIAL` } }); process.exitCode = 0; return; }
  if (mode === 'error') { ev({ event: 'result', result: { status: 'ERROR', error: 'SECRET-MATERIAL' } }); process.exit(0); }
  if (mode === 'tool') ev({ event: 'step_update', step_update: { step_type: 'run_command' } });
  ev({ event: 'step_update', step_update: { step_type: 'agent_response' } });
  const input = mode === 'cut' ? 100 : Math.ceil((agent.length + stdin.length) / 3);
  // most of a long prompt is reported as cached
  const usage = mode === 'nousage' ? { input_tokens: 'many' } : { input_tokens: 1, output_tokens: 60, thinking_tokens: 20, cache_read_tokens: input };
  const text = process.env.FAKE_TEXT || `Task: watch PR #41.\n- notes from fake agy; checked PR #41; state OPEN ${'and the log said so '.repeat(30)}`;
  ev({ event: 'result', result: { conversation_id: ID, status: 'SUCCESS', response: text, usage } });
  if (mode === 'two-results') ev({ event: 'result', result: { status: 'SUCCESS', response: 'another', usage } });
  if (mode === 'two-runs') ev({ event: 'init', conversation_id: '99999999-2222-4333-8444-555555555555' });
  if (mode === 'latefail') setTimeout(() => process.exit(1), 500);
  if (mode === 'linger') setInterval(() => {}, 1000);
  if (mode === 'okexit1') process.exit(1);
});
