// COMPACT_SKILL_DOCS: a Markdown file that a replayed skill refers to, and that the agent has read, comes back whole
// after every compaction (design.md, "Files a skill refers to"). Made-up names throughout.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as T from '../src/trigger.mjs';
import { compact as compactReal, openItem, renderStack } from '../src/compactor.mjs';

const { RuleStore, Trigger, readRootsOf, rereadSettings } = T;
const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/;
const skip = process.platform !== 'linux' && 're-reads are Linux only';
const bulk = (tag, chars) => `# ${tag}\n${Array.from({ length: Math.ceil(chars / 47) }, (_, i) => `${tag} line ${String(i).padStart(6, '0')} ${'r'.repeat(24)}`).join('\n')}\n`;
const numbered = (p) => fs.readFileSync(p, 'utf8').replace(/\n$/, '').split('\n').map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n');

function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-')));
  const root = path.join(dir, 'garden');
  const w = (rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  return { dir, root, w, skillDir: path.join(root, '.claude/skills/watering'), role: w('prompts/tracks/gardener.md', '# GARDENER\n\nRules.\n'),
    ref: w('.claude/skills/watering/references/ferns.md', bulk('ferns', 20_000)), doc: w('docs/soil.md', '# SOIL\nloam\n') };
}
const skill = (dir, body, name = path.basename(dir)) => ({ name, text: `Base directory for this skill: ${dir}\n\n# Skill\n\n${body}` });
const msg = (role, content) => ({ role, content });
const call = (name, input, { failed = false } = {}) => { const id = `t${++call.n}`; return [msg('assistant', [{ type: 'tool_use', id, name, input }]), msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(failed ? { is_error: true } : {}) }])]; };
call.n = 0;
const read = (file) => call('Read', { file_path: file }), bash = (command, o) => call('Bash', { command }, o);
const turns = (k, chars = 30_000) => Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(chars)}` }])]).flat();
const bodyOf = (k, extra = [], chars) => ({ metadata: { user_id: JSON.stringify({ session_id: 'sdoc-1' }) }, tools: [{ name: 'Read' }],
  messages: [msg('user', [{ type: 'text', text: 'OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }]), ...extra, ...turns(k, chars), msg('user', [{ type: 'text', text: `next ${k}` }])] });
function setup(t, skills, opts = {}) {
  const logs = [], state = { skills };
  const tr = new Trigger({ store: new RuleStore(path.join(t.dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack,
    reads: 0, pin: null, readRoots: readRootsOf({ COMPACT_READ_ROOTS: t.dir }), skillDocs: 100_000, ...opts,
    compact: async () => {
      const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }, ...state.skills.map((k) => ({ kind: 'skill', ...k }))] }];
      return { blocks, summary: renderStack(blocks) };
    } });
  let used = 1e6;
  const compact = async (body) => { tr.onRequest('s', body); const r = await tr.onUsage('s', { cache_read_input_tokens: used += 1e6 }); assert.ok(r, logs.join('\n')); return r; };
  return { logs, state, compact };
}
const paths = (r) => (r.reads || []).map((x) => x.path);

test('a linked reference the agent read comes back whole, at the second compaction too, and goes with its skill', { skip }, async () => {
  const t = ws();
  const { logs, state, compact } = setup(t, [skill(t.skillDir, 'For ferns see [the fern guide](references/ferns.md).')]);
  const extra = read(t.ref);
  const r = await compact(bodyOf(12, extra));
  assert.deepEqual(paths(r), [t.ref], logs.join('\n'));
  assert.equal(r.reads[0].text, numbered(t.ref), 'whole, not cut at the ordinary re-read size');
  assert.deepEqual(r.skillDocs, [t.ref]);
  assert.ok(logs.some((m) => m.endsWith(`: skill doc: watering -> ${t.ref} (${r.reads[0].text.length} chars)`)), logs.join('\n'));
  // not read again: it is carried, with its text as it is on disk now
  fs.appendFileSync(t.ref, 'a new line\n');
  const r2 = await compact(bodyOf(30, extra));
  assert.ok(r2.prefixLen > r.prefixLen);
  assert.deepEqual(paths(r2), [t.ref]);
  assert.ok(r2.reads[0].text.endsWith('a new line'));
  // the skill no longer names it, and it is below no skill's directory: gone
  state.skills = [skill(path.join(t.root, '.claude/skills/pruning'), 'Cut above the bud.')];
  const names = await compact(bodyOf(48, extra));
  assert.deepEqual(paths(names), [t.ref], 'the earlier skill is still carried beside the new one');
  assert.equal(new RuleStore(path.join(t.dir, 'store'), () => {}).rules('s').length, 3, 'valid on reload');
});

test('read by a shell command: every spelling a skill uses', { skip }, async () => {
  const t = ws();
  const doc = '$WS/docs/soil.md';
  for (const cmd of [`sed -n '1,80p' ${t.doc}`, `cat "${t.doc}" | head -50`, `cd ${t.root} && cat docs/soil.md`, `WS=${t.root}\nsed -n 1,40p "$WS/docs/soil.md"`, `cat $WS/docs/soil.md 2>/dev/null`,
    `cat ${t.root}/docs/{none,soil}.md`, `# the soil\nls; head -n 5 ${t.doc}; echo done`]) {
    const { logs, compact } = setup({ ...t, dir: fs.mkdtempSync(path.join(t.dir, 'run-')) }, [skill(t.skillDir, `Soil: \`${doc}\`.`)], { readRoots: [t.dir] });
    assert.deepEqual(paths(await compact(bodyOf(12, bash(cmd)))), [t.doc], `${cmd}\n${logs.join('\n')}`);
  }
  // not shown: a search, output sent away, an edit, a failed call, text inside a here-document, a file of that name elsewhere
  const twin = t.w('other/docs/soil.md', 'other\n');
  for (const [cmd, o] of [[`grep -n loam ${t.doc}`], [`cat ${t.doc} > /tmp/x`], [`sed -i s/a/b/ ${t.doc}`], [`cat ${t.doc}`, { failed: true }], [`tee /tmp/x <<'E'\ncat ${t.doc}\nE`], [`cat ${twin}`], [`x=$(cat ${t.doc})`], [`true || cat ${t.doc}`]]) {
    const { compact } = setup({ ...t, dir: fs.mkdtempSync(path.join(t.dir, 'run-')) }, [skill(t.skillDir, `Soil: \`${doc}\`.`)], { readRoots: [t.dir] });
    assert.deepEqual(paths(await compact(bodyOf(12, bash(cmd, o)))), [], cmd);
  }
});

