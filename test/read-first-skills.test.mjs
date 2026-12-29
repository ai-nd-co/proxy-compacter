// A workspace skill file a role file lists as read first is pinned with it (design decision
// "A": every proxied agent gets its full rules back), the one exception to the `.claude` path rule, for read-first pins
// only (2026-12-04).
import './fixtures/own-tmp.mjs';
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, captureReads, capturePinned, expandPinned, readFirstSkill } from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

// Pins are off on Windows by design (rereadSettings), and readFirstSkill accepts only a POSIX spelling: a backslash is
// refused outright, so no Windows path can qualify. The ubuntu and macos jobs run this file.
const WIN_SKIP = process.platform === 'win32' && 'read-first skill pins: POSIX paths only, pins off on Windows by design';
const test = (name, ...rest) => nodeTest(name, ...(WIN_SKIP ? [{ ...(rest.length > 1 ? rest[0] : {}), skip: WIN_SKIP }, rest.at(-1)] : rest));

const msg = (role, content) => ({ role, content });
const readCall = (id, file) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];
const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/;

function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-rfs-')));
  const w = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  return {
    dir, w,
    ai: path.join(dir, 'ai'),
    shop: path.join(dir, 'shop'),
    base: w('ai/prompts/tracks/_shared-base.md', '# Shared base\n'),
    ref: w('ai/coordination/ref.md', '# Reference\n'),
    skill: w('ai/.claude/skills/browser-control/SKILL.md', '# Browser control\ndrive the real Chrome\n'),
    notes: w('ai/.claude/skills/browser-control/notes.md', '# Notes\n'),
    shopSkill: w('shop/.claude/skills/catalog/SKILL.md', '# Catalog\n'),
  };
}
const role = (t, line) => t.w('ai/prompts/tracks/ux.md', `# UX\n\n**Read FIRST:** ${line} Then work.\n`);

test('expandPinned: a workspace skill file listed as read first is pinned and marked for capture; capture replays it', () => {
  const t = ws();
  const r = role(t, '`prompts/tracks/_shared-base.md`, `.claude/skills/browser-control/SKILL.md` (how to drive Chrome), `.claude/skills/browser-control/notes.md`, the Shop workspace `.claude/skills/catalog/SKILL.md` and `coordination/ref.md`.');
  const logs = [];
  const plan = expandPinned([r], { pin: PIN, roots: { shop: t.shop }, log: (m) => logs.push(m) });
  assert.deepEqual(plan.files, [r, t.base, t.skill, t.notes, t.shopSkill, t.ref], logs.join(' | '));
  assert.deepEqual(plan.skills, [t.skill, t.notes, t.shopSkill]);
  assert.deepEqual(logs, []);
  const skipped = [];
  const reads = capturePinned(plan.files, { first: plan.roles, skills: plan.skills, skipped });
  assert.deepEqual(reads.map((x) => x.path), plan.files, skipped.join('; '));
  assert.equal(reads[2].text, '     1\t# Browser control\n     2\tdrive the real Chrome');
});

test('the same skill file is never replayed outside a read-first pin: not by capture unmarked, not as an ordinary re-read', () => {
  const t = ws();
  const skipped = [];
  assert.deepEqual(capturePinned([t.skill, t.ref], { skipped }).map((x) => x.path), [t.ref]);
  assert.deepEqual(skipped, [`${t.skill} (missing, a link or not allowed)`]);
  assert.deepEqual(captureReads([...readCall('a', t.skill), ...readCall('b', t.ref)], { max: 3 }).map((x) => x.path), [t.ref], 'positive control: the other file is re-read');
  // a skills list naming a file outside the skill shape exempts nothing
  const settings = t.w('ai/.claude/settings.json', '{}\n');
  assert.deepEqual(capturePinned([settings], { skills: [settings] }), []);
});

