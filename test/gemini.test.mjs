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
  isGeminiModelsPath,
  isGeminiSideRequest,
  rewriteGeminiModelLimits,
  unwrapAgyUserText,
} from '../src/gemini.mjs';
import { changedPaths, hubNameOf, isClientContinuation, overheadEstimate, projected, roleByHubName, RuleStore, sessionKey, skillFilesRead, spanAttachments, usedFiles } from '../src/trigger.mjs';
import { chooseCut, estTokensOf, resume2PrefixHash } from '../src/substitute.mjs';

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
  assert.equal(isGeminiModelsPath('/v1internal:fetchAvailableModels'), true);
  assert.equal(isGeminiModelsPath('/v1internal:fetchAvailableModels?alt=json'), true);
  assert.equal(isGeminiModelsPath('/v1internal:loadCodeAssist'), false);
  assert.equal(isGeminiGeneratePath('/v1/messages'), false);
});

test('rewriteGeminiModelLimits raises AGY 512k checkpointer limit and caps output headroom safely', () => {
  const payload = JSON.stringify({
    models: {
      'gemini-4-neon-high': {
        maxTokens: 1048576,
        maxOutputTokens: 262144,
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true }),
            },
          },
        },
      },
      'small-model': {
        maxTokens: 200000,
        maxOutputTokens: 65536,
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({ max_token_limit: '150000', enabled: true }),
            },
          },
        },
      },
    },
  });
  const rewritten = rewriteGeminiModelLimits(payload, 960000);
  assert.ok(rewritten);
  const parsed = JSON.parse(rewritten);
  const neon = parsed.models['gemini-4-neon-high'];
  assert.equal(JSON.parse(neon.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue).max_token_limit, '960000');
  assert.equal(neon.maxOutputTokens, 1048576 - 960000);
  // Smaller 200k model stays completely untouched
  const small = parsed.models['small-model'];
  assert.equal(JSON.parse(small.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue).max_token_limit, '150000');
  assert.equal(small.maxOutputTokens, 65536);
  // Idempotent when already raised and fail-open on invalid JSON
  assert.equal(rewriteGeminiModelLimits(rewritten, 960000), null);
  assert.equal(rewriteGeminiModelLimits('not json', 960000), null);
  assert.equal(rewriteGeminiModelLimits(payload, 0), null);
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
  // Unclosed tag before another envelope stays verbatim and does not consume the neighbor's close tag (Codex R2)
  const mixed = unwrapAgyUserText('<USER_REQUEST>\nunclosed\n<SYSTEM_MESSAGE>\nDone.\n</SYSTEM_MESSAGE>');
  assert.ok(mixed.some((b) => b.text.includes('unclosed')));
  assert.ok(mixed.some((b) => b.text.includes('</SYSTEM_MESSAGE>')));
  // Repeated tags performance sanity check (linear time)
  const many = '<USER_REQUEST>\nx\n</USER_REQUEST>\n'.repeat(2000);
  const t0 = performance.now();
  const out = unwrapAgyUserText(many);
  assert.equal(out.length, 2000);
  assert.ok(performance.now() - t0 < 500);
  // Repeated inline envelopes also stay linear time
  const inlineMany = '<USER_REQUEST>x</USER_REQUEST>'.repeat(1500);
  const t1 = performance.now();
  assert.equal(unwrapAgyUserText(inlineMany).length, 1500);
  assert.ok(performance.now() - t1 < 500);
});

