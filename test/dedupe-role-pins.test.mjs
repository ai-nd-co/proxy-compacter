// One copy per role file, the shared base never crowded out of the total cap, identical content sent once (design
// decision; seen 2026-12-04: its role file read in the workspace and in a scratch worktree was
// replayed twice, 126,655 chars each, and both shared bases were refused over the 300k total cap).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, PIN_PATHS, PIN_TOTAL_CHARS, capturePinned, collapsePins, expandPinned, pinnedPaths } from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const readCall = (id, file) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];
const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/;
// A read-first file named in a role file's prose is a POSIX spelling (PATH_LIKE): an absolute Windows path there is not
// one, and pins are off on Windows by design. Tests that name one by its absolute path run on the ubuntu and macos jobs.
const PROSE_ABS = process.platform === 'win32' && 'an absolute Windows path in role-file prose is not a read-first name (POSIX spellings only; pins off on Windows by design)';
// about `chars` characters once replayed with line numbers, distinct per `tag`
const bulk = (tag, chars) => `# ${tag}\n${Array.from({ length: Math.ceil(chars / 47) }, (_, i) => `${tag} rule ${String(i).padStart(6, '0')} ${'r'.repeat(22)}`).join('\n')}\n`;

// The support-desk shape: the workspace's role file and shared base, and a scratch worktree of the same workspace with its own
// (slightly different) copies of both.
function desk({ roleChars = 121_000, baseChars = 47_000 } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-drp-')));
  const w = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const header = 'Read `prompts/tracks/_shared-base.md` first (it outranks this file).\n\n';
  return {
    dir, w,
    tracks: path.join(dir, 'ai', 'prompts', 'tracks'),
    role: w('ai/prompts/tracks/support-desk.md', `# DESK\n\n${header}${bulk('canonical', roleChars)}`),
    base: w('ai/prompts/tracks/_shared-base.md', bulk('base', baseChars)),
    scratch: w('scratch/wt/prompts/tracks/support-desk.md', `# DESK\n\n${header}${bulk('scratch', roleChars)}`),
    scratchBase: w('scratch/wt/prompts/tracks/_shared-base.md', bulk('scratchbase', baseChars)),
  };
}

const compactFn = async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; };
const head = () => [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
const turns = (k) => Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat();
const bodyOf = (k, extra = [], system = null) => ({ metadata: { user_id: JSON.stringify({ session_id: 'drp-1' }) }, tools: [{ name: 'Read' }],
  ...(system ? { system } : {}), messages: [...head(), ...extra, ...turns(k), msg('user', [{ type: 'text', text: `next ${k}` }])] });
const trig = (dir, opts, logs) => new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9,
  log: (x) => logs.push(x), render: renderStack, reads: 3, compact: compactFn, ...opts });

test('trigger, the support-desk shape: workspace copy and scratch copy of the role file -> one role file and its shared base', async () => {
  const t = desk();
  const logs = [];
  const tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  // the scratch copy is the more recently read one; the copy in COMPACT_ROLE_DIR still wins
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.role), ...readCall('t2', t.scratch)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned, [t.role], 'the dropped copy is not carried');
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base], 'role file once, then its shared base; nothing from the scratch copy');
  assert.match(r.reads[0].text, /canonical rule/);
  assert.equal(logs.filter((m) => m.includes(`pin collapsed: ${t.scratch} -> ${t.role}`)).length, 1, logs.join('\n'));
  assert.ok(!logs.some((m) => /not replayed/.test(m)), logs.join('\n'));
  const total = r.reads.reduce((a, x) => a + x.text.length, 0);
  assert.ok(total < PIN_TOTAL_CHARS && total > 160_000, `${total}`);
  // the next compaction carries the one role file; reading the scratch copy again collapses it again
  tr.onRequest('s', bodyOf(30, [...readCall('t1', t.role), ...readCall('t2', t.scratch), ...readCall('t3', t.scratch)]));
  const r2 = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
  assert.ok(r2, logs.join('\n'));
  assert.deepEqual(r2.pinned, [t.role]);
  assert.equal(new RuleStore(path.join(t.dir, 'store'), () => {}).rules('s').length, 2, 'valid on reload');
});

