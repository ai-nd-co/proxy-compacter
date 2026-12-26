// COMPACT_SPARE_FILE (src/spare.mjs): a compaction's provider order by spare usage. Fake providers only, invented text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spareFloors, spareOrder, readSpare, spareOrderFromEnv } from '../src/spare.mjs';
import { chainOf, compactWithEnv, resetGlmFallback, summarizerForCompaction, summarizerFromEnv } from '../src/compactor.mjs';
import { resetHelpCache } from '../src/backends.mjs';

const NOW = 1_800_000_000, DAY = 86400, CHAIN = ['glm-x', 'claude-cli:s', 'codex-cli'];
const plan = (m) => (m.startsWith('glm') ? 'glm' : m.split(':')[0]);
const at = (left, days) => ({ left, reset: NOW + days * DAY });
const order = (figures, opts = {}) => spareOrder(CHAIN, plan, figures, { now: NOW, ...opts });
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-spare-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const write = (dir, plans, when = Date.now() / 1000) => { const f = path.join(dir, 'spare.json'); fs.writeFileSync(f, JSON.stringify({ at: when, plans })); return f; };

test('spare: the provider used slowest against its week goes first, not the one with most left', () => {
  // codex has more left (70 %), but its week has just begun; claude has 60 % left with a day to go
  const r = order({ glm: at(30, 4), 'claude-cli': at(60, 1), 'codex-cli': at(70, 6.5) });
  assert.deepEqual(r.order, ['claude-cli:s', 'codex-cli', 'glm-x']);
  assert.match(r.line, /^spare usage: claude-cli:s first; glm -27 \(30% left\), claude-cli \+46 \(60% left\), codex-cli -23 \(70% left\)$/);
});

test('spare: at its floor, or without a usable figure, a provider goes behind the others in the configured order', () => {
  assert.deepEqual(order({ glm: at(8, 0.1), 'claude-cli': at(40, 6), 'codex-cli': at(50, 6) }).order, ['codex-cli', 'claude-cli:s', 'glm-x']);
  assert.deepEqual(order({ glm: at(40, 6), 'claude-cli': at(90, 1), 'codex-cli': at(50, 6) }, { floors: spareFloors('10,claude-cli=95') }).order, ['codex-cli', 'glm-x', 'claude-cli:s']);
  // exactly at the floor is at the floor
  assert.deepEqual(order({ glm: at(10, 0.1), 'claude-cli': at(10.1, 0.1), 'codex-cli': at(20, 6) }).order, ['claude-cli:s', 'codex-cli', 'glm-x']);
  for (const bad of [undefined, null, {}, at(101, 1), at(-1, 1), at('90', 1), at(NaN, 1), at(90, -0.1), at(90, 9), { left: 90 }, { left: 90, reset: null }]) {
    assert.deepEqual(order({ glm: at(5, 5), 'claude-cli': bad, 'codex-cli': at(20, 6) }).order, ['codex-cli', 'glm-x', 'claude-cli:s'], JSON.stringify(bad));
  }
  for (const none of [null, {}, { other: at(90, 1) }]) assert.deepEqual(order(none).order, CHAIN);
  assert.deepEqual(spareOrder(['constructor', 'glm-x'], (m) => (m === 'glm-x' ? 'glm' : m), { glm: at(50, 3) }, { now: NOW }).order, ['glm-x', 'constructor']);
});

test('spare: models of one plan stay together in their order, and floors are read strictly', () => {
  const r = spareOrder(['codex-cli', 'glm-x', 'claude-cli:s', 'glm-y'], plan, { glm: at(80, 2), 'codex-cli': at(50, 5), 'claude-cli': at(50, 6) }, { now: NOW });
  assert.deepEqual(r.order, ['glm-x', 'glm-y', 'codex-cli', 'claude-cli:s']);
  assert.deepEqual(spareFloors('15, codex-cli=30, glm=200, nonsense, =5'), { '*': 15, 'codex-cli': 30 });
  assert.deepEqual(spareFloors(undefined), { '*': 10 });
});

test('spare: a missing, old, future, broken or oversized file keeps the configured order and says why without quoting it', (t) => {
  const dir = tmp(t), s = Date.now() / 1000, file = path.join(dir, 'spare.json'), plans = { 'codex-cli': { left: 90, reset: s + DAY } };
  const run = () => { const logs = []; return [spareOrderFromEnv(CHAIN, plan, (m) => logs.push(m), { COMPACT_SPARE_FILE: file }), logs]; };
  const kept = (why) => assert.deepEqual(run(), [CHAIN, [`spare usage: the file is ${why}; configured order kept`]]);
  kept('missing');
  write(dir, plans, s - 1900); kept('out of date');
  write(dir, plans, s + 900); kept('out of date');
  fs.writeFileSync(file, 'secret-looking {'); kept('not readable');
  for (const j of ['null', '[]', '{"plans":{}}', `{"at":${s}}`, `{"at":"${s}","plans":{}}`]) { fs.writeFileSync(file, j); kept('not in the expected form'); }
  fs.writeFileSync(file, ' '.repeat(70000)); kept('not a small regular file');
  assert.deepEqual(readSpare(dir).problem === 'not a small regular file' || readSpare(dir).problem === 'not readable', true);
  write(dir, plans); assert.deepEqual(run()[0], ['codex-cli', 'glm-x', 'claude-cli:s']);
  // off: unset or not absolute, or nothing to choose from
  for (const v of [undefined, '', 'spare.json']) assert.equal(spareOrderFromEnv(CHAIN, plan, assert.fail, { COMPACT_SPARE_FILE: v }), CHAIN);
  const one = ['glm-x']; assert.equal(spareOrderFromEnv(one, plan, assert.fail, { COMPACT_SPARE_FILE: file }), one);
});

