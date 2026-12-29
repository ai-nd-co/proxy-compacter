// The files a replayed skill says to read first are pinned like a role file's read-first files (design decision; seen
// 2026-12-07: a messaging skill that says "Before sending any message, read `docs/people.md`" was replayed after a
// compaction without that file, and the agent never read it).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, SKILL_READ_FIRST_CHARS, SKILL_READ_FIRST_LINES, capturePinned, expandPinned, expandSkillReadFirst, readRootsOf } from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/;
// read-first names in prose are POSIX spellings, and pins are off on Windows by design
const POSIX = process.platform === 'win32' && 'read-first names are POSIX spellings; pins are off on Windows by design';
const bulk = (tag, chars) => `# ${tag}\n${Array.from({ length: Math.ceil(chars / 47) }, (_, i) => `${tag} line ${String(i).padStart(6, '0')} ${'r'.repeat(24)}`).join('\n')}\n`;

// A workspace with a role file, its shared base, a people list and a messaging skill directory.
function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-srf-')));
  const w = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const root = path.join(dir, 'work');
  return {
    dir, w, root,
    role: w('work/prompts/tracks/desk.md', '# DESK\n\nRead `prompts/tracks/_shared-base.md` first, then `docs/runbook.md`.\n\nRules.\n'),
    base: w('work/prompts/tracks/_shared-base.md', '# BASE\nshared rules\n'),
    runbook: w('work/docs/runbook.md', '# RUNBOOK\nsteps\n'),
    people: w('work/docs/people.md', '# PEOPLE\n| handle | role |\n| @ann | lead |\n'),
    skillDir: path.join(root, '.claude', 'skills', 'messenger'),
  };
}
// a skill as Claude Code delivers it (and the rule stores it)
const skill = (dir, body, name = path.basename(dir)) => ({ name, text: `Base directory for this skill: ${dir}\n\n# Messenger\n\n${body}` });
const said = (people) => `## Rules\n\n- **Default chat.** Use the team chat.\n- **People source.** Before sending any message, read \`${people}\`\n  for the correct handles and roles. Read-only tasks do not need it.\n`;

test('expandSkillReadFirst: the messaging-skill sentence pins the named file; the same path without the instruction does not', { skip: POSIX }, () => {
  const t = ws();
  const logs = [];
  const got = expandSkillReadFirst([skill(t.skillDir, said(t.people))], { log: (m) => logs.push(m) });
  assert.deepEqual(got.files, [t.people], logs.join('\n'));
  assert.equal(got.from.get(t.people), 'messenger');
  // negative controls: the path named without a read-first instruction
  for (const body of [`The people list is \`${t.people}\`.`, `For handles, read \`${t.people}\`; reply before noon.`,
    `Cause: the agent read the root \`${t.people}\`, whose "PEOPLE FIRST" section is long.`, `Read \`${t.people}\` when you like.`]) {
    assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, body)]).files, [], body);
  }
  // the other phrasings: "read `x` first", "open ... before", "load ... first", "read in this order", numbered steps
  for (const body of [`Read \`${t.people}\` first.`, `1. Open \`${t.people}\` before replying.`, `You must load \`${t.people}\` first.`,
    `Read in this order: \`${t.people}\`, then the rest.`, `**Before anything else:** read \`${t.people}\`.`]) {
    assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, body)]).files, [t.people], body);
  }
});