test('everything else under .claude stays refused: settings, other depths, non-.md, other dirs, the home .claude, links out', () => {
  const t = ws();
  t.w('ai/.claude/settings.json', '{}\n');
  t.w('ai/.claude/settings.md', '# not a skill\n');
  t.w('ai/.claude/skills/x/run.sh', 'echo\n');
  t.w('ai/.claude/skills/x/sub/deep.md', '# deep\n');
  t.w('ai/.claude/skills/SKILL.md', '# shallow\n');
  t.w('ai/.claude/projects/p/notes.md', '# transcript notes\n');
  t.w('ai/.claude/skills/api-token/SKILL.md', '# named like a credential\n');
  t.w('ai/.claude/skills/x/.hidden.md', '# hidden\n');
  const ssh = t.w('ai/.ssh/notes.md', '# key notes\n');
  fs.mkdirSync(path.join(t.ai, '.claude', 'skills', 'evil'), { recursive: true });
  fs.symlinkSync(ssh, path.join(t.ai, '.claude', 'skills', 'evil', 'SKILL.md'));
  fs.mkdirSync(path.join(t.ai, '.claude', 'skills', 'evil2'), { recursive: true });
  fs.symlinkSync(path.join(t.ai, '.claude', 'settings.md'), path.join(t.ai, '.claude', 'skills', 'evil2', 'SKILL.md'));
  const home = path.join(os.homedir(), '.claude', 'skills', 'telegram', 'SKILL.md');
  const names = ['.claude/settings.json', '.claude/settings.md', '.claude/skills/x/run.sh', '.claude/skills/x/sub/deep.md', '.claude/skills/SKILL.md',
    '.claude/projects/p/notes.md', '.claude/skills/api-token/SKILL.md', '.claude/skills/x/.hidden.md', '.claude/skills/evil/SKILL.md', '.claude/skills/evil2/SKILL.md', home];
  const r = role(t, names.map((n) => `\`${n}\``).join(', ') + ', and the Home workspace `.claude/skills/telegram/SKILL.md`.');
  const logs = [];
  const plan = expandPinned([r], { pin: PIN, roots: { home: os.homedir() }, log: (m) => logs.push(m) });
  assert.deepEqual(plan.files, [r, t.base], logs.join(' | '));
  assert.deepEqual(plan.skills, []);
  for (const n of names) assert.ok(logs.some((m) => m.startsWith(`read-first refused (credential-like path): ${n} (`)), `${n}: ${logs.join(' | ')}`);
  assert.ok(logs.some((m) => m.startsWith('read-first refused (credential-like path): .claude/skills/telegram/SKILL.md (')), 'a home root never exempts ~/.claude');
});

test('readFirstSkill: the exact shape under a given root only', () => {
  const root = '/w/ai';
  assert.equal(readFirstSkill('/w/ai/.claude/skills/telegram/SKILL.md', [root]), true);
  assert.equal(readFirstSkill('/w/ai/.claude/skills/telegram/guide.md', [root]), true);
  for (const p of ['/w/ai/.claude/skills/telegram/SKILL.json', '/w/ai/.claude/skills/telegram/a/SKILL.md', '/w/ai/.claude/settings.md',
    '/w/other/.claude/skills/telegram/SKILL.md', '/w/ai/.claude/skills/x/../../skills/t/SKILL.md',
    '/w/ai/.claude/skills/secret-x/SKILL.md', '/w/ai/.claude/skills/t\\x/SKILL.md', 'w/ai/.claude/skills/t/SKILL.md',
    path.join(os.homedir(), '.claude', 'skills', 't', 'SKILL.md')]) assert.equal(readFirstSkill(p, [root, os.homedir()]), false, p);
  assert.equal(readFirstSkill('/w/ai/.claude/skills/telegram/SKILL.md', []), false);
});

test('capturePinned: a skill file with credential-like content is still left out', () => {
  const t = ws();
  t.w('ai/.claude/skills/browser-control/SKILL.md', '# Browser\napi_key = abcd1234efgh5678\n');
  const skipped = [];
  assert.deepEqual(capturePinned([t.skill], { skills: [t.skill], skipped }), []);
  assert.deepEqual(skipped, [`${t.skill} (credential-like content)`]);
});

