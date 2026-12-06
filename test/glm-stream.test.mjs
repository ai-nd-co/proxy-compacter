import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compact, glmUnavailable, resetGlmFallback } from '../src/compactor.mjs';

// Every GLM call is streamed (stream: true): Node's fetch (undici) cuts a response whose headers take longer than 300 s,
// shorter than COMPACT_GLM_TIMEOUT_MS, and a non-streamed GLM answer sends its headers only when it is complete
// (2026-11-24: UND_ERR_HEADERS_TIMEOUT at 323 s). The streamed answer is assembled into the message a non-streamed call
// returns. No network: a fake fetch, or a server on 127.0.0.1.
beforeEach(() => resetGlmFallback());

const span = () => [{ role: 'user', content: 'head' }, { role: 'user', content: 'ask' },
  { role: 'assistant', content: [{ type: 'text', text: 'd'.repeat(3000) }] }];
const notesFor = (body, line = 'notes') => [...body.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)]
  .map((m) => `=== NOTES ${m[1]} ===\n${line}\n- ${'detail '.repeat(40)}`).join('\n');

// the SSE events of one answer, as the Anthropic Messages API streams it; the text arrives in several deltas
function sseEvents(text, { thinking = 'think '.repeat(50), model = 'glm-5.4', usage0, usage1, stop = 'end_turn' } = {}) {
  const half = Math.floor(text.length / 2);
  return [
    ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model, content: [], stop_reason: null,
      stop_sequence: null, usage: usage0 ?? { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 1 } } }],
    ['ping', { type: 'ping' }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.slice(0, 40) } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.slice(40) } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(0, half) } }],
    ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(half) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null },
      usage: usage1 ?? { input_tokens: 0, output_tokens: 900, output_tokens_details: { thinking_tokens: 600 } } }],
    ['message_stop', { type: 'message_stop' }],
  ];
}
const sseText = (events) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
// a fetch Response that streams `chunks` (strings), one per tick, as text/event-stream
function sseResponse(chunks) {
  const enc = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream({ async pull(c) { await new Promise((r) => setImmediate(r)); if (i < chunks.length) c.enqueue(enc.encode(chunks[i++])); else c.close(); } });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
// the same answer, non-streamed
const jsonAnswer = (text, { thinking = 'think '.repeat(50) } = {}) => ({ ok: true, status: 200, async json() {
  return { id: 'm1', type: 'message', role: 'assistant', model: 'glm-5.4', stop_reason: 'end_turn', stop_sequence: null,
    content: [{ type: 'thinking', thinking, signature: 'sig' }, { type: 'text', text }],
    usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 900, output_tokens_details: { thinking_tokens: 600 } } };
} });
const callLines = (logs) => logs.filter((l) => / GLM call \d/.test(l)).map((l) => l.replace(/, [\d.]+ s, /, ', T s, '));

test('the request asks for a stream, and the streamed answer gives the same notes and the same cost line as the JSON one', async () => {
  const run = async (respond) => {
    const bodies = [], logs = [];
    const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1,
      async fetch(url, init) { const b = JSON.parse(init.body); bodies.push(b); return respond(b); } };
    const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    return { r, bodies, logs };
  };
  // split mid-event and with CRLF line ends: the reader joins chunks and handles both
  const streamed = await run((b) => {
    const s = sseText(sseEvents(notesFor(b, 'STREAMED-SAME')));
    return sseResponse([s.slice(0, 37), s.slice(37, 400).replace(/\n/g, '\r\n'), s.slice(400)]);
  });
  const plain = await run((b) => jsonAnswer(notesFor(b, 'STREAMED-SAME')));
  assert.equal(streamed.bodies[0].stream, true, 'stream: true is sent');
  assert.equal(streamed.r.summary, plain.r.summary, 'same notes');
  assert.match(streamed.r.summary, /STREAMED-SAME/);
  assert.deepEqual(callLines(streamed.logs), callLines(plain.logs), 'the same per-call cost line');
  // the cost line as the call returns, then its outcome (efficiency audit, finding 9)
  assert.match(callLines(streamed.logs)[0], /GLM call 1 glm-5\.4: 1200 in \(300 cached\) \/ 900 out \(thinking 600, text 300; .*stop end_turn, T s, outcome pending$/);
  assert.match(callLines(streamed.logs)[1], /GLM call 1 outcome: used$/);
  assert.deepEqual(streamed.r.stats.glm, plain.r.stats.glm, 'the same totals');
});

