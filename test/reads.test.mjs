import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, captureReads, usedFiles } from '../src/trigger.mjs';
import { READS_NOTE, READS_USE_ID, applyRule, prefixHash } from '../src/substitute.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const a = (t, uses = []) => ({ role: 'assistant', content: [{ type: 'text', text: t }, ...uses] });
let n = 0;
const use = (name, input) => ({ type: 'tool_use', id: `t${++n}`, name, input });
const bash = (command) => use('Bash', { command });
// the real path: os.tmpdir() is a link on macOS (/var -> /private/var) and an 8.3 short name on Windows
const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-reads-')));
const ok = (uses, error = false) => ({ role: 'user', content: uses.map((x) => ({ type: 'tool_result', tool_use_id: x.id, content: error ? 'denied' : 'ok', ...(error ? { is_error: true } : {}) })) });
// one assistant message with these calls, then their (successful) results
const turn = (...uses) => [a('x', uses), ok(uses)];
// a conversation message pair: the call at i, its result at i + 1
const placeAt = (msgs, i, x) => { msgs[i] = a('reading', [x]); msgs[i + 1] = ok([x]); };

test('usedFiles: reads and edits count, newest first; a file only written does not', () => {
  const span = [
    ...turn(use('Read', { file_path: '/w/a.md' }), use('Write', { file_path: '/w/draft.md', content: 'x' })),
    ...turn(bash('node cli.js send - < /w/draft.md'), bash('sed -n 1,20p /w/b.sh && grep -n foo "/w/c.py"')),
    ...turn(use('Edit', { file_path: '/w/d.ts', old_string: '1', new_string: '2' }), bash('tail -5 /w/run.log | cut -c1-10')),
    ...turn(bash('cat /w/tg-draft.md | node cli.js bot send - 2>&1 | tail -1'), bash('cat /w/e.md | head -3')),
    ...turn(use('Read', { file_path: '/w/a.md' }), use('Read', { file_path: 'relative.md' })),
  ];
  assert.deepEqual(usedFiles(span), ['/w/a.md', '/w/e.md', '/w/run.log', '/w/d.ts', '/w/c.py', '/w/b.sh']);
});

