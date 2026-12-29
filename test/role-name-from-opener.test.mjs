// The role file found by the name a track's opening prompt gives it ("You are the <name> track"), for sessions with
// no agent-hub text (started outside the workspace that has the hub hook, seen 2026-12-04). Design decision:
// every proxied agent gets its full rules back.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, openerNameOf, resumeNameOf, roleByHubName } from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const text = (t) => ({ type: 'text', text: t });
const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/;
const HUB = 'SessionStart:compact hook success: [agent-hub] This session is already on the hub as "greenleaf-release" and its watcher is running (pid 2814527). Leave that watcher as it is.';
// an invented opener in the shape a track's first typed message has, after the reminders Claude Code puts before it
const OPENER_TEXT = "You are the chatdesk track. Wait for the lead's brief before doing anything else; it has been sent already. Do not start work until you have read it.";
const REMINDERS = [
  text('<system-reminder>\nCodebase and user instructions are shown below.\n\nContents of /home/u/projects/tipjar/CLAUDE.md:\n\nYou are the decoy track.\n</system-reminder>'),
  text('<system-reminder>\nAs you answer the user\'s questions, you can use the following context:\n# currentDate\n</system-reminder>\n'),
];
const firstUser = (...blocks) => ({ messages: [msg('user', blocks), msg('assistant', [text('Ready.')])] });

function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-rno-')));
  const tracks = path.join(dir, 'ai', 'prompts', 'tracks');
  fs.mkdirSync(tracks, { recursive: true });
  const w = (rel, t) => { const p = path.join(dir, rel); fs.writeFileSync(p, t); return p; };
  return { dir, tracks, w, base: w('ai/prompts/tracks/_shared-base.md', '# Shared base\nrules\n') };
}

test('openerNameOf: the chatdesk opener after Claude Code reminders; a backticked name; a plain string message', () => {
  assert.equal(openerNameOf(firstUser(...REMINDERS, text(OPENER_TEXT))), 'chatdesk', 'reminder blocks first, the decoy inside one ignored');
  assert.equal(openerNameOf(firstUser(text(`<system-reminder>\nctx\n</system-reminder>\n\n${OPENER_TEXT}`))), 'chatdesk', 'reminder and opener in one block');
  assert.equal(openerNameOf(firstUser(text('You are the `beaconry` track session. Read your guide.'))), 'beaconry');
  assert.equal(openerNameOf({ messages: [msg('user', 'You are the intake-desk-2 track.')] }), 'intake-desk-2');
  assert.equal(openerNameOf({ messages: [msg('user', '  \nYou are the chatdesk track')] }), 'chatdesk', 'leading whitespace, end of text');
});

test('openerNameOf: only at the start of the first user message; never later, never loose wording', () => {
  assert.equal(openerNameOf(firstUser(text(`Hi. ${OPENER_TEXT}`))), null, 'not at the start');
  assert.equal(openerNameOf(firstUser(text('Hello'), text(OPENER_TEXT))), null, 'a later block of the first message');
  assert.equal(openerNameOf({ messages: [msg('user', [text('Start.')]), msg('assistant', [text('ok')]), msg('user', [text(OPENER_TEXT)])] }), null, 'a later message');
  assert.equal(openerNameOf({ messages: [msg('assistant', [text(OPENER_TEXT)]), msg('user', [text('go')])] }), null, 'an assistant turn');
  assert.equal(openerNameOf(firstUser(text('<system-reminder>\nYou are the decoy track.\n'), text(OPENER_TEXT))), null, 'an unclosed reminder hides the rest');
  assert.equal(openerNameOf(firstUser(text('You are the chatdesk tracker.'))), null, 'track must be a whole word');
  assert.equal(openerNameOf(firstUser(text('You are the Chatdesk track.'))), null, 'names are lower case');
  assert.equal(openerNameOf(firstUser(text('You are the -x track.'))), null, 'a name starts with a letter or digit');
  assert.equal(openerNameOf(firstUser(text(`You are the ${'a'.repeat(65)} track.`))), null, 'at most 64 characters');
  assert.equal(openerNameOf(firstUser(text(`You are the ${'a'.repeat(64)} track.`))), 'a'.repeat(64));
  assert.equal(openerNameOf(firstUser(text('You are the same agent as before this compact track.'))), null);
  assert.equal(openerNameOf(firstUser({ type: 'tool_result', tool_use_id: 't', content: OPENER_TEXT })), null, 'a tool result is not text');
  assert.equal(openerNameOf(firstUser(text('<system-reminder>\nunclosed'), text('</system-reminder>You are the decoy track.'))), null,
    'a reminder never closes across blocks (Codex r1 low)');
  assert.equal(openerNameOf({}), null);
});

