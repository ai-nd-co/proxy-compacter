// COMPACT_SKILL_DOCS on the Codex and Gemini request formats: from the client's own request to what is sent on.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger } from '../src/trigger.mjs';
import { applyResponsesRule, responsesToCanonical } from '../src/responses.mjs';
import { applyGeminiRule, geminiToCanonical } from '../src/gemini.mjs';
import { docNames, docPaths, docsShownBy } from '../src/skill-docs.mjs';
import { assistant, developer, exec, execOut, request, tools, user } from './fixtures/codex-items.mjs';

const skip = process.platform !== 'linux' && 're-reads are Linux only';
function ws() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdocc-')));
  const w = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  return { dir, w, skill: w('.claude/skills/watering/SKILL.md', '---\nname: watering\n---\n# Watering\n\nFerns: `references/ferns.md`. Soil: `../_shared/soil.md`. Read `../_shared/protocol.md` first.\n'),
    ferns: w('.claude/skills/watering/references/ferns.md', '# FERNS\nmist twice\n'), soil: w('.claude/skills/_shared/soil.md', '# SOIL\nloam only\n'), protocol: w('.claude/skills/_shared/protocol.md', '# PROTOCOL\nask first\n') };
}
const make = (t, logs, opts = {}) => new Trigger({ store: new RuleStore(path.join(t.dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x),
  reads: 0, pin: null, roots: { garden: t.dir }, readRoots: [t.dir], skillDocs: 100_000, compact: async () => ({ summary: 'SUMMARY' }), ...opts });
const X = 'x'.repeat(30_000);
const count = (s, part) => s.split(part).length - 1;

test('Codex: the skill and its files read in exec calls, pins off; whole in what is sent, and carried', { skip }, async () => {
  const t = ws(), logs = [], tr = make(t, logs);
  const run = (id, cmd) => [exec(id, `const r = await tools.exec_command({cmd:${JSON.stringify(cmd)}, workdir:${JSON.stringify(t.dir)}}); text(r.output)`), execOut(id, 'Script completed\n', 'ok')];
  const start = [tools('exec'), developer('Base text.'), user(`<environment_context>\n<cwd>${t.dir}</cwd>\n</environment_context>`), user('Water the ferns.')];
  const items = (k) => [...start, assistant('first'), ...run('c1', `sed -n '1,200p' ${t.skill}`), ...run('c2', 'cat .claude/skills/watering/references/ferns.md'), ...run('c3', 'cd .claude/skills && head -50 _shared/soil.md'),
    ...Array.from({ length: k }, (_, i) => [user(`q${i}`), assistant(`a${i}${X}`)]).flat(), user('next')];
  for (const [k, usage] of [[12, 2e6], [30, 3e6]]) {
    const body = responsesToCanonical(request(items(k)));
    tr.onRequest('s', body);
    const r = await tr.onUsage('s', { cache_read_input_tokens: usage });
    assert.ok(r, logs.join('\n'));
    assert.deepEqual(r.reads.map((x) => x.path), [t.protocol, t.soil, t.ferns], logs.join('\n'));
    const sent = JSON.stringify(applyResponsesRule(body, r).input);
    for (const line of ['mist twice', 'loam only', 'ask first']) assert.equal(count(sent, line), 1, line);
  }
});

test('Codex: a skill sent as a <skill> item names files too, and is not added to the rule', { skip }, async () => {
  const t = ws(), logs = [], tr = make(t, logs);
  const body = responsesToCanonical(request([tools('exec'), developer('Base text.'), user('Go.'), assistant('first'),
    user(`<skill>\n<name>watering</name>\n<path>${t.skill}</path>\n${fs.readFileSync(t.skill, 'utf8')}\n</skill>`),
    exec('c1', `await tools.exec_command({cmd:"cat ${t.soil}"})`), execOut('c1', 'ok'), ...Array.from({ length: 12 }, (_, i) => [user(`q${i}`), assistant(`a${i}${X}`)]).flat(), user('next')]));
  tr.onRequest('s', body);
  const r = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
  assert.deepEqual(r.reads.map((x) => x.path), [t.protocol, t.soil], logs.join('\n'));
  assert.equal(r.skills, undefined);
});

test('Gemini: read_file and run_command; synthetic reads in what is sent', { skip }, async () => {
  const t = ws(), logs = [], tr = make(t, logs);
  const pair = (id, name, args) => [{ role: 'model', parts: [{ functionCall: { id, name, args } }] }, { role: 'model', parts: [{ functionResponse: { id, name, response: { output: 'ok' } } }] }];
  const contents = [{ role: 'user', parts: [{ text: 'Water the ferns.' }] }, { role: 'model', parts: [{ text: 'Ready.' }] },
    ...pair('a', 'read_file', { Path: t.skill }), ...pair('b', 'read_file', { Path: t.ferns }), ...pair('c', 'run_command', { CommandLine: 'cat ../_shared/soil.md', Cwd: path.dirname(t.skill) }),
    ...Array.from({ length: 12 }, (_, i) => [{ role: 'user', parts: [{ text: `q${i}` }] }, { role: 'model', parts: [{ text: `a${i}${X}` }] }]).flat(), { role: 'user', parts: [{ text: 'next' }] }];
  const raw = { model: 'example', request: { sessionId: 'g1', tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'run_command' }] }], contents } };
  const body = geminiToCanonical(raw);
  tr.onRequest('s', body);
  const r = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads.map((x) => x.path), [t.protocol, t.soil, t.ferns], logs.join('\n'));
  const sent = JSON.stringify(applyGeminiRule(raw, r));
  for (const line of ['mist twice', 'loam only', 'ask first']) assert.equal(count(sent, line), 1, line);
});

