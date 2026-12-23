#!/usr/bin/env node
// A stand-in for `codex exec --json -o <file> -` (test/backends.test.mjs). FAKE_CODEX_MODE: ok (default) | exit1 |
// malformed (no turn.completed, no final message) | failed (turn.failed) | quota (Codex's usage-limit error, exit 1) | quota-text (FAKE_QUOTA_TEXT as the failed turn's message) | auth-stderr | auth-event (a login failure, as the
// installed CLI words it) | okexit1-auth (an answer about a 401, then exit 1). FAKE_CLI_RECORD as in fake-claude.mjs.
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
// FAKE_HELP=old: a version without --ignore-user-config
if (argv.includes('--help')) {
  console.log(`  -m, --model <MODEL>\n  -s, --sandbox <SANDBOX_MODE>\n  -C, --cd <DIR>\n  --skip-git-repo-check\n${process.env.FAKE_HELP === 'noephemeral' ? '' : '  --ephemeral\n'}${process.env.FAKE_HELP === 'nodisable' ? '' : '  --disable <FEATURE>\n'}${process.env.FAKE_HELP === 'old' ? '' : '  --ignore-user-config\n'}  --color <COLOR>\n  --json\n  -o, --output-last-message <FILE>`);
  process.exit(0);
}
const mode = process.env.FAKE_CODEX_MODE || 'ok';
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const rec = { argv, cwd: process.cwd(), stdin, baseUrl: 'ANTHROPIC_BASE_URL' in process.env, glmKey: 'GLM_API_KEY' in process.env, pid: process.pid };
  if (process.env.FAKE_CLI_RECORD) fs.writeFileSync(path.join(process.env.FAKE_CLI_RECORD, `codex-${process.pid}.json`), JSON.stringify(rec));
  if (mode === 'exit1') { process.stderr.write('codex failed SECRET-MATERIAL\n'); process.exit(1); }
  if (mode === 'auth-stderr') { process.stderr.write('Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n'); process.exit(1); }
  if (mode === 'malformed') { console.log('garbage SECRET-MATERIAL'); process.exit(0); }
  const ev = (o) => console.log(JSON.stringify(o));
  ev({ type: 'thread.started', thread_id: 't1' });
  if (mode === 'quota') {
    ev({ type: 'error', message: 'You\u2019ve hit your usage limit. Upgrade to Pro, or try again in 2 hours 5 minutes. SECRET-MATERIAL' });
    ev({ type: 'turn.failed', error: { message: 'You\u2019ve hit your usage limit. SECRET-MATERIAL' } });
    process.exit(1);
  }
  if (mode === 'quota-text') { ev({ type: 'turn.failed', error: { message: process.env.FAKE_QUOTA_TEXT } }); process.exit(1); }
  if (mode === 'auth-event') {
    ev({ type: 'error', message: 'unexpected status 401 Unauthorized: Not logged in' });
    ev({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } });
    process.exit(1);
  }
  if (mode === 'okexit1-auth') {
    ev({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'fixed the authentication check; the app no longer returns 401 Unauthorized' } });
    process.exit(1);
  }
  if (mode === 'failed') { ev({ type: 'turn.failed', error: { message: 'SECRET-MATERIAL' } }); process.exit(0); }
  const segs = [...stdin.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
  const text = process.env.FAKE_TEXT || (segs.length ? segs.map((n) => `=== NOTES ${n} ===\nnotes from fake codex\n- ${'detail '.repeat(40)}`).join('\n')
    : `Task: watch PR #41.\n- notes from fake codex; checked PR #41 with gh pr view; state OPEN ${'and the log said so '.repeat(30)}`);
  ev({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'thinking about it' } });
  ev({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } });
  ev({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 60, reasoning_output_tokens: 20 } });
  const o = argv.indexOf('-o');
  fs.writeFileSync(argv[o + 1], text);
});