test('expandSkillReadFirst: workspace-relative, a bare name in the skill directory, named workspaces; the home skills have no workspace', { skip: POSIX }, () => {
  const t = ws();
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Before sending, read `docs/people.md`.')]).files, [t.people]);
  const local = t.w('work/.claude/skills/messenger/style.md', '# STYLE\n');
  const got = expandSkillReadFirst([skill(t.skillDir, 'Read `style.md` first.')], { workspaces: [t.root] });
  assert.deepEqual(got.files, [local]);
  assert.deepEqual(got.skills, [local], 'a skill-directory file needs the .claude exception, and gets it under a pinned role\'s workspace');
  // the skill's base directory is conversation text: it never grants the exception by itself
  const logs0 = [];
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Read `style.md` first.')], { log: (m) => logs0.push(m) }).files, []);
  assert.ok(logs0.includes('skill read-first refused (credential-like path): style.md (from skill messenger)'), logs0.join('\n'));
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Read `style.md` first.')], { roots: { work: t.root } }).files, [local], 'a named root grants it');
  const other = t.w('other/docs/guide.md', '# GUIDE\n');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Read the Other workspace `docs/guide.md` first.')], { roots: { other: path.join(t.dir, 'other') } }).files, [other]);
  // a skill outside `<ws>/.claude/skills/<name>`: a relative path has nothing to resolve against
  const logs = [];
  assert.deepEqual(expandSkillReadFirst([skill(path.join(t.dir, 'loose', 'messenger'), 'Read `docs/people.md` first.')], { log: (m) => logs.push(m) }).files, []);
  assert.ok(logs.includes('skill read-first not found: docs/people.md (from skill messenger)'), logs.join('\n'));
});

test('expandSkillReadFirst: only the first SKILL_READ_FIRST_LINES lines; fenced examples and the skill itself are not pinned', { skip: POSIX }, () => {
  const t = ws();
  const filler = Array.from({ length: SKILL_READ_FIRST_LINES }, (_, i) => `line ${i}`).join('\n');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `${filler}\n\nRead \`${t.people}\` first.`)]).files, [], 'past the head');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Rules.\n\nRead \`${t.people}\` first.\n\n${filler}`)]).files, [t.people], 'positive control');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `\`\`\`\nRead \`${t.people}\` first.\n\`\`\`\n`)]).files, [], 'a fenced example');
  const own = t.w('work/.claude/skills/messenger/SKILL.md', '# Messenger\n');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${own}\` first.`)], { workspaces: [t.root] }).files, [], 'the skill is replayed as the skill');
  const near = t.w('work/.claude/skills/messenger/NOTES.md', '# notes\n');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${near}\` first.`)], { workspaces: [t.root] }).files, [near], 'positive control: another file beside it');
  assert.deepEqual(expandSkillReadFirst([{ name: 'x', text: 'no base directory line' }]).files, [], 'not a stored skill');
});

test('expandSkillReadFirst: the role read-first guards: credential-like path, outside the read roots, missing, a directory', { skip: POSIX }, () => {
  const t = ws();
  const secret = t.w('work/docs/api-token.md', '# not really\n');
  const outside = t.w('elsewhere/people.md', '# P\n');
  const logs = [];
  const body = `Read in this order: \`${secret}\`, \`${outside}\`, \`docs/missing.md\`, \`prompts/tracks/\`, \`${t.people}\`.`;
  const readRoots = readRootsOf({ COMPACT_READ_ROOTS: t.root });
  const got = expandSkillReadFirst([skill(t.skillDir, body)], { log: (m) => logs.push(m), readRoots });
  assert.deepEqual(got.files, [t.people], logs.join('\n'));
  assert.ok(logs.includes(`skill read-first refused (credential-like path): ${secret} (from skill messenger)`), logs.join('\n'));
  assert.ok(logs.includes(`skill read-first refused (outside the read roots): ${outside} (from skill messenger)`), logs.join('\n'));
  assert.ok(logs.includes('skill read-first not found: docs/missing.md (from skill messenger)'), logs.join('\n'));
  assert.ok(logs.includes('skill read-first not found: prompts/tracks/ (from skill messenger)'), logs.join('\n'));
  // negative control: no read roots -> the outside file is taken
  assert.ok(expandSkillReadFirst([skill(t.skillDir, `Read \`${outside}\` first.`)]).files.includes(outside));
  // a link to a credential-like file is refused by its real path
  const link = path.join(t.root, 'docs', 'people-link.md');
  fs.symlinkSync(secret, link);
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${link}\` first.`)]).files, []);
});

