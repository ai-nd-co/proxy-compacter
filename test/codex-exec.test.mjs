// Codex's `exec` calls as standard tool calls: changed files and skills read are found where the script says them plainly.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeAtEnd } from './fixtures/clean-up.mjs';
import { execCalls } from '../src/codex-exec.mjs';
import { applyResponsesRule, responsesToCanonical } from '../src/responses.mjs';
import { canon } from '../src/substitute.mjs';
import { changedPaths, skillFilesRead } from '../src/trigger.mjs';
import { assistant, exec, execOut, head, request, user } from './fixtures/codex-items.mjs';

const commands = (js, cwd = '/srv/ferns') => execCalls(js, cwd).filter((c) => c.name === 'Bash').map((c) => c.input.command);
// (the made-up head names /srv/ferns as the working directory)
const changed = (...scripts) => changedPaths(responsesToCanonical(request([...head(), ...scripts.map((s, i) => exec(`c${i}`, s))])).messages);

test('a literal command is found in every spelling, several in one script', () => {
  assert.deepEqual(commands('const r = await tools.exec_command({cmd:"ls -l \\"a b\\"\\u0021", "yield_time_ms":100}); text(r.output)'), ['ls -l "a b"!']);
  assert.deepEqual(commands("tools.exec_command({workdir:'/x', 'cmd' : 'echo it\\'s',})"), ["echo it's"]);
  assert.deepEqual(commands('tools.exec_command({cmd:`one\ntwo \\${x}`})'), ['one\ntwo ${x}']);
  assert.deepEqual(commands('tools.exec_command({cmd:String.raw`grep "\\d"`, max_output_tokens: 9})'), ['grep "\\d"']);
  assert.deepEqual(commands('await Promise.all([tools.exec_command({cmd:"a"}), tools.exec_command({limit: f(1), cmd:"lost"}), tools.exec_command({cmd:"b"})])'), ['a', 'b']);
  assert.deepEqual(commands('await eval(load("run"))(`cat /a/b`, 9000)'), ['cat /a/b']);
});

test('what is computed, quoted, commented out or cut off gives nothing and no error', () => {
  for (const js of ['tools.exec_command({cmd})', 'tools.exec_command({cmd: "ls " + dir})', 'tools.exec_command({cmd:`ls ${dir}`})', 'tools.exec_command(args)', '"tools.exec_command({cmd:\\"ls\\"})"',
    '// tools.exec_command({cmd:"ls"})', '/* tools.exec_command({cmd:"ls"}) */', 'tools.exec_command({cmd:"ls', 'tools.apply_patch(patch)', 'await eval(load("run"))(load("cd")+`ls`)', 'eval(load("run"))(7)', '', '"'.repeat(9), '{'.repeat(9)])
    assert.deepEqual(execCalls(js, '/srv'), [], js);
});

test('a patch lists its files, against the working directory of the conversation', () => {
  const patch = '*** Begin Patch\\n*** Update File: src/a.js\\n@@\\n-x\\n+*** y\\n*** Add File: /srv/other/b.md\\n+z\\n*** Update File: old.js\\n*** Move to: new/name here.js\\n*** Delete File: gone.js\\n*** End Patch';
  assert.deepEqual(changed(`text(await tools.apply_patch("${patch}"))`), ['/srv/ferns/src/a.js', '/srv/other/b.md', '/srv/ferns/old.js', '/srv/ferns/new/name here.js']);
  assert.deepEqual(execCalls(`tools.apply_patch("${patch}")`, null).map((c) => c.input.file_path), ['/srv/other/b.md']);
});

test('shell writes: absolute ones as before, relative ones against the directory the command runs in', () => {
  const run = (cmd, more = '') => changed(`tools.exec_command({cmd:${JSON.stringify(cmd)}${more}})`);
  assert.deepEqual(run('echo x > /srv/a.txt'), ['/srv/a.txt']);
  assert.deepEqual(run('echo x >> notes/a.txt; make | tee -a out.txt'), ['/srv/ferns/notes/a.txt', '/srv/ferns/out.txt']);
  assert.deepEqual(run('echo x > a.txt', ', workdir:"/srv/moss"'), ['/srv/moss/a.txt']);
  assert.deepEqual(run('echo x > a.txt', ', workdir:"sub"'), ['/srv/ferns/sub/a.txt']);
  assert.deepEqual(run('echo x > a.txt', ', workdir: root'), []);
  assert.deepEqual(run('cd ../moss && sed -i s/a/b/ one.js two.js'), ['/srv/moss/one.js', '/srv/moss/two.js']);
  assert.deepEqual(run("sed -i -e 's/a.b/c/' one.js && echo ok"), ['/srv/ferns/one.js']);
  assert.deepEqual(run('make && cd x && echo > a.txt'), [], 'it moves about: unknown');
  assert.deepEqual(run('cat > a.py <<\'EOF\'\nif a > b.c: pass\nEOF\necho "x > c.txt" 2>err.txt 2>&1 >&2 | awk \'$1 > d.e\''), ['/srv/ferns/a.py']);
  assert.deepEqual(run('echo > ~/a.txt > $X/b.txt'), []);
});