function env(t, vars) {
  const before = {}; for (const k of Object.keys(vars)) { before[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test('spare: the summariser of a compaction is the same configuration with its chain re-sorted', (t) => {
  const s = Date.now() / 1000, dir = tmp(t);
  const file = write(dir, { glm: { left: 20, reset: s + 5 * DAY }, 'claude-cli': { left: 60, reset: s + DAY }, 'codex-cli': { left: 70, reset: s + 6 * DAY } });
  env(t, { GLM_MODEL: 'glm-x', COMPACT_BACKEND: undefined, COMPACT_BACKEND_FALLBACK: 'claude-cli:s,codex-cli', COMPACT_SPARE_FILE: undefined, COMPACT_SPARE_FLOOR: undefined });
  const base = summarizerFromEnv();
  assert.deepEqual(chainOf(summarizerForCompaction(assert.fail)), chainOf(base), 'off: the configured chain, no log line');
  process.env.COMPACT_SPARE_FILE = file;
  const logs = [], got = summarizerForCompaction((m) => logs.push(m));
  assert.deepEqual(chainOf(got), ['claude-cli:s', 'codex-cli:default', 'glm-x']);
  assert.deepEqual(new Set(chainOf(got)), new Set(chainOf(base)), 'no provider is lost');
  assert.deepEqual(Object.keys(got.backends), Object.keys(base.backends));
  const rest = ({ model, fallbackModel, fallbackModels, backends, ...x }) => x;
  assert.deepEqual(rest(got), rest(base), 'every other setting is the same');
  assert.equal(logs.length, 1);
  process.env.COMPACT_BACKEND_FALLBACK = 'claude-cli:s';
  assert.deepEqual(chainOf(summarizerForCompaction()), ['claude-cli:s', 'glm-x'], 'two providers: no leftover list');
});

test('spare: a compaction asks the chosen provider first and still falls back to the rest', { skip: process.platform === 'win32' }, async (t) => {
  const s = Date.now() / 1000, dir = tmp(t), here = path.dirname(fileURLToPath(import.meta.url)), bin = path.join(dir, 'fake-claude.mjs');
  fs.copyFileSync(path.join(here, 'fixtures', 'fake-claude.mjs'), bin); fs.chmodSync(bin, 0o755);
  const file = write(dir, { glm: { left: 20, reset: s + 5 * DAY }, 'claude-cli': { left: 60, reset: s + DAY } });
  // its own temporary directory: another test file lists the shared one
  env(t, { TMPDIR: dir, GLM_API_KEY: 'k-invented', GLM_MODEL: 'glm-x', COMPACT_LAYOUT: '1', COMPACT_BACKEND: undefined, COMPACT_BACKEND_FALLBACK: 'claude-cli:s', COMPACT_CLAUDE_BIN: bin,
    COMPACT_BACKEND_ENV: 'FAKE_*', FAKE_CLI_RECORD: fs.mkdtempSync(path.join(dir, 'rec-')), FAKE_CLAUDE_MODE: undefined, COMPACT_SPARE_FILE: file, COMPACT_SPARE_FLOOR: undefined });
  const real = globalThis.fetch; let glmCalls = 0; t.after(() => { globalThis.fetch = real; resetGlmFallback(); });
  globalThis.fetch = async () => { glmCalls++; return { ok: true, status: 200, headers: { get: () => 'application/json' }, async json() {
    return { content: [{ type: 'text', text: `Task: from glm.\n- ${'detail '.repeat(80)}` }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } }; };
  const messages = [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }];
  const go = async () => { resetGlmFallback(); resetHelpCache(); glmCalls = 0; const logs = []; const r = await compactWithEnv({ messages, keepHead: 1, cut: 3, log: (m) => logs.push(m) }); return { r, logs }; };
  const a = await go();
  assert.equal(glmCalls, 0, a.logs.join('\n'));
  assert.equal(a.logs.filter((l) => l.startsWith('spare usage: claude-cli:s first;')).length, 1, 'chosen once');
  assert.deepEqual(a.r.stats.models, ['claude-cli:s']);
  process.env.COMPACT_CLAUDE_BIN = path.join(dir, 'not-there');
  const b = await go();
  assert.ok(glmCalls >= 1 && b.r.summary.includes('from glm'), 'the provider that was first by configuration answers');
});