test('trigger: no COMPACT_ROLE_DIR -> the most recently used copy is kept, with its own shared base', async () => {
  const t = desk();
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs);
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.role), ...readCall('t2', t.scratch)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned, [t.scratch]);
  assert.deepEqual(r.reads.map((x) => x.path), [t.scratch, t.scratchBase]);
  assert.ok(logs.some((m) => m.includes(`pin collapsed: ${t.role} -> ${t.scratch}`)), logs.join('\n'));
  const u = desk();
  const tr2 = trig(u.dir, { pin: PIN }, logs);
  tr2.onRequest('s', bodyOf(12, [...readCall('t1', u.scratch), ...readCall('t2', u.role)]));
  const r2 = await tr2.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.deepEqual(r2.pinned, [u.role], 'the other order keeps the other copy');
  assert.deepEqual(r2.reads.map((x) => x.path), [u.role, u.base]);
});

test('trigger: a dropped copy is never replayed as an ordinary (cut) re-read either', async () => {
  const t = desk({ roleChars: 3000, baseChars: 500 });
  const logs = [];
  const tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.scratch), ...readCall('t2', t.role)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base]);
});

test('collapsePins: one copy per name; COMPACT_ROLE_DIR first, else the last; a stray shared base folds into the kept role\'s', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const other = t.w('ai/prompts/tracks/other.md', '# Other\n');
  const logs = [];
  assert.deepEqual(collapsePins([t.role, other, t.scratch], { log: (m) => logs.push(m) }), [other, t.scratch]);
  assert.deepEqual(logs, [`pin collapsed: ${t.role} -> ${t.scratch}`]);
  assert.deepEqual(collapsePins([t.role, other, t.scratch], { roleDir: t.tracks }), [other, t.role], 'the kept copy takes the most recent copy\'s place');
  assert.deepEqual(collapsePins([t.scratch, t.role], { roleDir: t.tracks }), [t.role], 'roleDir wins in either order');
  // a link spelling of the role dir still names it
  const link = path.join(t.dir, 'roles-link');
  fs.symlinkSync(t.tracks, link);
  assert.deepEqual(collapsePins([t.role, t.scratch], { roleDir: link }), [t.role]);
  // a shared base read in the scratch copy: the kept role file's own base is replayed with it, so the stray one goes
  const dropped = [];
  assert.deepEqual(collapsePins([t.scratchBase, t.scratch, t.role], { roleDir: t.tracks, dropped }), [t.role]);
  assert.deepEqual(dropped, [t.scratch, t.scratchBase]);
  assert.deepEqual(collapsePins([t.base, t.role], { roleDir: t.tracks }), [t.base, t.role], 'the base beside the kept role stays');
  assert.deepEqual(collapsePins([t.scratchBase]), [t.scratchBase], 'no role file kept: a shared base alone stays');
  assert.deepEqual(collapsePins([t.role, other]), [t.role, other], 'nothing to collapse: unchanged');
});

test('Codex r1 #2: a roleDir copy that is no longer its own real path does not beat a usable copy', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const real = t.w('elsewhere/support-desk.md', '# moved\n');
  fs.rmSync(t.role);
  fs.symlinkSync(real, t.role);
  assert.deepEqual(collapsePins([t.role, t.scratch], { roleDir: t.tracks }), [t.scratch]);
  assert.deepEqual(collapsePins([t.scratch, t.role], { roleDir: t.tracks }), [t.scratch]);
});

test('Codex r1 #3: collapsing never makes the role just read the oldest pin, so the cap cannot evict it', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const others = Array.from({ length: PIN_PATHS }, (_, i) => t.w(`ai/prompts/tracks/o${i}.md`, `# O${i}\n`));
  const got = pinnedPaths(readCall('t1', t.scratch), PIN, [t.role, ...others], { roleDir: t.tracks });
  assert.equal(got.length, PIN_PATHS);
  assert.equal(got.at(-1), t.role, `${got}`);
  assert.ok(!got.includes(others[0]), 'the oldest other pin is the one evicted');
});