test('named but never read, or read but not named: not replayed; a file below the skill\'s directory needs no name', { skip }, async () => {
  const t = ws();
  const a = setup(t, [skill(t.skillDir, 'See `docs/soil.md` and `references/ferns.md`.')]);
  const r = await a.compact(bodyOf(12));
  assert.equal(r.reads, undefined);
  assert.equal(r.skillDocs, undefined);
  const b = setup({ ...t, dir: path.join(t.dir, 'b') }, [skill(t.skillDir, 'Water weekly.')], { readRoots: [t.dir] });
  assert.deepEqual(paths(await b.compact(bodyOf(12, [...read(t.doc), ...read(t.ref)]))), [t.ref]);
});

test('over the budget: left out with a log line, never cut, smaller ones still taken, remembered for the next time', { skip }, async () => {
  const t = ws();
  const { logs, compact } = setup(t, [skill(t.skillDir, 'See `docs/soil.md`.')], { skillDocs: 5_000 });
  const extra = [...read(t.doc), ...read(t.ref)];
  const r = await compact(bodyOf(12, extra));
  assert.deepEqual(paths(r), [t.doc]);
  assert.deepEqual(r.skillDocs, [t.ref, t.doc], 'the most recently used first');
  assert.ok(logs.some((m) => m.includes(`skill doc left out: watering -> ${t.ref} (`) && m.includes('over the 5000 cap')), logs.join('\n'));
  fs.writeFileSync(t.ref, '# FERNS\nshort now\n');
  assert.deepEqual(paths(await compact(bodyOf(30, extra))), [t.ref, t.doc]);
});