test('expandSkillReadFirst: dedupe with pinned and role read-first files, across skills; a copy of a pinned role file is not listed', { skip: POSIX }, () => {
  const t = ws();
  const plan = expandPinned([t.role], { pin: PIN });
  assert.deepEqual(plan.files, [t.role, t.base, t.runbook], 'setup');
  const logs = [];
  const two = [skill(t.skillDir, `Read \`${t.runbook}\` first, then \`${t.people}\`.`), skill(path.join(t.root, '.claude', 'skills', 'notes'), `Read \`${t.people}\` first.`)];
  const got = expandSkillReadFirst(two, { pin: PIN, files: plan.files, log: (m) => logs.push(m) });
  assert.deepEqual(got.files, [t.people], 'the runbook a role lists already, the people list once');
  assert.equal(got.from.get(t.people), 'messenger', 'the first skill that names it');
  assert.ok(logs.includes(`skill read-first: messenger -> ${t.runbook} (already pinned)`), logs.join('\n'));
  // another copy of the pinned role file (a scratch worktree) collapses to the pinned one
  const copy = t.w('scratch/prompts/tracks/desk.md', '# DESK copy\n');
  const c = expandSkillReadFirst([skill(t.skillDir, `Read \`${copy}\` first.`)], { pin: PIN, files: plan.files, log: (m) => logs.push(m) });
  assert.deepEqual(c.files, []);
  assert.ok(logs.includes(`skill read-first collapsed: ${copy} -> ${t.role} (from skill messenger)`), logs.join('\n'));
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${copy}\` first.`)], { pin: PIN }).files, [copy], 'positive control: no role pinned');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${t.people}\` first.`)], { exclude: [t.people] }).files, [], 'a pin collapsed away');
});

test('capturePinned: skill read-first files come after role read-first files and share their own cap', () => {
  const t = ws();
  const big = (n) => t.w(`work/docs/big-${n}.md`, bulk(`big${n}`, 35_000));
  const [a, b] = [big(1), big(2)];
  const len = (p) => capturePinned([p])[0].text.length;
  assert.ok(len(a) + len(b) > SKILL_READ_FIRST_CHARS && len(a) < SKILL_READ_FIRST_CHARS, 'setup');
  const skipped = [];
  // listed first, captured after the role files' own files; the second skill file is over the skill cap
  const got = capturePinned([a, b, t.role, t.base, t.runbook], { first: [t.role], bases: [t.base], readFirst: [t.runbook], skillReadFirst: [a, b], skipped });
  assert.deepEqual(got.map((r) => r.path), [a, t.role, t.base, t.runbook]);
  assert.ok(skipped.includes(`${b} (${len(b)} chars, over the ${SKILL_READ_FIRST_CHARS} skill read-first cap)`), skipped.join('\n'));
  // negative control: without the skill list both fit the total cap
  assert.deepEqual(capturePinned([a, b, t.role], { first: [t.role] }).map((r) => r.path), [a, b, t.role]);
  // the slots: role files, base and role read-first files first
  assert.deepEqual(capturePinned([a, t.role, t.base, t.runbook], { first: [t.role], bases: [t.base], readFirst: [t.runbook], skillReadFirst: [a], max: 3 }).map((r) => r.path), [t.role, t.base, t.runbook]);
  // the total cap: a skill file never takes a role read-first file's place
  const total = len(t.role) + len(t.base) + len(t.runbook) + 10;
  assert.deepEqual(capturePinned([a, t.role, t.base, t.runbook], { first: [t.role], bases: [t.base], readFirst: [t.runbook], skillReadFirst: [a], total }).map((r) => r.path), [t.role, t.base, t.runbook]);
});

// --- through the Trigger ---
const msg = (role, content) => ({ role, content });
const readCall = (id, file) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];
const head = () => [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
const turns = (k) => Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat();
const bodyOf = (k, extra = []) => ({ metadata: { user_id: JSON.stringify({ session_id: 'srf-1' }) }, tools: [{ name: 'Read' }],
  messages: [...head(), ...extra, ...turns(k), msg('user', [{ type: 'text', text: `next ${k}` }])] });
// each compaction keeps the skills of `state.skills` in its block (as the compactor keeps a Skill call's text)
const trig = (dir, opts, logs, state) => new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9,
  log: (x) => logs.push(x), render: renderStack, reads: 3, ...opts,
  compact: async () => {
    const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }, ...state.skills.map((k) => ({ kind: 'skill', ...k }))] }];
    return { blocks, summary: renderStack(blocks) };
  } });

