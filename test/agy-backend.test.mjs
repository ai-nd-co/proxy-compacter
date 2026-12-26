// The agy-cli summariser backend (Google Antigravity) against a fake CLI, never the real one. All text is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyCliBackend, agyInput, parseAgyEvents, parseBackendSpec, cliBackendFromEnv, quotaResetAt, quotaScope, resetHelpCache } from '../src/backends.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), ID = '11111111-2222-4333-8444-555555555555', OTHER = '99999999-2222-4333-8444-555555555555';
let root, bin, record, home, store;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-agy-test-'));
  bin = path.join(root, 'fake-agy.mjs');
  fs.copyFileSync(path.join(here, 'fixtures', 'fake-agy.mjs'), bin);
  fs.chmodSync(bin, 0o755);
});
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
beforeEach(() => {
  record = fs.mkdtempSync(path.join(root, 'rec-'));
  home = fs.mkdtempSync(path.join(root, 'home-'));
  store = path.join(home, '.gemini', 'antigravity-cli');
  // another run of the person's, which must survive every call
  fs.mkdirSync(path.join(store, 'brain', OTHER), { recursive: true });
  resetHelpCache();
});
const env = (extra = {}) => ({ ...process.env, HOME: home, USERPROFILE: home, FAKE_CLI_RECORD: record, COMPACT_BACKEND_ENV: 'FAKE_*', ...extra });
const records = (prefix) => fs.readdirSync(record).filter((f) => f.startsWith(prefix)).map((f) => JSON.parse(fs.readFileSync(path.join(record, f), 'utf8')));
const tmpLeft = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('proxy-compacter-agy-'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const saved = () => [fs.existsSync(path.join(store, 'conversations', `${ID}.db`)), fs.existsSync(path.join(store, 'brain', ID))];
const call = (extra, opts = {}, req = {}) => agyCliBackend({ bin, env: env(extra), ...opts })
  .complete({ system: 'You write notes.', messages: [{ role: 'user', content: 'Summarize this.' }], timeoutMs: 20000, ...req });

test('agy-cli: success: an agent without tools, the material in its file, the last text as the message, nothing left behind', async () => {
  const left = tmpLeft();
  const messages = [{ role: 'user', content: 'opening "quoted" line' }, { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] },
    { role: 'user', content: [{ type: 'text', text: `the excerpt\n---\n${'пример '.repeat(60000)}THE-END` }, { type: 'text', text: 'Now write the notes.' }] }];
  const b = agyCliBackend({ bin, model: 'gem-x', env: env({ ANTIGRAVITY_CLOUD_CODE_ENDPOINT: 'http://127.0.0.1:1', COMPACT_BACKEND_ENV: 'FAKE_*,ANTIGRAVITY_*' }) });
  assert.equal(b.label, 'agy-cli:gem-x');
  const r = await b.complete({ system: 'You write notes.', messages, timeoutMs: 20000 });
  assert.equal(r.text, 'notes from fake agy');
  assert.equal(r.stop, 'end_turn');
  assert.equal(r.usage.output_tokens, 60);
  assert.deepEqual(r.usage.output_tokens_details, { reasoning_tokens: 20 });
  const [rec] = records('agy-');
  assert.deepEqual(JSON.parse(rec.stdin), { event: 'user', message: { content: 'Now write the notes.' } });
  assert.match(rec.agent, /^---\nname: proxy-compacter-notes\n[\s\S]*?excludeDefaultComponents: true\ninheritCustomizations: false\ntools: \[\]\n---\nYou write notes\.\n/);
  for (const s of ['opening "quoted" line', 'an answer', 'the excerpt', 'THE-END']) assert.ok(rec.agent.includes(s), s);
  assert.ok(!rec.agent.includes('Now write the notes.'));
  assert.equal(rec.argv.at(-1), '--print=');
  assert.ok(rec.argv.includes('--no-server'));
  assert.equal(rec.argv[rec.argv.indexOf('--model') + 1], 'gem-x');
  assert.ok(JSON.parse(rec.argv[rec.argv.indexOf('--settings') + 1]).permissions.deny.includes('command(*)'));
  assert.ok(!rec.argv.some((a) => /dangerously|effort/.test(a)));
  assert.equal(rec.endpoint, false, 'never routed back through a proxy, even when named');
  assert.deepEqual(records('clean-').map((c) => c.argv), [['conversations', 'clean', '--yes', ID]]);
  assert.deepEqual(saved(), [false, false], 'the saved run is removed');
  assert.ok(fs.existsSync(path.join(store, 'brain', OTHER)), 'other runs stay');
  assert.deepEqual(tmpLeft(), left);
});