test('the guards: credential-like path and content, outside the roots, a link, deleted', { skip }, async () => {
  const t = ws();
  const secret = t.w('.claude/skills/watering/references/tap.md', `token: ghp_${'a1B2'.repeat(9)}\n`), keys = t.w('.ssh/notes.md', 'x\n'), gone = t.w('docs/gone.md', 'x\n'), plan = t.w('docs/plan.md', 'p\n');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-out-')), 'far.md');
  fs.writeFileSync(outside, 'far\n');
  const link = path.join(t.root, 'docs/link.md');
  fs.symlinkSync(outside, link);
  const { logs, compact } = setup(t, [skill(t.skillDir, `\`.ssh/notes.md\` \`docs/gone.md\` \`docs/plan.md\` \`${outside}\` \`docs/link.md\``)]);
  const extra = [secret, keys, gone, plan, outside, link].flatMap(read);
  fs.rmSync(gone);
  const r = await compact(bodyOf(12, extra));
  assert.deepEqual(paths(r), [plan], logs.join('\n'));
  assert.deepEqual(r.skillDocs, [plan, gone], 'what is only missing is tried again');
  for (const [p, why] of [[secret, 'credential-like content'], [keys, 'credential-like path or not allowed'], [gone, 'missing or not a regular file'], [outside, 'outside the read roots']])
    assert.ok(logs.some((m) => m.endsWith(`skill doc left out: watering -> ${p} (${why})`)), `${p}\n${logs.join('\n')}`);
});

test('no file twice, and the role and read-first files keep their own room', { skip }, async () => {
  const t = ws();
  const first = t.w('docs/first.md', '# FIRST\n'), copy = t.w('docs/copy.md', '# FIRST\n');
  const { logs, compact } = setup(t, [skill(t.skillDir, 'Read `docs/first.md` first. Then `docs/soil.md`, `docs/copy.md`, `prompts/tracks/gardener.md`.')], { pin: PIN, reads: 3, roots: { garden: t.root } });
  const r = await compact(bodyOf(12, [...read(t.role), ...read(first), ...read(copy), ...read(t.doc), ...read(t.ref)]));
  assert.deepEqual(paths(r), [t.role, first, t.ref, t.doc], logs.join('\n'));
  assert.ok(logs.some((m) => m.includes(`${copy} (same content as a file already sent)`)));
});

test('a rule never holds more files than an older version accepts', { skip }, async () => {
  const t = ws();
  const many = Array.from({ length: 14 }, (_, i) => t.w(`.claude/skills/watering/references/n${i}.md`, `# N${i}\n`));
  const { logs, compact } = setup(t, [skill(t.skillDir, 'See references/.')], { reads: 3 });
  const r = await compact(bodyOf(12, many.flatMap(read)));
  assert.ok(r.reads.length <= 13, String(r.reads.length));
  assert.equal(r.reads.filter((x) => r.skillDocs.includes(x.path)).length >= 10, true);
  assert.deepEqual(paths(r).slice(0, 10), many.slice(4).reverse());
  assert.ok(logs.some((m) => m.includes('over the cap of 10 files')));
});

test('pins off: the files a skill says to read first work with the setting alone; without it nothing changes', { skip }, async () => {
  const t = ws();
  const sk = [skill(t.skillDir, 'Read the Shed workspace `docs/tools.md` first.')];
  const tools = path.join(t.dir, 'shed/docs/tools.md');
  fs.mkdirSync(path.dirname(tools), { recursive: true });
  fs.writeFileSync(tools, '# TOOLS\n');
  const on = await setup({ ...t, dir: path.join(t.dir, 'on') }, sk, { roots: { shed: path.join(t.dir, 'shed') }, readRoots: [t.dir] }).compact(bodyOf(12));
  assert.deepEqual(paths(on), [tools]);
  const off = await setup({ ...t, dir: path.join(t.dir, 'off') }, sk, { roots: { shed: path.join(t.dir, 'shed') }, readRoots: [t.dir], skillDocs: 0 }).compact(bodyOf(12, read(t.ref)));
  assert.equal(off.reads, undefined);
  assert.equal(off.skillDocs, undefined);
});

test('files that would make the request grow are left out, not the compaction', { skip }, async () => {
  const t = ws();
  t.w('.claude/skills/watering/references/ferns.md', bulk('ferns', 90_000));
  const { logs, compact } = setup(t, [skill(t.skillDir, 'See references/ferns.md')]);
  const r = await compact(bodyOf(12, read(t.ref), 3_000));
  assert.equal(r.reads, undefined);
  assert.deepEqual(r.skillDocs, [t.ref], 'tried again at the next compaction');
  assert.ok(logs.some((m) => m.includes('skill files left out this round: 1 re-read file(s)')), logs.join('\n'));
});