test('trigger: a replayed skill\'s read-first file is pinned after the role files, carried, and dropped with the instruction', { skip: POSIX }, async () => {
  const t = ws();
  const logs = [];
  const state = { skills: [skill(t.skillDir, said(t.people), 'messenger')] };
  const tr = trig(t.dir, { pin: PIN }, logs, state);
  tr.onRequest('s', bodyOf(12, readCall('t1', t.role)));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base, t.runbook, t.people]);
  assert.deepEqual(r.pinned, [t.role], 'derived from the skill at each compaction, never stored as a pin');
  const n = r.reads[3].text.length;
  assert.ok(logs.some((m) => m.endsWith(`: skill read-first: messenger -> ${t.people} (${n} chars)`)), logs.join('\n'));
  // the next compaction: the skill is carried, so is its file
  tr.onRequest('s', bodyOf(30, readCall('t1', t.role)));
  const r2 = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
  assert.ok(r2, logs.join('\n'));
  assert.ok(r2.reads.some((x) => x.path === t.people), 'carried with the skill');
  // a newer copy of the skill without the instruction: the file goes
  state.skills = [skill(t.skillDir, 'No people list needed.', 'messenger')];
  tr.onRequest('s', bodyOf(48, readCall('t1', t.role)));
  const r3 = await tr.onUsage('s', { cache_read_input_tokens: 3e6 });
  assert.ok(r3, logs.join('\n'));
  assert.deepEqual(r3.reads.map((x) => x.path), [t.role, t.base, t.runbook]);
  assert.equal(new RuleStore(path.join(t.dir, 'store'), () => {}).rules('s').length, 3, 'valid on reload');
});

test('trigger: a skill read-first file over the skill cap is logged and left out; the role files are untouched', { skip: POSIX }, async () => {
  const t = ws();
  const huge = t.w('work/docs/huge.md', bulk('huge', SKILL_READ_FIRST_CHARS + 5_000));
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs, { skills: [skill(t.skillDir, `Read \`${huge}\` first.`, 'messenger')] });
  tr.onRequest('s', bodyOf(12, readCall('t1', t.role)));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base, t.runbook]);
  assert.ok(logs.some((m) => m.includes(`: skill read-first over cap: messenger -> ${huge} (`) && m.includes(`over the ${SKILL_READ_FIRST_CHARS} skill read-first cap)`)), logs.join('\n'));
});

test('trigger: COMPACT_PIN unset -> no skill read-first file, and the file is still an ordinary re-read', { skip: POSIX }, async () => {
  const t = ws();
  const run = async (pin) => {
    const logs = [];
    const tr = trig(t.dir + (pin ? '-on' : '-off'), { pin }, logs, { skills: [skill(t.skillDir, said(t.people), 'messenger')] });
    tr.onRequest('s', bodyOf(12, readCall('t1', t.people)));
    const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
    assert.ok(r, logs.join('\n'));
    return { r, logs };
  };
  const off = await run(null);
  assert.deepEqual(off.r.reads.map((x) => x.path), [t.people], 'an ordinary re-read, as before');
  assert.ok(!off.logs.some((m) => m.includes('skill read-first')), off.logs.join('\n'));
  // positive control: with pins on the same file is pinned in full (and not re-read a second time)
  const on = await run(PIN);
  assert.deepEqual(on.r.reads.map((x) => x.path), [t.people]);
  assert.ok(on.logs.some((m) => m.includes(`skill read-first: messenger -> ${t.people}`)), on.logs.join('\n'));
});

test('expandSkillReadFirst: a skill in the home directory\'s own .claude has no workspace for relative paths', { skip: POSIX }, () => {
  const t = ws();
  const home = path.join(t.dir, 'home');
  const people = t.w('home/docs/people.md', '# P\n');
  const k = skill(path.join(home, '.claude', 'skills', 'messenger'), 'Read `docs/people.md` first.');
  const was = process.env.HOME;
  try {
    process.env.HOME = home;
    assert.equal(os.homedir(), home, 'setup');
    assert.deepEqual(expandSkillReadFirst([k]).files, []);
    process.env.HOME = path.join(t.dir, 'someone-else');
    assert.deepEqual(expandSkillReadFirst([k]).files, [people], 'positive control: the same layout outside the home directory');
  } finally { if (was === undefined) delete process.env.HOME; else process.env.HOME = was; }
});