// z.ai's own shape (probe 2026-11-24): message_start counts 0 in / 0 out, message_delta carries every count, no
// output_tokens_details (its non-streamed answer has none either)
test('z.ai\'s stream (counts only in message_delta, no thinking count) gives the counts, thinking estimated as in JSON', async () => {
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) { return sseResponse([sseText(sseEvents(notesFor(JSON.parse(init.body)), { usage0: { input_tokens: 0, output_tokens: 0 },
      usage1: { input_tokens: 1200, output_tokens: 500, cache_read_input_tokens: 300, server_tool_use: { web_search_requests: 0 }, service_tier: 'standard' } }))]); } };
  await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  const line = callLines(logs)[0];
  assert.match(line, /: 1200 in \(300 cached\) \/ 500 out \(thinking \d+ est, text \d+;/, line);
});

test('a streamed max_tokens stop is handled as the same stop in JSON', async () => {
  const run = async (respond) => {
    let n = 0;
    const logs = [];
    const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 3, retryBaseMs: 1,
      async fetch(url, init) { n++; return respond(JSON.parse(init.body), n); } };
    const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    return { n, summary: r.summary, lines: callLines(logs) };
  };
  const text = (b, n) => notesFor(b, n === 1 ? 'cut' : 'whole');
  const streamed = await run((b, n) => sseResponse([sseText(sseEvents(text(b, n), { stop: n === 1 ? 'max_tokens' : 'end_turn' }))]));
  const plain = await run((b, n) => { const a = jsonAnswer(text(b, n)); return { ...a, async json() { return { ...(await a.json()), stop_reason: n === 1 ? 'max_tokens' : 'end_turn' }; } }; });
  assert.deepEqual(streamed, plain);
  assert.match(streamed.lines[0], /stop max_tokens/);
});