test('agy-cli: a run that used a tool, a cut prompt, an error, a failed or unreadable run: never an answer, never its text', async () => {
  const messages = [{ role: 'user', content: 'word '.repeat(5000) }];
  for (const [mode, code] of [['tool', 'CLI_BAD_OUTPUT'], ['cut', 'CLI_BAD_OUTPUT'], ['error', 'CLI_ERROR'], ['exit1', 'CLI_EXIT'], ['malformed', 'CLI_ERROR']]) {
    await assert.rejects(call({ FAKE_AGY_MODE: mode }, {}, { messages }), (e) => e.code === code && !/SECRET/.test(e.message), mode);
    if (mode !== 'malformed') assert.deepEqual(saved(), [false, false], `${mode}: removed`);
  }
});

test('agy-cli: a version without --agent gets nothing', async () => {
  await assert.rejects(call({ FAKE_HELP: 'old' }), (e) => e.code === 'CLI_SETUP' && /--agent/.test(e.message));
  assert.deepEqual(records('agy-'), []);
});

test('agy-cli: a used-up allowance, stated only in the log of the call, is CLI_QUOTA with its reset time', async () => {
  const t0 = Date.now(), ms = ((69 * 60 + 8) * 60 + 59) * 1000;
  await assert.rejects(call({ FAKE_AGY_MODE: 'quota' }), (e) => e.code === 'CLI_QUOTA' && !e.scope && Math.abs(e.resetAt - t0 - ms) < 15000 && !/SECRET/.test(e.message));
  assert.equal(quotaResetAt('Resets in 1h5s.', 0), 3605000);
  assert.equal(quotaResetAt('resets in 5 moons', 0), null);
  assert.equal(quotaScope('Individual quota reached.'), 'plan');
});

test('agy-cli: a timeout returns at the deadline; the process goes and its saved run is removed after it', async () => {
  const t0 = Date.now();
  await assert.rejects(call({ FAKE_AGY_MODE: 'sleep' }, {}, { timeoutMs: 2500 }), (e) => e.code === 'CLI_TIMEOUT' && e.timedOut === true);
  assert.ok(Date.now() - t0 < 6000);
  const [rec] = records('agy-');
  for (let i = 0; i < 120 && (alive(rec.pid) || saved().some(Boolean)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(rec.pid), false);
  assert.deepEqual(saved(), [false, false]);
});

test('agyInput: what is the message and what is material', () => {
  const one = agyInput('S', [{ role: 'user', content: 'ask' }]);
  assert.equal(one.message, 'ask');
  assert.ok(!one.agent.includes('MATERIAL'));
  // a correction round: the answer so far stays in the material
  const fix = agyInput('S', [{ role: 'user', content: 'ask' }, { role: 'assistant', content: 'draft' }, { role: 'user', content: 'fix it' }]);
  assert.equal(fix.message, 'fix it');
  assert.ok(fix.agent.includes('ask') && fix.agent.includes('draft') && !fix.agent.includes('fix it'));
  // too long for one message, by bytes, or not a user text last: all of it is material
  for (const last of [{ role: 'user', content: 'я'.repeat(60000) }, { role: 'assistant', content: 'half' }]) {
    const r = agyInput('S', [last]);
    assert.ok(r.agent.includes(typeof last.content === 'string' ? last.content : ''));
    assert.match(r.message, /end of the material/);
  }
});

test('parseAgyEvents: an id only in its exact form; noise is skipped', () => {
  assert.equal(parseAgyEvents('{"event":"init","conversation_id":"../../x"}').id, null);
  const r = parseAgyEvents(`noise\nnull\n{"event":"init","conversation_id":"${ID}"}\n{"event":"result","result":{"status":"SUCCESS","response":"t","usage":{"input_tokens":3}}}`);
  assert.deepEqual([r.id, r.status, r.text, r.usage, r.tools], [ID, 'SUCCESS', 't', { input_tokens: 3 }, false]);
});

test('config: agy-cli in COMPACT_BACKEND specs, its own window and binary', () => {
  assert.deepEqual(parseBackendSpec('agy-cli:gem-x'), { name: 'agy-cli', model: 'gem-x' });
  const b = cliBackendFromEnv('agy-cli', null, { COMPACT_BACKEND_CONTEXT_TOKENS: '100000', COMPACT_AGY_CONTEXT_TOKENS: '300000' });
  assert.deepEqual([b.label, b.contextTokens], ['agy-cli:default', 300000]);
  assert.throws(() => agyCliBackend({ model: 'a b' }), /not accepted/);
});
