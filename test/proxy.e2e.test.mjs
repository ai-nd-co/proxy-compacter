// The real proxy process against a fake local upstream: a caller that gives up while its request waits on a
// blocking compaction must not cause a forwarded call; its retry goes through with the new summary.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for a condition instead of a fixed sleep: the suite runs files in parallel, so timing varies.
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); } }

function bigBody() {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    { role: 'system', content: [{ type: 'text', text: 'claude.md' }] },
  ];
  for (let i = 0; i < 20; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ` + 'x'.repeat(400) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
  }
  return JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-1' }) }, tools: [{ name: 'T' }], messages, stream: false });
}

function post(port, body, { abortAfterMs, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test', ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    if (abortAfterMs) setTimeout(() => req.destroy(), abortAfterMs);
    req.end(body);
  });
}

test('a caller that times out during a blocking compaction is not forwarded; its retry is, with the summary', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '1200',
      COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));

  const first = await post(proxyPort, bigBody(), { abortAfterMs: 300 });   // gives up mid-compaction
  assert.equal(first.status, 'aborted');
  await until(() => /caller disconnected during compaction; not forwarded/.test(log)); // compaction finished
  assert.equal(seen.length, 0, 'the abandoned request was not forwarded');

  const retry = await post(proxyPort, bigBody());
  assert.equal(retry.status, 200);
  assert.equal(seen.length, 1, 'the retry was forwarded once');
  assert.ok(JSON.stringify(seen[0].messages).includes('slow stub:'), 'the retry carries the summary');
  assert.ok(seen[0].messages.length < JSON.parse(bigBody()).messages.length);
  assert.equal((log.match(/blocking compaction, forwarded estimate/g) || []).length, 1, 'one compaction, not one per attempt');
});

test('thinking-drop ALARM only after substitution; drops on unsubstituted requests are noted once per conversation', async (t) => {
  const sse = (drops) => [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 10 }, input_transformations: Array.from({ length: drops }, (_, i) => ({ type: 'thinking_dropped', path: `messages.${i}.content.0`, reason: 'prefix_binding_mismatch' })) } })}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join('');
  const upstream = http.createServer((req, res) => { req.resume(); req.on('end', () => { if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; } res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(3)); }); });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '10', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));
  const small = JSON.stringify({ ...JSON.parse(bigBody()), messages: JSON.parse(bigBody()).messages.slice(0, 5) });
  await post(proxyPort, small); await post(proxyPort, small);       // unsubstituted, upstream reports drops
  await sleep(100);
  assert.equal((log.match(/no rule was applied to this request; noted once/g) || []).length, 1, 'noted once, not every turn');
  assert.ok(!log.includes('ALARM'), 'no ALARM for drops the proxy did not cause');
  await post(proxyPort, bigBody()); await sleep(100);                 // over the hard cap: compacted + substituted
  assert.match(log, /ALARM #\d+: thinking binding mismatch \(thinking_dropped\) after substitution/);
});

test('substituted requests: drop_block + beta header sent; post-swap thinking kept in the same environment, stripped after a system change', async (t) => {
  const seen = [];
  const SIG = 'SIGNED-UNDER-RULE-' + 'q'.repeat(40);
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push({ body: JSON.parse(b), beta: req.headers['anthropic-beta'] || '' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIG } })}\n\n`,
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ].join(''));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '10', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));

  const base = JSON.parse(bigBody());
  base.thinking = { type: 'adaptive' };
  base.system = [{ type: 'text', text: 'SYSTEM v1' }];
  await post(proxyPort, JSON.stringify(base));                 // over the cap: compacted, substituted, thinking signed
  await sleep(100);
  const sent1 = seen.at(-1);
  assert.deepEqual(sent1.body.thinking.block_binding, { prefix_mismatch_behavior: 'drop_block' }, 'drop_block set on a substituted request');
  assert.ok(sent1.beta.includes('thinking-binding-controls-2026-08-01'), 'binding beta header sent');

  // next turn: the client appends the assistant reply (with the signed thinking) and a new user message
  const next = { ...base, messages: [...base.messages, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'continue' }] }] };
  await post(proxyPort, JSON.stringify(next)); await sleep(100);
  assert.ok(JSON.stringify(seen.at(-1).body.messages).includes(SIG), 'post-swap thinking kept in the same environment');

  // the same history after a system-prompt change (a resume): that thinking is no longer valid and is stripped
  await post(proxyPort, JSON.stringify({ ...next, system: [{ type: 'text', text: 'SYSTEM v2' }] })); await sleep(100);
  assert.ok(!JSON.stringify(seen.at(-1).body.messages).includes(SIG), 'thinking from another environment stripped');

  // a thinking mode that rejects block_binding never gets it
  await post(proxyPort, JSON.stringify({ ...next, thinking: { type: 'between_tools' } })); await sleep(100);
  assert.deepEqual(seen.at(-1).body.thinking, { type: 'between_tools' });

  // Claude Code's own compaction: same session id, a new first message, no rule matches. Thinking signed against the
  // real history stays; a block the proxy recorded under a summary (carried in a preserved tail) is stripped.
  const FRESH = 'SIGNED-AGAINST-REAL-HISTORY-' + 'r'.repeat(40);
  const afterBuiltin = { ...base, messages: [
    { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: 'preserved' }] },
    { role: 'user', content: [{ type: 'text', text: 'go on' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: FRESH }, { type: 'text', text: 'new' }] },
    { role: 'user', content: [{ type: 'text', text: 'and?' }] },
  ] };
  const before = log.length;
  await post(proxyPort, JSON.stringify(afterBuiltin)); await sleep(100);
  const sent = JSON.stringify(seen.at(-1).body.messages);
  assert.ok(sent.includes(FRESH), 'thinking signed against the real history is kept');
  assert.ok(!sent.includes(SIG), 'thinking signed under a summary is stripped');
  assert.deepEqual(seen.at(-1).body.thinking.block_binding, { prefix_mismatch_behavior: 'drop_block' }, 'drop_block as the net');
  assert.ok(!/ALARM .*no matching rule/.test(log.slice(before)), log.slice(before));

  // a message left with only summary-signed thinking keeps one block; without a drop_block net, strip it all
  const onlySig = { ...afterBuiltin, messages: [...afterBuiltin.messages.slice(0, 1),
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }] }, ...afterBuiltin.messages.slice(2)] };
  await post(proxyPort, JSON.stringify(onlySig)); await sleep(100);
  assert.deepEqual(seen.at(-1).body.messages[1].content, [{ type: 'text', text: '(reasoning omitted)' }]);
  await post(proxyPort, JSON.stringify({ ...afterBuiltin, thinking: { type: 'between_tools' } })); await sleep(100);
  assert.ok(!JSON.stringify(seen.at(-1).body.messages).includes(FRESH), 'no net: all thinking stripped');
  assert.ok(/ALARM .*no drop_block net/.test(log.slice(before)));
});