test('settings: the budget alone turns it on, with the named roots; off elsewhere than Linux', () => {
  const env = { COMPACT_SKILL_DOCS: '100000', COMPACT_READ_FIRST_ROOTS: 'garden=/srv/garden' };
  const s = rereadSettings(env, 'linux');
  assert.equal(s.skillDocs, 100_000);
  assert.deepEqual([s.reads, s.pin, s.roots], [0, null, { garden: path.resolve('/srv/garden') }]);
  assert.deepEqual(rereadSettings({}, 'linux').skillDocs, undefined);
  assert.equal(rereadSettings({ COMPACT_SKILL_DOCS: 'lots' }, 'linux').skillDocs, undefined);
  assert.equal(rereadSettings(env, 'darwin').skillDocs, undefined);
  assert.match(rereadSettings(env, 'darwin').warning, /COMPACT_SKILL_DOCS/);
  assert.match(rereadSettings({ COMPACT_SKILL_DOCS: '1000' }, 'linux').warning, /no read root/);
});

test('a new conversation of the same session takes the files over with the skills it inherits', { skip }, async () => {
  const t = ws(), logs = [], store = new RuleStore(path.join(t.dir, 'store'), () => {});
  const sid = '44444444-0000-4000-8000-000000000002';
  const sk = skill(t.skillDir, 'See `docs/soil.md`.');
  const tr = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack, readRoots: [t.dir], skillDocs: 100_000, pin: PIN,
    compact: async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }, ...(tr.n++ ? [] : [{ kind: 'skill', ...sk }])] }]; return { blocks, summary: renderStack(blocks) }; } });
  tr.n = 0;
  const a = bodyOf(12, [...read(t.role), ...read(t.doc)]);
  tr.onRequest(`${sid}-aaaaaaaaaa`, a);
  assert.deepEqual(paths(await tr.onUsage(`${sid}-aaaaaaaaaa`, { cache_read_input_tokens: 1e6 })), [t.role, t.doc]);
  const b = bodyOf(12);
  b.messages[0] = msg('user', [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context. More.' }]);
  tr.onRequest(`${sid}-bbbbbbbbbb`, b);
  tr.state.get(`${sid}-bbbbbbbbbb`).continuation = true;
  const r = await tr.onUsage(`${sid}-bbbbbbbbbb`, { cache_read_input_tokens: 1e6 });
  assert.deepEqual(r.skills?.map((k) => k.name), ['watering'], logs.join('\n'));
  assert.deepEqual(paths(r), [t.role, t.doc], logs.join('\n'));
});

// How a skill may write the path, and the file below `.claude/skills` it means; the last two name one file both ways.
const SPELLINGS = [['See `../_shared/x.md`.', '_shared/x.md'], ['See `references/x.md`.', 'watering/references/x.md'], ['See [the list](references/x.md).', 'watering/references/x.md'],
  ['See `.claude/skills/_shared/x.md`.', '_shared/x.md'], ['See `../_shared/x.md`, that is `.claude/skills/_shared/x.md`.', '_shared/x.md'], ['See [x](references/x.md) or `.claude/skills/watering/references/x.md`.', 'watering/references/x.md']];
test('a path relative to the skill or to the workspace, or both, in every named root: replayed once, whole', { skip }, async () => {
  for (const name of ['garden', 'shed', 'orchard']) for (const [body, rel] of SPELLINGS) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-')));
    const roots = Object.fromEntries(['garden', 'shed', 'orchard'].map((n) => [n, path.join(dir, n)]));
    // the same relative path in every root: only the one of the skill's own workspace is meant
    for (const r of Object.values(roots)) { const p = path.join(r, '.claude/skills', rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `# X of ${path.basename(r)}\n`); }
    const file = path.join(roots[name], '.claude/skills', rel);
    for (const how of [read(file), bash(`sed -n '1,200p' ${file}`)]) {
      const { logs, compact } = setup({ dir: fs.mkdtempSync(path.join(dir, 'run-')) }, [skill(path.join(roots[name], '.claude/skills/watering'), body)], { roots, readRoots: Object.values(roots) });
      const r = await compact(bodyOf(12, how));
      assert.deepEqual(paths(r), [file], `${name}: ${body}\n${logs.join('\n')}`);
      assert.equal(r.reads[0].text, `     1\t# X of ${name}`);
    }
  }
});