test('Codex r1 #4: a stray shared base is dropped only for a kept role\'s usable base, after the cap', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  // five roles in a dir with no shared base, one older role beside a base: the cap evicts that one, the stray base stays
  const bare = Array.from({ length: PIN_PATHS }, (_, i) => t.w(`bare/prompts/tracks/b${i}.md`, `# B${i}\n`));
  assert.deepEqual(collapsePins([t.scratchBase, t.role, ...bare], { limit: PIN_PATHS }), [t.scratchBase, ...bare].slice(-PIN_PATHS));
  assert.deepEqual(collapsePins([t.scratchBase, t.role, ...bare.slice(1)], { limit: PIN_PATHS }), [t.role, ...bare.slice(1)]);
  // the stray base newest, the only role with a base beside it oldest: the cap evicts that role, so the stray stays
  // (Codex r2 #6)
  assert.deepEqual(collapsePins([t.role, ...bare.slice(1), t.scratchBase], { limit: PIN_PATHS }), [...bare.slice(1), t.scratchBase]);
  // a dropped stray base frees its slot for the next older entry (Codex r2 #4)
  assert.deepEqual(collapsePins([bare[0], t.role, ...bare.slice(1, 4), t.scratchBase], { limit: PIN_PATHS }), [bare[0], t.role, ...bare.slice(1, 4)]);
  // a base beside the kept role that capture would refuse as volatile is no replacement (Codex r2 #5)
  const u = desk({ roleChars: 100, baseChars: 100 });
  const log = u.w('ai/notes.log', 'x\n');
  fs.rmSync(u.base);
  fs.symlinkSync(log, u.base);
  assert.deepEqual(collapsePins([u.scratchBase, u.role]), [u.scratchBase, u.role]);
  // a base beside the kept role that links to a credential path is no replacement
  const secret = t.w('home/.ssh/config.md', 'x\n');
  fs.rmSync(t.base);
  fs.symlinkSync(secret, t.base);
  assert.deepEqual(collapsePins([t.scratchBase, t.role]), [t.scratchBase, t.role]);
});

test('Codex r2 #3: a roleDir copy replaced by a directory does not beat a usable copy', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  fs.rmSync(t.role);
  fs.mkdirSync(t.role);
  assert.deepEqual(collapsePins([t.scratch, t.role], { roleDir: t.tracks }), [t.scratch]);
});

test('Codex r2 #1: a collapsed-away pin named as read first stays out', { skip: PROSE_ABS }, () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const lister = t.w('ai/prompts/tracks/lister.md', `# L\n\nRead first: \`${t.scratchBase}\`.\n`);
  const logs = [];
  const plan = expandPinned([lister], { pin: PIN, exclude: [t.scratchBase], log: (m) => logs.push(m) });
  assert.ok(!plan.files.includes(t.scratchBase), `${plan.files}`);
  assert.ok(logs.some((m) => m.startsWith(`read-first collapsed: ${t.scratchBase}`)), logs.join('\n'));
  assert.ok(expandPinned([lister], { pin: PIN }).files.includes(t.scratchBase), 'positive control');
});

test('Codex r2 #2: a stale pinned twin (now a link) does not suppress a usable copy another role lists', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  // the pinned workspace copy became a link: the scratch copy another role lists is still replayed
  const lister2 = t.w('scratch/wt/prompts/tracks/lister2.md', '# L2\n\nRead first: `prompts/tracks/support-desk.md`.\n');
  fs.rmSync(t.role);
  fs.symlinkSync(t.w('elsewhere/desk.md', '# moved\n'), t.role);
  assert.ok(expandPinned([t.role, lister2], { pin: PIN }).files.includes(t.scratch));
});

test('trigger: a scratch shared base read directly and named as read first by an absolute path is replayed once, the kept one', async () => {
  const t = desk({ roleChars: 2000, baseChars: 500 });
  fs.writeFileSync(t.role, `# DESK\n\nRead first: \`${t.scratchBase}\`.\n${bulk('canonical', 2000)}`);
  const logs = [];
  const tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.scratchBase), ...readCall('t2', t.role)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned, [t.role]);
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base]);
});