test('expandSkillReadFirst: linear on a long line of verbs (the skill text comes from the conversation)', () => {
  const k = (body) => ({ name: 'a', text: `Base directory for this skill: /w/.claude/skills/a\n\nx${body} \`/w/docs/a.md\`` });
  const t0 = performance.now();
  expandSkillReadFirst([k(', read'.repeat(150_000))]);
  expandSkillReadFirst([k(' first read'.repeat(100_000))]);
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `${ms} ms`);
});

test('expandSkillReadFirst: only the paths after the instruction; a cue ending in ":" takes the list under it', { skip: POSIX }, () => {
  const t = ws();
  const style = t.w('work/docs/style.md', '# STYLE\n');
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Before editing `docs/runbook.md`, read `docs/style.md`.')]).files, [style]);
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Read `docs/style.md` first, then edit `docs/runbook.md`.')]).files, [style, t.runbook], 'everything after the verb, as for role files');
  const listed = expandSkillReadFirst([skill(t.skillDir, 'Read in this order:\n\n1. `docs/people.md`\n2. `docs/style.md`\n\nThen work on `docs/runbook.md`.')]);
  assert.deepEqual(listed.files, [t.people, style]);
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, 'Useful files:\n\n- `docs/people.md`\n- `docs/style.md`\n')]).files, [], 'negative control: a list under no instruction');
});

test('expandSkillReadFirst: a stale (linked) pinned role copy does not collapse a readable copy named by a skill', { skip: POSIX }, () => {
  const t = ws();
  const scratch = t.w('scratch/prompts/tracks/desk.md', '# DESK copy\n');
  const stale = path.join(t.dir, 'stale', 'prompts', 'tracks', 'desk.md');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.symlinkSync(t.role, stale);
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${scratch}\` first.`)], { pin: PIN, files: [stale] }).files, [scratch]);
  assert.deepEqual(expandSkillReadFirst([skill(t.skillDir, `Read \`${scratch}\` first.`)], { pin: PIN, files: [t.role] }).files, [], 'positive control: a live copy');
});

test('trigger: a file in the skill\'s own directory is pinned when the skill sits in the pinned role file\'s workspace', { skip: POSIX }, async () => {
  const t = ws();
  const style = t.w('work/.claude/skills/messenger/style.md', '# STYLE\n');
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs, { skills: [skill(t.skillDir, 'Read `style.md` first.', 'messenger')] });
  tr.onRequest('s', bodyOf(12, readCall('t1', t.role)));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base, t.runbook, style]);
});

test('expandSkillReadFirst: "../" and "./" are read from the skill\'s own directory, with the same guards', { skip: POSIX }, () => {
  const t = ws();
  const shared = t.w('work/.claude/skills/_shared/protocol.md', '# PROTOCOL\n'), style = t.w('work/.claude/skills/messenger/style.md', '# STYLE\n');
  const first = (name, opts = {}, dir = t.skillDir) => { const logs = []; return { ...expandSkillReadFirst([skill(dir, `Before you start, read [\`${name}\`](${name}) in full.`)], { workspaces: [t.root], log: (m) => logs.push(m), ...opts }), logs: logs.join('\n') }; };
  const got = first('../_shared/protocol.md');
  assert.deepEqual([got.files, got.skills], [[shared], [shared]], got.logs);
  assert.deepEqual(first('./style.md').files, [style]);
  // two skills that name it: once
  const two = ['messenger', 'mailer'].map((n) => skill(path.join(t.root, '.claude', 'skills', n), 'Read `../_shared/protocol.md` first.'));
  assert.deepEqual(expandSkillReadFirst(two, { workspaces: [t.root] }).files, [shared]);
  // missing beside the skill: from the workspace, as before
  assert.deepEqual(first('./docs/people.md').files, [t.people]);
  assert.match(first('../_shared/none.md').logs, /skill read-first not found: \.\.\/_shared\/none\.md/);
  // the guards: no granted workspace, another `.claude` file, a wrong depth, a credential-like name, outside the read roots, a link
  assert.match(first('../_shared/protocol.md', { workspaces: [] }).logs, /refused \(credential-like path\)/);
  t.w('work/.claude/settings.md', '# S\n'); t.w('work/.claude/skills/_shared/deep/x.md', '# X\n'); t.w('work/.ssh/notes.md', '# K\n'); t.w('elsewhere/people.md', '# P\n');
  fs.symlinkSync(path.join(t.root, '.ssh', 'notes.md'), path.join(t.root, '.claude', 'skills', '_shared', 'link.md'));
  for (const name of ['../../settings.md', '../_shared/deep/x.md', '../../../.ssh/notes.md', '../_shared/link.md']) {
    const r = first(name);
    assert.deepEqual(r.files, [], name);
    assert.match(r.logs, /refused \(credential-like path\)/, name);
  }
  const out = first('../../../../elsewhere/people.md', { readRoots: readRootsOf({ COMPACT_READ_ROOTS: t.root }) });
  assert.deepEqual(out.files, []);
  assert.match(out.logs, /refused \(outside the read roots\)/);
});

