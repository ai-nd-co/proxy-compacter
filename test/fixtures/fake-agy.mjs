#!/usr/bin/env node
// A stand-in for `agy --print= --input-format stream-json --output-format stream-json` (test/agy-backend.test.mjs).
// FAKE_AGY_MODE: ok (default) | tool | cut | error | quota (the refusal is in the log file only, as agy writes it) |
// exit1 | malformed | sleep (after the init event). FAKE_HELP=old: no --agent. Like agy it saves the run under HOME;
// `conversations clean --yes <id>` removes the conversation and leaves the brain folder.
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2), mode = process.env.FAKE_AGY_MODE || 'ok';
const ID = '11111111-2222-4333-8444-555555555555';
const home = path.join(process.env.HOME || process.env.USERPROFILE, '.gemini', 'antigravity-cli');
const note = (name, o) => fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, `${name}-${process.pid}.json`), JSON.stringify(o));
if (argv.includes('--help')) {
  console.log(`${process.env.FAKE_HELP === 'old' ? '' : '  --agent <name>\n'}  --settings <json>\n  --no-server\n  --input-format <f>\n  --output-format <f>\n  --log-file <f>\n  --disable-slash-commands\n  --model <m>\n  --effort <e>\n  -p, --print [prompt]`);
  process.exit(0);
}
if (argv[0] === 'conversations') {
  note('clean', { argv });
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
  ev({ event: 'step_update', step_update: { step_type: 'user_input' } });
  if (mode === 'quota') {
    fs.writeFileSync(opt('--log-file'), 'E error generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. SECRET-MATERIAL. Resets in 69h8m59s.: RESOURCE_EXHAUSTED\n');
    ev({ event: 'result', result: { status: 'ERROR', response: '' } });
    process.exit(0);
  }
  if (mode === 'error') { ev({ event: 'result', result: { status: 'ERROR', error: 'SECRET-MATERIAL' } }); process.exit(0); }
  if (mode === 'tool') ev({ event: 'step_update', step_update: { step_type: 'run_command' } });
  ev({ event: 'step_update', step_update: { step_type: 'agent_response' } });
  const input = mode === 'cut' ? 100 : Math.ceil((agent.length + stdin.length) / 3);
  ev({ event: 'result', result: { status: 'SUCCESS', response: process.env.FAKE_TEXT || 'notes from fake agy', usage: { input_tokens: input, output_tokens: 60, thinking_tokens: 20, cache_read_tokens: 0 } } });
});