test('Codex r3 #2: two roles listing their own worktree\'s copy of one role file -> that file is replayed once', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const ws = t.w('ai/prompts/tracks/delivery.md', '# D workspace\n');
  t.w('scratch/wt/prompts/tracks/delivery.md', '# D scratch\n');
  const a = t.w('ai/prompts/tracks/a.md', '# A\n\nRead first: `prompts/tracks/delivery.md`.\n');
  const b = t.w('scratch/wt/prompts/tracks/b.md', '# B\n\nRead first: `prompts/tracks/delivery.md`.\n');
  const logs = [];
  const plan = expandPinned([a, b], { pin: PIN, log: (m) => logs.push(m) });
  assert.deepEqual(plan.files.filter((p) => path.basename(p) === 'delivery.md'), [ws]);
  assert.ok(logs.some((m) => m.startsWith('read-first collapsed: ') && m.includes(`-> ${ws}`)), logs.join('\n'));
  assert.equal(expandPinned([b], { pin: PIN }).files.filter((p) => path.basename(p) === 'delivery.md').length, 1, 'positive control: listed alone');
  // a listed file of the same name outside the pin rule is no copy of the role (Codex r4 #1)
  const doc = t.w('ai/docs/delivery.md', '# a doc\n');
  const c = t.w('ai/prompts/tracks/c.md', '# C\n\nRead first: `docs/delivery.md`, `prompts/tracks/delivery.md`.\n');
  assert.deepEqual(expandPinned([c], { pin: PIN }).files, [c, t.base, doc, ws]);
});

test('Codex r5: a read-first copy skipped as a twin is not replayed as an ordinary re-read either', async () => {
  const t = desk({ roleChars: 2000, baseChars: 500 });
  t.w('ai/prompts/tracks/delivery.md', '# D workspace\n');
  const scratchD = t.w('scratch/wt/prompts/tracks/delivery.md', '# D scratch\n');
  const a = t.w('ai/prompts/tracks/a.md', '# A\n\nRead first: `prompts/tracks/delivery.md`.\n');
  const b = t.w('scratch/wt/prompts/tracks/b.md', '# B\n\nRead first: `prompts/tracks/delivery.md`.\n');
  // the scratch copy was read long ago: five newer role pins push it out of the carried cap
  const newer = Array.from({ length: 3 }, (_, i) => t.w(`ai/prompts/tracks/n${i}.md`, `# N${i}\n`));
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs);
  tr.onRequest('s', bodyOf(12, [scratchD, ...newer, a, b].flatMap((p, i) => readCall(`t${i}`, p))));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.ok(!r.pinned.includes(scratchD), `setup: evicted by the cap: ${r.pinned}`);
  assert.ok(logs.some((m) => m.startsWith(`[compact] s: read-first collapsed: ${scratchD}`)), logs.join('\n'));
  assert.ok(!r.reads.some((x) => x.path === scratchD), `${r.reads.map((x) => x.path)}`);
});

test('Codex r1 #1: another copy of a pinned role named as read first is not replayed beside it', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const lister = t.w('scratch/wt/prompts/tracks/lister.md', '# L\n\nRead first: `prompts/tracks/support-desk.md`.\n');
  const logs = [];
  const plan = expandPinned([t.role, lister], { pin: PIN, log: (m) => logs.push(m) });
  assert.ok(!plan.files.includes(t.scratch), `${plan.files}`);
  assert.deepEqual(logs, [`read-first collapsed: ${t.scratch} -> ${t.role} (from ${lister})`]);
  assert.ok(expandPinned([lister], { pin: PIN }).files.includes(t.scratch), 'positive control: listed when that role is not pinned');
});

test('Codex r1 #6: a shared base with credential-like content does not block the files below it', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const role = t.w('ai/prompts/tracks/r.md', bulk('role', 1000));
  const base = t.w('ai/prompts/tracks/_shared-base.md', `${bulk('base', 2000)}password = hunter2abc9xyz\n`);
  const rf = t.w('ai/coordination/rf.md', bulk('rf', 300));
  const len = (p) => capturePinned([p])[0].text.length;
  const skipped = [];
  assert.deepEqual(capturePinned([role, base, rf], { first: [role], bases: [base], readFirst: [rf], total: len(role) + len(rf), skipped }).map((r) => r.path), [role, rf]);
  assert.match(skipped.join('\n'), /_shared-base\.md \(credential-like content\)/);
});