test('an SSE error event is the HTTP error it stands for: overloaded on the primary goes to the fallback', async () => {
  const models = [], logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'SECRET-KEY', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      models.push(b.model);
      if (b.model === 'glm-5.4') {
        const ev = sseEvents('x');
        return sseResponse([sseText([ev[0], ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded SECRET-KEY' } }]])]);
      }
      return sseResponse([sseText(sseEvents(notesFor(b, 'from fallback'), { model: 'glm-5.3' }))]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  assert.match(r.summary, /from fallback/);
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 529 \(overloaded_error\)\); retrying this call on glm-5\.3/.test(x)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('SECRET-KEY'), 'the key never reaches a line');
});

test('a stream that ends before message_stop is a broken connection: retried on the other model', async () => {
  const models = [], logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      models.push(b.model);
      const ev = sseEvents(notesFor(b, b.model));
      return sseResponse([sseText(b.model === 'glm-5.4' ? ev.slice(0, -2) : ev)]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3']);
  assert.match(r.summary, /glm-5\.3/);
  assert.ok(logs.some((x) => /GLM call 1a glm-5\.4: \? in \/ \? out .*Error GLM_STREAM_INCOMPLETE, .* s, discarded \(Error GLM_STREAM_INCOMPLETE; retried on the other model\)$/.test(x)), logs.join('\n'));
});

// one call on glm-5.4 that `broken(body)` answers (an SSE body string), then the fallback with whole notes
async function brokenThenFallback(broken) {
  const models = [], logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      models.push(b.model);
      return sseResponse([b.model === 'glm-5.4' ? broken(b) : sseText(sseEvents(notesFor(b, 'FALLBACK-WHOLE'), { model: 'glm-5.3' }))]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  return { r, models, logs };
}

test('a stream that loses part of the answer is never used: unreadable delta, delta for no block, block open at stop, no closing blank line', async () => {
  const cases = {
    'unreadable delta': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL'))).replace(/("type":"text_delta","text":")/, '{broken $1'),
    'delta for no open block': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL')).filter(([e, d]) => !(e === 'content_block_start' && d.index === 1))),
    'block open at message_stop': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL')).filter(([e, d]) => !(e === 'content_block_stop' && d.index === 1))),
    'message_stop without its blank line': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL'))).replace(/\n\n$/, ''),
    'text_delta without its text': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL'))).replace(/("type":"text_delta"),"text":"[^"]*"/, '$1'),
    'message_delta lost (no stop_reason)': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL')).filter(([e]) => e !== 'message_delta')),
    'block index out of sequence (huge)': (b) => sseText(sseEvents(notesFor(b, 'PARTIAL'))).replace(/"index":1\b/g, '"index":4000000000'),
  };
  for (const [name, broken] of Object.entries(cases)) {
    resetGlmFallback();
    const { r, models, logs } = await brokenThenFallback(broken);
    assert.deepEqual(models, ['glm-5.4', 'glm-5.3'], name);
    assert.match(r.summary, /FALLBACK-WHOLE/, name);
    assert.doesNotMatch(r.summary, /PARTIAL/, name);
    assert.ok(logs.some((x) => /GLM call 1a glm-5\.4: .*discarded \(Error GLM_STREAM_INCOMPLETE; retried on the other model\)$/.test(x)), `${name}\n${logs.join('\n')}`);
  }
});

test('SSE framing: CR-only and CRLF line ends, CR/LF split across chunks, comments, data on several lines', async () => {
  const run = async (frame) => {
    const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1,
      async fetch(url, init) { return sseResponse(frame(sseEvents(notesFor(JSON.parse(init.body), 'FRAMED')))); } };
    return (await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: () => {} })).summary;
  };
  // data split over two lines: JSON allows the newline the lines are joined with
  const twoLine = (events) => events.map(([e, d]) => `: comment\nevent: ${e}\ndata: ${JSON.stringify(d).replace(/,"/, ',\ndata: "')}\n\n`).join('');
  const crOnly = await run((ev) => [twoLine(ev).replace(/\n/g, '\r')]);
  const crlfSplit = await run((ev) => {
    const s = twoLine(ev).replace(/\n/g, '\r\n');
    const cuts = [...s.matchAll(/\r\n/g)].map((m) => m.index + 1);   // between every CR and its LF
    return cuts.map((c, k) => s.slice(k ? cuts[k - 1] : 0, c)).concat(s.slice(cuts.at(-1)));
  });
  const plain = await run((ev) => [sseText(ev)]);
  assert.match(plain, /FRAMED/);
  assert.equal(crOnly, plain);
  assert.equal(crlfSplit, plain);
});

test('a response cannot pollute Object.prototype or bypass the fallback through odd keys', async () => {
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      if (b.model === 'glm-5.4') return sseResponse([sseText([sseEvents('x')[0], ['error', { type: 'error', error: { type: 'toString', message: 'odd' } }]])]);
      const usage1 = JSON.parse('{"input_tokens":1200,"output_tokens":900,"__proto__":{"polluted":1},"output_tokens_details":{"__proto__":{"polluted":2},"thinking_tokens":600}}');
      const ev = sseEvents(notesFor(b, 'SAFE'), { model: 'glm-5.3', usage1 });
      ev[ev.length - 2][1].delta = JSON.parse('{"stop_reason":"end_turn","__proto__":{"polluted":3}}');
      return sseResponse([sseText(ev)]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.equal(({}).polluted, undefined, 'Object.prototype untouched');
  assert.match(r.summary, /SAFE/);
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 500 \(\w*_?error\)|glm-5\.4 unavailable \(HTTP 500\)/.test(x)), logs.join('\n'));
  assert.ok(logs.some((x) => /GLM call 1 glm-5\.3: 1200 in \(300 cached\) \/ 900 out \(thinking 600, text 300;/.test(x)), logs.join('\n'));
});

test('an error event that echoes the key with \\u escapes never puts the key in a line (retry path)', async () => {
  const key = 'sk-SECRETKEY123';
  const escaped = key.replace(/S/g, '\\u0053');
  const logs = [];
  let n = 0;
  const glm = { baseUrl: 'https://stub.invalid', apiKey: key, model: 'glm-5.4', attempts: 2, retryBaseMs: 1,
    async fetch(url, init) {
      n++;
      if (n === 1) return sseResponse([`event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"bad key ${escaped}"}}\n\n`]);
      return sseResponse([sseText(sseEvents(notesFor(JSON.parse(init.body), 'RETRIED')))]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.match(r.summary, /RETRIED/);
  assert.ok(logs.some((x) => /retry 1 in .*GLM HTTP 529/.test(x)), logs.join('\n'));
  assert.ok(!logs.join('\n').includes(key) && !logs.join('\n').includes(escaped), logs.join('\n'));
});

test('a final event ended by a lone CR is used at once, with the body still open (no wait for one more byte)', { timeout: 5000 }, async () => {
  const enc = new TextEncoder();
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const s = sseText(sseEvents(notesFor(JSON.parse(init.body), 'CR-FINAL'))).replace(/\n/g, '\r');
      // the whole answer, then the body stays open: only our deadline (60 s) could end it
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(s)); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    } };
  const t0 = Date.now();
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, glmTimeoutMs: 60000, log: () => {} });
  assert.match(r.summary, /CR-FINAL/);
  assert.ok(Date.now() - t0 < 3000);
});

test('the key never reaches a line through an error event or usage: short-lived echoes, quotes, strings in usage', async () => {
  const key = 'k"ey\\1';   // short, with a quote and a backslash: neither literal nor JSON-escaped redaction would catch it
  const logs = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: key, model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      if (b.model === 'glm-5.4') {
        // a 400 whose message says the model does not exist: still the fallback, with no provider text kept
        return sseResponse([sseText([sseEvents('x')[0], ['error', { type: 'error', error: { type: 'invalid_request_error', message: `model glm-5.4 does not exist; key ${key}` } }]])]);
      }
      return sseResponse([sseText(sseEvents(notesFor(b, 'KEYSAFE'), { model: 'glm-5.3', usage1: { input_tokens: key, output_tokens: 900, service_tier: key } }))]);
    } };
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
  assert.match(r.summary, /KEYSAFE/);
  assert.ok(logs.some((x) => /glm-5\.4 unavailable \(HTTP 400 \(invalid_request_error\)\); retrying this call on glm-5\.3/.test(x)), logs.join('\n'));
  const all = logs.join('\n');
  for (const form of [key, JSON.stringify(key).slice(1, -1), 'ey\\1']) assert.ok(!all.includes(form), `${form}\n${all}`);
});

