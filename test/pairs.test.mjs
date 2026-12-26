// COMPACT_PAIRS_DIR: each part's exact request and raw answers, saved as a file. All text is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { compact, glmFromEnv, summarizerFromEnv } from '../src/compactor.mjs';
import { recordPair } from '../src/pairs.mjs';

const msg = (role, content) => ({ role, content });
const ARCH = { path: '/x/000002-000005.md', turns: 'T2-T4' };
const span = () => [msg('user', 'opening: you run the support track'), msg('assistant', [{ type: 'text', text: 'ok' }]),
  msg('user', [{ type: 'text', text: 'look at the login refusals' }]),
  msg('assistant', [{ type: 'text', text: 'I will tell Support when they stop.' }, { type: 'tool_use', id: 'toolu_a', name: 'Bash', input: { command: 'gh pr view 41' } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `state OPEN ${'log line '.repeat(300)}` }])];
const NOTES = `Task: watch the login refusals.\n- checked PR #41; state OPEN ${'and the log said so '.repeat(30)}`;
const GOOD = `${NOTES}\n\n## Open items\n- this agent owes Support a line when the refusals stop\nClosed: none`;
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pairs-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
function stub(answers, extra = {}) {
  const sent = [];
  return { sent, glm: { baseUrl: 'https://stub.invalid', apiKey: 'k-invented', model: 'm', attempts: 3, retryBaseMs: 1, ...extra, async fetch(url, init) {
    sent.push(JSON.parse(init.body)); const a = answers[Math.min(sent.length - 1, answers.length - 1)];
    if (typeof a === 'number') return { ok: false, status: a, headers: { get: () => null }, async text() { return 'busy'; }, async json() { return {}; } };
    return { ok: true, status: 200, async json() { return { content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: a }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 5 } }; } };
  } } };
}
const run = (glm, logs = []) => { const ms = span(); return compact({ messages: ms, keepHead: 2, cut: ms.length, glm, layout: 3, archive: ARCH, openItems: [], log: (m) => logs.push(m) }); };
const files = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.json.gz')).map((f) => path.join(dir, f));
async function saved(dir) { // the write is not waited for by the compaction
  for (let i = 0; i < 200 && !files(dir).length; i++) await new Promise((r) => setTimeout(r, 10));
  return files(dir).map((f) => JSON.parse(zlib.gunzipSync(fs.readFileSync(f))));
}

test('pairs: the file holds the request as it was sent and the answer as it came', async (t) => {
  const dir = tmp(t); const { glm, sent } = stub([GOOD], { pairsDir: path.join(dir, 'pairs') });
  const r = await run(glm); const [p, ...more] = await saved(dir);
  assert.equal(more.length, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual({ system: p.system, messages: p.messages, tools: p.tools }, { system: sent[0].system, messages: sent[0].messages, tools: sent[0].tools });
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].answer, GOOD);
  assert.deepEqual([p.calls[0].used, p.calls[0].model, p.calls[0].correction, p.calls[0].usage.input_tokens], [true, 'm', '', 9]);
  assert.deepEqual([p.v, p.archive, p.turns, p.part, p.parts], [1, ARCH.path, ARCH.turns, 1, 1]);
  assert.ok(r.blocks[0].items.some((i) => i.kind === 'work-summary' && p.notes[0].includes(i.text.slice(0, 60))));
  assert.ok(!JSON.stringify(p).includes('k-invented'), 'the key is not part of a pair');
  if (process.platform !== 'win32') {
    const [f] = files(dir);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  }
});

test('pairs: a correction round keeps both answers, the correction, and which answer was used', async (t) => {
  const dir = tmp(t); const { glm, sent } = stub([503, NOTES, GOOD], { pairsDir: dir });
  await run(glm); const [p] = await saved(dir);
  assert.equal(sent.length, 3);
  assert.deepEqual(p.calls.map((c) => c.status), [503, 200, 200]);
  assert.deepEqual(p.calls.map((c) => c.answer), ['', NOTES, GOOD]);
  assert.equal(p.calls[2].used, true);
  assert.equal(p.calls[0].used, false);
  assert.ok(p.calls[2].correction.includes('CORRECTION') && !p.calls[1].correction);
  assert.deepEqual(p.messages, sent[0].messages, 'the messages are the uncorrected request');
  assert.equal(sent[2].messages.at(-1).content.at(-1).text, p.calls[2].correction, 'the block as it was sent');
});