const compactFn = async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; };
const turns = (k) => Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat();
const bodyOf = (k, extra) => ({ metadata: { user_id: JSON.stringify({ session_id: 'rfs-1' }) }, tools: [{ name: 'Read' }],
  messages: [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }]), ...extra, ...turns(k), msg('user', [{ type: 'text', text: `next ${k}` }])] });

test('trigger: the role file is replayed with its read-first skill file; a skill already in rule.skills is not duplicated in reads', async () => {
  const t = ws();
  const r = role(t, '`prompts/tracks/_shared-base.md`, `.claude/skills/browser-control/SKILL.md`.');
  const logs = [];
  const tr = new Trigger({ store: new RuleStore(path.join(t.dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9,
    log: (x) => logs.push(x), render: renderStack, reads: 3, readRoots: [t.dir], compact: compactFn, pin: PIN });
  // When the agent did not read SKILL.md directly (not in rule.skills), the role's read-first pin replays it in reads.
  tr.onRequest('s', bodyOf(12, [...readCall('t1', r)]));
  const rule = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(rule, logs.join('\n'));
  assert.deepEqual(rule.pinned, [r]);
  assert.deepEqual(rule.reads.map((x) => x.path), [r, t.base, t.skill], logs.join('\n'));
  assert.ok(!logs.some((m) => /refused|not replayed/.test(m)), logs.join('\n'));
  assert.equal(new RuleStore(path.join(t.dir, 'store'), () => {}).rules('s').length, 1, 'valid on reload');

  // When the agent DID read SKILL.md directly, rule.skills carries it in full and rule.reads skips the duplicate copy.
  const logs2 = [];
  const tr2 = new Trigger({ store: new RuleStore(path.join(t.dir, 'store2'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9,
    log: (x) => logs2.push(x), render: renderStack, reads: 3, readRoots: [t.dir], compact: compactFn, pin: PIN });
  tr2.onRequest('s2', bodyOf(12, [...readCall('t1', r), ...readCall('t2', t.skill)]));
  const rule2 = await tr2.onUsage('s2', { cache_read_input_tokens: 1e6 });
  assert.ok(rule2, logs2.join('\n'));
  assert.deepEqual(rule2.skills?.map((k) => k.name), ['browser-control']);
  assert.deepEqual(rule2.reads.map((x) => x.path), [r, t.base], logs2.join('\n'));
  assert.ok(logs2.some((m) => m.includes('read-first skipped (already carried as skill)')), logs2.join('\n'));
});

test('Codex r1: a skill name linked to an ordinary file is refused (#1); a linked root works by either spelling, a root under .claude never (#3)', () => {
  const t = ws();
  const plain = t.w('ai/docs/plain.md', '# plain\n');
  fs.mkdirSync(path.join(t.ai, '.claude', 'skills', 'alias'), { recursive: true });
  fs.symlinkSync(plain, path.join(t.ai, '.claude', 'skills', 'alias', 'SKILL.md'));
  fs.symlinkSync(t.shop, path.join(t.dir, 'shoplink'));
  const p = t.w('p/.claude/skills/s/SKILL.md', '# p skill\n');
  fs.mkdirSync(path.join(t.dir, 'x', '.claude', 'projects'), { recursive: true });
  fs.symlinkSync(path.join(t.dir, 'p'), path.join(t.dir, 'x', '.claude', 'projects', 'p'));
  const r = role(t, `\`.claude/skills/alias/SKILL.md\`, the Shop workspace \`.claude/skills/catalog/SKILL.md\`, \`${t.shopSkill}\`, \`${path.join(t.dir, 'shoplink', '.claude', 'skills', 'catalog', 'SKILL.md')}\` the P workspace \`.claude/skills/s/SKILL.md\` and \`${p}\`.`);
  const logs = [];
  const plan = expandPinned([r], { pin: PIN, roots: { shop: path.join(t.dir, 'shoplink'), p: path.join(t.dir, 'x', '.claude', 'projects', 'p') }, log: (m) => logs.push(m) });
  assert.deepEqual(plan.files, [r, t.base, t.shopSkill], logs.join(' | '));
  assert.deepEqual(plan.skills, [t.shopSkill]);
  assert.ok(logs.some((m) => m.startsWith('read-first refused (credential-like path): .claude/skills/alias/SKILL.md (')), logs.join(' | '));
  assert.ok(logs.some((m) => m.startsWith('read-first refused (credential-like path): .claude/skills/s/SKILL.md (')), logs.join(' | '));
  assert.ok(!plan.files.includes(plain) && !plan.files.includes(p));
  assert.ok(!logs.some((m) => m.includes('catalog')), `every spelling of the linked root is accepted: ${logs.join(' | ')}`);
  assert.ok(logs.some((m) => m.startsWith(`read-first refused (credential-like path): ${p} (`)), 'a root spelled under .claude authorizes nothing, by either spelling');
});

test('Codex r1 #2: a home .claude that is a link into the workspace is still the home .claude', () => {
  const t = ws();
  const home = path.join(t.dir, 'home');
  fs.mkdirSync(home);
  fs.symlinkSync(path.join(t.ai, '.claude'), path.join(home, '.claude'));
  const r = role(t, '`.claude/skills/browser-control/SKILL.md`.');
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    assert.equal(os.homedir(), home, 'the test sets the home it means to');
    const logs = [];
    assert.deepEqual(expandPinned([r], { pin: PIN, log: (m) => logs.push(m) }).skills, [], logs.join(' | '));
    assert.deepEqual(capturePinned([t.skill], { skills: [t.skill] }), []);
  } finally { process.env.HOME = saved; }
  assert.deepEqual(expandPinned([r], { pin: PIN }).skills, [t.skill], 'positive control: with the real home it is a workspace skill');
});

test('Codex r2: a home .claude/skills linked into the workspace (#1); a root spelled as a .claude directory (#2)', () => {
  const t = ws();
  const home = path.join(t.dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.symlinkSync(path.join(t.ai, '.claude', 'skills'), path.join(home, '.claude', 'skills'));
  const r = role(t, '`.claude/skills/browser-control/SKILL.md`.');
  const saved = process.env.HOME;
  try {
    process.env.HOME = home;
    assert.equal(os.homedir(), home, 'the test sets the home it means to');
    assert.deepEqual(expandPinned([r], { pin: PIN }).skills, []);
  } finally { process.env.HOME = saved; }
  const arch = t.w('arch/.claude/skills/rep/SKILL.md', '# report\n');
  fs.mkdirSync(path.join(t.dir, 'tools'));
  fs.symlinkSync(path.join(t.dir, 'arch'), path.join(t.dir, 'tools', '.claude'));
  const r2 = role(t, `the Tools workspace \`.claude/skills/rep/SKILL.md\`, \`${arch}\`.`);
  const logs = [];
  assert.deepEqual(expandPinned([r2], { pin: PIN, roots: { tools: path.join(t.dir, 'tools', '.claude') }, log: (m) => logs.push(m) }).files, [r2, t.base], logs.join(' | '));
  assert.ok(logs.some((m) => m.startsWith(`read-first refused (credential-like path): ${arch} (`)), logs.join(' | '));
  // Codex r3 #1: the name as it is still counts (an end-anchored rule such as `.netrc`)
  fs.symlinkSync(path.join(t.dir, 'arch'), path.join(t.dir, 'tools', '.netrc'));
  const logs3 = [];
  assert.deepEqual(expandPinned([r2], { pin: PIN, roots: { tools: path.join(t.dir, 'tools', '.netrc') }, log: (m) => logs3.push(m) }).files, [r2, t.base], logs3.join(' | '));
  assert.deepEqual(expandPinned([r2], { pin: PIN, roots: { tools: path.join(t.dir, 'arch') } }).files, [r2, t.base, arch], 'positive control: a clean root');
});