test('UND_ERR_HEADERS_TIMEOUT and UND_ERR_BODY_TIMEOUT stay availability failures (the fallback answers)', async () => {
  for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
    resetGlmFallback();
    const err = () => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    assert.equal(glmUnavailable({ thrown: err() }), true, code);
    const logs = [];
    const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.4', fallbackModel: 'glm-5.3', attempts: 1, retryBaseMs: 1,
      async fetch(url, init) { const b = JSON.parse(init.body); if (b.model === 'glm-5.4') throw err(); return sseResponse([sseText(sseEvents(notesFor(b, 'fb'), { model: 'glm-5.3' }))]); } };
    const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, log: (x) => logs.push(x) });
    assert.match(r.summary, /fb/);
    assert.ok(logs.some((x) => new RegExp(`glm-5\\.4: \\? in / \\? out .*TypeError ${code}, .* s, discarded \\(TypeError ${code}; retried on the other model\\)$`).test(x)), logs.join('\n'));
  }
});

// --- real fetch over a socket, with undici's 300 s defaults scaled down to 300 ms -------------------------------------
// The Agent class is Node's own (undici is not importable in Node 22): the global dispatcher fetch creates on first use.
async function shortDefaultsFetch(port) {
  await fetch(`http://127.0.0.1:${port}/warm`).then((r) => r.text()).catch(() => {});
  const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor;
  assert.ok(Agent, 'the global dispatcher exists after a fetch');
  const dispatcher = new Agent({ headersTimeout: 300, bodyTimeout: 300 });
  return { dispatcher, fetch: (u, init) => fetch(u, { ...init, dispatcher }) };
}
// GLM thinking `thinkMs` before it answers: a non-streamed request gets its headers only then; a streamed one gets
// them at once and a ping every 100 ms (as z.ai sends while thinking)
function slowGlm(thinkMs, { forever = false } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === '/warm') { res.end('ok'); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const b = JSON.parse(raw);
      const answer = sseEvents(notesFor(b, 'SLOW-BUT-WHOLE'));
      if (!b.stream) {
        setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ content: [{ type: 'text', text: notesFor(b) }], stop_reason: 'end_turn', usage: {} })); }, thinkMs);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseText(answer.slice(0, 1)));
      const ping = setInterval(() => res.write(sseText([['ping', { type: 'ping' }]])), 100);
      res.on('close', () => clearInterval(ping));
      if (!forever) setTimeout(() => { clearInterval(ping); res.end(sseText(answer.slice(1))); }, thinkMs);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