test('captureReads: numbered like the Read tool, newest first, max and secret paths respected', () => {
  const d = tmp();
  const f = (name, text) => { const p = path.join(d, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const one = f('one.md', 'alpha\nbeta\n'), two = f('two.py', 'x = 1\n'), three = f('three.txt', 'z');
  const env = f('.env', 'KEY=v'), ssh = f('.ssh/id', 'k'), bin = f('bin.dat', Buffer.from([1, 0, 2])), log = f('run.log', 'l');
  const span = [...turn(use('Read', { file_path: three }), use('Read', { file_path: two }), use('Read', { file_path: one })),
    ...turn(use('Read', { file_path: env }), use('Read', { file_path: ssh }), use('Read', { file_path: bin }), use('Read', { file_path: log }), use('Read', { file_path: `${d}/missing.md` }), use('Read', { file_path: d }))];
  const r = captureReads(span, { max: 2 });
  assert.deepEqual(r.map((x) => x.path), [one, two], 'secrets, logs, binary, missing and directories skipped; newest two kept');
  assert.equal(r[0].text, '     1\talpha\n     2\tbeta');
  assert.deepEqual(r[0].input, { file_path: one });
});

test('captureReads: a long file is replayed as its last lines with the matching offset; the total cap skips files', () => {
  const d = tmp();
  const big = path.join(d, 'report.md');
  fs.writeFileSync(big, Array.from({ length: 100 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n') + '\n');
  const [r] = captureReads(turn(use('Read', { file_path: big })), { perFile: 1000 });
  assert.ok(r.text.length <= 1000);
  assert.equal(r.input.offset, Number(r.text.split('\n')[0].trim().split('\t')[0]));
  assert.match(r.text, /line 100 x+$/);
  const small = path.join(d, 'small.md');
  fs.writeFileSync(small, 'y'.repeat(200));
  assert.deepEqual(captureReads(turn(use('Read', { file_path: small }), use('Read', { file_path: big })), { perFile: 1000, total: 1000 }).map((x) => x.path), [big],
    'the newest file fits; the next one would pass the total and is skipped');
});

function conversation() {
  const m = [u('ctx'), { role: 'system', content: 'md' }];
  for (let i = 0; i < 20; i++) m.push(a('a' + i + 'x'.repeat(300)), u('q' + i));
  return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages: m };
}

test('a rule re-reads the span\'s files at compaction time and replays them right where the span was', async () => {
  const d = tmp();
  const file = path.join(d, 'notes.md');
  fs.writeFileSync(file, 'first\n');
  const body = conversation();
  placeAt(body.messages, 4, use('Read', { file_path: file }));
  const late = path.join(d, 'late.md');
  fs.writeFileSync(late, 'late\n');
  placeAt(body.messages, 38, use('Read', { file_path: late }));
  const dir = tmp(), logs = [];
  const t = new Trigger({ store: new RuleStore(dir), trigger: 10, fraction: 0.5, reads: 3, log: (x) => logs.push(x),
    compact: async () => { fs.writeFileSync(file, 'second\n'); return { summary: 'S' }; } });
  t.onRequest('abc-1', body);
  const r = await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, body);
  assert.deepEqual(r.reads, [{ path: file, input: { file_path: file }, text: '     1\tsecond' }], 'content as it is when the rule is made; the tail\'s file is not in the span');
  assert.ok(logs.some((x) => /1 re-read files/.test(x)));
  const [loaded] = new RuleStore(dir).rules('abc-1');
  assert.deepEqual(loaded.reads, r.reads);
  const out = applyRule(body.messages, loaded, () => false, { readName: 'Read' });
  const at = loaded.keepHead;
  assert.equal(out[at].role, 'assistant');
  assert.deepEqual(out[at].content, [{ type: 'text', text: READS_NOTE }, { type: 'tool_use', id: `${READS_USE_ID}1`, name: 'Read', input: { file_path: file } }]);
  assert.equal(out[at + 1].role, 'user');
  assert.deepEqual(out[at + 1].content, [{ type: 'tool_result', tool_use_id: `${READS_USE_ID}1`, content: '     1\tsecond' }]);
  assert.equal(body.messages[loaded.prefixLen].role, 'assistant', 'every cut starts the kept part with an assistant message');
  assert.deepEqual(out.slice(at + 2), body.messages.slice(loaded.prefixLen));
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].role, out[i - 1].role, `roles alternate at ${i}`);
  assert.equal(JSON.stringify(applyRule(body.messages, loaded, () => false, { readName: 'Read' })), JSON.stringify(out), 'byte-identical replay');
  assert.equal(applyRule(body.messages, loaded).length, body.messages.length - loaded.prefixLen + loaded.keepHead, 'no Read tool: nothing replayed');
});

test('reads off by default; a stored rule with malformed reads is refused', async () => {
  const d = tmp();
  const file = path.join(d, 'notes.md');
  fs.writeFileSync(file, 'x\n');
  const body = conversation();
  placeAt(body.messages, 4, use('Read', { file_path: file }));
  const t = new Trigger({ store: new RuleStore(tmp()), trigger: 10, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S' }) });
  t.onRequest('abc-1', body);
  assert.equal((await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, body)).reads, undefined);

  const dir = tmp(), logs = [];
  const base = { keepHead: 2, prefixLen: 8, prefixHash: prefixHash(body.messages, 8), summary: 'P' };
  const sess = path.join(dir, 'abc-1');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, '000008-a.json'), JSON.stringify({ ...base, reads: [{ path: file, input: { file_path: '/other' }, text: 'x' }] }));
  assert.equal(new RuleStore(dir, (x) => logs.push(x)).rules('abc-1').length, 0);
  fs.writeFileSync(path.join(sess, '000008-a.json'), JSON.stringify({ ...base, reads: [{ path: file, input: { file_path: file, offset: 3 }, text: 'x' }] }));
  assert.equal(new RuleStore(dir, () => {}).rules('abc-1').length, 1);
});

test('takeFilePicks: the section is split off the notes; paths, optional line ranges, "none" and a missing section', async () => {
  const { takeFilePicks } = await import('../src/compactor.mjs');
  const note = 'Task: fix it.\n## Work\n- did x\n## Files to re-read\n- /w/report.md\n- `/w/a.ts` (lines 120-180)\n- not a path\n- /w/b.py (lines 9-3)\n## After\n- y';
  assert.deepEqual(takeFilePicks(note), { note: 'Task: fix it.\n## Work\n- did x\n## After\n- y',
    picks: [{ path: '/w/report.md' }, { path: '/w/a.ts', from: 120, to: 180 }, { path: '/w/b.py' }] });
  assert.deepEqual(takeFilePicks('Task: t.\n- x\n## Files to re-read\n- none'), { note: 'Task: t.\n- x', picks: [] });
  assert.deepEqual(takeFilePicks('Task: t.\n- x'), { note: 'Task: t.\n- x', picks: null });
});

