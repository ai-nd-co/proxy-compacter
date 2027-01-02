// COMPACT_SKILL_DOCS: a Markdown file that a replayed skill refers to, and that the agent has read, comes back whole
// after every compaction (design.md, "Files a skill refers to"). Made-up names throughout.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as T from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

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
  assert.deepEqual(r.skillDocs, [plan]);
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
  assert.ok(logs.some((m) => m.includes('skill docs left out this round: 1 file(s)')), logs.join('\n'));
});

test('settings: the budget alone turns it on, with the named roots; off elsewhere than Linux', () => {
  const env = { COMPACT_SKILL_DOCS: '100000', COMPACT_READ_FIRST_ROOTS: 'garden=/srv/garden' };
  const s = rereadSettings(env, 'linux');
  assert.equal(s.skillDocs, 100_000);
  assert.deepEqual([s.reads, s.pin, s.roots], [0, null, { garden: '/srv/garden' }]);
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