// --- audit round 1 ------------------------------------------------------------------------------------------------
test('a relative read whose directory is not known is one file, in the workspace of the newest loaded skill that names it', { skip }, () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-')));
  const roots = Object.fromEntries(['garden', 'shed', 'orchard'].map((n) => [n, path.join(dir, n)]));
  for (const r of Object.values(roots)) { fs.mkdirSync(path.join(r, 'docs'), { recursive: true }); fs.writeFileSync(path.join(r, 'docs/a.md'), 'a\n'); }
  const sk = (n, body) => skill(path.join(roots[n], '.claude/skills', `of-${n}`), body);
  const got = (skills, span) => T.skillDocsRead(skills, span, { roots }).map((d) => d.path);
  const cat = bash('cat docs/a.md');
  assert.deepEqual(got([sk('garden', 'See `docs/a.md`.'), sk('shed', 'See `docs/a.md`.')], cat), [path.join(roots.shed, 'docs/a.md')]);
  assert.deepEqual(got([sk('shed', 'See `docs/a.md`.'), sk('garden', 'Nothing.')], cat), [path.join(roots.shed, 'docs/a.md')]);
  // named in another workspace, which no loaded skill lies in: a read by its whole path counts, a relative one does not
  const named = [sk('garden', `See \`${roots.orchard}/docs/a.md\`.`)];
  assert.deepEqual(got(named, cat), []);
  assert.deepEqual(got(named, bash(`cat ${roots.orchard}/docs/a.md`)), [path.join(roots.orchard, 'docs/a.md')]);
});

test('shell: a cd inside (…) ends there; a variable may hold a relative path', { skip }, () => {
  const t = ws();
  const got = (command) => T.skillDocsRead([skill(t.skillDir, 'See `docs/soil.md`.')], call('Bash', { command, cwd: t.root })).map((d) => d.path);
  assert.deepEqual(got('(cd /shed && cat a.md); cat docs/soil.md'), [t.doc]);
  assert.deepEqual(got('(cd /shed; (cd /barn); ls) && cat docs/soil.md'), [t.doc]);
  assert.deepEqual(got('D=docs; cat "$D/soil.md"'), [t.doc]);
  assert.deepEqual(got('(cd docs && cat soil.md)'), [t.doc]);
  assert.deepEqual(got('cd /shed; cat docs/soil.md'), [], 'a plain cd stays');
});

// the real compactor, its summariser answering with a fixed text
const real = (t, layout, opts = {}) => {
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: water the ferns.\n- watered ${'and watered again '.repeat(60)}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const dir = fs.mkdtempSync(path.join(t.dir, 'run-'));
  const tr = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), archiveDir: layout === 3 ? path.join(dir, 'archive') : null, trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0, log: (x) => logs.push(x), render: renderStack,
    readRoots: [t.dir], skillDocs: 100_000, ...opts, compact: (a) => compactReal({ ...a, glm, layout, log: () => {} }) });
  return async (body) => { const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 }, body); assert.ok(r, logs.join('\n')); return r; };
};
for (const layout of [1, 2, 3]) test(`layout ${layout}: a skill typed in the opening message, and one loaded by the Skill tool, name their files`, { skip }, async () => {
  const t = ws();
  const text = skill(t.skillDir, 'See `docs/soil.md`.').text;
  // the opening message stays in front of the summary, the skill's text with it
  const typed = (k) => { const b = bodyOf(k, read(t.doc)); b.messages[0].content = [{ type: 'text', text: '<command-message>watering</command-message>\n<command-name>/watering</command-name>' }, { type: 'text', text }]; return b; };
  const loaded = (k) => { const [a, u] = call('Skill', { skill: 'watering' }); u.content.push({ type: 'text', text }); return bodyOf(k, [a, u, ...read(t.doc)]); };
  for (const make of [typed, loaded]) {
    const compact = real(t, layout);
    call.n = 0;
    assert.deepEqual(paths(await compact(make(12))), [t.doc], make.name);
    call.n = 0;
    assert.deepEqual(paths(await compact(make(30))), [t.doc], `${make.name}, second compaction`);
  }
});

