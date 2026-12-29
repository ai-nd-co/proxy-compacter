// A skill whose SKILL.md the conversation read as a file (Read, or cat/sed/head in Bash), in any workspace, is carried
// like a Skill call's skill; a new conversation of the same session inherits the skills of the one it continues
// (live 2026-12-08: two tracks lost a ticket skill read from another workspace). All fixtures are invented.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderStack } from '../src/compactor.mjs';
import { RuleStore, Trigger, skillFilesRead } from '../src/trigger.mjs';

const POSIX = process.platform === 'win32' && 'POSIX paths';
const msg = (role, content) => ({ role, content });
function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sfr-')));
  const w = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const skill = w('other/.claude/skills/ticket-flow/SKILL.md', '---\nname: ticket-flow\ndescription: x\n---\n\n# Ticket flow\n\n1. Write the task file.\n2. Audit it.\n');
  return { dir, w, skill };
}
const readPair = (id, file, ok = true) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: ok ? '1\t# Ticket flow' : 'error', ...(ok ? {} : { is_error: true }) }])];
const bashPair = (id, command) => [msg('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: '# Ticket flow' }])];

test('skillFilesRead: a successful Read or a cat/head of SKILL.md becomes the whole file without frontmatter; not a failed read, a link or outside the roots', { skip: POSIX }, () => {
  const t = ws();
  const [k] = skillFilesRead(readPair('r1', t.skill), [t.dir]);
  assert.equal(k.name, 'ticket-flow');
  assert.equal(k.text, `Base directory for this skill: ${path.dirname(t.skill)}\n\n# Ticket flow\n\n1. Write the task file.\n2. Audit it.`);
  assert.deepEqual(skillFilesRead(readPair('r1', t.skill, false), [t.dir]), [], 'a failed read');
  assert.equal(skillFilesRead(bashPair('b1', `cat ${t.skill} | head -120`), [t.dir])[0]?.name, 'ticket-flow', 'Bash cat, even when cut with head');
  const home = path.join(t.dir, 'home'); fs.mkdirSync(path.join(home, 'x/.claude/skills/hs'), { recursive: true });
  fs.writeFileSync(path.join(home, 'x/.claude/skills/hs/SKILL.md'), '# Home skill\n');
  assert.equal(skillFilesRead(bashPair('b2', 'sed -n 1,80p ~/x/.claude/skills/hs/SKILL.md'), [t.dir], home)[0]?.name, 'hs', '~ is the home directory');
  fs.mkdirSync(path.join(home, '.claude/skills/hd'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/skills/hd/SKILL.md'), '# Home dot skill\n');
  assert.equal(skillFilesRead(bashPair('b4', 'cat ~/.claude/skills/hd/SKILL.md'), [t.dir], home)[0]?.name, 'hd', 'directly under ~');
  const link = path.join(t.dir, 'l/.claude/skills/ln/SKILL.md'); fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(t.skill, link);
  assert.deepEqual(skillFilesRead(readPair('r2', link), [t.dir]), [], 'a link');
  assert.deepEqual(skillFilesRead(readPair('r3', t.skill), [path.join(t.dir, 'elsewhere')]), [], 'outside the read roots');
  assert.deepEqual(skillFilesRead(readPair('r4', path.join(t.dir, 'other/notes/SKILL.md')), [t.dir]), [], 'not under .claude/skills');
  assert.deepEqual(skillFilesRead(bashPair('b3', `echo ${t.skill}`), [t.dir]), [], 'a command that does not read it');
  assert.deepEqual(skillFilesRead(bashPair('b5', `false && cat ${t.skill}; true`), [t.dir]), [], 'a reader that may not have run (&&)');
  assert.deepEqual(skillFilesRead(bashPair('b6', `test -f x || cat ${t.skill}`), [t.dir]), [], 'a reader that may not have run (||)');
  assert.equal(skillFilesRead(bashPair('b7', `cd ${t.dir} && sed -n 1,80p ${t.skill}`), [t.dir])[0]?.name, 'ticket-flow', 'after a plain cd');
  assert.equal(skillFilesRead(bashPair('b8', `ls /tmp; head -50 ${t.skill}`), [t.dir])[0]?.name, 'ticket-flow', 'after ;');
  const two = t.w('other/.claude/skills/second/SKILL.md', '# Second\n');
  assert.deepEqual(skillFilesRead(bashPair('b9', `cat ${t.skill} ${two}`), [t.dir]).map((k) => k.name), ['ticket-flow', 'second'], 'every file of one reader');
  assert.deepEqual(skillFilesRead(bashPair('b10', `cat "${t.skill}" '${two}'`), [t.dir]).map((k) => k.name), ['ticket-flow', 'second'], 'quoted operands');
  assert.deepEqual(skillFilesRead(bashPair('b11', `cat "${t.skill}'`), [t.dir]), [], 'mismatched quotes');
  const leaky = t.w('other/.claude/skills/leaky/SKILL.md', '# Leaky\n\nsteps\n\napi_key = abcd1234efgh5678\n');
  assert.deepEqual(skillFilesRead(readPair('r5', leaky), [t.dir]), [], 'credential-like content keeps the file out');
});

const bodyOf = (sid, extra, k, first = 'opening', tag = '') => ({ metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{ name: 'Read' }],
  messages: [msg('user', [{ type: 'text', text: first }]), msg('assistant', [{ type: 'text', text: 'Ready.' }]), ...extra,
    ...Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${tag}${i}` }]), msg('assistant', [{ type: 'text', text: `a${tag}${i}${'x'.repeat(30000)}` }])]).flat(),
    msg('user', [{ type: 'text', text: `next ${tag}${k}` }])] });
const trig = (dir, logs) => new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
  log: (x) => logs.push(x), render: renderStack, readRoots: [dir], pin: /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/,
  compact: async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; } });

test('trigger: a skill read as a file is carried by the rule and the next one; a new conversation of the session inherits it', { skip: POSIX }, async () => {
  const t = ws();
  const logs = [];
  const tr = trig(t.dir, logs);
  const sid = '44444444-0000-4000-8000-000000000001';
  const role = t.w('work/prompts/tracks/desk.md', '# DESK\nrules\n');
  const b1 = bodyOf(sid, [...readPair('r0', role), ...readPair('r1', t.skill)], 12);
  const key = `${sid}-aaaaaaaaaa`;
  tr.onRequest(key, b1);
  const r1 = await tr.onUsage(key, { cache_read_input_tokens: 1e6 });
  assert.ok(r1, logs.join('\n'));
  assert.deepEqual(r1.skills?.map((k) => k.name), ['ticket-flow']);
  assert.ok(logs.some((l) => l.endsWith(': skills read as files: ticket-flow')), logs.join('\n'));
  // carried: the next compaction's span no longer holds the Read
  const b2 = bodyOf(sid, [...readPair('r0', role), ...readPair('r1', t.skill)], 30);
  tr.onRequest(key, b2);
  const r2 = await tr.onUsage(key, { cache_read_input_tokens: 2e6 });
  assert.ok(r2, logs.join('\n'));
  assert.deepEqual(r2.skills?.map((k) => k.name), ['ticket-flow']);
  // a subagent of the same session compacts later with another skill (no role pin): it is not the one inherited from
  const sub = t.w('other/.claude/skills/sub-only/SKILL.md', '# Sub only\n');
  const keyS = `${sid}-cccccccccc`;
  tr.onRequest(keyS, bodyOf(sid, readPair('s1', sub), 12, 'You are a subagent: check the build.', 'sub'));
  assert.deepEqual((await tr.onUsage(keyS, { cache_read_input_tokens: 1e6 }))?.skills?.map((k) => k.name), ['sub-only']);
  // Claude Code's own compaction: a new first message, a continuation; its first rule takes the skill over
  const key2 = `${sid}-bbbbbbbbbb`;
  const cont = bodyOf(sid, [], 12, 'This session is being continued from a previous conversation that ran out of context. Summary: invented.');
  tr.onRequest(key2, cont);
  tr.state.get(key2).continuation = true;
  logs.length = 0;
  const r3 = await tr.onUsage(key2, { cache_read_input_tokens: 1e6 });
  assert.ok(r3, logs.join('\n'));
  assert.deepEqual(r3.skills?.map((k) => k.name), ['ticket-flow']);
  assert.ok(logs.some((l) => /1 skill\(s\) taken from the session's conversation/.test(l)), logs.join('\n'));
});