test('pairs: off by default, and on it changes neither the requests nor the result', async (t) => {
  const dir = tmp(t); const off = stub([GOOD]), on = stub([GOOD], { pairsDir: dir });
  const a = await run(off.glm), b = await run(on.glm); await saved(dir);
  assert.deepEqual(on.sent, off.sent);
  assert.equal(a.summary, b.summary);
  assert.equal(files(dir).length, 1);
});

test('pairs: a directory that cannot be written costs one log line and nothing else', async (t) => {
  const dir = tmp(t); const file = path.join(dir, 'a-file'); fs.writeFileSync(file, 'x'); const logs = [];
  const { glm } = stub([GOOD], { pairsDir: path.join(file, 'below') });
  assert.ok((await run(glm, logs)).summary.includes('login refusals'));
  for (let i = 0; i < 200 && !logs.some((l) => l.includes('pair not saved')); i++) await new Promise((r) => setTimeout(r, 10));
  const lines = logs.filter((l) => l.includes('pair not saved'));
  assert.equal(lines.length, 1); assert.match(lines[0], /pair not saved \([A-Z]+\)$/);
  const loop = {}; loop.self = loop; const own = [];
  assert.equal(await recordPair(dir, loop, (l) => own.push(l)), null);
  assert.deepEqual(own, ['pair not saved (TypeError)']);
  assert.equal(await recordPair(dir, loop, () => { throw new Error('log'); }), null, 'a log that throws is contained');
});

test('pairs: an open directory is narrowed, a linked one refused, and a failed write leaves nothing behind', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tmp(t); const open = path.join(dir, 'open'); fs.mkdirSync(open); fs.chmodSync(open, 0o755);
  assert.ok(await recordPair(open, { a: 1 }));
  assert.equal(fs.statSync(open).mode & 0o777, 0o700);
  const link = path.join(dir, 'link'), real = path.join(dir, 'real'), logs = []; fs.mkdirSync(real); fs.chmodSync(real, 0o755); fs.symlinkSync(real, link);
  const linkedDay = path.join(dir, 'days'); fs.mkdirSync(linkedDay);
  for (const ms of [0, 864e5]) fs.symlinkSync(real, path.join(linkedDay, new Date(Date.now() + ms).toISOString().slice(0, 10)));
  for (const d of [link, `${link}/`, linkedDay]) assert.equal(await recordPair(d, { a: 1 }, (l) => logs.push(l)), null);
  assert.deepEqual(logs.splice(0), Array(3).fill('pair not saved (Error)'));
  assert.deepEqual([fs.readdirSync(real), fs.statSync(real).mode & 0o777], [[], 0o755], 'the linked directory is untouched');
  const rename = fs.promises.rename; const full = path.join(dir, 'full');
  fs.promises.rename = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  try { assert.equal(await recordPair(full, { a: 1 }, (l) => logs.push(l)), null); } finally { fs.promises.rename = rename; }
  assert.deepEqual(logs, ['pair not saved (ENOSPC)']);
  assert.deepEqual(fs.readdirSync(full, { recursive: true }).filter((f) => /json|tmp/.test(f)), []);
});

test('pairs: COMPACT_PAIRS_DIR counts only as an absolute path, for every backend', (t) => {
  const keep = { ...process.env }; t.after(() => { for (const k of ['COMPACT_PAIRS_DIR', 'COMPACT_BACKEND', 'COMPACT_BACKEND_FALLBACK']) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; } });
  delete process.env.COMPACT_PAIRS_DIR; assert.equal('pairsDir' in glmFromEnv(), false);
  process.env.COMPACT_PAIRS_DIR = 'pairs'; assert.equal('pairsDir' in glmFromEnv(), false);
  const abs = path.resolve(os.tmpdir(), 'pairs'); process.env.COMPACT_PAIRS_DIR = ` ${abs} `;
  assert.equal(glmFromEnv().pairsDir, abs);
  process.env.COMPACT_BACKEND_FALLBACK = 'claude-cli:sonnet'; assert.equal(summarizerFromEnv().pairsDir, abs);
});
