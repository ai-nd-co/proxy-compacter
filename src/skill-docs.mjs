// The Markdown files a skill refers to and the agent has read (COMPACT_SKILL_DOCS, design.md "Files a skill refers to"):
// which files a skill's text names, and which files a span showed the agent. Text in, paths out: nothing here opens a
// file. Both sides are whole paths and are compared whole: an equal file name or ending never counts.
import path from 'node:path';

// At most this many such files are replayed, and this many paths are remembered from rule to rule.
export const SKILL_DOCS_MAX = 10, SKILL_DOC_PATHS = 30;
const MAX_NAMES = 1000;
const MD = /^(.*?[^/]\.md)(?:$|[.:!?]+$|[#:].*$)/i;
// The `.md` paths written anywhere in `text` (link targets, backticks, commands, prose), as written, each with the
// three words before it (a workspace's name often stands there: "`shop` `docs/a.md`"). No web addresses.
export function docNames(text) {
  const out = [], seen = new Set();
  let before = [];
  for (const tok of String(text).split(/[\s`'"()<>[\]|,;*=]+/)) {
    if (!tok || tok.length > 1000) { if (tok) before = []; continue; }
    const m = !tok.includes('://') ? MD.exec(tok) : null;
    const key = m && `${before.join(' ')}\n${m[1]}`;
    if (m && !seen.has(key)) { seen.add(key); out.push({ raw: m[1], before }); if (out.length >= MAX_NAMES) break; }
    before = [...before, tok.toLowerCase().replace(/(?:'s)?[:.]*$/, '')].slice(-3);
  }
  return out;
}
const VARIABLE = /^\$(?:\{(\w+)[^}]*\}|(\w+))(?=\/|$)/;
// Every absolute path such a name can mean. `dir`: the skill's directory; `workspace`: the one that holds it (or null);
// `roots`: the named workspaces. A path behind a variable other than HOME may lie in any of them: what the variable
// holds is not known here, but a workspace's root is what skills put there.
export function docPaths({ raw, before = [] }, { dir, workspace = null, roots = {}, home = '/' }) {
  if (raw.startsWith('~/')) return [path.join(home, raw.slice(2))];
  if (path.isAbsolute(raw)) return [path.normalize(raw)];
  const v = VARIABLE.exec(raw);
  if (v) {
    const rest = raw.slice(v[0].length + 1);
    return ((v[1] ?? v[2]) === 'HOME' ? [home] : [workspace, ...Object.values(roots)]).filter(Boolean).map((d) => path.join(d, rest));
  }
  if (/^[$~]/.test(raw)) return [];
  const named = Object.keys(roots).filter((n) => before.includes(n)).map((n) => roots[n]);
  return [dir, workspace, ...named].filter(Boolean).map((d) => path.resolve(d, raw));
}

const READERS = new Set(['cat', 'sed', 'head', 'tail', 'less', 'more', 'bat', 'nl']);
const FILTERS = new Set([...READERS, 'grep', 'cut', 'fold', 'tr', 'sort', 'uniq', 'awk']);
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^]*?(?:\n[ \t]*\2(?=\n|$)|$)/g;
// A command line as pipelines: { stages: [[word, ...], ...], hidden } where `hidden` says that its output went to a file,
// into a substitution, or that it stands after `||`, and `depth` in how many `(…)` it is. One pass over the text.
function pipelines(command) {
  const s = command.replace(HEREDOC, ' ');
  const out = [];
  let word = null, skip = false, depth = 0, cur = { stages: [[]], hidden: false, depth };
  const endWord = () => { if (word !== null && !skip) cur.stages.at(-1).push(word); if (word !== null) skip = false; word = null; };
  const end = (hidden = false) => { endWord(); skip = false; out.push(cur); cur = { stages: [[]], hidden, depth }; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") { const j = s.indexOf("'", i + 1), to = j < 0 ? s.length : j; word = (word ?? '') + s.slice(i + 1, to); i = to; continue; }
    if (ch === '"') { word ??= ''; for (i++; i < s.length && s[i] !== '"'; i++) word += s[i] === '\\' && i + 1 < s.length ? s[++i] : s[i]; continue; }
    if (ch === '\\') { i++; if (i < s.length && s[i] !== '\n') word = (word ?? '') + s[i]; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { endWord(); continue; }
    if (ch === '#' && word === null) { const j = s.indexOf('\n', i); i = (j < 0 ? s.length : j) - 1; continue; }
    if (ch === '>') {
      // (`2>` and `2>&1` leave the output where it was)
      if (word === '2') word = null; else cur.hidden = true;
      endWord();
      while (s[i + 1] === '>' || s[i + 1] === '&' || s[i + 1] === ' ') i++;
      skip = true;
      continue;
    }
    if (ch === '|') { if (s[i + 1] === '|') { i++; end(true); } else { endWord(); cur.stages.push([]); } continue; }
    if (ch === '\n' || ch === ';' || ch === '&' || ch === ')') { if (ch === ')' && depth) depth--; end(); continue; }
    if (ch === '(' || ch === '`') { const sub = ch === '`' || word?.endsWith('$'); if (ch === '(') depth++; end(sub); continue; }
    if (ch === '<') { endWord(); continue; }
    word = (word ?? '') + ch;
  }
  end();
  return out;
}
// `docs/{a,b}.md` is two files (one list, no nesting)
const spelled = (w) => {
  const m = w.length <= 4096 && !w.includes('${') ? /^([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)$/.exec(w) : null;
  return m ? m[2].split(',').slice(0, 30).map((x) => m[1] + x + m[3]) : [w];
};
// Every `.md` file a shell command showed, each as the absolute paths it can be: one, or one per base when the
// directory is not known. Wider than what captureReads accepts as a read
// (`shellReads` refuses a whole line with a variable, a comment or a here-document in it): a file counts here only when
// a skill names it too, so a wrong guess costs its characters and nothing else. A search (grep, rg) shows lines, not
// the file, and does not count. `bases`: where a relative path may start when the command does not say.
export function docsShownBy(command, { cwd = null, home = '/', bases = [] } = {}) {
  if (!/\.md\b/i.test(command)) return [];
  const vars = new Map([['HOME', [home]]]);
  const out = [];
  // the directories the command may be in
  let at = cwd ? [cwd] : bases;
  // the values of a word: its leading variable, `~` and a relative start replaced
  const against = (p) => (path.isAbsolute(p) ? [path.normalize(p)] : at.map((d) => path.resolve(d, p)));
  const values = (w) => (w.length > 4096 ? [] : valuesOf(w).filter((d) => d.length <= 4096));
  const valuesOf = (w) => {
    if (w.startsWith('~/')) return [path.join(home, w.slice(2))];
    const v = VARIABLE.exec(w);
    if (v) return (vars.get(v[1] ?? v[2]) ?? bases).flatMap((d) => against(path.join(d, w.slice(v[0].length + 1))));
    return w.includes('$') ? [] : against(w);
  };
  const outer = [];   // the directories to come back to after each `(…)`
  for (const { stages, hidden, depth } of pipelines(command)) {
    while (outer.length < depth) outer.push(at);
    if (outer.length > depth) { at = outer[depth]; outer.length = depth; }
    const words = stages[0];
    while (words.length) {
      const a = /^(\w+)=([^]*)$/.exec(words[0]);
      if (a) vars.set(a[1], /^[~/$]/.test(a[2]) ? values(a[2]).slice(0, 8) : a[2] && a[2].length <= 4096 && !a[2].includes('$') ? [a[2]] : []);
      else if (!['do', 'then', 'else', 'time', '{'].includes(words[0])) break;
      words.shift();
    }
    const [cmd, ...rest] = words;
    if (cmd === 'cd' && rest.length === 1) { const to = values(rest[0]).slice(0, 8); at = to.length ? to : bases; continue; }
    if (hidden || !READERS.has(cmd) || !stages.slice(1).every((x) => FILTERS.has(x[0]))) continue;
    if (cmd === 'sed' && rest.some((w) => /^(?:-[a-zA-Z]*i|--in-place)/.test(w))) continue;
    // (a variable that stands alone may hold the file's whole path)
    for (const w of rest.flatMap(spelled)) if (!w.startsWith('-') && (/\.md$/i.test(w) || VARIABLE.exec(w)?.[0] === w)) { const any = values(w).filter((p) => /\.md$/i.test(p)); if (any.length) out.push(any); }
  }
  return out;
}
// The same for a whole span, newest first, each once: files opened with Read and shown by a shell command, where the
// call succeeded. `calls`: a message's tool calls in standard form. A call's own directory (`cwd`, `Cwd`) is used when
// it has one.
export function docsShown(span, { calls = (content) => content, home = '/', bases = [] } = {}) {
  const ok = new Set();
  for (const m of span) if (m?.role === 'user' && Array.isArray(m.content)) for (const b of m.content) if (b?.type === 'tool_result' && b.is_error !== true) ok.add(b.tool_use_id);
  const out = [];
  for (const m of span) {
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of calls(m.content)) {
      if (b?.type !== 'tool_use' || !ok.has(b.id)) continue;
      const p = b.input?.file_path, cwd = [b.input?.cwd, b.input?.Cwd].find((d) => typeof d === 'string' && path.isAbsolute(d)) ?? null;
      if (b.name === 'Read' && typeof p === 'string' && path.isAbsolute(p) && /\.md$/i.test(p)) out.push([path.normalize(p)]);
      if (b.name === 'Bash' && typeof b.input?.command === 'string') out.push(...docsShownBy(b.input.command, { cwd, home, bases }));
    }
  }
  return [...new Map(out.reverse().map((any) => [any.join('\0'), any])).values()];
}