// Replay after the head, end to end (design decisions): the real proxy with the real layout-3
// compactor, a stub GLM and a stub upstream. The forwarded body is head, ToolSearch refs pair, ONE Skill batch (each
// skill's exact text), Read pair (pinned role file first), kept tail; without a Skill tool the skills go as text.
// re-reads and pins are off outside Linux (no descriptor path check there)
test('replay: head, refs pair, one Skill batch with the exact texts, reads with the pinned file first, then the tail', { skip: process.platform !== 'linux' && 're-reads and pins are Linux only' }, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-replay-')));
  fs.mkdirSync(path.join(dir, 'prompts', 'tracks'), { recursive: true });
  const role = path.join(dir, 'prompts', 'tracks', 'e2e-track.md');
  fs.writeFileSync(role, `# Track guide\n${'a rule the track follows\n'.repeat(100)}ROLE-END-MARK\n`);
  const other = path.join(dir, 'notes.md');
  fs.writeFileSync(other, 'notes line one\nnotes line two\n');
  const skillText = (name, body) => `Base directory for this skill: /w/.claude/skills/${name}\n\n# ${name}\n\n${body}`;
  const TG = skillText('telegram', `Send one structured message.\n${'telegram rule\n'.repeat(300)}TG-END-MARK`);
  const CS = skillText('codex-subagent', `Audit read-only.\n${'codex rule\n'.repeat(200)}CS-END-MARK`);

  const glmCalls = [];
  const glm = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      glmCalls.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: `Task: keep the track going.\n- read the guide and the notes, loaded two skills ${'and worked on '.repeat(60)}\n## Open items\n- none` }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const glmPort = await listen(glm);
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: path.join(dir, 'store'),
      COMPACTOR: path.join(here, '..', 'src', 'compactor.mjs'), GLM_BASE_URL: `http://127.0.0.1:${glmPort}`, GLM_API_KEY: 'stub-key',
      COMPACT_LAYOUT: '3', COMPACT_ARCHIVE_DIR: path.join(dir, 'archive'), COMPACT_READS: '3', COMPACT_PIN: '[\\\\/]prompts[\\\\/]tracks[\\\\/][^\\\\/]+\\.md$',
      COMPACT_HARD_CAP: '9000', COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0', COMPACT_FRACTION: '0.7',
      // the role file and the notes are inside this root
      COMPACT_READ_ROOTS: dir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); glm.close(); });
  await until(() => log.includes('proxy on'));

  const m = (role, content) => ({ role, content });
  const use = (id, name, input) => m('assistant', [{ type: 'text', text: `calling ${name}` }, { type: 'tool_use', id, name, input }]);
  const messages = [
    m('user', [{ type: 'text', text: 'context' }]),
    m('assistant', [{ type: 'text', text: 'Ready.' }]),
    m('user', [{ type: 'text', text: 'start the track' }]),
    use('toolu_ts', 'ToolSearch', { query: 'select:WebFetch' }),
    m('user', [{ type: 'tool_result', tool_use_id: 'toolu_ts', content: [{ type: 'tool_reference', tool_name: 'WebFetch' }] }]),
    use('toolu_r1', 'Read', { file_path: role }),
    m('user', [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'the guide' }]),
    use('toolu_s1', 'Skill', { skill: 'telegram' }),
    m('user', [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'Launching skill: telegram' }, { type: 'text', text: TG }]),
    use('toolu_r2', 'Read', { file_path: other }),
    m('user', [{ type: 'tool_result', tool_use_id: 'toolu_r2', content: 'notes' }]),
    use('toolu_s2', 'Skill', { skill: 'codex-subagent' }),
    m('user', [{ type: 'tool_result', tool_use_id: 'toolu_s2', content: 'Launching skill: codex-subagent' }, { type: 'text', text: CS }]),
  ];
  for (let i = 0; i < 24; i++) messages.push(m('assistant', [{ type: 'text', text: `answer ${i} ${'y'.repeat(1500)}` }]), m('user', [{ type: 'text', text: `question ${i}` }]));
  const tools = [{ name: 'Read' }, { name: 'Skill' }, { name: 'ToolSearch' }, { name: 'WebFetch' }];
  const body = (tl) => JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-replay' }) }, tools: tl, messages, stream: false });

  const r1 = await post(proxyPort, body(tools));          // over the hard cap: blocking compaction, then substituted
  assert.equal(r1.status, 200, log);
  assert.match(log, /rule saved .* 2 re-read files \(1 pinned\), 2 skills/, log);
  assert.equal(glmCalls.length, 1, 'one GLM call: ' + log);
  const out = seen.at(-1).messages;
  const rule = JSON.parse(fs.readFileSync(path.join(dir, 'store', fs.readdirSync(path.join(dir, 'store')).filter((x) => !/^\.|\.json$/.test(x))[0],
    fs.readdirSync(path.join(dir, 'store', fs.readdirSync(path.join(dir, 'store')).filter((x) => !/^\.|\.json$/.test(x))[0])).find((f) => f.endsWith('.json'))), 'utf8'));
  const k = rule.keepHead;
  assert.ok(out[0].content.some((b) => b.type === 'text' && b.text.includes('keep the track going')), 'summary in messages[0]');
  assert.ok(!JSON.stringify(out[0]).includes('TG-END-MARK'), 'skills not as text when the Skill tool is there');
  // refs pair
  assert.equal(out[k].role, 'assistant');
  assert.deepEqual(out[k].content.filter((b) => b.type === 'tool_use').map((b) => b.name), ['ToolSearch']);
  assert.equal(out[k + 1].role, 'user');
  // ONE Skill batch, then the results with each exact text
  const sk = out[k + 2], skr = out[k + 3];
  assert.equal(sk.role, 'assistant');
  assert.deepEqual(sk.content.filter((b) => b.type === 'tool_use').map((b) => [b.name, b.input.skill]), [['Skill', 'telegram'], ['Skill', 'codex-subagent']]);
  assert.equal(skr.role, 'user');
  assert.deepEqual(skr.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id), sk.content.filter((b) => b.type === 'tool_use').map((b) => b.id));
  assert.deepEqual(skr.content.filter((b) => b.type === 'text').map((b) => b.text), [TG, CS], 'exact texts, in order');
  // Read pair, pinned role file first, in full
  const rd = out[k + 4], rdr = out[k + 5];
  assert.deepEqual(rd.content.filter((b) => b.type === 'tool_use').map((b) => [b.name, b.input.file_path]), [['Read', role], ['Read', other]]);
  assert.ok(rdr.content[0].content.endsWith('\tROLE-END-MARK') && rdr.content[0].content.startsWith('     1\t# Track guide'), 'the whole role file');
  // the kept tail, unchanged
  assert.equal(out[k + 6].role, 'assistant');
  assert.deepEqual(out.slice(k + 6), messages.slice(rule.prefixLen));
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].role, out[i - 1].role, `roles alternate at ${i}`);

  // the same conversation without a Skill tool: the skills arrive as text after the summary, no Skill batch
  const r2 = await post(proxyPort, body(tools.filter((x) => x.name !== 'Skill')));
  assert.equal(r2.status, 200);
  const out2 = seen.at(-1).messages;
  const texts = out2[0].content.filter((b) => b.type === 'text').map((b) => b.text);
  const at = texts.findIndex((x) => x.includes('keep the track going'));
  assert.ok(at >= 0 && texts.slice(at + 1).some((x) => x.includes(`\n${TG}\n`) && x.endsWith(`\n${CS}`)), 'both exact texts after the summary');
  assert.ok(!JSON.stringify(out2).includes('"Skill"'), 'no Skill call without the tool');
  assert.deepEqual(out2[k + 2].content.filter((b) => b.type === 'tool_use').map((b) => b.name), ['Read', 'Read'], 'reads follow the refs pair');
  assert.match(log, /kept skill\(s\) but the request has no usable Skill tool; sent as text after the summary/);
});