test('captureReads with picks: only files the span touched, in the chosen order, a range read as asked', () => {
  const d = tmp();
  const f = (name, text) => { const p = path.join(d, name); fs.writeFileSync(p, text); return p; };
  const code = f('a.ts', Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join('\n') + '\n');
  const report = f('report.md', 'r\n'), other = f('never-touched.md', 'secret-ish\n'), edited = f('e.md', 'e\n');
  const span = turn(use('Read', { file_path: code }), use('Read', { file_path: report }), use('Write', { file_path: edited, content: 'e' }));
  const r = captureReads(span, { max: 3, picks: [{ path: other }, { path: edited }, { path: code, from: 10, to: 12 }, { path: report }] });
  assert.deepEqual(r.map((x) => x.path), [edited, code, report], 'a file the span never touched is refused; a written one is allowed when chosen');
  assert.deepEqual(r[1].input, { file_path: code, offset: 10, limit: 3 });
  assert.equal(r[1].text, '    10\tl10\n    11\tl11\n    12\tl12');
  assert.deepEqual(captureReads(span, { picks: [] }), [], 'an empty choice means none, not the fallback');
});

test('trigger: the compactor is asked for picks when reads are on, and its choice is what gets read', async () => {
  const d = tmp();
  const chosen = path.join(d, 'chosen.md'), recent = path.join(d, 'recent.md');
  fs.writeFileSync(chosen, 'c\n'); fs.writeFileSync(recent, 'r\n');
  const body = conversation();
  placeAt(body.messages, 4, use('Read', { file_path: chosen }));
  placeAt(body.messages, 6, use('Read', { file_path: recent }));
  let asked;
  const mk = (files) => new Trigger({ store: new RuleStore(tmp()), trigger: 10, fraction: 0.5, reads: 2, log: () => {},
    compact: async (x) => { asked = x.pickFiles; return { summary: 'S', ...(files === undefined ? {} : { files }) }; } });
  for (const [files, want] of [[[{ path: chosen }], [chosen]], [[], []], [undefined, [recent, chosen]]]) {
    const t = mk(files);
    t.onRequest('abc-1', body);
    const r = await t.onUsage('abc-1', { cache_read_input_tokens: 5000 }, body);
    assert.equal(asked, 2);
    assert.deepEqual((r.reads || []).map((x) => x.path), want);
  }
});

test('compact layout 3 with pickFiles: the instruction asks for the section, and it comes back as files, not in the notes', async () => {
  const { compact } = await import('../src/compactor.mjs');
  const msg = (role, content) => ({ role, content });
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(4000) }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const calls = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch(url, init) {
    calls.push(JSON.parse(init.body));
    const text = `Task: read things.\n- read /srv/toolu_a.md and /srv/toolu_b.md ${'detail '.repeat(60)}\n## Files to re-read\n- /srv/toolu_b.md (lines 1-20)`;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' } });
  assert.match(JSON.stringify(calls[0].messages), /Files to re-read\\": at most 3 files/);
  assert.deepEqual(r.files, [{ path: '/srv/toolu_b.md', from: 1, to: 20 }]);
  assert.ok(!r.summary.includes('Files to re-read'));
  const off = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: { path: '/x/a.md', turns: 'T2-T6' } });
  assert.equal(off.files, undefined);
  assert.ok(!JSON.stringify(calls[1].messages).includes('Files to re-read'));
});

test('Codex r54: a denied or failed call shows nothing; `echo cat` is no read; quoted paths stay whole; a grep pattern is no file', () => {
  const denied = use('Read', { file_path: '/w/payroll.csv' }), failedEdit = use('Edit', { file_path: '/w/f.ts' });
  const span = [a('x', [denied, failedEdit]), ok([denied, failedEdit], true),
    ...turn(bash('echo cat /w/secret.md && printf "%s" "head /w/x.md"'), bash('cat "/w/public report.md" \'/w/it\'"\'"\'s.md\''), bash('cat \'/w/unclosed.md'), bash('grep -rn /api/v1 /w/src/app.ts && grep -e /pat -- /w/g.md && sed -n "/start/,/end/p" /w/s.md')),
    ...turn(bash('X=1 head -3 /w/h.md /w/$NAME.md /w/*.md ~/notes.md')),
    ...turn(bash('grep -n "^## \\|^### " /w/report.md | tail -15'), bash('cat > /w/new.md <<\'EOF\'\ncat /w/in-heredoc.md\nEOF'), bash('cat /w/out.md 2>&1 | tail -2; cat /w/x.md >/w/copy.md 2>/dev/null'), bash('cat /w/semi.md; true'))];
  assert.deepEqual(usedFiles(span).sort(), ['/w/g.md', "/w/it's.md", '/w/public report.md', '/w/report.md', '/w/s.md', '/w/semi.md', '/w/src/app.ts'].sort(), 'a line with $, a glob, ~ or a file redirection is no read at all');
});

