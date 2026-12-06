// node mkrule.mjs <captured-body.json> <summary-text-file> <out-rule.json>
// Replaces messages[0:k) with one summary user message; k = first assistant index at/after the midpoint.
import fs from 'node:fs';
import crypto from 'node:crypto';
const [cap, summaryFile, out] = process.argv.slice(2);
const M = JSON.parse(fs.readFileSync(cap, 'utf8')).messages;
const canon = (m) => JSON.stringify(m, (k, v) => (k === 'cache_control' ? undefined : v));
let k = Math.floor(M.length / 2);
while (k < M.length && M[k].role !== 'assistant') k++;
// leading context (Claude Code's injected user context + mid-conversation system message) stays verbatim
const keepHead = M.findIndex((m) => m.role === 'assistant');
const rule = {
  keepHead,
  prefixLen: k,
  prefixHash: crypto.createHash('sha256').update(M.slice(0, k).map(canon).join('\n')).digest('hex'),
  stripThinkingUntil: null, // pinned by the proxy on first application
  summary: fs.readFileSync(summaryFile, 'utf8'),
};
fs.writeFileSync(out, JSON.stringify(rule));
console.log(`messages=${M.length} keepHead=${keepHead} cut=${k} roles: ${M.map((m) => m.role[0]).join('')}`);