// One compaction whose list lets an item go: `kept` characters of list when it may not, and a file of `doc` characters.
async function aging(t, { kept, doc }) {
  fs.writeFileSync(t.ref, bulk('ferns', doc));
  const logs = [], big = `OWES: agent → Ann: ${'w'.repeat(kept)}`;
  const item = openItem(['ASKED: agent → Bo: when?'], { ages: [0] }), fallback = openItem(['ASKED: agent → Bo: when?', big], { ages: [0, 3] });
  const tr = new Trigger({ store: new RuleStore(path.join(t.dir, 'store'), () => {}), archiveDir: path.join(t.dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack, readRoots: [t.dir], skillDocs: 100_000,
    compact: async () => {
      const sk = skill(t.skillDir, 'See references/ferns.md');
      const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }, item, { kind: 'skill', ...sk }] }];
      return { blocks, summary: renderStack(blocks), openAgeOut: { item, fallback, aged: [big], after: 3 } };
    } });
  const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 }, bodyOf(12, read(t.ref), 10_000));
  return { r, logs, listed: JSON.stringify(r?.blocks ?? '').includes('wwwww') };
}
test('the files go before the list of open items gets its old entries back', { skip }, async () => {
  const { r, logs, listed } = await aging(ws(), { kept: 90_000, doc: 80_000 });
  assert.ok(r, logs.join('\n'));
  assert.equal(r.reads, undefined);
  assert.equal(listed, false, 'the aged-out entry left the list');
});
test('the files go when the old entries have to come back because the archive has no section for them', { skip }, async () => {
  const link = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); };
  try {
    const { r, logs, listed } = await aging(ws(), { kept: 40_000, doc: 40_000 });
    assert.ok(r, logs.join('\n'));
    assert.equal(r.reads, undefined);
    assert.equal(listed, true);
  } finally { fs.linkSync = link; }
});

test('pins off: a file to read first that does not fit is left out too, not the compaction', { skip }, async () => {
  const t = ws();
  t.w('docs/first.md', bulk('first', 50_000));
  const { logs, compact } = setup(t, [skill(t.skillDir, 'Read `docs/first.md` first.')]);
  const r = await compact(bodyOf(12, [], 3_000));
  assert.equal(r.reads, undefined, logs.join('\n'));
});

test('a file named by a link, and one missing for a round, are still there at later compactions', { skip }, async () => {
  const t = ws();
  const v2 = t.w('docs/v2.md', 'two\n'), current = path.join(t.root, 'docs/current.md');
  fs.symlinkSync('v2.md', current);
  const { logs, compact } = setup(t, [skill(t.skillDir, 'See `docs/current.md` and `docs/soil.md`.')]);
  const extra = [...read(t.doc), ...read(current)];
  assert.deepEqual(paths(await compact(bodyOf(12, extra))), [v2, t.doc]);
  const text = fs.readFileSync(t.doc);
  fs.rmSync(t.doc);
  assert.deepEqual(paths(await compact(bodyOf(30, extra))), [v2], logs.join('\n'));
  fs.writeFileSync(t.doc, text);
  assert.deepEqual(paths(await compact(bodyOf(48, extra))).sort(), [v2, t.doc].sort());
});

test('a skill in .codex/skills or .agents/skills has a workspace, and its own files are no secrets', { skip }, async () => {
  for (const folder of ['.codex', '.agents']) {
    const t = ws(), own = t.w(`${folder}/skills/watering/references/own.md`, 'own\n');
    const { logs, compact } = setup(t, [skill(path.join(t.root, folder, 'skills/watering'), 'See `docs/soil.md`.')]);
    assert.deepEqual(paths(await compact(bodyOf(12, [...bash('cat docs/soil.md'), ...read(own)]))), [own, t.doc], `${folder}\n${logs.join('\n')}`);
  }
});