test('pinnedPaths: copies collapse before the carried cap, so a duplicate never evicts another pin', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const others = Array.from({ length: PIN_PATHS - 1 }, (_, i) => t.w(`ai/prompts/tracks/o${i}.md`, `# O${i}\n`));
  const span = readCall('t1', t.scratch);
  assert.deepEqual(pinnedPaths(span, PIN, [...others, t.role], { roleDir: t.tracks }), [...others, t.role]);
  assert.equal(pinnedPaths(span, PIN, [...others, t.role]).length, PIN_PATHS, 'without collapsing the copy takes a slot (old behaviour)');
  assert.ok(!pinnedPaths(span, PIN, [...others, t.role]).includes(others[0]));
});

test('capturePinned: priority under a tight total cap: role files, then shared bases, then read-first files, then the rest', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  const role = t.w('ai/prompts/tracks/r.md', bulk('role', 1000));
  const base = t.w('ai/prompts/tracks/_shared-base.md', bulk('base', 1000));
  const rf = t.w('ai/coordination/rf.md', bulk('rf', 300));
  const rest = t.w('ai/prompts/tracks/rest.md', bulk('rest', 100));
  const len = (p) => capturePinned([p])[0].text.length;
  const opts = { first: [role], bases: [base], readFirst: [rf] };
  // the read-first file is listed before the base: the base still gets the budget first
  assert.deepEqual(capturePinned([role, rf, base, rest], { ...opts, total: len(role) + len(base) }).map((r) => r.path), [role, base]);
  // the base does not fit: the smaller files below it are not taken in its place
  const skipped = [];
  assert.deepEqual(capturePinned([role, rf, base, rest], { ...opts, total: len(role) + len(rf) + len(rest), skipped }).map((r) => r.path), [role]);
  assert.match(skipped.join('\n'), /_shared-base\.md \(\d+ chars, over the \d+ total cap\)/);
  assert.match(skipped.join('\n'), /rf\.md \(lower priority than a file over the \d+ total cap\)/);
  // a read-first file that does not fit blocks only what is below it
  assert.deepEqual(capturePinned([role, base, rf, rest], { ...opts, total: len(role) + len(base) + len(rest) }).map((r) => r.path), [role, base]);
  // a role file over the cap does not block the shared bases
  const big = t.w('ai/prompts/tracks/big.md', bulk('big', 5000));
  assert.deepEqual(capturePinned([role, big, base], { first: [role, big], bases: [base], total: len(role) + len(base) }).map((r) => r.path), [role, base]);
  // without tiers (older callers) the order is unchanged: first, then the rest in the given order
  assert.deepEqual(capturePinned([rf, role], { first: [role], total: len(role) + len(rf) }).map((r) => r.path), [rf, role]);
});

test('expandPinned + capturePinned: two role files -> both roles, then both shared bases, then the read-first files', () => {
  const t = desk({ roleChars: 100, baseChars: 1000 });
  const dep = t.w('ai/coordination/dep.md', bulk('dep', 800));
  const a = t.w('ai/prompts/tracks/a.md', `# A\n\nRead first: \`coordination/dep.md\`.\n${bulk('a', 1000)}`);
  const plan = expandPinned([a, t.scratch], { pin: PIN });
  assert.deepEqual(plan.bases, [t.base, t.scratchBase]);
  assert.deepEqual(plan.readFirst, [dep]);
  const len = (p) => capturePinned([p])[0].text.length;
  const total = len(a) + len(t.scratch) + len(t.base) + len(t.scratchBase);
  const skipped = [];
  assert.deepEqual(capturePinned(plan.files, { first: plan.roles, bases: plan.bases, readFirst: plan.readFirst, total, skipped }).map((r) => r.path),
    [a, t.base, t.scratch, t.scratchBase], 'the second role\'s shared base is not crowded out by the first role\'s read-first file');
  assert.match(skipped.join('\n'), /dep\.md \(\d+ chars, over the \d+ total cap\)/);
  assert.ok(len(dep) < len(t.scratchBase), 'setup: the read-first file would fit where the second shared base does not');
});

