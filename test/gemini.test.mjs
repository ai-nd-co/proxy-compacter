import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  unwrapAgyUserText,
} from '../src/gemini.mjs';
import { changedPaths, hubNameOf, isClientContinuation, pinnedPaths, roleByHubName, skillFilesRead, usedFiles } from '../src/trigger.mjs';
import { chooseCut, resume2PrefixHash } from '../src/substitute.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function ccpaReq(contents, overrides = {}) {
  return {
    project: 'test-project',
    requestId: 'agent/11111111-2222-3333-4444-555555555555/1700000000000/exec-1/5',
    requestType: 'agent',
    model: 'gemini-4-neon-high',
    userAgent: 'antigravity',
    request: {
      systemInstruction: { role: 'user', parts: [{ text: 'System instructions.' }] },
      tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'edit_file' }, { name: 'write_file' }, { name: 'run_command' }] }],
      labels: { cascade_id: '11111111-2222-3333-4444-555555555555' },
      sessionId: '987654321',
      contents,
      ...(overrides.request || {}),
    },
    ...overrides,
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

test('isGeminiMainThread distinguishes agent turns from checkpoint side calls', () => {
  const c = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'hello' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nnext\n</USER_REQUEST>' }] },
  ];
  assert.equal(isGeminiMainThread(ccpaReq(c)), true);
  assert.equal(isGeminiMainThread(ccpaReq(c, { requestType: 'checkpoint' })), false);
  assert.equal(isGeminiMainThread(ccpaReq(c.slice(0, 2))), false);
  assert.equal(isGeminiMainThread(ccpaReq(c, { request: { contents: c, tools: [] } })), false);
  // Direct v1beta (no outer request envelope)
  assert.equal(isGeminiMainThread({
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    contents: c,
  }), true);
});

test('unwrapAgyUserText separates user requests from harness metadata and notifications', () => {
  const raw = '<USER_REQUEST>\nPlease fix the bug.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-01.\n</ADDITIONAL_METADATA>\n<SYSTEM_MESSAGE>\nTask completed.\n</SYSTEM_MESSAGE>';
  const blocks = unwrapAgyUserText(raw);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { type: 'text', text: 'Please fix the bug.' });
  assert.match(blocks[1].text, /^<system-reminder>\nThe current local time/);
  assert.match(blocks[2].text, /^<task-notification>\nTask completed/);
  // Unclosed tag stays verbatim (no loss)
  const unclosed = unwrapAgyUserText('<USER_REQUEST>\nunclosed content');
  assert.deepEqual(unclosed, [{ type: 'text', text: '<USER_REQUEST>\nunclosed content' }]);
});