test('a skill read through the shell comes back as its whole file: .codex, .claude and .agents folders, relative too', { skip: process.platform === 'win32' && 'POSIX paths' }, (t) => {
  const root = fs.realpathSync(removeAtEnd(t, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-exec-'))));
  for (const [kind, name] of [['.codex', 'prune'], ['.claude', 'water'], ['.agents', 'plant'], ['.codex', 'never-read']]) {
    fs.mkdirSync(path.join(root, kind, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(root, kind, 'skills', name, 'SKILL.md'), `---\nname: ${name}\n---\nHow to ${name}.\n`);
  }
  const items = head().map((x) => JSON.parse(JSON.stringify(x).replaceAll('/srv/ferns', root)));
  const calls = [`tools.exec_command({cmd:"cat ${root}/.codex/skills/prune/SKILL.md"})`, 'tools.exec_command({cmd:"sed -n 1,200p .claude/skills/water/SKILL.md"})',
    `await eval(load("run"))(\`cat ${root}/.agents/skills/plant/SKILL.md\`)`, 'tools.exec_command({cmd:"cat " + p + "/.codex/skills/never-read/SKILL.md"})'];
  const { messages } = responsesToCanonical(request([...items, ...calls.flatMap((c, i) => [exec(`c${i}`, c), execOut(`c${i}`, 'shown')])]));
  assert.deepEqual(skillFilesRead(messages, [root]).map((k) => k.name), ['prune', 'water', 'plant']);
  assert.deepEqual(skillFilesRead(messages, []), [], 'outside the read roots nothing is read');
});

test('the summariser and the hash see the call as it was', () => {
  const x = exec('c1', 'tools.exec_command({cmd:"ls"})'), at = (i) => responsesToCanonical(request([...head(), assistant('ok'), i, user('x')])).messages.find((m) => m.content[0]?.type === 'tool_use');
  assert.deepEqual(JSON.parse(JSON.stringify(at(x).content[0])), { type: 'tool_use', id: 'c1', name: 'exec', input: { input: x.input } });
  assert.match(canon(at(x)), /^[0-9a-f]{64}$/);
});

test('a megabyte of anything is read in time that grows with its length only', () => {
  const N = 1 << 20, fill = (x) => x.repeat(Math.ceil(N / x.length));
  const shell = ['\n', ' ', '\n ', '>', 'a>', 'a>1', ' > ', '"', "'", '\\"', '"\\"', '<<a\n', "<<'a", '<<a ', 'tee ', 'tee\n', 'sed ', '\nsed -i', 'sed -i a.b ', 'cd ', '/', 'a/', 'a.', './SKILL.md', ' x/SKILL.md', ';'];
  const code = [...shell, '/* ', '//', '`', '\\`', '`\\`', '${', '{a', '{a:', 'a,', 'tools.exec_command({', 'tools.exec_command({a:', 'tools.exec_command({cmd:"', 'tools.apply_patch("', 'eval(load("a"))(', 'String.raw`'];
  const patch = ['*** Add File: a ', ' ', '\n', '\n*** Add File: '].map((x) => `tools.apply_patch(${JSON.stringify(`*** Add File: a${fill(x)}b`)})`);
  const run = (name, f) => { const t0 = performance.now(); f(); const ms = performance.now() - t0; assert.ok(ms < 5000, `${name}: ${Math.round(ms)} ms`); };
  for (const x of shell) for (const lead of ['', 'tee', '<<E']) run(JSON.stringify([lead, x]), () => execCalls(`tools.exec_command({cmd:${JSON.stringify(`${lead}${fill(x)}!`)}})`, '/srv'));
  for (const x of code) for (const lead of ['', 'tools.exec_command({']) run(JSON.stringify([lead, x]), () => execCalls(lead + fill(x), '/srv'));
  for (const x of patch) run(x.slice(0, 60), () => execCalls(x, '/srv'));
  const lead = '# YOUR ROLE FILES HAVE CHANGED\n';
  for (const x of ['<environment_context>', '<cwd>', '<cwd>/', '\n', ' ', '=====', '\n===== ', '\n===== /a =====', '</role-files> ', '<role-files>', '< ', '<system-reminder>', '<name>']) for (const l of [lead, `${lead}===== /a =====\n`, '<environment_context>', '<skill>'])
    run(JSON.stringify([l.slice(0, 9), x]), () => { const b = responsesToCanonical(request([...head(), assistant('a'), user(l + fill(x)), assistant('b')])); applyResponsesRule(b, { keepHead: 2, prefixLen: 4, summary: 'S' }); });
});