test('trigger: under the real caps the second role\'s shared base is replayed, the first role\'s read-first file refused', async () => {
  const t = desk({ roleChars: 100, baseChars: 46_000 });
  t.w('ai/coordination/dep.md', bulk('dep', 19_000));
  const a = t.w('ai/prompts/tracks/a.md', `# A\n\nRead first: \`coordination/dep.md\`.\n${bulk('a', 102_000)}`);
  const b = t.w('scratch/wt/prompts/tracks/b.md', bulk('b', 102_000));
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs);
  tr.onRequest('s', bodyOf(40, [...readCall('t1', a), ...readCall('t2', b)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [a, t.base, b, t.scratchBase]);
  // setup: everything but the read-first file fits; all of it does not
  const v = [a, b, t.base, t.scratchBase, path.join(t.dir, 'ai/coordination/dep.md')].map((p) => capturePinned([p])[0].text.length);
  assert.ok(v[0] + v[1] + v[2] + v[3] <= PIN_TOTAL_CHARS && v[0] + v[1] + v[2] + v[3] + v[4] > PIN_TOTAL_CHARS, `setup: ${v}`);
  assert.ok(v[0] + v[1] + v[2] + v[4] <= PIN_TOTAL_CHARS, `setup: without tiers the read-first file would be taken first: ${v}`);
  assert.ok(logs.some((m) => /dep\.md \(\d+ chars, over the 300000 total cap\)/.test(m)), logs.join('\n'));
});

test('trigger: only a scratch shared base pinned -> the hub role\'s own shared base replaces it', async () => {
  const t = desk({ roleChars: 2000, baseChars: 500 });
  const logs = [];
  const tr = trig(t.dir, { pin: PIN, roleDir: t.tracks }, logs);
  const hook = 'SessionStart:compact hook success: [agent-hub] This session is already on the hub as "support-desk" and its watcher is running (pid 1).';
  tr.onRequest('s', bodyOf(12, readCall('t1', t.scratchBase), hook));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.pinned, [t.role]);
  assert.deepEqual(r.reads.map((x) => x.path), [t.role, t.base]);
  assert.ok(logs.some((m) => m.includes(`pin collapsed: ${t.scratchBase} -> ${t.base}`)), logs.join('\n'));
});

test('capturePinned: the same content at two paths is sent once; different content at the same name is not merged', () => {
  const t = desk({ roleChars: 100, baseChars: 100 });
  fs.writeFileSync(t.scratchBase, fs.readFileSync(t.base));
  const skipped = [];
  assert.deepEqual(capturePinned([t.base, t.scratchBase], { skipped }).map((r) => r.path), [t.base]);
  assert.deepEqual(skipped, [`${t.scratchBase} (same content as ${t.base}, sent once)`]);
  // the kept copy is the higher-priority one, whatever the order
  assert.deepEqual(capturePinned([t.scratchBase, t.base], { bases: [t.base] }).map((r) => r.path), [t.base]);
  // a duplicate takes no slot
  assert.deepEqual(capturePinned([t.base, t.scratchBase, t.role], { max: 2 }).map((r) => r.path), [t.base, t.role]);
  fs.appendFileSync(t.scratchBase, 'one more line\n');
  assert.deepEqual(capturePinned([t.base, t.scratchBase]).map((r) => r.path), [t.base, t.scratchBase]);
});

test('trigger: identical role file at two paths with no role dir -> sent once even before collapsing', async () => {
  const t = desk({ roleChars: 2000, baseChars: 500 });
  fs.writeFileSync(t.scratch, fs.readFileSync(t.role));
  fs.writeFileSync(t.scratchBase, fs.readFileSync(t.base));
  const logs = [];
  const tr = trig(t.dir, { pin: PIN }, logs);
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.role), ...readCall('t2', t.scratch)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.scratch, t.scratchBase]);
});

test('trigger: COMPACT_PIN unset -> nothing collapsed, nothing pinned', async () => {
  const t = desk({ roleChars: 2000, baseChars: 500 });
  const logs = [];
  const tr = trig(t.dir, { roleDir: t.tracks }, logs);
  tr.onRequest('s', bodyOf(12, [...readCall('t1', t.role), ...readCall('t2', t.scratch)]));
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r, logs.join('\n'));
  assert.equal(r.pinned, undefined);
  assert.ok(!logs.some((m) => /pin collapsed/.test(m)));
});