test('Codex r54: a link is judged by its target and opened by it; `..` resolves through the filesystem, not lexically', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, '.ssh'));
  fs.writeFileSync(path.join(d, '.ssh', 'id_ed25519'), 'PRIVATE');
  fs.symlinkSync(path.join(d, '.ssh', 'id_ed25519'), path.join(d, 'notes.md'));
  fs.mkdirSync(path.join(d, 'srv', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'srv', 'config.json'), '{"real":1}');
  fs.writeFileSync(path.join(d, 'config.json'), '{"decoy":1}');
  fs.symlinkSync(path.join(d, 'srv', 'sub'), path.join(d, 'link'));
  const viaDots = `${d}/link/../config.json`;
  const span = turn(use('Read', { file_path: path.join(d, 'notes.md') }), use('Read', { file_path: viaDots }));
  const r = captureReads(span, { max: 5 });
  // Windows resolves `..` lexically before the filesystem sees the path (Win32 path normalization): there the path names
  // the top-level config.json, the file the Read tool opened too
  const win = process.platform === 'win32';
  assert.deepEqual(r.map((x) => x.path), [path.join(d, ...(win ? [] : ['srv']), 'config.json')], 'the key behind the link is never read');
  assert.equal(r[0].text, win ? '     1\t{"decoy":1}' : '     1\t{"real":1}');
  if (!win) assert.deepEqual(captureReads(span, { picks: [{ path: path.join(d, 'config.json') }] }), [], 'the decoy was never read, so a pick of it is refused');
});

