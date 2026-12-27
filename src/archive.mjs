// The archive of a compacted part (layout 3, design decision): every message of the part
// written out in full as Markdown, so the agent can read back what the summary condensed. Not JSON: an agent reads
// Markdown with its ordinary read and search tools, and the index at the top gives the line each turn starts on.
//
// Deterministic: the same messages always render to the same bytes. Thinking is left out (opaque, and its
// signatures mean nothing outside the request); images and documents are named, not embedded.
import path from 'node:path';

const fenceFor = (text) => {
  let longest = 0;
  for (const m of String(text).matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
};
const fenced = (text, lang = '') => { const f = fenceFor(text); return `${f}${lang}\n${text}\n${f}`; };

const resultText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map((x) => (x?.type === 'text' ? x.text : x?.type === 'tool_reference' ? `[tool reference: ${x.tool_name}]` : `[${x?.type || 'block'} omitted]`)).join('\n');
};

function renderBlock(b) {
  if (!b || typeof b !== 'object') return '';
  switch (b.type) {
    case 'text': return String(b.text ?? '');
    case 'thinking': case 'redacted_thinking': return '';
    case 'tool_use': return `**tool call** \`${b.name}\` id=\`${b.id}\`\n${fenced(JSON.stringify(b.input ?? {}, null, 1), 'json')}`;
    case 'tool_result': return `**tool result** for id=\`${b.tool_use_id}\`${b.is_error ? ' (error)' : ''}\n${fenced(resultText(b.content))}`;
    case 'image': case 'document': return `[${b.type} omitted: it is in the original request]`;
    default: return `[${b.type} block omitted]`;
  }
}

const firstLine = (s) => String(s).split('\n').map((l) => l.trim()).find((l) => l && !/^`{3,}/.test(l)) || '';
const cell = (s, max) => { const t = s.replace(/\|/g, '\\|').replace(/\s+/g, ' '); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

// messages[from..to) as one Markdown document. Turn numbers are the message positions in the conversation, so a
// summary can cite "T412" and the index says where T412 starts.
export function renderArchive(messages, from, to, { title = 'Compacted part of the conversation' } = {}) {
  const turns = [];
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (!m) continue;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m.content) ? m.content : []);
    const body = blocks.map(renderBlock).filter((x) => x !== '').join('\n\n');
    if (!body) continue;
    turns.push({ n: i, role: m.role, body, first: firstLine(body) });
  }
  const head = [
    `# ${title}`,
    '',
    `Messages ${from} to ${to - 1} of the conversation, word for word: what the user and channels sent, what the agent wrote, every tool call and its full result. Reasoning is left out. Turn T<n> is message n.`,
    '',
    'Read only what you need: the index gives the line each turn starts on (use it as the offset when reading this file), or search for a name.',
    '',
    '| turn | from | starts | line |',
    '|---|---|---|---|',
  ];
  const sections = turns.map((t) => [`## T${t.n} · ${t.role}`, '', t.body, ''].join('\n'));
  const indexLines = turns.length;
  let line = head.length + indexLines + 2;   // the index rows, then a blank line, then the first section (1-based)
  const rows = [];
  for (let k = 0; k < turns.length; k++) {
    rows.push(`| T${turns[k].n} | ${turns[k].role} | ${cell(turns[k].first, 100)} | ${line} |`);
    line += sections[k].split('\n').length;
  }
  return { text: `${[...head, ...rows, ''].join('\n')}\n${sections.join('\n')}`, turns: turns.length };
}

