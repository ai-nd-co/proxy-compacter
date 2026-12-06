// Offline stand-in for src/compactor.mjs: deterministic, no network. Keeps genuine user text verbatim and
// replaces everything else with a count. For pipeline tests only.
export async function compactWithEnv({ messages, keepHead }) {
  const items = [];
  let other = 0;
  for (const m of messages.slice(keepHead)) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    for (const b of blocks) {
      if (m.role === 'user' && b.type === 'text' && !b.text.startsWith('<system-reminder>')) items.push(`<user-message>${b.text}</user-message>`);
      else other++;
    }
  }
  return { summary: `<compacted-history stub="true">\n${items.join('\n')}\n<work-summary>${other} other blocks omitted by the stub compactor.</work-summary>\n</compacted-history>`, stats: { other } };
}