test('openerNameOf: a reminder quoting a reminder ends at its outer close (Codex r1 medium)', () => {
  const nested = '<system-reminder>\nCLAUDE.md quotes <system-reminder>x</system-reminder>\nYou are the decoy track.\n</system-reminder>';
  assert.equal(openerNameOf(firstUser(text(nested), text(OPENER_TEXT))), 'chatdesk', 'as a whole block');
  assert.equal(openerNameOf(firstUser(text(`${nested}\n\n${OPENER_TEXT}`))), 'chatdesk', 'leading a block');
  assert.equal(openerNameOf(firstUser(text(nested), text('Start.'))), null);
});

test('openerNameOf: a whole-block reminder ends at the block, only reminders are skipped, linear work (Codex r2)', () => {
  const quotedClose = '<system-reminder>\nCLAUDE.md: never write a lone </system-reminder>\nYou are the decoy track.\n</system-reminder>';
  assert.equal(openerNameOf(firstUser(text(quotedClose), text(OPENER_TEXT))), 'chatdesk', 'a quoted close inside a reminder block ends nothing');
  assert.equal(openerNameOf(firstUser(text('<user-prompt-submit-hook>pasted</user-prompt-submit-hook>\nYou are the decoy track.'))), null, 'any other tag is typed text');
  assert.equal(openerNameOf(firstUser(text('<system-reminder>\n</system-reminder>'), text('   '), text(OPENER_TEXT))), 'chatdesk', 'empty blocks are skipped');
  for (const hostile of [`<system-reminder>${'<system-reminder>'.repeat(100000)}`, `<system-reminder>${'</system-reminder>x'.repeat(100000)}`,
    `<system-reminder>${'</system-reminder>'.repeat(100000)}x<system-reminder>`, `${'<system-reminder>x</system-reminder>'.repeat(100000)}You are the a track`,
    `${'<system-reminder>'.repeat(50000)}${'</system-reminder>'.repeat(50000)}x`]) {
    const t0 = performance.now();
    openerNameOf(firstUser(text(hostile)));
    assert.ok(performance.now() - t0 < 500, `${hostile.length} chars took ${performance.now() - t0} ms`);
  }
  assert.equal(openerNameOf(firstUser(text(`${'<system-reminder>x</system-reminder>'.repeat(1000)}You are the a track`))), 'a');
  assert.equal(openerNameOf({ messages: [] }), null);
});

test('roleByHubName: opener name pinned when there is no hub text; the hub name wins when both are there; logged', () => {
  const t = ws();
  const chatdesk = t.w('ai/prompts/tracks/chatdesk.md', '# chatdesk\n');
  const build = t.w('ai/prompts/tracks/greenleaf-release.md', '# Build\n');
  const opts = (logs) => ({ roleDir: t.tracks, pin: PIN, log: (m) => logs.push(m) });
  let logs = [];
  assert.deepEqual(roleByHubName(firstUser(...REMINDERS, text(OPENER_TEXT)), opts(logs)), [chatdesk]);
  assert.deepEqual(logs, [`role file by opener name: chatdesk -> ${chatdesk}`]);
  logs = [];
  assert.deepEqual(roleByHubName({ system: HUB, ...firstUser(text(OPENER_TEXT)) }, opts(logs)), [build], 'hub wins');
  assert.deepEqual(logs, [`role file by hub name: greenleaf-release -> ${build}`]);
  logs = [];
  fs.rmSync(build);
  assert.deepEqual(roleByHubName({ system: HUB, ...firstUser(text(OPENER_TEXT)) }, opts(logs)), [], 'the hub name decides even with no role file for it');
  assert.deepEqual(logs, ['no role file for hub name greenleaf-release']);
  logs = [];
  assert.deepEqual(roleByHubName(firstUser(text('You are the `nofile` track session.')), opts(logs)), []);
  assert.deepEqual(logs, ['no role file for opener name nofile']);
  logs = [];
  assert.deepEqual(roleByHubName(firstUser(text('Start.')), opts(logs)), []);
  assert.deepEqual(logs, [], 'no name: nothing logged');
  assert.deepEqual(roleByHubName(firstUser(text(OPENER_TEXT)), { roleDir: null, pin: PIN }), [], 'role dir unset: off');
  assert.deepEqual(roleByHubName(firstUser(text(OPENER_TEXT)), { roleDir: t.tracks, pin: null }), [], 'pins off: off');
  assert.deepEqual(roleByHubName(firstUser(text('You are the _shared-base track.')), opts([])), [], 'not a valid name');
});

// --- the trigger end to end ---
const compactFn = async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; };
const turns = (k) => Array.from({ length: k }, (_, i) => [msg('user', [text(`q${i}`)]), msg('assistant', [text(`a${i}${'x'.repeat(30000)}`)])]).flat();
const bodyOf = (k, opening, later = []) => ({ metadata: { user_id: JSON.stringify({ session_id: 'rno-1' }) }, tools: [{ name: 'Read' }],
  messages: [msg('user', opening), msg('assistant', [text('Ready.')]), ...later, ...turns(k), msg('user', [text(`next ${k}`)])] });
const trig = (dir, opts, logs) => new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9,
  log: (x) => logs.push(x), render: renderStack, reads: 3, compact: compactFn, ...opts });

