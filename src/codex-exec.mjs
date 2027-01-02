// What a Codex `exec` call did to files, as far as its JavaScript says so in plain literals: `tools.exec_command({cmd})`
// and `tools.apply_patch(…)` as the standard tool calls the trigger looks for (changed files, skills read from disk).
// Best effort: a command or directory that is computed gives nothing.
import path from 'node:path';

// (one that is never closed runs to the end: tried again from every quote inside it, it would cost its length squared)
const STRING = String.raw`"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\[^][^'\\]*)*(?:'|\\?$)|(?:String\.raw)?` + '`' + String.raw`[^` + '`' + String.raw`\\]*(?:\\[^][^` + '`' + String.raw`\\]*)*(?:` + '`' + String.raw`|\\?$)`;
// strings and comments are skipped whole, so code quoted in one is not taken for a call
const CODE = new RegExp(String.raw`${STRING}|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|\b(?:tools\.(exec_command|apply_patch)|(eval)\(load\((?:'\w+'|\"\w+\")\)\))\(\s*`, 'g');
const LITERAL = new RegExp(String.raw`(${STRING})\s*(?=[,})])`, 'y');
const KEY = /\s*(?:"(\w+)"|'(\w+)'|(\w+))\s*(:\s*|(?=[,}]))/y, OTHER = /[^,{}()"'`]*/y, NEXT = /\s*,/y;
const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' };

function valueOf(literal) {
  if (literal.startsWith('String.raw')) return literal.includes('${') ? null : literal.slice(11, -1);
  if (literal[0] === '`' && /(?<!\\)\$\{/.test(literal)) return null;
  return literal.slice(1, -1).replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi, (_, a, b, c, d) => (d !== undefined ? ESCAPES[d] ?? d : String.fromCodePoint(parseInt(a ?? b ?? c, 16))));
}
const at = (rx, s, i) => { rx.lastIndex = i; return rx.exec(s); };
// The properties of the object literal at `i`: a string, or null for a value that is no plain one.
function propertiesAt(js, i) {
  const out = {};
  if (js[i] !== '{') return out;
  for (let k, j = i + 1; (k = at(KEY, js, j));) {
    j = KEY.lastIndex;
    const v = k[4] ? at(LITERAL, js, j) : null;
    out[k[1] ?? k[2] ?? k[3]] = v ? valueOf(v[1]) : null;
    if (v) j = LITERAL.lastIndex; else { at(OTHER, js, j); j = OTHER.lastIndex; }
    if (!at(NEXT, js, j)) break;
    j = NEXT.lastIndex;
  }
  return out;
}

const blank = (s) => ' '.repeat(s.length);
// Files a command writes by a relative path. Quoted text and here-documents are left out: a `>` there is no redirection.
function relativeWrites(command) {
  const plain = command.replace(/<<-?\s*(['"]?)(\w+)\1[^]*?(?:\n[ \t]*\2(?=\n|$)|$)/g, (s) => { const n = s.indexOf('\n'); return n < 0 ? s : s.slice(0, n) + blank(s.slice(n)); })
    .replace(/'[^']*(?:'|$)|"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)/g, blank);
  const file = String.raw`(?![\/~-])((?=[\w./@+-]*[A-Za-z_])[\w.@+-][\w./@+-]*)(?=$|[\s;&|)])`;
  const out = [...plain.matchAll(new RegExp(String.raw`(?:(?:^|[\s)A-Za-z_])>>?\s*|\btee\s+(?:-a\s+)?)${file}`, 'g'))].map((m) => m[1]);
  for (const [part] of plain.matchAll(/(?<=^|[;&|\n])[ \t]*sed\s[^;&|\n]*/g)) {
    if (/\s-i/.test(part)) for (const [w] of part.matchAll(/(?<=\s)[\w.][\w./@+-]*(?=\s|$)/g)) if (/[./]/.test(w) && !/^s([\/@+]).*\1/.test(w)) out.push(w);   // no script such as s/a/b/
  }
  return out;
}

function commandCalls(command, dir) {
  const cd = /^\s*cd\s+(['"]?)([\w./@+-]+)\1\s*(?:&&|;|\n)/.exec(command);
  let cwd = cd ? (dir || path.posix.isAbsolute(cd[2]) ? path.posix.resolve(dir ?? '/', cd[2]) : null) : dir;
  if (/(?:^|[\s;&|(])(?:cd|pushd|popd)\s/.test(cd ? command.slice(cd[0].length) : command)) cwd = null;   // moves about: unknown
  // (where a relative `.md` path starts, for the files a skill refers to; the scanner there follows each `cd` itself)
  const start = dir && /(?<!\/SKILL)\.md\b/i.test(command) ? { cwd: dir } : {};
  if (!cwd) return [{ name: 'Bash', input: { command, ...start } }];
  return [
    { name: 'Bash', input: { command: command.replace(/(?<=\s['"]?)(?![\/~])[\w.][\w./@+-]*\/SKILL\.md(?=['"]?(?:[\s;&|)]|$))/g, (p) => path.posix.resolve(cwd, p)), ...start } },
    ...relativeWrites(command).map((p) => ({ name: 'Write', input: { file_path: path.posix.resolve(cwd, p) } })),
  ];
}

// `cwd`: the conversation's working directory, or null.
export function execCalls(js, cwd = null) {
  // (a regular expression gives up on a very long literal: that is a command not read, not a failed request)
  try { return callsIn(js, cwd); } catch { return []; }
}
function callsIn(js, cwd) {
  const out = [];
  CODE.lastIndex = 0;
  for (let m; (m = CODE.exec(js));) {
    if (!m[1] && !m[2]) continue;
    const i = CODE.lastIndex;
    if (m[2]) {
      // a helper stored earlier, called with the command; the directory it runs in is not said here
      const cmd = at(LITERAL, js, i), command = cmd && valueOf(cmd[1]);
      if (command) out.push(...commandCalls(command, null));
    } else if (m[1] === 'exec_command') {
      const { cmd, workdir } = propertiesAt(js, i);
      const dir = workdir === undefined ? cwd : workdir && (cwd || path.posix.isAbsolute(workdir)) ? path.posix.resolve(cwd ?? '/', workdir) : null;
      if (cmd) out.push(...commandCalls(cmd, dir));
    } else {
      const patch = at(LITERAL, js, i), body = patch ? valueOf(patch[1]) ?? '' : '';
      for (const [, p] of body.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm))
        if (cwd || path.posix.isAbsolute(p)) out.push({ name: 'Edit', input: { file_path: path.posix.resolve(cwd ?? '/', p.trimEnd()) } });
    }
    CODE.lastIndex = i;
  }
  return out;
}