test('Codex r54: a reply that is mostly a file list is not a summary once the list is out', async () => {
  const { compact } = await import('../src/compactor.mjs');
  const msg = (role, content) => ({ role, content });
  const round = (id) => [msg('assistant', [{ type: 'text', text: `reading ${id}` }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/srv/${id}.md` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(20000) }])];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...round('toolu_a'), ...round('toolu_b')];
  const list = Array.from({ length: 30 }, () => '- /srv/toolu_a.md').join('\n');
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: done.\n## Files to re-read\n${list}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  await assert.rejects(compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, pickFiles: 3, archive: { path: '/x/a.md', turns: 'T2-T6' } }), /not published/);
});

test('Codex r55: control flow, comments, unknown options, later redirection and bash escapes fail closed', async () => {
  const { shellReads } = await import('../src/trigger.mjs');
  for (const c of ['true || cat /w/p.csv', 'cat /w/a.md # /w/p.csv', 'cat --help /w/p.csv', "grep --include '*.txt' /w/p.csv /w/a.txt",
    'cat /w/d.md | head -1 > /w/copy.md', 'cat /w/a.md & cat /w/b.md', 'exit 0; cat /w/a.md', 'if true; then cat /w/a.md; fi',
    "sed -n '1w /w/x' /w/a.md", "sed -n 's/a/b/p' /w/a.md", 'cat $(echo /w/a.md)', 'cat /w/a.md | tee /w/b.md', 'cat "/w/a.md'])
    assert.deepEqual(shellReads(c), [], c);
  assert.deepEqual(shellReads('cat "/w/a\\b.md"'), ['/w/a\\b.md'], 'inside double quotes a backslash before b stays');
  assert.deepEqual(shellReads('cat "/w/a\\"q.md"'), ['/w/a"q.md']);
  assert.deepEqual(shellReads('cd /w && node x.js && sed -n 10,40p /w/a.md 2>/dev/null | nl && grep -n -A 3 -e foo -- /w/b.md /w/c.md | head -20'), ['/w/a.md', '/w/b.md', '/w/c.md']);
  assert.deepEqual(shellReads("grep -rn --include='*.ts' 'x|y' /w/src"), ['/w/src']);
  // Codex r56
  for (const c of ['false && cat /w/p.csv; true', 'false && cat /w/p.csv\necho done', 'X=1 exit 0 && cat /w/p.csv', 'X=1 exit 0; cat /w/p.csv', 'grep -nA 3 /w/p.csv /w/public.txt', 'cat /w/d.md | sort -o /w/copy.md',
    'cat /w/d.md | head -1 /w/public.md', 'cat /w/d.md | grep x /w/other.md', 'X=1', 'cat /w/a.md &&'])
    assert.deepEqual(shellReads(c), [], c);
  assert.deepEqual(shellReads('LC_ALL=C grep -n -A3 foo /w/a.md | sort -u | wc -l'), ['/w/a.md']);
  assert.deepEqual(shellReads('X=1 cat /w/a.md'), [], 'an environment that could change what the reader does');
  // Codex r57
  for (const c of ['false && cat /w/p.csv; 2>/dev/null', 'builtin exit 0; cat /w/p.csv', 'hash -p /bin/true cat; cat /w/p.csv',
    'cat 2>/dev/null/w/p.csv; true', "'X=1' cat /w/p.csv; true", 'PATH=/tmp; cat /w/p.csv', 'PATH=/tmp cat /w/p.csv', 'command cat /w/p.csv',
    'sudo cat /w/p.csv', 'timeout 5 cat /w/p.csv'])
    assert.deepEqual(shellReads(c), [], c);
  assert.deepEqual(shellReads('cat /w/a.md 2>/dev/null; cat /w/b.md 2>&1|head -3'), ['/w/a.md', '/w/b.md']);
  // Codex r58
  for (const c of ["printf -v 'BASH_CMDS[cat]' /bin/true; cat /w/p.csv", 'ex\\\nit 0; cat /w/p.csv', 'X+=1 exit 0; cat /w/p.csv', 'cat /w/a\\\n.md', 'cat "/w/a\\\n.md"'])
    assert.deepEqual(shellReads(c), [], c);
  assert.deepEqual(shellReads('cat /w/a.md; node x.js && cat /w/skipped-maybe.md; cat /w/b.md && cat /w/c.md\n'), ['/w/a.md', '/w/b.md', '/w/c.md'],
    'after `;` the first command runs; in the last list every command ran');
});

test('Codex r59: credential files by name and credential-looking contents are never replayed', () => {
  const d = tmp();
  const f = (name, text) => { const p = path.join(d, name); fs.writeFileSync(p, text); return p; };
  const files = [f('.npmrc', 'registry=https://registry.npmjs.org/\n'), f('.pgpass', 'h:5432:db:u:x\n'), f('id_ed25519', 'x'), f('prod.tfvars', 'x=1'),
    f('notes.md', 'deploy with\nAPI_KEY=abcd1234efgh5678\n'), f('db.md', 'postgres://app:hunter22@db/x\n'), f('k.txt', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n'),
    f('gh.md', 'use ghp_abcdefghijklmnopqrstuvwx\n'), f('gl.md', 'Deployment instructions\nglpat-abcdefghijklmnopqrst\n'), f('sl.md', 'xoxb-1234567890-abcdefghij\n'), f('ok.md', 'the token budget is 40k; password rules live in the guide\n'), f('code.ts', 'function f(token: string): void {}\nconst password = readPassword(opts);\n')];
  const r = captureReads(turn(...files.map((p) => use('Read', { file_path: p }))), { max: 20 });
  assert.deepEqual(r.map((x) => path.basename(x.path)), ['code.ts', 'ok.md']);
});

test('Codex r60: the content check sees only the replayed text, in bounded time', () => {
  const d = tmp();
  const p = path.join(d, 'data.js');
  fs.writeFileSync(p, `const data = "${'token:'.repeat(500000)}";\n`);
  const t0 = Date.now();
  assert.deepEqual(captureReads(turn(use('Read', { file_path: p }))), []);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test('Codex r61: a value on the next line, and a key block whose marker a range cuts off, are caught', () => {
  const d = tmp();
  const yml = path.join(d, 'app.yml'), pem = path.join(d, 'deploy.md');
  fs.writeFileSync(yml, 'region: west\napi_key:\n  abcd1234efgh5678\n');
  fs.writeFileSync(pem, 'intro\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n');
  const span = turn(use('Read', { file_path: yml, limit: 1 }), use('Read', { file_path: pem, limit: 1 }));
  assert.deepEqual(captureReads(span), []);
  assert.deepEqual(captureReads(span, { picks: [{ path: pem, from: 3, to: 3 }] }), []);
});