test('a call that thinks longer than undici\'s headers/body timeouts is not cut: it waits up to glmTimeoutMs', { timeout: 15000 }, async (t) => {
  const server = await slowGlm(1200);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const short = await shortDefaultsFetch(port);
  t.after(() => short.dispatcher.close());
  // positive control: the scaled-down default does cut the same wait when the call is not streamed
  await assert.rejects(short.fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: JSON.stringify({ messages: [{ content: '' }] }) }),
    (e) => e?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT');
  const logs = [];
  const glm = { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1, fetch: short.fetch };
  const t0 = Date.now();
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, glmTimeoutMs: 10000, log: (x) => logs.push(x) });
  assert.ok(Date.now() - t0 >= 1200, 'it waited for the whole answer');
  assert.match(r.summary, /SLOW-BUT-WHOLE/);
  assert.match(callLines(logs)[0], /GLM call 1 glm-5\.4: 1200 in \(300 cached\) \/ 900 out .*stop end_turn, T s, outcome pending$/);
  assert.match(callLines(logs)[1], /GLM call 1 outcome: used$/);
});

test('our own deadline still covers the whole streamed call: a stream that never ends times out at glmTimeoutMs', { timeout: 10000 }, async (t) => {
  const server = await slowGlm(0, { forever: true });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const logs = [];
  const glm = { baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'glm-5.4', attempts: 1, retryBaseMs: 1 };
  const t0 = Date.now();
  const r = await compact({ messages: span(), keepHead: 1, cut: 3, glm, glmTimeoutMs: 700, totalTimeoutMs: 0, log: (x) => logs.push(x) }).catch((e) => ({ err: e }));
  const took = Date.now() - t0;
  assert.ok(took >= 700 && took < 5000, `ended at the deadline (${took} ms)`);
  assert.ok(logs.some((x) => /GLM call 1 outcome: discarded \(timeout\)$/.test(x)) || /exceeded 700ms/.test(r.err?.message ?? ''), logs.join('\n'));
});
