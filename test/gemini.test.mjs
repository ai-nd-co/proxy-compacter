import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyGeminiRule,
  GEMINI_READS_CALL_ID,
  GEMINI_SKIP_THOUGHT_SIGNATURE,
  geminiErrorType,
  geminiSessionKey,
  geminiToCanonical,
  geminiUsageToStandard,
  isGeminiGeneratePath,
  isGeminiMainThread,
  isGeminiSideRequest,
  unwrapAgyUserText,
} from '../src/gemini.mjs';
import { changedPaths, hubNameOf, isClientContinuation, overheadEstimate, projected, roleByHubName, RuleStore, skillFilesRead, usedFiles } from '../src/trigger.mjs';
import { chooseCut, resume2PrefixHash } from '../src/substitute.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function ccpaReq(contents, overrides = {}) {
  const baseReq = {
    systemInstruction: { role: 'user', parts: [{ text: 'System instructions.' }] },
    tools: [{
      functionDeclarations: [
        { name: 'read_file', description: 'Read a file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } },
        { name: 'edit_file', description: 'Edit a file' },
        { name: 'write_file', description: 'Write a file' },
        { name: 'run_command', description: 'Run a shell command' },
      ],
    }],
    labels: { cascade_id: '11111111-2222-3333-4444-555555555555' },
    sessionId: '987654321',
    contents,
  };
  return {
    project: 'test-project',
    requestId: 'agent/11111111-2222-3333-4444-555555555555/1700000000000/exec-1/5',
    requestType: 'agent',
    model: 'gemini-4-neon-high',
    userAgent: 'antigravity',
    ...overrides,
    request: { ...baseReq, ...(overrides.request || {}) },
  };
}

test('isGeminiGeneratePath matches CCPA and v1beta generate endpoints only', () => {
  assert.equal(isGeminiGeneratePath('/v1internal:streamGenerateContent?alt=sse'), true);
  assert.equal(isGeminiGeneratePath('/v1internal:generateContent'), true);
  assert.equal(isGeminiGeneratePath('/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse'), true);
  assert.equal(isGeminiGeneratePath('/v1beta/models/gemini-2.5-pro:generateContent'), true);
  assert.equal(isGeminiGeneratePath('/v1internal:loadCodeAssist'), false);
  assert.equal(isGeminiGeneratePath('/v1internal:fetchAvailableModels'), false);
  assert.equal(isGeminiGeneratePath('/v1/messages'), false);
});

test('isGeminiMainThread and isGeminiSideRequest classify CCPA vs direct v1beta chats accurately', () => {
  const c = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'hello' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nnext\n</USER_REQUEST>' }] },
  ];
  assert.equal(isGeminiMainThread(ccpaReq(c)), true);
  assert.equal(isGeminiSideRequest(ccpaReq(c)), false);
  assert.equal(isGeminiMainThread(ccpaReq(c, { requestType: 'checkpoint' })), false);
  assert.equal(isGeminiSideRequest(ccpaReq(c, { requestType: 'checkpoint' })), true);
  assert.equal(isGeminiMainThread(ccpaReq(c.slice(0, 2))), false);
  assert.equal(isGeminiMainThread(ccpaReq(c, { request: { tools: [] } })), false);
  // Direct v1beta works both with tools and for text-only / built-in-tool chats (Codex R1 #13)
  assert.equal(isGeminiMainThread({ contents: c }), true);
  assert.equal(isGeminiSideRequest({ contents: c }), false);
  assert.equal(isGeminiMainThread({ contents: c.slice(0, 2) }), false);
});

