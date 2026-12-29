// The agy-cli summariser backend (Google Antigravity) against a fake CLI, never the real one. All text is invented.
import './fixtures/own-tmp.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactWithEnv, resetGlmFallback } from '../src/compactor.mjs';
import { agyCliBackend, agyInput, parseAgyEvents, parseBackendSpec, cliBackendFromEnv, quotaResetAt, quotaScope, resetHelpCache, runChild } from '../src/backends.mjs';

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
// the saved run is removed beside the answer
const gone = async () => { for (let i = 0; i < 150 && saved().some(Boolean); i++) await new Promise((r) => setTimeout(r, 100)); return saved(); };
const call = (extra, opts = {}, req = {}) => agyCliBackend({ bin, env: env(extra), ...opts })
  .complete({ system: 'You write notes.', messages: [{ role: 'user', content: 'Summarize this.' }], timeoutMs: 20000, ...req });

test('agy-cli: success: an agent without tools, the material in its file, the last text as the message, nothing left behind', async () => {
  const left = tmpLeft();
  const messages = [{ role: 'user', content: 'opening "quoted" line' }, { role: 'assistant', content: [{ type: 'text', text: 'an answer' }] },
    { role: 'user', content: [{ type: 'text', text: `the excerpt\n---\n${'пример '.repeat(60000)}THE-END` }, { type: 'text', text: 'Now write the notes.' }] }];
  const b = agyCliBackend({ bin, model: 'gem-x', env: env({ ANTIGRAVITY_CLOUD_CODE_ENDPOINT: 'http://127.0.0.1:1', COMPACT_BACKEND_ENV: 'FAKE_*,ANTIGRAVITY_*' }) });
  assert.equal(b.label, 'agy-cli:gem-x');
  const r = await b.complete({ system: 'You write notes.', messages, timeoutMs: 20000 });
  assert.match(r.text, /notes from fake agy/);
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
  assert.deepEqual(JSON.parse(rec.argv[rec.argv.indexOf('--settings') + 1]).permissions.deny, ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)', 'browser(*)']);
  for (const f of ['--input-format', '--output-format']) assert.equal(rec.argv[rec.argv.indexOf(f) + 1], 'stream-json');
  assert.ok(!rec.argv.some((a) => /dangerously|effort/.test(a)));
  assert.equal(rec.endpoint, false, 'never routed back through a proxy, even when named');
  assert.deepEqual(await gone(), [false, false], 'the saved run is removed');
  assert.deepEqual(records('clean-').map((c) => c.argv), [['conversations', 'clean', '--yes', ID]]);
  assert.ok(fs.existsSync(path.join(store, 'brain', OTHER)), 'other runs stay');
  assert.deepEqual(tmpLeft(), left);
});

test('agy-cli: a tool step, a cut or uncounted prompt, an error, a failed or unclear run: never an answer, never its text', async () => {
  const messages = [{ role: 'user', content: 'word '.repeat(5000) }];
  for (const [mode, code] of [['tool', 'CLI_BAD_OUTPUT'], ['cut', 'CLI_BAD_OUTPUT'], ['nousage', 'CLI_BAD_OUTPUT'], ['error', 'CLI_ERROR'], ['exit1', 'CLI_EXIT'], ['okexit1', 'CLI_EXIT'],
    ['malformed', 'CLI_ERROR'], ['two-results', 'CLI_BAD_OUTPUT'], ['noprompt', 'CLI_BAD_OUTPUT']]) {
    await assert.rejects(call({ FAKE_AGY_MODE: mode }, {}, { messages }), (e) => e.code === code && !/SECRET/.test(e.message), mode);
    if (mode !== 'malformed') assert.deepEqual(await gone(), [false, false], `${mode}: removed`);
    else fs.rmSync(path.join(store, 'brain', ID), { recursive: true });   // it never said which run it was
    fs.rmSync(path.join(store, 'conversations'), { recursive: true, force: true });
  }
});

