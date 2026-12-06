#!/usr/bin/env node
// Compact a captured Anthropic Messages API request body (see proxy CAPTURE_DIR).
//
//   GLM_API_KEY=... node tools/compact-capture.mjs cap/0015.json --keep-head 2 --cut 40 --out summary.txt
//
// --cut defaults to messages.length. --dry classifies and plans without calling GLM.
// Captures and summaries contain private conversation content: keep them out of git.
import fs from 'node:fs';
import { compact, classify, plan, estTokensFromChars, glmMaxTokensCap, glmOutputWarnTokens } from '../src/compactor.mjs';

const argv = process.argv.slice(2);
const VALUE_FLAGS = new Set(['keep-head', 'cut', 'out']);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? dflt : argv[i + 1];
};
const positional = argv.filter((a, i) => !a.startsWith('--')
  && !(i > 0 && argv[i - 1].startsWith('--') && VALUE_FLAGS.has(argv[i - 1].slice(2))));
const file = positional[0];
if (!file) {
  console.error('usage: compact-capture.mjs <captured-request.json> [--keep-head N] [--cut K] [--out summary.txt] [--dry]');
  process.exit(2);
}
const body = JSON.parse(fs.readFileSync(file, 'utf8'));
const messages = body.messages || body; // accept a bare messages array too
if (!Array.isArray(messages)) throw new Error(`${file}: no messages array`);
const keepHead = Number(flag('keep-head', 1));
const cut = Number(flag('cut', messages.length));
const out = flag('out', null);
const dry = argv.includes('--dry');

const items = classify(messages, keepHead, cut);
const { parts, packs } = plan(items, { chunkTokens: Number(process.env.COMPACT_CHUNK_TOKENS || 60000) });
const chars = (k) => items.filter((i) => i.kind === k).reduce((a, i) => a + i.text.length, 0);
console.error(`${file}: ${messages.length} messages, span ${keepHead}..${cut}`);
console.error(`items: ${items.filter((i) => i.kind === 'user').length} user, ${
  items.filter((i) => i.kind === 'notification').length} notification, ${
  items.filter((i) => i.kind === 'other').length} material`);
console.error(`verbatim ${chars('user') + chars('notification')} chars, material ${chars('other')} chars (~${
  estTokensFromChars(chars('other'))} tok), ${parts.filter((p) => p.kind === 'chunk').length} segments in ${
  packs.length} GLM calls, ${parts.filter((p) => p.kind === 'detail').length} small runs kept verbatim`);

if (dry) {
  for (const p of parts) {
    const label = p.kind === 'chunk'
      ? `segment ${p.seg} of call ${p.pack + 1} (${p.items.length} items, ${p.items.reduce((a, i) => a + i.text.length, 0)} chars)`
      : p.kind;
    console.error(`  ${label}: ${(p.text || p.items.map((i) => i.text).join(' ')).replace(/\s+/g, ' ').slice(0, 110)}`);
  }
  process.exit(0);
}

const apiKey = process.env.GLM_API_KEY;
if (!apiKey) { console.error('GLM_API_KEY not set'); process.exit(2); }
const t0 = Date.now();
const { summary, stats } = await compact({
  messages, keepHead, cut,
  fraction: (cut - keepHead) / messages.length,
  chunkTokens: Number(process.env.COMPACT_CHUNK_TOKENS || 60000),
  glm: {
    baseUrl: process.env.GLM_BASE_URL || 'https://api.z.ai/api/anthropic',
    apiKey,
    model: process.env.GLM_MODEL || 'glm-5.3',
    maxTokensCap: glmMaxTokensCap(process.env.COMPACT_GLM_MAX_TOKENS),
    outputWarnTokens: glmOutputWarnTokens(process.env.COMPACT_GLM_OUTPUT_WARN_TOKENS),
  },
  log: (m) => console.error(`[compact] ${m}`),
});
console.error(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.error(JSON.stringify(stats, null, 1));
if (out) { fs.writeFileSync(out, summary, { mode: 0o600 }); console.error(`summary -> ${out} (${summary.length} chars)`); }
else process.stdout.write(summary);