test('unwrapAgyUserText preserves inner whitespace, handles inline close tags, and runs in O(n)', () => {
  const raw = '<USER_REQUEST>\n  indented line\nmention </USER_REQUEST> inline\n  second line  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-01.\n</ADDITIONAL_METADATA>\n<SYSTEM_MESSAGE>\nTask completed.\n</SYSTEM_MESSAGE>';
  const blocks = unwrapAgyUserText(raw);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { type: 'text', text: '  indented line\nmention </USER_REQUEST> inline\n  second line  ' });
  assert.match(blocks[1].text, /^<system-reminder>\nThe current local time/);
  assert.match(blocks[2].text, /^<task-notification>\nTask completed/);
  // Unclosed tag stays verbatim (no loss)
  assert.deepEqual(unwrapAgyUserText('<USER_REQUEST>\nunclosed content'), [{ type: 'text', text: '<USER_REQUEST>\nunclosed content' }]);
  // Repeated tags performance sanity check (linear time)
  const many = '<USER_REQUEST>\nx\n</USER_REQUEST>\n'.repeat(2000);
  const t0 = performance.now();
  const out = unwrapAgyUserText(many);
  assert.equal(out.length, 2000);
  assert.ok(performance.now() - t0 < 500);
});

test('geminiToCanonical pairs ID-less tool calls in FIFO order, preserves args/media/fileData, and isolates model text', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-canon-'));
  const skillDir = path.join(tmpDir, '.claude', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skillPath, '---\nname: demo-skill\n---\nFollow demo rules.\n');

  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "demo-agy"\n\nStart work.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime1\n</ADDITIONAL_METADATA>' }, { fileData: { mimeType: 'application/pdf', fileUri: 'https://files.example/a.pdf' } }] },
    // ID-less parallel/sequential calls (Codex R1 #2)
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: skillPath } }, thoughtSignature: 'SIG_A' }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: '1: Follow demo rules.' } } }, { text: 'model side text' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c2', name: 'edit_file', args: { Path: '/tmp/work/app.mjs', Target: 'old', Replacement: 'new1' } }, thoughtSignature: 'SIG_B' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 'edit_file', response: { output: 'OK', extra: 1 }, parts: [{ text: 'extra part' }] } }] },
    { role: 'model', parts: [{ text: 'Edited app.mjs.', thoughtSignature: 'SIG_C' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nCheck status.\n</USER_REQUEST>' }] },
  ];
  const req1 = ccpaReq(contents);
  const canon1 = geminiToCanonical(req1);
  assert.equal(canon1.messages.length, contents.length);
  // ID-less read_file paired with its functionResponse!
  assert.equal(canon1.messages[1].content[0].id, canon1.messages[2].content[0].tool_use_id);
  // Model text alongside functionResponse is wrapped as system-reminder, never bare user text (Codex R1 #9)
  assert.match(canon1.messages[2].content[1].text, /^<system-reminder>\nmodel side text/);
  // Edit args preserved -> different replacement produces a different prefix hash (Codex R1 #3)
  const contentsDiffEdit = structuredClone(contents);
  contentsDiffEdit[3].parts[0].functionCall.args.Replacement = 'new2';
  assert.notEqual(
    resume2PrefixHash(canon1.messages, 6, 1),
    resume2PrefixHash(geminiToCanonical(ccpaReq(contentsDiffEdit)).messages, 6, 1),
  );
  // fileData preserved in canonical message (Codex R1 #3)
  assert.equal(canon1.messages[0].content.some((b) => b.source?.type === 'gemini_file_data'), true);
  // Full tool schemas kept in canonical.tools so overheadEstimate includes parameters (Codex R1 #7)
  assert.ok(overheadEstimate(canon1) > 40);
  // Standard trigger helpers work on ID-less calls
  assert.deepEqual(changedPaths(canon1.messages), ['/tmp/work/app.mjs']);
  assert.ok(usedFiles(canon1.messages).includes(skillPath));
  const skills = skillFilesRead(canon1.messages, [tmpDir]);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, 'demo-skill');

  // Mutating thoughtSignature in earlier turns does NOT break prefix hash matching
  const contents2 = structuredClone(contents);
  contents2[1].parts[0].thoughtSignature = 'DIFFERENT_SIG_AFTER_MODEL_SWITCH';
  delete contents2[5].parts[0].thoughtSignature;
  assert.equal(
    resume2PrefixHash(canon1.messages, 6, 1),
    resume2PrefixHash(geminiToCanonical(ccpaReq(contents2)).messages, 6, 1),
  );

  // Direct Gemini text is NOT unwrapped by the AGY XML parser (Codex R1 #9)
  const directBody = { contents: [{ role: 'user', parts: [{ text: '<USER_REQUEST>\nliteral\n</USER_REQUEST>' }] }] };
  assert.equal(geminiToCanonical(directBody).messages[0].content[0].text, '<USER_REQUEST>\nliteral\n</USER_REQUEST>');

  const cut = chooseCut(canon1.messages, null, 0.5);
  assert.ok(cut && cut.keepHead === 1 && cut.cut >= 1 && cut.cut < contents.length - 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('geminiSessionKey partitions protocol/project, ignores volatile metadata, and gates CONTEXT_SUMMARY to gemini', () => {
  const c1a = [{ role: 'user', parts: [{ text: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nt=1\n</ADDITIONAL_METADATA>' }] }];
  const c1b = [{ role: 'user', parts: [{ text: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nt=2\n</ADDITIONAL_METADATA>' }] }];
  const r1a = ccpaReq(c1a);
  const r1b = ccpaReq(c1b);
  const k1a = geminiSessionKey(r1a, geminiToCanonical(r1a));
  const k1b = geminiSessionKey(r1b, geminiToCanonical(r1b));
  assert.equal(k1a, k1b, 'volatile ADDITIONAL_METADATA must not rotate session key');
  assert.match(k1a, /^gemini-ccpa-[0-9a-f]{8}-11111111-2222-3333-4444-555555555555-[0-9a-f]{10}$/);

  // Different CCPA project gets a distinct session key (Codex R1 #1)
  const rProj2 = ccpaReq(c1a, { project: 'other-project' });
  assert.notEqual(k1a, geminiSessionKey(rProj2, geminiToCanonical(rProj2)));

  // CONTEXT_SUMMARY rotates key AND is recognized ONLY for gemini protocol, never Anthropic (Codex R1 #12)
  const c2 = [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>\nThe following is a summary.\n</CONTEXT_SUMMARY>' }] }];
  const r2 = ccpaReq(c2);
  const canon2 = geminiToCanonical(r2);
  assert.notEqual(k1a, geminiSessionKey(r2, canon2));
  assert.equal(isClientContinuation(canon2.messages[0], 'gemini'), true);
  assert.equal(isClientContinuation(canon2.messages[0]), false);
  assert.equal(isClientContinuation(canon2.messages[0], 'anthropic'), false);

  // Path traversal in cascade_id falls back to safe 'anon'
  const bad = ccpaReq(c1a, { requestId: 'bad', request: { labels: { cascade_id: '../etc/passwd' }, sessionId: '../bad' } });
  assert.match(geminiSessionKey(bad, geminiToCanonical(bad)), /^gemini-ccpa-[0-9a-f]{8}-anon-[0-9a-f]{10}$/);
});

test('RuleStore isolates gemini rules from Anthropic and across distinct gemini sessions (Codex R1 #1)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-iso-'));
  const store = new RuleStore(tmpDir, () => {});
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'same opener' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
  ];
  const hash = resume2PrefixHash(msgs, 3, 1);
  const rule = { prefixLen: 3, keepHead: 1, prefixHash: hash, prefixCanon: 'resume2', summary: 'S' };
  store.publish('gemini-ccpa-aaaaaaaa-sess1-1234567890', { ...rule });
  assert.ok(store.matchAny(msgs, 'gemini-ccpa-aaaaaaaa-sess1-1234567890'), 'own gemini session matches');
  assert.equal(store.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null, 'other gemini session must not borrow');
  assert.equal(store.matchAny(msgs, 'anthropic-sess-1234567890'), null, 'Anthropic session must not match gemini rule');

  // Reverse direction: gemini session must not match an Anthropic rule
  store.publish('anthropic-sess-1234567890', { ...rule });
  assert.equal(store.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null, 'gemini session must not borrow Anthropic rule');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('hubNameOf and roleByHubName resolve AGY hub header and -agy fallback safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-role-'));
  const roleDir = path.join(tmpDir, 'prompts', 'tracks');
  fs.mkdirSync(roleDir, { recursive: true });
  const baseRole = path.join(roleDir, 'sample-track.md');
  fs.writeFileSync(baseRole, '# Sample track guide\n');

  const req = ccpaReq([
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "sample-track-agy"\n\nHello.\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'Hi' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "spoofed-track"\n</USER_REQUEST>' }] },
  ]);
  const canon = geminiToCanonical(req);
  assert.equal(hubNameOf(canon), 'sample-track-agy');
  assert.deepEqual(roleByHubName(canon, { roleDir, pin: /\/prompts\/tracks\/[^/]+\.md$/, readRoots: [tmpDir] }), [fs.realpathSync(baseRole)]);

  const spoofReq = ccpaReq([
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nNormal opening prompt\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'ok' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "sample-track-agy"\n</USER_REQUEST>' }] },
  ]);
  assert.equal(hubNameOf(geminiToCanonical(spoofReq)), null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('applyGeminiRule handles CCPA synthetic reads with line ranges, direct v1beta text reads, fileData, and projected() accuracy', () => {
  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nHub instructions & opener\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'Old answer 1', thoughtSignature: 'OLD_SIG_1' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nOld user 2\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ functionCall: { id: 'tail_fc', name: 'read_file', args: { Path: '/tmp/tail.txt' } }, thoughtSignature: 'TAIL_SIG_KEEP' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'tail_fc', name: 'read_file', response: { output: 'tail output' } } }] },
    { role: 'model', parts: [{ text: 'Tail answer', thoughtSignature: 'TAIL_SIG_TEXT' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nLatest question\n</USER_REQUEST>' }] },
  ];
  const req = ccpaReq(contents);
  const rule = {
    keepHead: 1,
    prefixLen: 3,
    summary: '<compacted-history>Summary of turns 1-2</compacted-history>',
    changedFiles: ['/tmp/work/file1.mjs'],
    skills: [{ name: 'demo', text: 'Demo skill body' }],
    reads: [{ input: { file_path: '/tmp/role.md', offset: 10, limit: 20 }, text: '10\t# Role' }],
    attachments: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=', _geminiPart: { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=', displayName: 'shot.png' } } } },
      { type: 'document', source: { type: 'gemini_file_data', media_type: 'application/pdf', file_uri: 'https://files.example/doc.pdf' } },
    ],
  };
  const out1 = applyGeminiRule(req, rule);
  const out2 = applyGeminiRule(req, rule);
  assert.equal(JSON.stringify(out1), JSON.stringify(out2));

  const c = out1.request.contents;
  assert.equal(c[0].parts[0].text, contents[0].parts[0].text);
  assert.equal(c[0].parts[1].text, rule.summary);
  assert.ok(c[0].parts.some((p) => p.inlineData?.displayName === 'shot.png'));
  assert.ok(c[0].parts.some((p) => p.fileData?.fileUri === 'https://files.example/doc.pdf'));
  assert.equal(c[1].parts[1].functionCall.id, `${GEMINI_READS_CALL_ID}1`);
  assert.deepEqual(c[1].parts[1].functionCall.args, { Path: '/tmp/role.md', StartLine: 10, EndLine: 29 });
  assert.equal(c[1].parts[1].thoughtSignature, GEMINI_SKIP_THOUGHT_SIGNATURE);
  assert.deepEqual(c.slice(3), contents.slice(3));

  // Direct v1beta (even if it declares a tool named read_file) uses text replay, never AGY model-role functionResponse (Codex R1 #6)
  const directReq = { tools: [{ functionDeclarations: [{ name: 'read_file' }] }], contents };
  const outDirect = applyGeminiRule(directReq, rule);
  assert.equal(outDirect.contents.length, 1 + contents.slice(3).length);
  assert.ok(outDirect.contents[0].parts.some((p) => p.text?.includes('=== File: /tmp/role.md ===')));

  // projected() uses the Gemini projection so growth guard sees text-replayed reads (Codex R1 #7)
  const directCanon = geminiToCanonical(directReq);
  const proj = projected(directCanon, rule);
  assert.ok(JSON.stringify(proj).includes('=== File: /tmp/role.md ==='));
});

test('geminiUsageToStandard and geminiErrorType parse Gemini payloads safely', () => {
  assert.deepEqual(geminiUsageToStandard({
    promptTokenCount: 15000,
    cachedContentTokenCount: 12000,
    candidatesTokenCount: 250,
    thoughtsTokenCount: 80,
  }), {
    input_tokens: 3000,
    cache_read_input_tokens: 12000,
    cache_creation_input_tokens: 0,
    output_tokens: 250,
    thoughts_tokens: 80,
  });
  assert.equal(geminiUsageToStandard({ promptTokenCount: 0 }), null);
  assert.equal(geminiErrorType(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'secret prompt leak' } })), 'INVALID_ARGUMENT');
  assert.equal(geminiErrorType(JSON.stringify([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }])), 'RESOURCE_EXHAUSTED');
  assert.equal(geminiErrorType('not json'), 'unknown');
});