// Mid-conversation tool changes: through the real proxy process, a request using the beta gets the
// compacted span's net tool state as one system message right after the head; the same request without the beta gets none.
test('tool additions from the compacted span are replayed after the head, only with the mid-conversation beta', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-tooladd-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '10', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));

  const def = { name: 'mcp__claude_ai_Claude_Docs__batch', description: 'Create a doc.', input_schema: { type: 'object' }, eager_input_streaming: true };
  const addition = { type: 'tool_addition', tool: { type: 'tool_definition', definition: def } };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    { role: 'system', content: [{ type: 'text', text: 'env' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'system', content: [{ type: 'text', text: 'new tools' }, addition] },
  ];
  for (let i = 0; i < 20; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i} ` + 'x'.repeat(400) }] }, { role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
  messages.push({ role: 'system', content: [{ type: 'text', text: 'gone' }, { type: 'tool_removal', tool: { type: 'tool_reference', name: def.name } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] }, { role: 'user', content: [{ type: 'text', text: 'last' }] });
  const raw = JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-tooladd' }) }, tools: [{ name: 'T' }], messages, stream: false });
  const send = (beta) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test', ...(beta ? { 'anthropic-beta': beta } : {}) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(raw);
  });

  assert.equal(await send('claude-code-20250219,mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15'), 200);
  await until(() => seen.length === 1);
  const rule = JSON.parse(fs.readFileSync(path.join(store, fs.readdirSync(store).filter((x) => !/^\.|\.json$/.test(x))[0], fs.readdirSync(path.join(store, fs.readdirSync(store).filter((x) => !/^\.|\.json$/.test(x))[0])).find((f) => f.endsWith('.json'))), 'utf8'));
  assert.ok(rule.prefixLen > 5, 'the addition is inside the compacted span');
  assert.deepEqual(rule.toolAdds, [addition]);
  const out = seen[0].messages;
  assert.equal(out[rule.keepHead].role, 'system');
  assert.deepEqual(out[rule.keepHead].content.slice(1), [addition], 'exact bytes of the last addition');
  assert.equal(out[rule.keepHead + 1].role, 'assistant');
  assert.deepEqual(out.slice(rule.keepHead + 1), messages.slice(rule.prefixLen), 'then the kept part, with its removal');

  assert.equal(await send('claude-code-20250219'), 200);       // Claude Code's retry without the beta
  await until(() => seen.length === 2);
  assert.ok(!JSON.stringify(seen[1].messages).includes('tool_addition'), 'nothing replayed without the beta');
  assert.match(log, /carried mid-conversation tool block\(s\) but the request lacks the beta for them; not replayed/);
});

// A rule written before the tool state was stored: the state is derived from
// the matched prefix, and the request still resolves its later removal (Codex r10).
test('a rule without a stored tool state replays the state derived from the matched prefix', async (t) => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-oldrule-'));
  const def = { name: 'mcp__claude_ai_Claude_Docs__batch', description: 'Create a doc.', input_schema: { type: 'object' } };
  const addition = { type: 'tool_addition', tool: { type: 'tool_definition', definition: def } };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    { role: 'system', content: [{ type: 'text', text: 'env' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'system', content: [{ type: 'text', text: 'new tools' }, addition] },
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'more' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'kept' }] },
    { role: 'system', content: [{ type: 'text', text: 'gone' }, { type: 'tool_removal', tool: { type: 'tool_reference', name: def.name } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'last' }] },
  ];
  const session = 'e2e-oldrule';
  const raw = JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: session }) }, tools: [{ name: 'T' }], messages, stream: false });
  // find the conversation key the proxy will use, by letting it see the request once without a store rule
  const old = { keepHead: 2, prefixLen: 7, prefixHash: prefixHash(messages, 7), summary: 'OLD SUMMARY', attachments: [], toolRefs: [] };
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store, COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));
  // any session directory is searched (matchAny), so the rule can sit under a name of its own
  fs.mkdirSync(path.join(store, 'old-conversation'), { recursive: true });
  fs.writeFileSync(path.join(store, 'old-conversation', `000007-${old.prefixHash.slice(0, 16)}.json`), JSON.stringify(old));
  const send = (beta) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test', 'anthropic-beta': beta } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(raw);
  });
  assert.equal(await send('claude-code-20250219,inline-tools-2026-09-15'), 200);
  await until(() => seen.length === 1);
  const out = seen[0].messages;
  assert.ok(JSON.stringify(out[0]).includes('OLD SUMMARY'), 'the old rule applied');
  assert.equal(out[2].role, 'system');
  assert.deepEqual(out[2].content.slice(1), [addition], 'state derived from the compacted prefix');
  assert.deepEqual(out.slice(3), messages.slice(7));
  assert.match(log, /tool state derived from the matched prefix for a rule that predates it/);
});

// Codex r11: thinking produced under a backfilled prefix is recorded under its own environment tag and kept on the
// next request; a top-level tool the compacted span withdrew stays withdrawn and is not brought back by the ToolSearch replay.
test('backfilled rule: new thinking is kept on the next turn; a withdrawn top-level tool stays withdrawn', async (t) => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const seen = [];
  const SIG = 'SIGNED-UNDER-REBUILT-PREFIX-' + 'z'.repeat(40);
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIG } })}\n\n`,
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ].join(''));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-oldrule2-'));
  const def = { name: 'mcp__claude_ai_Claude_Docs__batch', description: 'Create a doc.', input_schema: { type: 'object' } };
  const sysm = (text, ...blocks) => ({ role: 'system', content: [{ type: 'text', text }, ...blocks] });
  const tr = (id, names) => [{ role: 'assistant', content: [{ type: 'tool_use', id, name: 'ToolSearch', input: { query: 'x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: names.map((n) => ({ type: 'tool_reference', tool_name: n })) }] }];
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    sysm('env'),
    ...tr('toolu_ts1', ['WebFetch']),
    sysm('changes', { type: 'tool_addition', tool: { type: 'tool_definition', definition: def } }, { type: 'tool_removal', tool: { type: 'tool_reference', name: 'WebFetch' } }),
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'more' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'kept' }] },
    sysm('gone', { type: 'tool_removal', tool: { type: 'tool_reference', name: def.name } }),
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'last' }] },
  ];
  const old = { keepHead: 2, prefixLen: 7, prefixHash: prefixHash(messages, 7), summary: 'OLD SUMMARY', attachments: [] };
  fs.mkdirSync(path.join(store, 'old'), { recursive: true });
  fs.writeFileSync(path.join(store, 'old', `000007-${old.prefixHash.slice(0, 16)}.json`), JSON.stringify(old));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store, COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));
  const base = { model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-oldrule2' }) }, thinking: { type: 'adaptive' },
    tools: [{ name: 'ToolSearch' }, { name: 'WebFetch' }], stream: true };
  const send = (msgs) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test', 'anthropic-beta': 'claude-code-20250219,inline-tools-2026-09-15' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(JSON.stringify({ ...base, messages: msgs }));
  });
  assert.equal(await send(messages), 200);
  await until(() => seen.length === 1);
  const out1 = seen[0].messages;
  assert.deepEqual(out1[2].content.map((b) => b.type + ':' + (b.tool?.definition?.name || b.tool?.name || '')),
    ['text:', 'tool_addition:mcp__claude_ai_Claude_Docs__batch', 'tool_removal:WebFetch'], 'the withdrawal of a declared top-level tool is replayed');
  assert.ok(!out1.some((m) => m.role === 'assistant' && JSON.stringify(m).includes('toolu_proxycompacter_refs')), 'no synthetic ToolSearch pair for a withdrawn tool');
  await sleep(100);
  const next = [...messages, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'again' }] }];
  assert.equal(await send(next), 200);
  await until(() => seen.length === 2);
  assert.ok(JSON.stringify(seen[1].messages).includes(SIG), 'thinking signed under the rebuilt prefix is kept on the next turn');
});