test('agy-cli: output that names two runs is refused, and neither is removed', async () => {
  await assert.rejects(call({ FAKE_AGY_MODE: 'two-runs' }), (e) => e.code === 'CLI_BAD_OUTPUT');
  assert.deepEqual(records('clean-'), []);
  assert.ok(fs.existsSync(path.join(store, 'brain', OTHER)) && saved()[1]);
});

test('agy-cli: a version without one of the flags the isolation needs gets nothing', async () => {
  for (const flag of ['--agent', '--settings', '--no-server', '--input-format', '--output-format', '--log-file', '--print']) {
    resetHelpCache();
    await assert.rejects(call({ FAKE_HELP: flag }), (e) => e.code === 'CLI_SETUP' && e.message.includes(flag), flag);
  }
  assert.deepEqual(records('agy-'), []);
});

test('agy-cli: a used-up allowance, stated in the log of the call or on stderr, is CLI_QUOTA with its reset time', async () => {
  const t0 = Date.now(), ms = ((69 * 60 + 8) * 60 + 59) * 1000;
  await assert.rejects(call({ FAKE_AGY_MODE: 'quota' }), (e) => e.code === 'CLI_QUOTA' && !e.scope && Math.abs(e.resetAt - t0 - ms) < 15000 && !/SECRET/.test(e.message));
  await gone();
  await assert.rejects(call({ FAKE_AGY_MODE: 'quota-stderr' }), (e) => e.code === 'CLI_QUOTA' && !/SECRET/.test(e.message));
  await gone();   // the fake has one id: the next run must not meet the removal of the last
  // said first, with a long trail after it
  await assert.rejects(call({ FAKE_AGY_MODE: 'quota-stderr-long' }), (e) => e.code === 'CLI_QUOTA' && Math.abs(e.resetAt - Date.now() - 3 * 3600000) < 15000 && !/SECRET/.test(e.message));
  await gone();
  await assert.rejects(call({ FAKE_AGY_MODE: 'quota-error-long' }), (e) => e.code === 'CLI_QUOTA' && !/SECRET/.test(e.message));
  await gone();
  await assert.rejects(call({ FAKE_AGY_MODE: 'auth-stderr-long' }), (e) => e.code === 'CLI_AUTH');
  await gone();
  // an answer about quotas is an answer
  assert.match((await call({ FAKE_TEXT: 'Individual quota reached was the error they fixed.' })).text, /they fixed/);
  assert.equal(quotaResetAt('Resets in 1h5s.', 0), 3605000);
  assert.equal(quotaResetAt('resets in 5 moons', 0), null);
  assert.equal(quotaScope('Individual quota reached.'), 'plan');
});