test('names and commands: what counts, and time linear in the length', { skip }, () => {
  const names = (s) => docNames(s).map((x) => x.raw);
  assert.deepEqual(names('See [a](docs/a.md#top), `$WS/b.md:12`, "~/c.md", **d.md**. https://x.example/e.md f.mdx .md'), ['docs/a.md', '$WS/b.md', '~/c.md', 'd.md']);
  const at = { dir: '/g/.claude/skills/s', workspace: '/g', roots: { shed: '/shed' }, home: '/h' };
  assert.deepEqual(docPaths({ raw: '../_shared/a.md' }, at), ['/g/.claude/skills/_shared/a.md', '/_shared/a.md']);
  assert.deepEqual(docPaths({ raw: '${WS:-x}/a.md' }, at), ['/g/a.md', '/shed/a.md']);
  assert.deepEqual(docPaths({ raw: '$HOME/a.md' }, at), ['/h/a.md']);
  assert.deepEqual(docPaths({ raw: 'a.md', before: ['the', 'shed', 'workspace'] }, at), ['/g/.claude/skills/s/a.md', '/g/a.md', '/shed/a.md']);
  assert.deepEqual(docsShownBy('D=/g/docs; cat "$D/a.md" ~/b.md', { home: '/h' }), [['/g/docs/a.md'], ['/h/b.md']]);
  for (const s of ['a.md ', '$', '<<E\n', '`', '(', '"', "'", '\\', '>', '|', 'a.', 'X=$X/a ', 'cd a;', 'X=$X/a;', '#']) {
    const text = `cat a.md ${s.repeat(200_000 / s.length)}`, t0 = process.hrtime.bigint();
    docNames(text); docsShownBy(text, { cwd: '/g' });
    assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 3_000, JSON.stringify(s));
  }
});

const SPELLINGS = [['See `../_shared/x.md`.', '_shared/x.md'], ['See `references/x.md`.', 'watering/references/x.md'], ['See [the list](references/x.md).', 'watering/references/x.md'],
  ['See `.claude/skills/_shared/x.md`.', '_shared/x.md'], ['See `../_shared/x.md`, that is `.claude/skills/_shared/x.md`.', '_shared/x.md'], ['See [x](references/x.md) or `.claude/skills/watering/references/x.md`.', 'watering/references/x.md']];