// Open items that aged out (design decision): an item nobody updated for N compactions
// leaves the carried list and is written, as it was stored, to the archive of the compaction that removed it, in a final
// section after the turns (so the index line numbers above stay right). The open-items list then carries a pointer note
// naming those archive files, so the agent knows where to look and what for. Shared by the compactor (which builds the
// list) and the proxy (which reads it back and writes the archive), so both render the same bytes.
export const AGED_HEADING = '## Aged-out open items';
// the newest archive files the note names; older ones are found by one grep
export const AGED_PATHS_SHOWN = 5;
export function renderAgedSection(items, after) {
  return `\n${AGED_HEADING}\n\nThese open items had no update for ${after} compactions, so they were taken off the carried list at this compaction; each is written as it was last stored.\n\n${items.map((t) => `- ${t}`).join('\n')}\n`;
}
// The stored record of where aged-out items went: [{ path, count, after }], oldest first. undefined (a list written
// before this feature, or one with nothing aged out) is []; anything malformed is null (the item is then no list).
export function agedOutOf(it) {
  const a = it?.agedOut;
  if (a === undefined) return [];
  return Array.isArray(a) && a.every((e) => e && typeof e.path === 'string' && (path.posix.isAbsolute(e.path) || path.win32.isAbsolute(e.path))
    && !/["<>\p{C}]/u.test(e.path) && Number.isInteger(e.count) && e.count > 0 && Number.isInteger(e.after) && e.after > 0) ? a : null;
}
// a directory for the grep line, single-quoted for a POSIX shell (nothing in it expands; Codex r2 #6)
const shq = (d) => `'${d.replace(/'/g, "'\\''")}'`;
// the directory of an archive path, POSIX or Windows (an archive path is absolute; see agedOutOf)
const dirOf = (p) => (path.posix.isAbsolute(p) ? path.posix : path.win32).dirname(p);
export function agedOutNote(entries) {
  const n = entries.reduce((s, e) => s + e.count, 0);
  const afters = entries.map((e) => e.after), min = Math.min(...afters);
  const lead = `${n} older open item(s) with no update for ${afters.every((x) => x === min) ? min : `${min} or more`} compactions were moved`;
  const ask = 'If a person, ticket, PR or promise comes up that is not in this list, Grep';
  if (entries.length === 1) return `${lead} to ${entries[0].path} under "${AGED_HEADING}". ${ask} that file for the name.`;
  const shown = entries.slice(-AGED_PATHS_SHOWN), older = entries.length - shown.length;
  // the directories of the files not named, each quoted (a path may hold spaces or `$`)
  const dirs = [...new Set(entries.slice(0, older).map((e) => dirOf(e.path)))];
  return [`${lead} under "${AGED_HEADING}" in these archive files, newest last:`, ...shown.map((e) => e.path),
    ...(older ? [`Older ones are in ${older} more archive file(s) of this conversation: grep -l "${AGED_HEADING}" ${dirs.map((d) => `${shq(d)}/*.md`).join(' ')} lists them.`] : []),
    `${ask} those files for the name.`].join('\n');
}

// --- the open-items list as text (compactor.mjs writes it, trigger.mjs reads it back) ------------------------------
export const OPEN_HEADING = '## Open items';
// How many open items the agent sees: the newest ones; the older ones stay in the stored list, are shown to the summariser
// and carried, and one line counts them. COMPACT_OPEN_SHOWN: a whole number from 1 to 1000; unset or anything else is 40.
// A higher COMPACT_OPEN_MAX_AGE needs a higher number here too: the items it keeps are the oldest, so on a list already
// past the limit they would be kept out of the agent's sight (measured on 176 live compactions: 95 % of them).
export const OPEN_SHOWN_DEFAULT = 40;
export function openShownFromEnv(v = process.env.COMPACT_OPEN_SHOWN) {
  const t = String(v ?? '').trim();
  return /^\d{1,4}$/.test(t) && Number(t) >= 1 && Number(t) <= 1000 ? Number(t) : OPEN_SHOWN_DEFAULT;
}
export const openOverflowLine = (k) => `- (+${k} more open item(s), older, not shown here: kept in this compaction's stored list and carried into the next compaction)`;
export const renderOpenItems = (list, agedOut = [], shown = openShownFromEnv()) => `${OPEN_HEADING}\n${list.length
  ? [...(list.length > shown ? [openOverflowLine(list.length - shown)] : []), ...list.slice(-shown).map((t) => `- ${t}`)].join('\n')
  : '- none'}${agedOut.length ? `\n${agedOutNote(agedOut)}` : ''}`;
// Whether `text` is what this list renders to, with any number shown: the setting may have changed since it was stored.
export function rendersOpenItems(text, list, agedOut = []) {
  if (typeof text !== 'string') return false;
  if (text === renderOpenItems(list, agedOut, Infinity)) return true;
  const k = Number(/^## Open items\n- \(\+(\d+) more open item\(s\), older, not shown here/.exec(text)?.[1] ?? 0);
  return k >= 1 && k < list.length && text === renderOpenItems(list, agedOut, list.length - k);
}