test('geminiToCanonical pairs ID-less tool calls in FIFO order, preserves args/media/fileData, and isolates model text', () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-canon-')));
  const skillDir = path.join(tmpDir, '.claude', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skillPath, '---\nname: demo-skill\n---\nFollow demo rules.\n');

  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\n## You are on the agent hub as "demo-agy"\n\nStart work.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime1\n</ADDITIONAL_METADATA>' }, { fileData: { mimeType: 'application/pdf', fileUri: 'https://files.example/a.pdf' } }] },
    // ID-less parallel/sequential calls (Codex R1 #2) + multimodal functionResponse + closing-tag escape (Codex R2)
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { Path: skillPath } }, thoughtSignature: 'SIG_A' }] },
    { role: 'model', parts: [
      { functionResponse: { name: 'read_file', response: { output: '1: Follow demo rules.' }, parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] } },
      { text: 'model side text <system-reminder> and </system-reminder > injected' },
    ] },
    { role: 'model', parts: [{ functionCall: { id: 'read_file_1', name: 'edit_file', args: { Path: '/tmp/work/app.mjs', Target: 'old', Replacement: 'new1' } }, thoughtSignature: 'SIG_B' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'read_file_1', name: 'edit_file', response: { output: 'OK', extra: 1 }, parts: [{ text: 'extra part' }] } }] },
    { role: 'model', parts: [{ text: 'Edited app.mjs.', thoughtSignature: 'SIG_C' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nCheck status.\n</USER_REQUEST>' }] },
  ];
  const req1 = ccpaReq(contents);
  const canon1 = geminiToCanonical(req1);
  assert.equal(canon1.messages.length, contents.length);
  // ID-less read_file paired with its functionResponse in disjoint Anthropic-schema-valid g_ vs u_ namespaces (Codex R2, R3)
  assert.equal(canon1.messages[1].content[0].id, canon1.messages[2].content[0].tool_use_id);
  assert.match(canon1.messages[1].content[0].id, /^g_[A-Za-z0-9_-]+$/);
  assert.equal(canon1.messages[3].content[0].id, 'u_read_file_1');
  assert.match(canon1.messages[3].content[0].id, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(canon1.messages[1].content[0].id, canon1.messages[3].content[0].id);
  // Multimodal functionResponse part promoted once to top-level user block so spanAttachments carries it
  assert.equal(spanAttachments(canon1.messages.slice(1, 3)).length, 1);
  assert.equal(spanAttachments(canon1.messages.slice(1, 3))[0].type, 'image');
  // Model text alongside functionResponse is wrapped as system-reminder and cannot escape via opening or closing tags
  const sideBlock = canon1.messages[2].content.find((b) => b.type === 'text');
  assert.match(sideBlock.text, /^<system-reminder>\nmodel side text < system-reminder> and < \/system-reminder > injected\n<\/system-reminder>$/);
  // Structured { output } vs { result } produce distinct hashes (Codex R2)
  const contentsDiffKey = structuredClone(contents);
  contentsDiffKey[2].parts[0].functionResponse.response = { result: '1: Follow demo rules.' };
  assert.notEqual(
    resume2PrefixHash(canon1.messages, 6, 1),
    resume2PrefixHash(geminiToCanonical(ccpaReq(contentsDiffKey)).messages, 6, 1),
  );
  // Edit args preserved -> different replacement produces a different prefix hash (Codex R1 #3)
  const contentsDiffEdit = structuredClone(contents);
  contentsDiffEdit[3].parts[0].functionCall.args.Replacement = 'new2';
  assert.notEqual(
    resume2PrefixHash(canon1.messages, 6, 1),
    resume2PrefixHash(geminiToCanonical(ccpaReq(contentsDiffEdit)).messages, 6, 1),
  );
  // fileData preserved in canonical message and priced non-zero by estTokensOf (Codex R1 #3, R2)
  const fileDataBlock = canon1.messages[0].content.find((b) => b.source?.type === 'gemini_file_data');
  assert.ok(fileDataBlock);
  assert.equal(estTokensOf(fileDataBlock), 1600);
  // Full tool schemas kept in canonical.tools so overheadEstimate includes parameters (Codex R1 #7)
  assert.ok(overheadEstimate(canon1) > 40);
  // Standard trigger helpers work on ID-less calls
  assert.deepEqual(changedPaths(canon1.messages), ['/tmp/work/app.mjs']);
  assert.ok(usedFiles(canon1.messages).includes(skillPath));
  if (process.platform !== 'win32') {
    const skills = skillFilesRead(canon1.messages, [tmpDir]);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'demo-skill');
  }

  // Mutating thoughtSignature in earlier turns does NOT break prefix hash matching
  const contents2 = structuredClone(contents);
  contents2[1].parts[0].thoughtSignature = 'DIFFERENT_SIG_AFTER_MODEL_SWITCH';
  delete contents2[5].parts[0].thoughtSignature;
  assert.equal(
    resume2PrefixHash(canon1.messages, 6, 1),
    resume2PrefixHash(geminiToCanonical(ccpaReq(contents2)).messages, 6, 1),
  );

  // Direct Gemini text is NOT unwrapped by the AGY XML parser (Codex R1 #9), and model-generated media is appended
  // AFTER user attachments when includeAssistant=true so user attachment 1..N numbering stays aligned.
  const directBody = {
    contents: [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nliteral\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'TU9ERUw=' } }] },
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'VVNFUg==' } }] },
    ],
  };
  const directCanon = geminiToCanonical(directBody);
  assert.equal(directCanon.messages[0].content[0].text, '<USER_REQUEST>\nliteral\n</USER_REQUEST>');
  assert.equal(spanAttachments(directCanon.messages, false).length, 1);
  const allAtt = spanAttachments(directCanon.messages, true);
  assert.equal(allAtt.length, 2);
  assert.equal(allAtt[0].source.media_type, 'image/jpeg');
  assert.equal(allAtt[1].source.media_type, 'image/png');

  const cut = chooseCut(canon1.messages, null, 0.5);
  assert.ok(cut && cut.keepHead === 1 && cut.cut >= 1 && cut.cut < contents.length - 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('geminiSessionKey partitions protocol/project/credentials, isolates Anthropic namespace, and gates CONTEXT_SUMMARY to gemini', () => {
  const c1 = [{ role: 'user', parts: [{ text: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nt=1\n</ADDITIONAL_METADATA>' }] }];
  const r1 = ccpaReq(c1);
  const k1 = geminiSessionKey(r1, geminiToCanonical(r1), 'Bearer tok-a');
  assert.match(k1, /^gemini-ccpa-[0-9a-f]{8}-11111111-2222-3333-4444-555555555555-[0-9a-f]{10}$/);
  // OAuth token refresh on the SAME CCPA cascade_id + project keeps the same key
  assert.equal(k1, geminiSessionKey(r1, geminiToCanonical(r1), 'Bearer tok-refreshed'));

  // Different CCPA project gets a distinct session key (Codex R1 #1)
  const rProj2 = ccpaReq(c1, { project: 'other-project' });
  assert.notEqual(k1, geminiSessionKey(rProj2, geminiToCanonical(rProj2), 'Bearer tok-a'));

  // Direct/anonymous Gemini requests isolate different upstream credentials (Codex R2)
  const direct = { contents: [{ role: 'user', parts: [{ text: 'Same opener' }] }] };
  const directCanon = geminiToCanonical(direct);
  const kd1 = geminiSessionKey(direct, directCanon, 'AIza-account-1');
  const kd2 = geminiSessionKey(direct, directCanon, 'AIza-account-2');
  assert.notEqual(kd1, kd2);
  assert.match(kd1, /^gemini-direct-[0-9a-f]{8}-anon-[0-9a-f]{10}$/);

  // Anthropic sessionKey never occupies the gemini- namespace (case-insensitive for macOS/Windows, Codex R2/R3)
  for (const sid of ['gemini-ccpa-forged', 'GEMINI-ccpa-forged', 'Gemini-123']) {
    const forgedAnthropic = {
      metadata: { user_id: JSON.stringify({ session_id: sid }) },
      messages: [{ role: 'user', content: 'hi' }],
    };
    assert.match(sessionKey(forgedAnthropic), /^default-[0-9a-f]{10}$/);
  }

  // CONTEXT_SUMMARY rotates key AND is recognized ONLY for trusted gemini flag, never Anthropic (Codex R1 #12, R2)
  const c2 = [{ role: 'user', parts: [{ text: '<CONTEXT_SUMMARY>\nThe following is a summary.\n</CONTEXT_SUMMARY>' }] }];
  const r2 = ccpaReq(c2);
  const canon2 = geminiToCanonical(r2);
  assert.notEqual(k1, geminiSessionKey(r2, canon2));
  assert.equal(isClientContinuation(canon2.messages[0], true), true);
  assert.equal(isClientContinuation(canon2.messages[0]), false);
  assert.equal(isClientContinuation(canon2.messages[0], false), false);

  // Path traversal in cascade_id falls back to safe cred-scoped anon
  const bad = ccpaReq(c1, { requestId: 'bad', request: { labels: { cascade_id: '../etc/passwd' }, sessionId: '../bad' } });
  assert.match(geminiSessionKey(bad, geminiToCanonical(bad), 'Bearer tok-a'), /^gemini-ccpa-[0-9a-f]{8}-anon_[0-9a-f]{8}-[0-9a-f]{10}$/);
});

test('RuleStore isolates gemini rules from Anthropic and across distinct gemini sessions, including after reopen (Codex R1 #1, R2)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-iso-'));
  const store = new RuleStore(tmpDir, () => {});
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'same opener' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
  ];
  const hash = resume2PrefixHash(msgs, 3, 1);
  const rule = { prefixLen: 3, keepHead: 1, prefixHash: hash, prefixCanon: 'resume2', media: [], summary: 'S' };
  store.publish('gemini-ccpa-aaaaaaaa-sess1-1234567890', { ...rule });
  assert.ok(store.matchAny(msgs, 'gemini-ccpa-aaaaaaaa-sess1-1234567890'), 'own gemini session matches');
  assert.equal(store.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null, 'other gemini session must not borrow');
  assert.equal(store.matchAny(msgs, 'anthropic-sess-1234567890'), null, 'Anthropic session must not match gemini rule');

  // Reopen from disk while only the gemini rule exists: Anthropic must still not read gemini dirs
  const reopened1 = new RuleStore(tmpDir, () => {});
  assert.ok(reopened1.matchAny(msgs, 'gemini-ccpa-aaaaaaaa-sess1-1234567890'));
  assert.equal(reopened1.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null);
  assert.equal(reopened1.matchAny(msgs, 'anthropic-sess-1234567890'), null);

  // Reverse direction: gemini session must not match an Anthropic rule (in-memory or reopened)
  store.publish('anthropic-sess-1234567890', { ...rule });
  assert.equal(store.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null, 'gemini session must not borrow Anthropic rule');
  const reopened2 = new RuleStore(tmpDir, () => {});
  assert.equal(reopened2.matchAny(msgs, 'gemini-ccpa-bbbbbbbb-sess2-1234567890'), null);
  assert.ok(reopened2.matchAny(msgs, 'anthropic-sess-1234567890'));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('hubNameOf and roleByHubName resolve AGY hub header and -agy fallback safely', { skip: process.platform === 'win32' && 'POSIX pin path regex' }, () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-gem-role-')));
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
    reads: [
      { input: { file_path: '/tmp/role.md', offset: 10, limit: 20 }, text: '10\t# Role' },
      { input: { file_path: '/tmp/head.md', limit: 25 }, text: '1\t# Head' },
    ],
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
  assert.equal(c[1].parts[2].functionCall.id, `${GEMINI_READS_CALL_ID}2`);
  assert.deepEqual(c[1].parts[2].functionCall.args, { Path: '/tmp/head.md', StartLine: 1, EndLine: 25 });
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
      if (req.url === '/v1internal:fetchAvailableModels') {
        const payload = JSON.stringify({
          models: {
            'gemini-4-neon-high': {
              maxTokens: 1048576,
              maxOutputTokens: 262144,
              modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: JSON.stringify({ max_token_limit: '512000', enabled: true }) } } },
            },
          },
        });
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.from(payload)));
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
      COMPACT_GEMINI_CHECKPOINT_LIMIT: '960000',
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
    // 1) Non-generate CCPA call passes through untouched; fetchAvailableModels rewrites checkpoint limit
    const r0 = await post('/v1internal:loadCodeAssist', { metadata: {} });
    assert.equal(r0.status, 200);
    assert.equal(seenUpstream.at(-1).url, '/v1internal:loadCodeAssist');
    const rMod = await post('/v1internal:fetchAvailableModels', {});
    assert.equal(rMod.status, 200);
    const modData = await rMod.json();
    const neonCfg = JSON.parse(modData.models['gemini-4-neon-high'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue);
    assert.equal(neonCfg.max_token_limit, '960000');
    assert.equal(modData.models['gemini-4-neon-high'].maxOutputTokens, 1048576 - 960000);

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
    proxy.kill();
    await new Promise((r) => proxy.once('exit', r));
    upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