test('expandSkillReadFirst: "../" in a skill of the home directory\'s own .claude is refused', { skip: POSIX }, () => {
  const t = ws(), home = path.join(t.dir, 'home'), was = process.env.HOME;
  t.w('home/.claude/skills/_shared/protocol.md', '# P\n');
  try {
    process.env.HOME = home;
    assert.deepEqual(expandSkillReadFirst([skill(path.join(home, '.claude', 'skills', 'messenger'), 'Read `../_shared/protocol.md` first.')], { workspaces: [home] }).files, []);
  } finally { if (was === undefined) delete process.env.HOME; else process.env.HOME = was; }
});

test('"./" and "../": the file beside the skill or role file wins over one in the workspace; a named workspace stays that workspace', { skip: POSIX }, () => {
  const t = ws();
  const beside = t.w('work/.claude/skills/messenger/docs/people.md', '# BESIDE\n'), named = t.w('other/docs/people.md', '# OTHER\n');
  const files = (name, opts = {}) => expandSkillReadFirst([skill(t.skillDir, `Read ${name} first.`)], { workspaces: [t.root], roots: { other: path.join(t.dir, 'other') }, ...opts }).files;
  assert.deepEqual(files('`docs/people.md`'), [t.people], 'without the dot: the workspace, as before');
  // (one level deeper than a skill file may lie: refused, and the workspace copy is not taken in its place)
  assert.deepEqual(files('`./docs/people.md`'), []);
  const style = t.w('work/.claude/skills/messenger/style.md', '# STYLE\n'); t.w('work/style.md', '# WORKSPACE STYLE\n');
  assert.deepEqual(files('`./style.md`'), [style]);
  assert.deepEqual(files('the Other workspace `./docs/people.md`'), [named]);
  assert.ok(fs.existsSync(beside));
  // a role file: its own directory first, then the workspace
  const role = t.w('work/prompts/tracks/shop.md', '# SHOP\n\nRead in this order: `./guide.md`, `../intro.md`, `./docs/people.md`.\n');
  const guide = t.w('work/prompts/tracks/guide.md', '# G\n'), intro = t.w('work/prompts/intro.md', '# I\n'); t.w('work/guide.md', '# WORKSPACE G\n');
  assert.deepEqual(expandPinned([role], { pin: PIN }).files, [role, t.base, guide, intro, t.people]);
});

test('trigger: two skills that name "../_shared/protocol.md": it is replayed once, whole', { skip: POSIX }, async () => {
  const t = ws();
  const shared = t.w('work/.claude/skills/_shared/protocol.md', '# PROTOCOL\nask first\n');
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs, { skills: ['messenger', 'mailer'].map((n) => skill(path.join(t.root, '.claude', 'skills', n), 'Read `../_shared/protocol.md` first.', n)) });
  tr.onRequest('s', bodyOf(12, readCall('t1', t.role)));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base, t.runbook, shared]);
  assert.ok(r.reads.at(-1).text.includes('ask first'));
});