// GitHub Codex P2 on PR 37: for a STORED tool state, toggling the betas turns the replayed tool message on or off; the
// thinking signed with it must not be accepted without it (its bound prefix changed), and is accepted again with it.
test('stored tool state: thinking signed with the replayed tool message is not kept when the beta turns the replay off', async (t) => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const seen = [];
  const SIG = 'SIGNED-WITH-TOOL-STATE-' + 'w'.repeat(40);
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIG } })}\n\n`,
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ].join(''));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-toggle-'));
  const def = { name: 'mcp__claude_ai_Claude_Docs__batch', description: 'Create a doc.', input_schema: { type: 'object' } };
  const addition = { type: 'tool_addition', tool: { type: 'tool_definition', definition: def } };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'context' }] },
    { role: 'system', content: [{ type: 'text', text: 'env' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'system', content: [{ type: 'text', text: 'new tools' }, addition] },
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'more' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'kept' }] },
    { role: 'user', content: [{ type: 'text', text: 'last' }] },
  ];
  const rule = { keepHead: 2, prefixLen: 7, prefixHash: prefixHash(messages, 7), summary: 'STORED SUMMARY', attachments: [], toolRefs: [], toolAdds: [addition] };
  fs.mkdirSync(path.join(store, 'stored'), { recursive: true });
  fs.writeFileSync(path.join(store, 'stored', `000007-${rule.prefixHash.slice(0, 16)}.json`), JSON.stringify(rule));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store, COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));
  const base = { model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-toggle' }) }, thinking: { type: 'adaptive' }, tools: [{ name: 'T' }], stream: true };
  const send = (msgs, beta) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test', 'anthropic-beta': beta } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(JSON.stringify({ ...base, messages: msgs }));
  });
  const WITH = 'claude-code-20250219,inline-tools-2026-09-15', WITHOUT = 'claude-code-20250219';
  assert.equal(await send(messages, WITH), 200);               // replayed; SIG recorded under that replay
  await until(() => seen.length === 1);
  assert.ok(JSON.stringify(seen[0].messages).includes('tool_addition'));
  await sleep(100);
  const next = [...messages, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'again' }] }];
  assert.equal(await send(next, WITHOUT), 200);                // replay off: the bound prefix changed
  await until(() => seen.length === 2);
  assert.ok(!JSON.stringify(seen[1].messages).includes('tool_addition'), 'no tool message without the beta');
  assert.ok(!JSON.stringify(seen[1].messages).includes(SIG), 'thinking signed with the tool message is not kept without it');
  assert.equal(await send(next, WITH), 200);                   // positive control: the same replay again
  await until(() => seen.length === 3);
  assert.ok(JSON.stringify(seen[2].messages).includes(SIG), 'kept again under the replay it was signed with');
});

// Open items (design decision), through the real proxy process with the real compactor and
// a fake GLM endpoint: a part with a promise to a person, a question with a named owner and a merge gate ends up in the
// saved rule's list; the next compaction is shown that list, closes one item, and the rest stay word for word.
test('open items: a promise, a question with its owner and a merge gate reach the saved rule and survive the next compaction', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-open-')));
  const PROMISE = "I'll tell Support in the dev group when the login refusals stop.";
  const QUESTION = 'Asked Alice in msg 512 whether the manual lock can ship with the bypass out of scope; no reply yet.';
  const GATE = "Bob's answer on the fallback test is needed before merging PR #41 (branch feat/login-fallback).";
  const ITEMS = ['this agent owes Support (dev group) a message when the login refusals stop; as of the last check they had not stopped',
    'Alice owes this agent an answer (msg 512): can the manual lock ship with the bypass out of scope; no reply yet',
    "merge gate for PR #41 (feat/login-fallback): Bob's answer on the fallback test is needed before merging; not given yet"];
  const LATER = 'Bob confirmed in msg 530 that the fallback test passed; PR #41 may merge.';
  const glmCalls = [];
  const glm = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const call = JSON.parse(b);
      glmCalls.push(call);
      const sent = JSON.stringify(call.messages);
      // the first part names the three open items; the second sees them as E1..E3 and closes the merge gate
      const text = sent.includes('E3: ') && sent.includes('Bob confirmed in msg 530')
        ? `Task: watch the login refusals and PR #41.\n- Bob reported in msg 530 that the fallback test passed ${'and the review went on '.repeat(30)}\n## Open items\nClosed: E3\n- none`
        : `Task: watch the login refusals and PR #41.\n- checked PR #41 with gh pr view three times; state OPEN ${'and the log said so '.repeat(30)}\n## Open items\n${ITEMS.map((x) => `- ${x}`).join('\n')}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const glmPort = await listen(glm);
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: path.join(dir, 'store'),
      COMPACTOR: path.join(here, '..', 'src', 'compactor.mjs'), GLM_BASE_URL: `http://127.0.0.1:${glmPort}`, GLM_API_KEY: 'stub-key',
      COMPACT_LAYOUT: '3', COMPACT_ARCHIVE_DIR: path.join(dir, 'archive'), COMPACT_OPEN_ITEMS: '',
      COMPACT_HARD_CAP: '7000', COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0', COMPACT_FRACTION: '0.7' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); glm.close(); });
  await until(() => log.includes('proxy on'));

  const m = (role, content) => ({ role, content });
  const round = (id, said) => [m('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: 'gh pr view 41 --json state' } }]),
    m('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN ${'log line '.repeat(200)}` }])];
  const messages = [m('user', [{ type: 'text', text: 'context' }]), m('assistant', [{ type: 'text', text: 'Ready.' }]), m('user', [{ type: 'text', text: 'watch the login refusals' }]),
    ...round('toolu_p', PROMISE), ...round('toolu_q', QUESTION), ...round('toolu_g', GATE)];
  for (let i = 0; i < 14; i++) messages.push(m('assistant', [{ type: 'text', text: `step ${i} ${'y'.repeat(1500)}` }]), m('user', [{ type: 'text', text: `next ${i}` }]));
  const body = () => JSON.stringify({ model: 'm', metadata: { user_id: JSON.stringify({ session_id: 'e2e-open' }) }, tools: [{ name: 'Bash' }], messages, stream: false });
  const rules = () => { const d = path.join(dir, 'store', fs.readdirSync(path.join(dir, 'store')).filter((x) => !/^\.|\.json$/.test(x))[0]);
    return fs.readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))); };
  const listOf = (rule) => rule.blocks.flatMap((b) => b.items.filter((it) => it.kind === 'work-summary' && Array.isArray(it.open)));

  assert.equal((await post(proxyPort, body())).status, 200, log);
  assert.equal(glmCalls.length, 1, 'one GLM call: ' + log);
  assert.match(JSON.stringify(glmCalls[0].messages), /a section \\"## Open items\\"/);
  const r1 = rules();
  assert.equal(r1.length, 1, log);
  assert.deepEqual(listOf(r1[0]).map((it) => it.open), [ITEMS], 'all three in the saved rule\'s list');
  for (const x of ITEMS) assert.ok(r1[0].summary.includes(`- ${x}`), `rendered in the saved summary: ${x}`);
  assert.ok(JSON.stringify(seen.at(-1).messages[0]).includes('## Open items'), 'the forwarded request carries the list');

  // the conversation goes on, past the cap again: a second compaction, shown the list, closes the merge gate
  messages.push(...round('toolu_l', LATER));
  for (let i = 14; i < 40; i++) messages.push(m('assistant', [{ type: 'text', text: `step ${i} ${'y'.repeat(1500)}` }]), m('user', [{ type: 'text', text: `next ${i}` }]));
  assert.equal((await post(proxyPort, body())).status, 200, log);
  assert.equal(glmCalls.length, 2, log);
  const sent2 = JSON.stringify(glmCalls[1].messages);
  ITEMS.forEach((x, i) => assert.ok(sent2.includes(`E${i + 1}: ${x}`), `E${i + 1} shown to the second compaction`));
  const r2 = rules().find((r) => r.blocks?.length === 2);
  assert.ok(r2, log);
  assert.deepEqual(listOf(r2).map((it) => it.open), [ITEMS.slice(0, 2)], 'the gate closed, the promise and the question kept word for word, one list only');
  assert.equal(r2.blocks[0].items.some((it) => Array.isArray(it.open)), false, 'the older block\'s list is superseded');
  assert.match(log, /open items: 2 open \(2 carried, 0 of them updated, 1 closed, 0 new\)/);
});