test('work stays small: no file opened past the count limit, one workspace lookup per skill, long words skipped', { skip }, () => {
  const t = ws();
  const docs = Array.from({ length: 30 }, (_, i) => ({ path: t.w(`docs/n${i}.md`, `n${i}\n`), named: path.join(t.root, `docs/n${i}.md`), skill: 'watering' }));
  const open = fs.openSync, native = fs.realpathSync.native;
  let opened = 0, looked = 0;
  fs.openSync = (...a) => { opened++; return open(...a); };
  try { assert.equal(T.captureSkillDocs(docs, { total: 1e5, max: 2, readRoots: [t.dir] }).keep.length, 30); } finally { fs.openSync = open; }
  assert.equal(opened, 2);
  fs.realpathSync.native = (...a) => { looked++; return native(...a); };
  try { T.skillDocsRead([skill(t.skillDir, Array.from({ length: 500 }, (_, i) => `docs/m${i}.md`).join(' '))], []); } finally { fs.realpathSync.native = native; }
  assert.ok(looked < 10, String(looked));
  const t0 = process.hrtime.bigint();
  T.skillDocsRead([skill(t.skillDir, `${'.'.repeat(100_000)}x docs/soil.md`)], []);
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500);
});

// --- audit round 2 ------------------------------------------------------------------------------------------------
test('whatever the size of the summary: a compaction that is made without the setting is made with it', { skip }, async () => {
  const t = ws();
  const a = t.w('docs/a.md', bulk('a', 450)), b = t.w('docs/b.txt', bulk('b', 10_000));
  const run = async (skillDocs, size) => {
    const logs = [], sk = skill(t.skillDir, 'See `docs/a.md`.');
    const tr = new Trigger({ store: new RuleStore(fs.mkdtempSync(path.join(t.dir, 'store-')), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack, reads: 1, readRoots: [t.dir], skillDocs,
      compact: async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 's'.repeat(size) }, { kind: 'skill', ...sk }] }]; return { blocks, summary: renderStack(blocks) }; } });
    const r = await tr.onUsage('s', { cache_read_input_tokens: 1e6 }, bodyOf(12, [...read(b), ...read(a)], 10_000)).catch(() => null);
    return { r, logs };
  };
  let tight = 0;
  for (let size = 30_000; size <= 75_000; size += 500) {
    const off = await run(0, size), on = await run(100_000, size);
    assert.equal(!!on.r, !!off.r, `${size}\n${on.logs.join('\n')}`);
    if (off.r) assert.deepEqual(paths(off.r), [a], 'the newest file has the one ordinary place');
    // neither file beside the other fits: the same rule as without the setting, and the path still remembered
    if (on.r && !paths(on.r).includes(b)) { tight++; assert.deepEqual([on.r.reads, on.r.skillDocs], [off.r.reads, [a]]); }
  }
  assert.ok(tight > 5, String(tight));
});

test('pins off: a large reference goes, the small file to read first stays, and the log counts it', { skip }, async () => {
  const t = ws();
  const start = t.w('docs/start.md', bulk('start', 400)), large = t.w('docs/large.md', bulk('large', 70_000));
  const { logs, compact } = setup(t, [skill(t.skillDir, 'Read `docs/start.md` first. Then `docs/large.md`.')]);
  const r = await compact(bodyOf(12, [...read(start), ...read(large)], 3_000));
  assert.deepEqual(paths(r), [start], logs.join('\n'));
  assert.deepEqual(r.skillDocs, [large]);
  assert.ok(logs.some((l) => l.includes('1 re-read files (1 pinned)')), logs.join('\n'));
  assert.ok(logs.some((l) => l.includes('skill files left out this round: 1 re-read file(s)')));
  // not even that one fits
  t.w('docs/start.md', bulk('start', 50_000));
  const b = setup({ ...t, dir: path.join(t.dir, 'b') }, [skill(t.skillDir, 'Read `docs/start.md` first. Then `docs/large.md`.')], { readRoots: [t.dir] });
  assert.equal((await b.compact(bodyOf(12, [...read(start), ...read(large)], 3_000))).reads, undefined);
  assert.ok(b.logs.some((l) => l.includes('0 re-read files (0 pinned)')), b.logs.join('\n'));
  assert.ok(b.logs.some((l) => l.includes('skill files left out this round: 1 re-read file(s)')));
});

test('pins on: a skill typed in the opening message keeps its file to read first beside a newer large reference', { skip }, async () => {
  const t = ws();
  const first = t.w('docs/first.md', bulk('first', 20_000)), large = t.w('docs/large.md', bulk('large', 75_000));
  const text = skill(t.skillDir, 'Read `docs/first.md` first. Reference: `docs/large.md`.').text;
  const body = bodyOf(12, [...read(t.role), ...read(first), ...read(large)]);
  body.messages[0].content = [{ type: 'text', text: '<command-message>watering</command-message>\n<command-name>/watering</command-name>' }, { type: 'text', text }];
  assert.deepEqual(paths(await real(t, 1, { pin: PIN })(body)), [t.role, first, large]);
});