const filler = Array.from({ length: 12 }, (_, i) => i);
const clients = {
  Codex: (skillFile, file) => {
    const run = (id, p) => [exec(id, `await tools.exec_command({cmd:${JSON.stringify(`cat ${p}`)}})`), execOut(id, 'ok')];
    const body = responsesToCanonical(request([tools('exec'), developer('Base text.'), user('Go.'), assistant('first'), ...run('c1', skillFile), ...run('c2', file), ...filler.flatMap((i) => [user(`q${i}`), assistant(`a${i}${X}`)]), user('next')]));
    return { body, send: (r) => applyResponsesRule(body, r) };
  },
  Gemini: (skillFile, file) => {
    const pair = (id, name, args) => [{ role: 'model', parts: [{ functionCall: { id, name, args } }] }, { role: 'model', parts: [{ functionResponse: { id, name, response: { output: 'ok' } } }] }];
    const raw = { model: 'example', request: { sessionId: 'g1', tools: [{ functionDeclarations: [{ name: 'read_file' }] }], contents: [{ role: 'user', parts: [{ text: 'Go.' }] }, { role: 'model', parts: [{ text: 'Ready.' }] },
      ...pair('a', 'read_file', { Path: skillFile }), ...pair('b', 'read_file', { Path: file }), ...filler.flatMap((i) => [{ role: 'user', parts: [{ text: `q${i}` }] }, { role: 'model', parts: [{ text: `a${i}${X}` }] }]), { role: 'user', parts: [{ text: 'next' }] }] } };
    return { body: geminiToCanonical(raw), send: (r) => applyGeminiRule(raw, r) };
  },
};
for (const [client, build] of Object.entries(clients)) test(`${client}: a path relative to the skill or to the workspace, or both, in every named root: sent once`, { skip }, async () => {
  for (const name of ['garden', 'shed', 'orchard']) for (const [text, rel] of SPELLINGS) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdocc-')));
    const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };
    const roots = Object.fromEntries(['garden', 'shed', 'orchard'].map((n) => [n, path.join(dir, n)]));
    for (const [n, r] of Object.entries(roots)) w(path.join(r, '.claude/skills', rel), `# X of ${n}\n`);
    const file = path.join(roots[name], '.claude/skills', rel), skillFile = w(path.join(roots[name], '.claude/skills/watering/SKILL.md'), `---\nname: watering\n---\n# Watering\n\n${text}\n`);
    const logs = [], tr = make({ dir }, logs, { roots, readRoots: Object.values(roots) }), { body, send } = build(skillFile, file);
    tr.onRequest('s', body);
    const r = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
    assert.deepEqual(r?.reads?.map((x) => x.path), [file], `${name}: ${text}\n${logs.join('\n')}`);
    assert.equal(count(JSON.stringify(send(r)), `# X of ${name}`), 1);
  }
});

for (const [name, skillDocs] of [['without the setting a <skill> item brings nothing in', 0], ['with it, its file to read first comes', 100_000]]) test(`Codex: ${name}, pins on`, { skip }, async () => {
  const t = ws();
  const body = responsesToCanonical(request([tools('exec'), developer('Base text.'), user('Go.'), assistant('first'),
    user(`<skill>\n<name>watering</name>\n<path>${t.skill}</path>\n${fs.readFileSync(t.skill, 'utf8')}\n</skill>`), ...filler.flatMap((i) => [user(`q${i}`), assistant(`a${i}${X}`)]), user('next')]));
  const logs = [], tr = make(t, logs, { skillDocs, pin: /[\\/]prompts[\\/]tracks[\\/][^\\/]+[.]md$/ });
  tr.onRequest('s', body);
  const r = await tr.onUsage('s', { cache_read_input_tokens: 2e6 });
  assert.ok(r, logs.join('\n'));
  assert.deepEqual(r.reads?.map((x) => x.path), skillDocs ? [t.protocol] : undefined);
});

test('hard cap: the files an earlier rule brought back are no fixed size', { skip }, async () => {
  const t = ws(), logs = [];
  fs.writeFileSync(t.ferns, `${'fern '.repeat(16_000)}\n`);
  const tr = make(t, logs, { trigger: 1e9, hardCap: 40_000, minSpan: 10_000, fraction: 0.9 });
  const say = (role, text) => ({ role, content: [{ type: 'text', text }] });
  const call = (id, file) => [{ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }];
  const messages = [say('user', 'Go.'), say('assistant', 'Ready.'), ...call('t1', t.skill), ...call('t2', t.ferns), ...filler.flatMap((i) => [say('assistant', 'w '.repeat(7_000)), say('user', `u${i}`)])];
  const body = (more = []) => ({ tools: [{ name: 'Read' }], system: '', messages: [...messages, ...more] });
  const first = await tr.ensureUnder('s', body());
  assert.ok(first?.reads?.some((x) => x.path === t.ferns), logs.join('\n'));
  // the file is gone, and a request over the cap has only a small new part
  fs.rmSync(t.ferns);
  logs.length = 0;
  tr.hardCap = 20_000;
  await tr.ensureUnder('s', body([say('assistant', 'a2'), say('user', 'u3'), say('assistant', 'a3'), say('user', 'u4')]));
  assert.ok(!logs.some((l) => l.includes('irreducible carried prefix')), logs.join('\n'));
  assert.ok(logs.some((l) => l.includes('rule saved')), logs.join('\n'));
});