test('agy-cli: the answer does not wait for the removal, and a removal that failed is said with the id only', async (t) => {
  const slow = Date.now();
  await call({ FAKE_CLEAN: 'slow' });
  const answered = Date.now() - slow;
  assert.ok(saved()[1], `answered after ${answered} ms, the removal still running`);
  assert.deepEqual(await gone(), [false, false]);
  const said = []; const warn = console.warn; console.warn = (m) => said.push(m); t.after(() => { console.warn = warn; });
  await call({ FAKE_CLEAN: 'fail' });
  for (let i = 0; i < 100 && !said.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(said.length, 1);
  assert.match(said[0], new RegExp(`^WARNING agy-cli: the saved run ${ID} may still be on disk`));
});

test('agy-cli: a timeout returns at the deadline; the process goes and its saved run is removed after it', async () => {
  const left = tmpLeft(), t0 = Date.now();
  await assert.rejects(call({ FAKE_AGY_MODE: 'sleep' }, {}, { timeoutMs: 5000 }), (e) => e.code === 'CLI_TIMEOUT' && e.timedOut === true);
  const took = Date.now() - t0;
  assert.ok(took < 12000, `${took} ms`);
  const [rec] = records('agy-');
  assert.deepEqual(await gone(), [false, false]);
  assert.equal(alive(rec.pid), false);
  for (let i = 0; i < 150 && tmpLeft().length > left.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(tmpLeft(), left, 'the directory with the prompt goes too, on Windows a little later');
});

test('agy-cli: a run that stays open after its result is stopped and its answer used; one that then fails by itself is not', async () => {
  const t0 = Date.now();
  assert.match((await call({ FAKE_AGY_MODE: 'linger' }, { leaveMs: 300 })).text, /notes from fake agy/);
  assert.ok(Date.now() - t0 < 15000, `${Date.now() - t0} ms`);
  const [rec] = records('agy-');
  assert.equal(alive(rec.pid), false);
  assert.deepEqual(await gone(), [false, false]);
  await assert.rejects(call({ FAKE_AGY_MODE: 'latefail' }, { leaveMs: 20000 }), (e) => e.code === 'CLI_EXIT');
  await gone();
  await assert.rejects(call({ FAKE_AGY_MODE: 'linger' }, { leaveMs: 60000 }, { timeoutMs: 4000 }), (e) => e.code === 'CLI_TIMEOUT');
  await gone();
});

test('runChild: the last text is found across chunks; a child over the output limit is refused as before', async () => {
  const run = (js, o) => runChild({ command: process.execPath, args: ['-e', js], env: process.env, timeoutMs: 30000, ...o });
  const parts = (list, after) => `const l=${JSON.stringify(list)};let i=0;const t=setInterval(()=>{if(i<l.length)process.stdout.write(l[i++]);else{clearInterval(t);${after}}},60)`;
  const stay = 'setInterval(()=>{},1000)';
  const r = await run(parts(['{"a":1}\n{"eve', 'nt":"res', 'ult"}\n'], stay), { lastText: '"event":"result"', leaveMs: 500 });
  assert.deepEqual([r.code, r.timedOut, r.stdout], [0, false, '{"a":1}\n{"event":"result"}\n']);
  // the words inside a JSON text are not the event
  const q = await run(parts([JSON.stringify({ x: '{"event":"result"}' })], stay), { lastText: '"event":"result"', leaveMs: 100, timeoutMs: 3000 });
  assert.equal(q.timedOut, true);
  const big = await run(`const b=Buffer.alloc(1<<20,120);let n=0;(function w(){while(n++<80)if(!process.stdout.write(b))return process.stdout.once('drain',w)})()`, { lastText: '"event":"result"' });
  assert.equal(big.tooBig, true);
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

test('parseAgyEvents: one run, one result; an id only as an exact string', () => {
  const init = (id) => JSON.stringify({ event: 'init', conversation_id: id }), step = (s) => JSON.stringify({ event: 'step_update', step_update: { step_type: s } });
  const ok = [init(ID), step('user_input'), step('agent_response'), step('agent_response'), '{"event":"result","result":{"status":"SUCCESS","response":"t","usage":{"input_tokens":3}}}'];
  const r = parseAgyEvents(ok.join('\n'));
  assert.deepEqual([r.id, r.status, r.text, r.usage, r.tools, r.broken], [ID, 'SUCCESS', 't', { input_tokens: 3 }, false, false]);
  for (const id of ['../../x', [ID], { a: 1 }, null, `${ID}\n`]) { const x = parseAgyEvents([init(id), ...ok.slice(1)].join('\n')); assert.deepEqual([x.id, x.broken], [null, true], JSON.stringify(id)); }
  assert.equal(parseAgyEvents([...ok, init(OTHER)].join('\n')).id, null);
  assert.equal(parseAgyEvents(['half a line', ...ok].join('\n')).broken, true);
  assert.equal(parseAgyEvents(ok.slice(0, 2).join('\n')).id, ID, 'a run cut off is still known');
  // the result must close the run it stands in
  const [i, p, a, , done] = ok, result = (x) => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 't', ...x } });
  for (const [what, lines] of Object.entries({ 'a result before its run': [done, i, p, a], 'a reply before the prompt': [i, a, p, done], 'steps before init': [p, i, a, done],
    'a prompt after the reply': [i, p, a, p, done], 'a prompt after the result': [i, p, a, done, p], 'a reply after the result': [i, p, a, done, a], 'init twice': [i, i, p, a, done],
    'no reply': [i, p, done], 'no result': [i, p, a], 'success with an error': [i, p, a, result({ error: 'x' })], "another run's result": [i, p, a, result({ conversation_id: OTHER })] })) {
    const x = parseAgyEvents(lines.join('\n'));
    assert.deepEqual([x.broken, x.id], [true, ID], what);
  }
  // shapes that are not names: broken, never a throw, the id still known
  for (const odd of ['{"event":{"toString":1}}', '{"event":"step_update","step_update":{"step_type":{"toString":1}}}', '{"event":"step_update","step_update":7}', '{"event":"result","result":"x"}']) {
    const x = parseAgyEvents([i, p, a, odd, done].join('\n'));
    assert.deepEqual([x.broken || x.tools, x.id], [odd !== '{"event":{"toString":1}}', ID], odd);
  }
  assert.equal(parseAgyEvents([i, '{"event":"user_input"}', '{"event":"agent_response"}', done].join('\n')).broken, true, 'steps only as steps');
  assert.equal(parseAgyEvents([i, p, p, a, a, result({ conversation_id: ID, error: '' })].join('\n')).broken, false);
});

test('agy-cli in a compaction: first by spare usage it writes the summary; out of usage, the next provider does, and it is skipped after, also when that one fails', async (t) => {
  const s = Date.now() / 1000, file = path.join(home, 'spare.json'), claude = path.join(root, 'fake-claude.mjs'), codex = path.join(root, 'fake-codex.mjs');
  for (const f of [claude, codex]) { fs.copyFileSync(path.join(here, 'fixtures', path.basename(f)), f); fs.chmodSync(f, 0o755); }
  fs.writeFileSync(file, JSON.stringify({ at: s, plans: { 'agy-cli': { left: 90, reset: s + 86400 }, 'claude-cli': { left: 50, reset: s + 86400 }, 'codex-cli': { left: 40, reset: s + 86400 } } }));
  // its own temporary directory: another test file lists the shared one
  const set = { ...env(), TMPDIR: home, TEMP: home, TMP: home, COMPACT_LAYOUT: '1', COMPACT_BACKEND: 'claude-cli:s', COMPACT_BACKEND_FALLBACK: 'codex-cli:c,agy-cli:gem-x', COMPACT_CLAUDE_BIN: claude, COMPACT_CODEX_BIN: codex, COMPACT_AGY_BIN: bin,
    COMPACT_GLM_FALLBACK_MINUTES: '0' /* no busy window: only "out of usage" skips a provider here */, COMPACT_SPARE_FILE: file, FAKE_AGY_MODE: 'ok' };
  const old = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); resetGlmFallback(); });
  Object.assign(process.env, set); delete process.env.COMPACT_SPARE_FLOOR; resetGlmFallback();
  const messages = [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }];
  const go = async () => { await gone(); const logs = []; return { r: await compactWithEnv({ messages, keepHead: 1, cut: 3, log: (m) => logs.push(m) }), logs }; };
  const a = await go();
  assert.deepEqual(a.r.stats.models, ['agy-cli:gem-x'], a.logs.join('\n'));
  assert.match(a.r.summary, /notes from fake agy/);
  process.env.FAKE_AGY_MODE = 'quota';
  assert.deepEqual((await go()).r.stats.models, ['claude-cli:s']);
  const asked = records('agy-').length;
  assert.deepEqual((await go()).r.stats.models, ['claude-cli:s']);
  assert.equal(records('agy-').length, asked, 'not asked again while its plan is out');
  process.env.FAKE_CLAUDE_MODE = 'exit1';
  assert.deepEqual((await go()).r.stats.models, ['codex-cli:c']);
  assert.equal(records('agy-').length, asked);
});

test('config: agy-cli in COMPACT_BACKEND specs, its own window and binary', () => {
  assert.deepEqual(parseBackendSpec('agy-cli:gem-x'), { name: 'agy-cli', model: 'gem-x' });
  const b = cliBackendFromEnv('agy-cli', null, { COMPACT_BACKEND_CONTEXT_TOKENS: '100000', COMPACT_AGY_CONTEXT_TOKENS: '300000' });
  assert.deepEqual([b.label, b.contextTokens], ['agy-cli:default', 300000]);
  assert.throws(() => agyCliBackend({ model: 'a b' }), /not accepted/);
});