test('drops on a no-rule request of a session substituted before are noted once, not ALARMed per request', async (t) => {
  const sse = (drops) => [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 }, input_transformations: Array.from({ length: drops }, (_, i) => ({ type: 'thinking_dropped', path: `messages.${i}.content.0`, reason: 'prefix_binding_mismatch' })) } })}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join('');
  let drops = 2;
  const upstream = http.createServer((req, res) => { req.resume(); req.on('end', () => { if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; } res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(drops)); }); });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const proxyPort = await listen(probe); probe.close();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-'));
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(proxyPort), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '10', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = ''; proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); });
  await until(() => log.includes('proxy on'));
  const base = JSON.parse(bigBody());
  base.thinking = { type: 'adaptive' };
  await post(proxyPort, JSON.stringify(base));                      // compacted + substituted: the session now has a rule
  await until(() => /ALARM #\d+: thinking binding mismatch/.test(log)); // (the substituted request's drops are alarmed)
  const before = (log.match(/thinking binding mismatch/g) || []).length;
  // same session, a different first message (as after Claude Code's own compaction): no rule matches; the client's
  // thinking is kept with drop_block as the net, and the API drops it on every request
  const other = { ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'summary of an earlier conversation' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'OLD-' + 'z'.repeat(40) }, { type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'go on' }] }] };
  for (let i = 0; i < 3; i++) assert.equal((await post(proxyPort, JSON.stringify(other))).status, 200);
  await until(() => /no rule was applied to this request \(unsubstituted\); noted once/.test(log));
  await sleep(100);
  assert.equal((log.match(/thinking binding mismatch/g) || []).length, before, 'no ALARM for drops on the no-rule path');
  assert.equal((log.match(/no rule was applied to this request \(unsubstituted\); noted once/g) || []).length, 1, 'noted once, not every turn');
  // a count that grows means thinking signed since is being dropped: alarmed once per growth, not per request
  drops = 3;
  for (let i = 0; i < 2; i++) assert.equal((await post(proxyPort, JSON.stringify(other))).status, 200);
  await until(() => /ALARM #\d+: thinking drops grew from 2 to 3 on a request no rule was applied to \(unsubstituted\)/.test(log));
  await sleep(100);
  assert.equal((log.match(/thinking drops grew/g) || []).length, 1, 'one ALARM per growth');
});