test('a relative cd keeps its folder when skills of several workspaces are loaded', { skip }, () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-')));
  const w = (rel) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x\n'); return p; };
  const soil = w('garden/docs/soil.md'), ref = w('garden/.claude/skills/water/references/a.md');
  const skills = [skill(path.join(dir, 'garden/.claude/skills/water'), 'See `docs/soil.md`.'), skill(path.join(dir, 'shed/.claude/skills/tools'), 'Nothing.')];
  const got = (command) => T.skillDocsRead(skills, bash(command)).map((d) => d.path);
  assert.deepEqual(got('cd docs && cat soil.md'), [soil]);
  assert.deepEqual(got('cd .claude/skills/water && cat references/a.md'), [ref]);
  assert.deepEqual(got('cd .claude && (cd skills; ls); cd skills/water; cat references/a.md'), [ref]);
  assert.deepEqual(got('(cd docs); cat soil.md'), []);
});

test('a relative cd through a variable keeps its folder, and a variable may hold the whole path', { skip }, () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdoc-')));
  const w = (rel) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x\n'); return p; };
  const soil = w('garden/docs/soil.md');
  const skills = [skill(path.join(dir, 'garden/.claude/skills/water'), 'See `docs/soil.md`.'), skill(path.join(dir, 'shed/.claude/skills/tools'), 'Nothing.')];
  const got = (command) => T.skillDocsRead(skills, bash(command)).map((d) => d.path);
  for (const c of [`D=${dir}/garden/docs; cd "$D" && cat soil.md`, `D=${dir}/garden/docs\ncd \${D}\ncat soil.md`, 'D=docs; cd "$D" && cat soil.md', 'cd "$WS" && cat docs/soil.md',
    `F=${dir}/garden/docs/soil.md; sed -n 1,40p "$F"`]) assert.deepEqual(got(c), [soil], c);
  for (const c of [`D=${dir}/shed/docs; cd "$D" && cat soil.md`, `D=${dir}/garden/docs; cat "$D"`, 'cat "$UNKNOWN"']) assert.deepEqual(got(c), [], c);
});

test('with ordinary re-reads on, a reference left out for room does not come back in place of the file to read first', { skip }, async () => {
  const t = ws();
  const start = t.w('docs/start.md', bulk('start', 7_500)), ref = t.w('docs/ref.md', bulk('ref', 10_000));
  // (an older ordinary file does not either)
  const notes = t.w('notes.txt', bulk('notes', 11_000)), reads = [...read(start), ...read(ref)];
  for (const [i, more] of [[], read(notes)].entries()) {
    const { logs, compact } = setup({ ...t, dir: path.join(t.dir, `s${i}`) }, [skill(t.skillDir, 'Read `docs/start.md` first. See `docs/ref.md`.')], { reads: 1, readRoots: [t.dir] });
    const r = await compact(bodyOf(12, [...more, ...reads], 2_500));
    assert.ok(logs.some((l) => l.includes(`skill files left out this round: ${i + 1} re-read file(s)`)), logs.join('\n'));
    assert.deepEqual(paths(r), [start], logs.join('\n'));
    assert.deepEqual(r.skillDocs, [ref]);
  }
});

for (const at of ['.claude', '.codex', '.agents']) test(`a file to read first is found from a skill in ${at}/skills, and a newer large reference does not displace it`, { skip }, async () => {
  const t = ws();
  const start = t.w('docs/start.md', bulk('start', 20_000)), ref = t.w('docs/ref.md', bulk('ref', 75_000));
  const sk = skill(path.join(t.root, at, 'skills/watering'), 'Read `docs/start.md` first. See `docs/ref.md`.');
  const { logs, compact } = setup(t, [sk]);
  assert.deepEqual(paths(await compact(bodyOf(12, [...read(start), ...read(ref)]))), [start, ref], logs.join('\n'));
  // the lookup itself: unchanged without the setting
  const found = (docs) => T.expandSkillReadFirst([sk], { readRoots: [t.dir], docs }).files;
  assert.deepEqual(found(true), [start]);
  if (at === '.codex') assert.deepEqual(found(false), []);
});