test('proxy.mjs end-to-end CCPA pass-through, checkpoint bypass, multi-line/gzip SSE usage, substitution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-e2e-'));
  const storeDir = path.join(tmpDir, 'store');
  const usageLog = path.join(tmpDir, 'usage.jsonl');
  const fakeCompactor = path.join(tmpDir, 'fake-compactor.mjs');
  fs.writeFileSync(fakeCompactor, `
    export async function compactWithEnv(span) {
      return { summary: '<compacted-history>FAKE_GEMINI_SUMMARY span=' + span.length + '</compacted-history>', stats: { calls: 1 } };
    }
  `, { mode: 0o600 });

  const seenUpstream = [];
  let promptTokensNext = 50_000;
  let sendGzipNext = false;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      seenUpstream.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      if (req.url === '/v1internal:loadCodeAssist') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ cloudaicompanionProject: 'test-project' }));
        return;
      }
      const ev = {
        response: {
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: promptTokensNext, cachedContentTokenCount: Math.floor(promptTokensNext * 0.8), candidatesTokenCount: 12 },
        },
      };
      // Multi-line SSE data event (Codex R1 #11)
      const jsonPretty = JSON.stringify(ev, null, 2);
      const ssePayload = jsonPretty.split('\n').map((l) => `data: ${l}`).join('\n') + '\n\n';
      if (sendGzipNext) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.from(ssePayload)));
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(ssePayload);
      }
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const proxyPort = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));

  const proxy = spawn(process.execPath, [path.join(ROOT, 'src', 'proxy.mjs')], {
    env: {
      ...process.env,
      PORT: String(proxyPort),
      UPSTREAM: `http://127.0.0.1:${upPort}`,
      STORE_DIR: storeDir,
      USAGE_LOG: usageLog,
      COMPACTOR: fakeCompactor,
      COMPACT_TRIGGER: '40000',
      COMPACT_FRACTION: '0.5',
      COMPACT_HARD_CAP: '100000',
      COMPACT_MIN_SPAN: '10',
      COMPACT_READS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let proxyErr = '';
  proxy.stderr.on('data', (d) => { proxyErr += d.toString(); });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('proxy start timeout: ' + proxyErr)), 5000);
    proxy.stderr.on('data', () => { if (proxyErr.includes(`proxy on 127.0.0.1:${proxyPort}`)) { clearTimeout(t); resolve(); } });
  });

  const post = (urlPath, obj, extraHeaders = {}) => fetch(`http://127.0.0.1:${proxyPort}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token', ...extraHeaders },
    body: JSON.stringify(obj),
  });

  try {
    // 1) Non-generate CCPA call passes through untouched
    const r0 = await post('/v1internal:loadCodeAssist', { metadata: {} });
    assert.equal(r0.status, 200);
    assert.equal(seenUpstream.at(-1).url, '/v1internal:loadCodeAssist');

    // 2) Main agent request with Content-Encoding: identity crossing trigger (50k > 40k) + gzip SSE response
    const bigPad = 'x'.repeat(2000);
    const contents = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nHub opener\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: `Turn 1 ${bigPad}`, thoughtSignature: 'SIG1' }] },
      { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn 2 ${bigPad}\n</USER_REQUEST>` }] },
      { role: 'model', parts: [{ text: `Turn 2 answer ${bigPad}`, thoughtSignature: 'SIG2' }] },
      { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn 3 ${bigPad}\n</USER_REQUEST>` }] },
      { role: 'model', parts: [{ text: `Turn 3 answer ${bigPad}`, thoughtSignature: 'SIG3' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTurn 4 question\n</USER_REQUEST>' }] },
    ];
    sendGzipNext = true;
    const r1 = await post('/v1internal:streamGenerateContent?alt=sse', ccpaReq(contents), { 'content-encoding': 'identity' });
    assert.equal(r1.status, 200);
    await r1.text();
    sendGzipNext = false;

    const deadline = Date.now() + 5000;
    while (!proxyErr.includes('rule saved') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(proxyErr.includes('rule saved'), 'expected background compaction rule saved:\n' + proxyErr);

    // 3) CCPA checkpoint with the EXACT SAME matching history must NOT be substituted (Codex R1 #4)
    const ckMatching = ccpaReq(contents, { requestType: 'checkpoint' });
    const rCk = await post('/v1internal:streamGenerateContent?alt=sse', ckMatching);
    assert.equal(rCk.status, 200);
    await rCk.text();
    assert.equal(seenUpstream.at(-1).body.request.contents.length, contents.length, 'checkpoint must bypass substitution');

    // 4) Next agent request with appended turn applies the saved rule cleanly
    promptTokensNext = 12_000;
    const contentsNext = [
      ...contents,
      { role: 'model', parts: [{ text: 'Turn 4 answer', thoughtSignature: 'SIG4_TAIL' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTurn 5 question\n</USER_REQUEST>' }] },
    ];
    const r2 = await post('/v1internal:streamGenerateContent?alt=sse', ccpaReq(contentsNext));
    assert.equal(r2.status, 200);
    await r2.text();

    const sent = seenUpstream.at(-1).body.request.contents;
    assert.ok(sent.length < contentsNext.length, `expected compacted contents (${sent.length} < ${contentsNext.length})`);
    assert.equal(sent[0].parts[0].text, contents[0].parts[0].text);
    assert.ok(sent[0].parts.some((p) => p.text?.includes('FAKE_GEMINI_SUMMARY')));
    assert.equal(sent.at(-2).parts[0].thoughtSignature, 'SIG4_TAIL');

    const logLines = fs.readFileSync(usageLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const appliedEntry = logLines.find((e) => e.applied);
    assert.ok(appliedEntry, 'expected applied entry in usage log');
    assert.equal(appliedEntry.usage.input_tokens + appliedEntry.usage.cache_read_input_tokens, 12_000);
  } finally {
    proxy.kill('SIGTERM');
    await new Promise((r) => proxy.once('exit', r));
    upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