test('a frozen signature journal: a new conversation of the session strips only recorded summary thinking (drop_block + beta as the net); without the net all, alarmed once', async (t) => {
  const seen = [];
  const SIG = 'SIGNED-UNDER-SUMMARY-' + 's'.repeat(40);
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; }
      seen.push({ body: JSON.parse(b), beta: req.headers['anthropic-beta'] || '' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIG } })}\n\n`,
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ].join(''));
    });
  });
  const upPort = await listen(upstream);
  t.after(() => upstream.close());
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-e2e-'));
  const start = async (diag = '') => {
    const probe = http.createServer(); const port = await listen(probe); probe.close();
    const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
      env: { ...process.env, BINDING_DIAG: diag, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store,
        COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'), COMPACT_TEST_DELAY_MS: '10', COMPACT_HARD_CAP: '2000', COMPACT_TRIGGER: '1000000000' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    t.after(() => proc.kill());
    const p = { proc, port, log: '' }; proc.stderr.on('data', (c) => (p.log += c));
    await until(() => p.log.includes('proxy on'));
    return p;
  };
  const base = JSON.parse(bigBody());
  base.thinking = { type: 'adaptive' };
  const a = await start();
  await post(a.port, JSON.stringify(base));                          // compacted + substituted; SIG recorded in the journal
  const sigFiles = () => fs.readdirSync(store, { recursive: true }).map(String).filter((f) => f.endsWith('.sigs'));
  await until(() => sigFiles().some((f) => fs.readFileSync(path.join(store, f), 'utf8').length > 0));
  const exited = new Promise((r) => a.proc.once('exit', r)); a.proc.kill(); await exited;
  for (const f of sigFiles()) fs.appendFileSync(path.join(store, f), 'not-a-key\n');   // a crash cut a record
  const b = await start();
  // a new conversation of the same Claude session (e.g. a sub-agent): no rule matches. Its history holds a block
  // signed under the summary (recorded before the freeze), its own valid block and one the record cannot know.
  const OWN = 'OWN-THINKING-' + 'o'.repeat(40);
  const UNREC = 'UNRECORDED-' + 'u'.repeat(40);
  const sub = { ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'sub-agent task' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: 'a' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: OWN }, { type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: UNREC }, { type: 'text', text: 'c' }] },
    { role: 'user', content: [{ type: 'text', text: 'go on' }] }] };
  let n0 = seen.length;
  for (let i = 0; i < 2; i++) assert.equal((await post(b.port, JSON.stringify(sub))).status, 200);
  await sleep(100);
  assert.match(b.log, /signature journal .* has a malformed record/, 'the journal is frozen at load');
  for (const { body, beta } of seen.slice(n0)) {
    const m = JSON.stringify(body.messages);
    assert.ok(!m.includes(SIG), 'thinking recorded under the summary is stripped');
    assert.ok(m.includes(OWN) && m.includes(UNREC), 'the rest is kept for the net');
    assert.deepEqual(body.thinking.block_binding, { prefix_mismatch_behavior: 'drop_block' }, 'drop_block set');
    assert.ok(beta.includes('thinking-binding-controls-2026-08-01'), 'and the beta that makes the API honour it');
  }
  assert.equal((b.log.match(/a signature journal of this session is frozen/g) || []).length, 1, 'noted once');
  // no net (no thinking mode the binding applies to): everything stripped, alarmed once for the conversation
  const plain = { ...sub, thinking: undefined };
  n0 = seen.length;
  for (let i = 0; i < 3; i++) assert.equal((await post(b.port, JSON.stringify(plain))).status, 200);
  await sleep(100);
  for (const { body } of seen.slice(n0)) assert.ok(!/OWN-THINKING|UNRECORDED|SIGNED-UNDER/.test(JSON.stringify(body.messages)), 'all thinking stripped');
  assert.equal((b.log.match(/ALARM \S+: substituted conversation with no matching rule and no drop_block net for this thinking mode \(and a frozen signature journal\); stripping thinking \(alarmed once per conversation\)/g) || []).length, 1, 'one ALARM, naming the frozen journal');
  // a client that set drop_block itself: the net counts only if the forwarded request carries the exact beta
  const own = (text) => ({ ...sub, thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    messages: [{ role: 'user', content: [{ type: 'text', text } ] }, ...sub.messages.slice(1)] });   // a conversation each
  for (const [text, beta, kept] of [['client binding, exact beta', 'thinking-binding-controls-2026-08-01', true],
    ['client binding, no beta', undefined, false], ['client binding, lookalike beta', 'thinking-binding-controls-2026-08-01-preview', false]]) {
    n0 = seen.length;
    assert.equal((await post(b.port, JSON.stringify(own(text)), { headers: beta ? { 'anthropic-beta': beta } : {} })).status, 200);
    await sleep(50);
    const m = JSON.stringify(seen[n0].body.messages);
    assert.equal(m.includes(OWN), kept, `${text}: own thinking ${kept ? 'kept' : 'stripped'}`);
    assert.ok(!m.includes(SIG), `${text}: recorded summary thinking stripped`);
  }
  // the live configuration: BINDING_DIAG on, the proxy adds the beta itself, so a client-set drop_block is a net
  const c = await start('1');
  n0 = seen.length;
  assert.equal((await post(c.port, JSON.stringify(own('client binding, diag on')), { headers: { 'anthropic-beta': 'thinking-binding-controls-2026-08-01-preview' } })).status, 200);
  await sleep(50);
  const fwd = seen[n0];
  assert.ok(JSON.stringify(fwd.body.messages).includes(OWN), 'diag on: own thinking kept');
  assert.ok(!JSON.stringify(fwd.body.messages).includes(SIG), 'diag on: recorded summary thinking stripped');
  assert.equal(fwd.beta.split(',').map((x) => x.trim()).filter((x) => x === 'thinking-binding-controls-2026-08-01').length, 1, 'exactly one real beta token next to the lookalike');
});