test('geminiToCanonical preserves 1-to-1 indices, maps AGY tools, and ignores thoughtSignature for hashing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-canon-'));
  const skillDir = path.join(tmpDir, '.claude', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skillPath, '---\nname: demo-skill\n---\nFollow demo rules.\n');

  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "demo-agy"\n\nStart work.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { Path: skillPath } }, thoughtSignature: 'SIG_A' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: '1: Follow demo rules.' } } }] },
    { role: 'model', parts: [{ functionCall: { id: 'c2', name: 'edit_file', args: { Path: '/tmp/work/app.mjs' } }, thoughtSignature: 'SIG_B' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'c2', name: 'edit_file', response: { output: 'OK' } } }] },
    { role: 'model', parts: [{ text: 'Edited app.mjs.', thoughtSignature: 'SIG_C' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nCheck status.\n</USER_REQUEST>' }] },
  ];
  const req1 = ccpaReq(contents);
  const canon1 = geminiToCanonical(req1);
  assert.equal(canon1.messages.length, contents.length);
  assert.equal(canon1.messages[1].role, 'assistant');
  assert.equal(canon1.messages[1].content[0].name, 'Read');
  assert.equal(canon1.messages[2].role, 'user');
  assert.equal(canon1.messages[2].content[0].type, 'tool_result');
  assert.deepEqual(changedPaths(canon1.messages), ['/tmp/work/app.mjs']);
  assert.ok(usedFiles(canon1.messages).includes(skillPath));
  const skills = skillFilesRead(canon1.messages, [tmpDir]);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, 'demo-skill');

  // Mutating thoughtSignature in earlier turns does NOT break prefix hash matching
  const contents2 = structuredClone(contents);
  contents2[1].parts[0].thoughtSignature = 'DIFFERENT_SIG_AFTER_MODEL_SWITCH';
  delete contents2[5].parts[0].thoughtSignature;
  const canon2 = geminiToCanonical(ccpaReq(contents2));
  assert.equal(resume2PrefixHash(canon1.messages, 6, 1), resume2PrefixHash(canon2.messages, 6, 1));

  // Cut selection works cleanly and respects tool_use/tool_result pairs
  const cut = chooseCut(canon1.messages, null, 0.5);
  assert.ok(cut && cut.keepHead === 1 && cut.cut >= 1 && cut.cut < contents.length - 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('geminiSessionKey sanitizes ids and rotates key after AGY /compact CONTEXT_SUMMARY', () => {
  const c1 = [{ role: 'user', parts: [{ text: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>' }] }];
  const r1 = ccpaReq(c1);
  const k1 = geminiSessionKey(r1, geminiToCanonical(r1));
  assert.match(k1, /^11111111-2222-3333-4444-555555555555-[0-9a-f]{10}$/);

  const c2 = [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history.\n</CONTEXT_SUMMARY>' }] }];
  const r2 = ccpaReq(c2);
  const canon2 = geminiToCanonical(r2);
  const k2 = geminiSessionKey(r2, canon2);
  assert.notEqual(k1, k2);
  assert.equal(isClientContinuation(canon2.messages[0]), true);

  // Path traversal in cascade_id is rejected
  const bad = ccpaReq(c1, { requestId: 'bad', request: { contents: c1, labels: { cascade_id: '../etc/passwd' }, sessionId: '../bad' } });
  const kBad = geminiSessionKey(bad, geminiToCanonical(bad));
  assert.match(kBad, /^default-[0-9a-f]{10}$/);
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
  const pinned = roleByHubName(canon, { roleDir, pin: /\/prompts\/tracks\/[^/]+\.md$/, readRoots: [tmpDir] });
  assert.deepEqual(pinned, [fs.realpathSync(baseRole)]);

  // Quoted hub header in a later message cannot spoof when first message has none
  const spoofReq = ccpaReq([
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nNormal opening prompt\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'ok' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "sample-track-agy"\n</USER_REQUEST>' }] },
  ]);
  assert.equal(hubNameOf(geminiToCanonical(spoofReq)), null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('applyGeminiRule preserves head[0], replays reads with skip_thought_signature_validator, keeps tail signatures byte-exact', () => {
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
    reads: [{ input: { file_path: '/tmp/role.md' }, text: '1\t# Role' }],
    attachments: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }],
  };
  const out1 = applyGeminiRule(req, rule);
  const out2 = applyGeminiRule(req, rule);
  // Byte-identical determinism (required for Gemini implicit prefix cache hits)
  assert.equal(JSON.stringify(out1), JSON.stringify(out2));

  const c = out1.request.contents;
  // head[0] keeps original opener part + summary + changedFiles + skills + attachment label + inlineData
  assert.equal(c[0].parts[0].text, contents[0].parts[0].text);
  assert.equal(c[0].parts[1].text, rule.summary);
  assert.ok(c[0].parts.some((p) => p.text?.includes('/tmp/work/file1.mjs')));
  assert.ok(c[0].parts.some((p) => p.text?.includes('Demo skill body')));
  assert.ok(c[0].parts.some((p) => p.inlineData?.mimeType === 'image/png' && p.inlineData?.data === 'iVBORw0KGgo='));
  // Synthetic read_file call + response
  assert.equal(c[1].role, 'model');
  assert.equal(c[1].parts[1].functionCall.id, `${GEMINI_READS_CALL_ID}1`);
  assert.equal(c[1].parts[1].functionCall.name, 'read_file');
  assert.equal(c[1].parts[1].functionCall.args.Path, '/tmp/role.md');
  assert.equal(c[1].parts[1].thoughtSignature, GEMINI_SKIP_THOUGHT_SIGNATURE);
  assert.equal(c[2].role, 'model');
  assert.equal(c[2].parts[0].functionResponse.id, `${GEMINI_READS_CALL_ID}1`);
  assert.equal(c[2].parts[0].functionResponse.response.output, '1\t# Role');
  // Kept tail (from index 3) is byte-for-byte untouched including thoughtSignatures
  assert.deepEqual(c.slice(3), contents.slice(3));

  // Fallback when read_file is not in tools: reads still delivered as text in head[0]
  const noReadReq = ccpaReq(contents, { request: { ...req.request, tools: [{ functionDeclarations: [{ name: 'run_command' }] }] } });
  const outNoRead = applyGeminiRule(noReadReq, rule);
  assert.equal(outNoRead.request.contents.length, 1 + contents.slice(3).length);
  assert.ok(outNoRead.request.contents[0].parts.some((p) => p.text?.includes('=== File: /tmp/role.md ===')));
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

test('proxy.mjs end-to-end CCPA pass-through, background compaction, substitution and usage log', async () => {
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
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = {
        response: {
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
          usageMetadata: { promptTokenCount: promptTokensNext, cachedContentTokenCount: Math.floor(promptTokensNext * 0.8), candidatesTokenCount: 12 },
        },
      };
      res.end(`data: ${JSON.stringify(ev)}\n\n`);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  // Pick a free port for the proxy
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

  const post = (urlPath, obj) => fetch(`http://127.0.0.1:${proxyPort}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: JSON.stringify(obj),
  });

  try {
    // 1) Non-generate CCPA call passes through untouched
    const r0 = await post('/v1internal:loadCodeAssist', { metadata: {} });
    assert.equal(r0.status, 200);
    assert.equal(seenUpstream.at(-1).url, '/v1internal:loadCodeAssist');

    // 2) Checkpoint side call passes through and never triggers compaction
    const ck = ccpaReq([{ role: 'user', parts: [{ text: 'title?' }] }], { requestType: 'checkpoint' });
    const rCk = await post('/v1internal:streamGenerateContent?alt=sse', ck);
    assert.equal(rCk.status, 200);

    // 3) Main agent request crossing trigger (50k > 40k) starts background compaction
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
    const r1 = await post('/v1internal:streamGenerateContent?alt=sse', ccpaReq(contents));
    assert.equal(r1.status, 200);
    await r1.text();

    // Wait for background compaction rule to save
    const deadline = Date.now() + 5000;
    while (!proxyErr.includes('rule saved') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(proxyErr.includes('rule saved'), 'expected background compaction rule saved:\n' + proxyErr);

    // 4) Next request with appended turn applies the saved rule cleanly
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
    // Tail thoughtSignature survived intact
    assert.equal(sent.at(-2).parts[0].thoughtSignature, 'SIG4_TAIL');

    // Usage log recorded Gemini usage cleanly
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