test('trigger: a chatdesk-shaped session with no hub text gets its role file and shared base, then carries the pin', async () => {
  const t = ws();
  const role = t.w('ai/prompts/tracks/chatdesk.md', '# chatdesk\n\nRead `prompts/tracks/_shared-base.md` first.\n');
  const logs = [];
  const tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  tr.onRequest('s', bodyOf(12, [...REMINDERS, text(OPENER_TEXT)]));
  const r1 = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r1, logs.join('\n'));
  assert.deepEqual(r1.pinned, [role]);
  assert.deepEqual(r1.reads.slice(0, 2).map((x) => x.path), [role, t.base]);
  assert.equal(logs.filter((m) => m.endsWith(`role file by opener name: chatdesk -> ${role}`)).length, 1);
  tr.onRequest('s', bodyOf(30, [...REMINDERS, text(OPENER_TEXT)]));
  const r2 = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r2 && r2.prefixLen > r1.prefixLen, logs.join('\n'));
  assert.deepEqual(r2.pinned, [role], 'carried');
  assert.equal(logs.filter((m) => m.includes('by opener name')).length, 1, 'a carried pin needs no second lookup');
});

test('trigger: an opener quoted in a later message pins nothing; role dir unset pins nothing', async () => {
  const t = ws();
  t.w('ai/prompts/tracks/chatdesk.md', '# chatdesk\n');
  const later = [msg('user', [text(OPENER_TEXT)]), msg('assistant', [text('Noted.')])];
  let logs = [];
  let tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  tr.onRequest('s', bodyOf(12, [text('Look at this opener for me.')], later));
  let r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned ?? [], []);
  assert.ok(!logs.some((m) => m.includes('opener name')), logs.join('\n'));
  logs = [];
  tr = trig(t.dir, { pin: PIN, store: new RuleStore(path.join(t.dir, 'store2'), () => {}) }, logs);
  tr.onRequest('s', bodyOf(12, [text(OPENER_TEXT)]));
  r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned ?? [], [], 'no role dir: off');
  assert.ok(!logs.some((m) => m.includes('opener name')));
});

// after Claude Code's own compaction the first user message is the continuation summary; a configured lead (here an
// invented launcher prompt) in a later user message names the track
const LEAD = 'You were resumed by the night launcher.';
const CONT = 'This session is being continued from a previous conversation that ran out of context. You are the decoy track in the summary.';
const resumed = (...later) => ({ messages: [msg('user', [text(CONT)]), msg('assistant', [text('ok')]), ...later] });

test('resumeNameOf: the newest user message starting with a configured lead names the track; nothing without leads', () => {
  const b = resumed(msg('user', [text(`${LEAD} You are the chatdesk track, and the lead talks to you in its group.`)]), msg('assistant', [text('ok')]),
    msg('user', [...REMINDERS, text(`${LEAD} You are the \`beaconry\` track.`)]));
  assert.equal(openerNameOf(b), null, 'the first message is the continuation summary');
  assert.equal(resumeNameOf(b, [LEAD]), 'beaconry', 'the newest one, after reminders');
  assert.equal(resumeNameOf(b, []), null, 'no leads configured');
  assert.equal(resumeNameOf(resumed(msg('user', [text(`Please note: ${LEAD} You are the chatdesk track.`)])), [LEAD]), null, 'the lead must start the typed text');
  assert.equal(resumeNameOf(resumed(msg('user', [text(`${LEAD} Carry on with the chatdesk track work.`)])), [LEAD]), null, 'the opener must follow the lead');
  assert.equal(resumeNameOf(resumed(msg('user', [text('<system-reminder>\nunclosed'), text(`${LEAD} You are the decoy track.`)])), [LEAD]), null, 'nothing after an unclosed reminder');
});

test('roleByHubName: a hub name and a first-message opener win over a resume prompt; the resume prompt finds the role otherwise', () => {
  const t = ws();
  const role = t.w('ai/prompts/tracks/chatdesk.md', '# Chatdesk\nrules\n');
  t.w('ai/prompts/tracks/beaconry.md', '# Beaconry\n');
  const logs = [];
  const b = resumed(msg('user', [text(`${LEAD} You are the chatdesk track.`)]));
  assert.deepEqual(roleByHubName(b, { roleDir: t.tracks, pin: PIN, log: (m) => logs.push(m), openerLeads: [LEAD] }), [role]);
  assert.ok(logs.includes(`role file by resume prompt: chatdesk -> ${role}`), logs.join('\n'));
  assert.deepEqual(roleByHubName(b, { roleDir: t.tracks, pin: PIN }), [], 'no leads: no role');
  const opened = { messages: [msg('user', [text('You are the beaconry track.')]), msg('assistant', [text('ok')]), msg('user', [text(`${LEAD} You are the chatdesk track.`)])] };
  assert.equal(path.basename(roleByHubName(opened, { roleDir: t.tracks, pin: PIN, openerLeads: [LEAD] })[0]), 'beaconry.md', 'the first-message opener wins');
});
