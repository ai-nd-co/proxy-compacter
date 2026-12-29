// Unit and integration tests for Gemini attachment dedupe, RuleStore lazy attachment dehydration,
// pointer sha + trailing reminder recovery, archive-backed legacy harness cleanup, compact
// compaction-info headers, and disk refresh for carried SKILL.md files. All fixtures are invented.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderArchive } from '../src/archive.mjs';
import {
  dropArchivedLegacyHarness,
  foldBlock3,
  ownerDigest,
  ownerKeeper,
  ownerPointers,
  recoverPointers,
  renderStack,
  validateBlocks,
} from '../src/compactor.mjs';
import {
  applyGeminiRule,
  compactAttachmentForRule,
  geminiSessionKey,
  geminiToCanonical,
  replayAttachmentPart,
} from '../src/gemini.mjs';
import { RESUME2_CANON, resume2PrefixHash, resumeMediaDigests, ruleId } from '../src/substitute.mjs';
import {
  PIN_FILE_CHARS,
  RuleStore,
  Trigger,
  compactionHeader,
  projected,
  refreshCarriedSkills,
  spanAttachments,
} from '../src/trigger.mjs';

const POSIX = process.platform === 'win32' && 'POSIX skill paths';
const tmpDir = (prefix = 'pc-pr13-') => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const msg = (role, content) => ({ role, content });
const LONG_NOTE = `Lead paragraph summarizing the span.\n\n## Details\n${'- Verified step in staging. Extra detail that the outline cuts away to shrink the folded block cleanly.\n'.repeat(60)}`;

// ============================================================================
// Item 1 (P0-A): Eliminate duplicate base64 storage in Gemini rule attachments
// ============================================================================

test('P0-A: compactAttachmentForRule strips duplicate inlineData.data and preserves extra metadata', () => {
  const b64 = Buffer.from('fake-image-payload-1234').toString('base64');

  // Plain inlineData: _geminiPart is redundant and dropped completely
  const plain = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: b64,
      _geminiPart: { inlineData: { mimeType: 'image/png', data: b64 } },
    },
  };
  const compactPlain = compactAttachmentForRule(plain);
  assert.equal('_geminiPart' in compactPlain.source, false, 'redundant _geminiPart dropped');
  assert.equal(compactPlain.source.data, b64);
  assert.deepEqual(replayAttachmentPart(compactPlain), { inlineData: { mimeType: 'image/png', data: b64 } });
  assert.deepEqual(replayAttachmentPart(compactPlain), replayAttachmentPart(plain));

  // Extra sibling metadata (videoMetadata): kept while inlineData.data is stripped
  const withVideoMeta = {
    type: 'document',
    source: {
      type: 'base64',
      media_type: 'video/mp4',
      data: b64,
      _geminiPart: { inlineData: { mimeType: 'video/mp4', data: b64 }, videoMetadata: { fps: 2 } },
    },
  };
  const compactVideo = compactAttachmentForRule(withVideoMeta);
  assert.ok(compactVideo.source._geminiPart, 'metadata-bearing _geminiPart retained');
  assert.equal('data' in compactVideo.source._geminiPart.inlineData, false, 'duplicate inlineData.data stripped');
  assert.deepEqual(compactVideo.source._geminiPart.videoMetadata, { fps: 2 });
  const rehydratedVideo = replayAttachmentPart(compactVideo);
  assert.deepEqual(rehydratedVideo, { inlineData: { mimeType: 'video/mp4', data: b64 }, videoMetadata: { fps: 2 } });
  assert.equal('data' in compactVideo.source._geminiPart.inlineData, false, 'replayAttachmentPart never mutates input');

  // Extra key on inlineData (displayName) and custom mimeType: preserved while data is stripped
  const withDisplay = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: b64,
      _geminiPart: { inlineData: { mimeType: 'image/webp', displayName: 'shot.webp', data: b64 } },
    },
  };
  const compactDisplay = compactAttachmentForRule(withDisplay);
  assert.deepEqual(compactDisplay.source._geminiPart, { inlineData: { mimeType: 'image/webp', displayName: 'shot.webp' } });
  assert.deepEqual(replayAttachmentPart(compactDisplay), { inlineData: { mimeType: 'image/webp', displayName: 'shot.webp', data: b64 } });

  // Defensive negative control: mismatched inlineData.data is left untouched
  const mismatched = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: b64,
      _geminiPart: { inlineData: { mimeType: 'image/png', data: 'DIFFERENT_DATA' } },
    },
  };
  assert.equal(compactAttachmentForRule(mismatched), mismatched);

  // Non-base64 fileData and Anthropic attachments pass through untouched
  const fileDataAtt = {
    type: 'document',
    source: { type: 'gemini_file_data', media_type: 'application/pdf', file_uri: 'gs://bucket/doc.pdf', _geminiPart: { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/doc.pdf' } } },
  };
  assert.equal(compactAttachmentForRule(fileDataAtt), fileDataAtt);
  const anthropicAtt = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } };
  assert.equal(compactAttachmentForRule(anthropicAtt), anthropicAtt);
});

test('P0-A: Gemini compaction strips duplicate base64 from new and legacy carried attachments; mediaPartToCanonical unchanged', async () => {
  const dir = tmpDir();
  try {
    const b64A = Buffer.from('A'.repeat(2048)).toString('base64');
    const b64B = Buffer.from('B'.repeat(2048)).toString('base64');
    const pad = 'x'.repeat(16_000);
    const mkRaw = (extraTurns) => ({
      project: 'demo-project',
      model: 'gemini-2.5-pro',
      requestId: 'req-11111111-2222-4333-8444-555555555555',
      request: {
        systemInstruction: { parts: [{ text: 'System prompt.' }] },
        tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'object' } }] }],
        contents: [
          { role: 'user', parts: [{ text: 'Start conversation' }] },
          { role: 'model', parts: [{ text: 'Ready.' }] },
          { role: 'user', parts: [{ text: 'Look at this image' }, { inlineData: { mimeType: 'image/png', data: b64A } }] },
          { role: 'model', parts: [{ text: `Noted image A. ${pad}` }] },
          ...extraTurns,
          { role: 'user', parts: [{ text: 'Final tail question' }] },
        ],
      },
    });

    const raw1 = mkRaw(Array.from({ length: 6 }, (_, i) => [
      { role: 'user', parts: [{ text: `turn ${i}` }] },
      { role: 'model', parts: [{ text: `reply ${i} ${pad}` }] },
    ]).flat());
    const canon1 = geminiToCanonical(raw1);
    // Negative control: mediaPartToCanonical() still preserves _geminiPart.inlineData.data on canonical messages
    const canonImg = canon1.messages[2].content.find((b) => b.type === 'image');
    assert.equal(canonImg.source._geminiPart.inlineData.data, b64A, 'mediaPartToCanonical output must remain untouched');

    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const session = geminiSessionKey(raw1, canon1);

    // Seed a legacy bloated rule matching the first prefix (with duplicate _geminiPart.inlineData.data)
    const legacyAtt = spanAttachments(canon1.messages.slice(1, 6), true);
    assert.equal(legacyAtt[0].source._geminiPart.inlineData.data, b64A, 'legacy rule holds duplicate inlineData.data');
    const legacyRule = {
      keepHead: 1,
      prefixLen: 6,
      prefixHash: resume2PrefixHash(canon1.messages, 6, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(canon1.messages, 1, 6),
      summary: '<compacted-history>\nlegacy summary\n</compacted-history>',
      attachments: legacyAtt,
      toolRefs: [],
      toolAdds: [],
      geminiCanon: 2,
      made: { at: '2026-12-10T00:00:00.000Z', atTokens: 1000, messages: canon1.messages.length, base: 1, spanTokensEst: 500, boundary: 'user', ms: 10 },
    };
    store.publish(session, legacyRule);

    // Negative control: legacy rule still matches incoming Gemini request without prefix mismatch
    const matchedLegacy = store.matchAny(canon1.messages, session);
    assert.ok(matchedLegacy, 'existing legacy rule still matches incoming Gemini request');
    assert.equal(matchedLegacy.rule.prefixLen, 6);

    // Next compaction adds a second attachment with videoMetadata and carries forward legacyAtt
    const raw2 = mkRaw([
      ...Array.from({ length: 6 }, (_, i) => [
        { role: 'user', parts: [{ text: `turn ${i}` }] },
        { role: 'model', parts: [{ text: `reply ${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: 'Check video' }, { inlineData: { mimeType: 'video/mp4', data: b64B }, videoMetadata: { fps: 1 } }] },
      { role: 'model', parts: [{ text: `Noted video B. ${pad}` }] },
      ...Array.from({ length: 10 }, (_, i) => [
        { role: 'user', parts: [{ text: `later ${i}` }] },
        { role: 'model', parts: [{ text: `later reply ${i} ${pad}` }] },
      ]).flat(),
    ]);
    const canon2 = geminiToCanonical(raw2);
    const trigger = new Trigger({
      store,
      trigger: 10,
      fraction: 0.5,
      hardCap: 1e9,
      retryMs: 0,
      log: () => {},
      render: renderStack,
      compact: async () => {
        const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Summary of span.' }] }];
        return { blocks, summary: renderStack(blocks) };
      },
    });
    trigger.onRequest(session, canon2);
    const r2 = await trigger.onUsage(session, { input_tokens: 1e6 }, canon2);
    assert.ok(r2, 'second rule published');
    assert.equal(r2.attachments.length, 2, 'carries both legacy and new attachment');
    assert.equal('_geminiPart' in r2.attachments[0].source, false, 'legacy carried attachment shed duplicate _geminiPart');
    assert.equal(r2.attachments[0].source.data, b64A);
    assert.ok(r2.attachments[1].source._geminiPart, 'new attachment kept videoMetadata wrapper');
    assert.equal('data' in r2.attachments[1].source._geminiPart.inlineData, false, 'new attachment shed duplicate inlineData.data');
    assert.deepEqual(r2.attachments[1].source._geminiPart.videoMetadata, { fps: 1 });

    // Verify applyGeminiRule and projected() rehydrate both compacted attachments identically
    const applied = applyGeminiRule(raw2, r2);
    const replayedParts = applied.request.contents[0].parts.filter((p) => p.inlineData);
    assert.equal(replayedParts.length, 2);
    assert.deepEqual(replayedParts[0], { inlineData: { mimeType: 'image/png', data: b64A } });
    assert.deepEqual(replayedParts[1], { inlineData: { mimeType: 'video/mp4', data: b64B }, videoMetadata: { fps: 1 } });
    const proj = projected(canon2, r2);
    assert.ok(Array.isArray(proj) && proj.length > 0, 'projected() succeeds with compacted attachments');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Item 2 (P0-B): Bound RuleStore heap usage via lazy attachment dehydration
// ============================================================================

test('P0-B: RuleStore dehydrates older heavy rules on load & publish, hydrates on matchAny/ruleById, preserves _sigFile, fails closed on missing/corrupt disk file', () => {
  const dir = tmpDir();
  try {
    const mkMsgs = (count) => {
      const out = [msg('user', [{ type: 'text', text: 'open' }]), msg('assistant', [{ type: 'text', text: 'ready' }])];
      for (let i = 0; i < count; i++) {
        out.push(msg('user', [{ type: 'text', text: `u${i}` }]));
        out.push(msg('assistant', [{ type: 'text', text: `a${i}` }]));
      }
      out.push(msg('user', [{ type: 'text', text: 'tail' }]));
      return out;
    };
    const allMsgs = mkMsgs(20);
    const bigAtt = (tag) => [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(tag.repeat(400)).toString('base64') } }];
    const mkRule = (len, tag, at) => ({
      keepHead: 1,
      prefixLen: len,
      prefixHash: resume2PrefixHash(allMsgs, len, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(allMsgs, 1, len),
      summary: `summary-${tag}`,
      attachments: bigAtt(tag),
      toolRefs: [],
      toolAdds: [],
      made: { at, atTokens: 1000, messages: len + 2, base: 1, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });

    const session = 'sess-dehydrate-0123456789';
    const logs = [];
    const store1 = new RuleStore(path.join(dir, 'store'), (m) => logs.push(m), { keepHydrated: 2, dehydrateBytes: 256 });

    const r1 = store1.publish(session, mkRule(4, 'R1', '2026-12-10T01:00:00.000Z'));
    const r2 = store1.publish(session, mkRule(8, 'R2', '2026-12-10T02:00:00.000Z'));
    const r3 = store1.publish(session, mkRule(12, 'R3', '2026-12-10T03:00:00.000Z'));
    const r4 = store1.publish(session, mkRule(16, 'R4', '2026-12-10T04:00:00.000Z'));

    // After publishing 4 rules with keepHydrated=2, r3 and r4 stay hydrated, r1 and r2 are dehydrated
    assert.equal(r4._dehydrated, false);
    assert.equal(r3._dehydrated, false);
    assert.equal(r2._dehydrated, true);
    assert.equal(r1._dehydrated, true);
    assert.equal(r1.attachments.length, 0, 'dehydrated rule releases attachments array');
    assert.equal(r2.attachments.length, 0);

    // Record a signature on r1 while dehydrated -> must write to the exact original _sigFile!
    const expectedSigFile = r1._sigFile;
    const sigKey = `${'a'.repeat(32)}:${'b'.repeat(16)}`;
    assert.equal(store1.addSig(r1, sigKey), true);
    assert.equal(fs.existsSync(expectedSigFile), true, 'addSig wrote to preserved _sigFile');

    // Reload from disk in a fresh RuleStore with keepHydrated=2, dehydrateBytes=256
    const reloadLogs = [];
    const store2 = new RuleStore(path.join(dir, 'store'), (m) => reloadLogs.push(m), { keepHydrated: 2, dehydrateBytes: 256 });
    const loaded = store2.rules(session);
    assert.equal(loaded.length, 4);
    const byLen = new Map(loaded.map((r) => [r.prefixLen, r]));
    assert.equal(byLen.get(16)._dehydrated, false, 'newest rule hydrated on load');
    assert.equal(byLen.get(12)._dehydrated, false, '2nd newest rule hydrated on load');
    assert.equal(byLen.get(8)._dehydrated, true, '3rd newest rule dehydrated on load');
    assert.equal(byLen.get(4)._dehydrated, true, 'oldest rule dehydrated on load');
    assert.equal(byLen.get(4)._sigFile, expectedSigFile, 'reloaded _sigFile matches pre-dehydration sigFile');
    assert.equal(byLen.get(4)._sigs.has(sigKey), true, 'signature journal loaded cleanly for dehydrated rule');

    // matchAny() transparently hydrates the older dehydrated rule when matched
    const shortReq = [...allMsgs.slice(0, 6), msg('user', [{ type: 'text', text: 'diverged' }])];
    const hit = store2.matchAny(shortReq, session);
    assert.ok(hit && hit.rule.prefixLen === 4);
    assert.equal(hit.rule._dehydrated, false);
    assert.equal(hit.rule.attachments.length, 1);
    assert.equal(hit.rule.attachments[0].source.data, bigAtt('R1')[0].source.data);

    // Trigger.ruleById() transparently hydrates a dehydrated rule (r2)
    const tr = new Trigger({ store: store2, compact: null, log: () => {} });
    const foundR2 = tr.ruleById(session, ruleId(r2));
    assert.ok(foundR2);
    assert.equal(foundR2._dehydrated, false);
    assert.equal(foundR2.attachments.length, 1);
    assert.equal(foundR2.attachments[0].source.data, bigAtt('R2')[0].source.data);
    // Hydrating r2 re-dehydrated r1 so at most keepHydrated + 1 stay hydrated
    assert.equal(byLen.get(4)._dehydrated, true, 'previously on-demand hydrated older rule re-dehydrated');

    // Negative control 1: deleted file on disk for dehydrated rule -> fail closed with ALARM
    fs.rmSync(byLen.get(4)._file);
    reloadLogs.length = 0;
    const missDeleted = store2.matchAny(shortReq, session);
    assert.equal(missDeleted, null, 'deleted dehydrated rule fails closed instead of emitting empty attachments');
    assert.ok(reloadLogs.some((l) => /ALARM rule store: failed to hydrate rule/.test(l)), reloadLogs.join('\n'));
    assert.equal(tr.ruleById(session, ruleId(r1)), null, 'ruleById fails closed on deleted dehydrated rule');

    // Negative control 2: corrupted file on disk for dehydrated rule -> fail closed with ALARM
    const store3 = new RuleStore(path.join(dir, 'store'), (m) => reloadLogs.push(m), { keepHydrated: 1, dehydrateBytes: 256 });
    const loaded3 = store3.rules(session);
    const l8 = loaded3.find((r) => r.prefixLen === 8);
    assert.equal(l8._dehydrated, true);
    fs.writeFileSync(l8._file, '{corrupt json');
    reloadLogs.length = 0;
    const reqFor8 = [...allMsgs.slice(0, 10), msg('user', [{ type: 'text', text: 'diverged8' }])];
    assert.equal(store3.matchAny(reqFor8, session), null, 'corrupt dehydrated rule fails closed');
    assert.ok(reloadLogs.some((l) => /ALARM rule store: failed to hydrate rule/.test(l)), reloadLogs.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Item 3 (P0-C): AGY owner-pointer sha + trailing <system-reminder> recovery
// ============================================================================

test('P0-C: ownerPointers attaches non-rendered 16-hex sha; validateBlocks enforces sha schema', () => {
  const dir = tmpDir();
  try {
    const longText = `Please verify the deployment checklist carefully. ${'Keep every rollback step tested and documented before rollout. '.repeat(6)}`;
    const archivePath = path.join(dir, '000001-000005-aabbccddeeff.md');
    const archiveText = renderArchive([msg('user', [{ type: 'text', text: longText }]), msg('assistant', [{ type: 'text', text: 'ok' }])], 0, 2).text;
    fs.writeFileSync(archivePath, archiveText);

    const folded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: archivePath, turns: 'T0-T1' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: longText },
        { kind: 'work-summary', first: 1, last: 1, text: LONG_NOTE },
      ],
    });
    const filler = { header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Recent.' }] };
    const { blocks } = ownerPointers({ blocks: [folded, filler], keepNewest: 1, readFile: (p) => fs.readFileSync(p, 'utf8') });

    const ptr = blocks[0].items[0];
    assert.equal(ptr.pointer, true);
    assert.match(ptr.sha, /^[0-9a-f]{16}$/);
    const expectedSha = crypto.createHash('sha256').update(longText.trim()).digest('hex').slice(0, 16);
    assert.equal(ptr.sha, expectedSha);

    // sha must NOT be rendered in renderStack()
    const rendered = renderStack(blocks);
    assert.equal(rendered.includes(ptr.sha), false, 'pointer sha must never appear in rendered prompt');

    // validateBlocks accepts valid sha and sha-less pointers, rejects malformed sha or sha on non-pointer
    assert.doesNotThrow(() => validateBlocks(blocks));
    const { sha: _omit, ...shaLess } = ptr;
    assert.doesNotThrow(() => validateBlocks([{ ...blocks[0], items: [shaLess] }]));
    assert.throws(() => validateBlocks([{ ...blocks[0], items: [{ ...ptr, sha: 'not-hex!' }] }]), /pointer sha/);
    assert.throws(() => validateBlocks([{ ...blocks[0], items: [{ ...ptr, sha: 'ABCDEF0123456789' }] }]), /pointer sha/);
    assert.throws(() => validateBlocks([{ ...blocks[0], items: [{ ...ptr, sha: '01234567' }] }]), /pointer sha/);
    assert.throws(() => validateBlocks([{ ...blocks[0], items: [{ kind: 'user', n: 1, text: 'hello', sha: expectedSha }] }]), /pointer sha/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-C: recoverPointers resolves both sha-tagged and legacy sha-less AGY pointers with trailing <system-reminder>, while preserving true ambiguity negative control', () => {
  const dir = tmpDir();
  try {
    const ownerText = `Check the build pipeline and release artifacts. ${'Verify every checksum and keep the staging environment isolated until approved. '.repeat(5)}`;
    const reminder = '<system-reminder>\nThe current local time is 2026-12-15 05:00:00.\n</system-reminder>';
    const reminder2 = '<system-reminder>\nWorkspace status: clean.\n</system-reminder>';

    // AGY archive turn: user text followed by trailing local-time system-reminder(s)
    const agyMsgs = [
      msg('user', [{ type: 'text', text: ownerText }, { type: 'text', text: reminder }, { type: 'text', text: reminder2 }]),
      msg('assistant', [{ type: 'text', text: 'Done.' }]),
    ];
    const agyArchive = renderArchive(agyMsgs, 0, 2).text;
    const archPath = path.join(dir, 'agy.md');
    fs.writeFileSync(archPath, agyArchive);

    const folded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: archPath, turns: 'T0-T1' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: ownerText },
        { kind: 'work-summary', first: 1, last: 1, text: LONG_NOTE },
      ],
    });
    const { blocks } = ownerPointers({ blocks: [folded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') });
    const newPtr = blocks[0].items[0];
    const { sha: _drop, ...legacyPtr } = newPtr;

    // 1) New sha-tagged AGY pointer recovers cleanly
    const rNew = recoverPointers(agyArchive, [newPtr]);
    assert.deepEqual(rNew.missing, []);
    assert.equal(rNew.texts.get(newPtr), ownerText);

    // 2) Legacy sha-less AGY pointer ALSO recovers cleanly without trailing <system-reminder>
    const rLegacy = recoverPointers(agyArchive, [legacyPtr]);
    assert.deepEqual(rLegacy.missing, []);
    assert.equal(rLegacy.texts.get(legacyPtr), ownerText.trim());
    assert.equal(rLegacy.texts.get(legacyPtr).includes('<system-reminder>'), false);

    // 3) Negative control: two genuinely different messages sharing the same first sentence
    const msgA = `Check the build pipeline. ${'First branch handles staging validation and canary checks thoroughly. '.repeat(5)}`;
    const msgB = `Check the build pipeline. ${'Second branch handles production rollback and database snapshot checks thoroughly. '.repeat(5)}`;
    const twoArchive = renderArchive([
      msg('user', [{ type: 'text', text: msgA }]),
      msg('assistant', [{ type: 'text', text: 'a' }]),
      msg('user', [{ type: 'text', text: msgB }]),
      msg('assistant', [{ type: 'text', text: 'b' }]),
    ], 0, 4).text;
    const twoPath = path.join(dir, 'two.md');
    fs.writeFileSync(twoPath, twoArchive);
    const twoFolded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: twoPath, turns: 'T0-T3' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: msgA },
        { kind: 'user', n: 2, text: msgB },
        { kind: 'work-summary', first: 1, last: 2, text: LONG_NOTE },
      ],
    });
    const twoPointed = ownerPointers({ blocks: [twoFolded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') }).blocks;
    const pA = twoPointed[0].items[0];
    const pB = twoPointed[0].items[1];
    assert.equal(pA.text, pB.text, 'both pointers share the same rendered line');
    assert.notEqual(pA.sha, pB.sha, 'distinct messages get distinct sha');

    // Without sha: MUST stay ambiguous
    const { sha: _s1, ...pALegacy } = pA;
    const { sha: _s2, ...pBLegacy } = pB;
    const rAmbig = recoverPointers(twoArchive, [pALegacy, pBLegacy]);
    assert.deepEqual(rAmbig.missing, ['#1 (ambiguous)', '#2 (ambiguous)']);

    // With sha: BOTH recover unambiguously!
    const rBoth = recoverPointers(twoArchive, [pA, pB]);
    assert.deepEqual(rBoth.missing, []);
    assert.equal(rBoth.texts.get(pA), msgA);
    assert.equal(rBoth.texts.get(pB), msgB);

    // Mismatched sha fails closed
    const badShaPtr = { ...pA, sha: '0000000000000000' };
    const rBad = recoverPointers(twoArchive, [badShaPtr]);
    assert.equal(rBad.texts.size, 0);
    assert.deepEqual(rBad.missing, ['#1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-C: ownerDigest summarizes legacy sha-less AGY pointer blocks end-to-end', async () => {
  const dir = tmpDir();
  try {
    const reminder = '<system-reminder>\nThe current local time is 2026-12-15 05:10:00.\n</system-reminder>';
    const ownerTexts = Array.from({ length: 6 }, (_, i) => `Rule ${i + 1}: always verify build artifact ${i + 1} before deploying to staging or production. ${'Never skip checksum verification, canary monitoring, or rollback drills for any service. '.repeat(8)}`);
    const msgs = ownerTexts.flatMap((t, i) => [
      msg('user', [{ type: 'text', text: t }, { type: 'text', text: reminder }]),
      msg('assistant', [{ type: 'text', text: `Noted rule ${i + 1}.` }]),
    ]);
    const archiveText = renderArchive(msgs, 0, msgs.length).text;
    const archHash = crypto.createHash('sha256').update(archiveText).digest('hex').slice(0, 12);
    const archPath = path.join(dir, `000000-000012-${archHash}.md`);
    fs.writeFileSync(archPath, archiveText);

    const folded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: archPath, turns: 'T0-T11' },
      recompacted: 0,
      items: [
        ...ownerTexts.map((text, i) => ({ kind: 'user', n: i + 1, text })),
        { kind: 'work-summary', first: 1, last: ownerTexts.length, text: LONG_NOTE },
      ],
    });
    const pointed = ownerPointers({ blocks: [folded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') }).blocks;
    // Strip sha to simulate pre-existing legacy pointers stored before PR #13
    const legacyItems = pointed[0].items.map((it) => {
      if (!it.pointer) return it;
      const { sha: _strip, ...rest } = it;
      return rest;
    });
    const legacyBlock = { ...pointed[0], items: legacyItems };

    const sent = [];
    const logs = [];
    const glm = {
      baseUrl: 'https://example.invalid',
      apiKey: 'test-key',
      model: 'glm-test',
      fetch: async (_url, opts) => {
        sent.push(JSON.parse(opts.body));
        return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: 'Verify all build artifacts, checksums, and rollback drills before release (#1-#6).' }], stop_reason: 'end_turn', usage: {} }; } };
      },
    };
    const out = await ownerDigest({ blocks: [legacyBlock], keepNewest: 0, glm, expect: 0.2, readFile: (p) => fs.readFileSync(p, 'utf8'), log: (m) => logs.push(m) });
    assert.equal(sent.length, 1, `ownerDigest should recover legacy AGY pointers and call GLM: ${logs.join(' | ')}`);
    assert.ok(out.blocks[0].items.some((it) => it.kind === 'owner-digest'), 'digest item written');
    assert.equal(sent[0].messages[0].content.includes('<system-reminder>'), false, 'trailing reminder excluded from digest prompt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Item 4 (P1-A): Archive-backed legacy harness cleanup + compact compactionHeader
// ============================================================================

test('P1-A: HARNESS_LEAD matches model output error with and without trailing period', () => {
  const keep = ownerKeeper(null);
  assert.equal(keep({ kind: 'user', text: 'Error: model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again.' }), false);
  assert.equal(keep({ kind: 'user', text: 'Error: model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again' }), false);
  assert.equal(keep({ kind: 'user', text: 'Please try again after fixing the build.' }), true, 'negative control: ordinary user message kept');
});

test('P1-A: dropArchivedLegacyHarness removes only archived legacy harness user items, preserves numbering & unarchived items, and wires into Trigger', async () => {
  const dir = tmpDir();
  try {
    const sysMsg = '<SYSTEM_MESSAGE>\n[Message] priority=HIGH content=automated ping\n</SYSTEM_MESSAGE>';
    const peerMsg = '[Message from hub agent "worker-a"]: build finished';
    const emptyErr = 'Error: model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again';
    const unarchivedHarness = '[Message from hub agent "worker-b"]: NOT in archive';
    const realOwner = 'Keep the staging database isolated from production.';

    const archPath = path.join(dir, '000001-000008-112233445566.md');
    const archText = renderArchive([
      msg('user', [{ type: 'text', text: sysMsg }]),
      msg('assistant', [{ type: 'text', text: 'ack' }]),
      msg('user', [{ type: 'text', text: realOwner }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      msg('user', [{ type: 'text', text: peerMsg }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      msg('user', [{ type: 'text', text: emptyErr }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 8).text;
    fs.writeFileSync(archPath, archText);

    const blockWithHarness = {
      header: 'H',
      layout: 2,
      attrs: { archive: archPath, turns: 'T0-T7' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: sysMsg },
        { kind: 'user', n: 2, text: realOwner },
        { kind: 'user', n: 3, text: peerMsg },
        { kind: 'user', n: 4, text: emptyErr },
        { kind: 'user', n: 5, text: unarchivedHarness },
        { kind: 'channel', n: 6, text: '<channel source="watch">[Message from hub agent "worker-a"]: channel stays</channel>' },
        { kind: 'work-summary', first: 1, last: 6, text: 'Work summary.' },
      ],
    };
    const cleanBlock = {
      header: 'H',
      layout: 2,
      attrs: { archive: path.join(dir, 'should-not-be-read.md'), turns: 'T8-T9' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: 'Ordinary message only.' },
        { kind: 'work-summary', first: 1, last: 1, text: 'Clean.' },
      ],
    };
    const missingArchBlock = {
      header: 'H',
      layout: 2,
      attrs: { archive: path.join(dir, 'does-not-exist.md'), turns: 'T10-T11' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: sysMsg },
        { kind: 'work-summary', first: 1, last: 1, text: 'No archive.' },
      ],
    };

    const reads = [];
    const logs = [];
    const res = dropArchivedLegacyHarness({
      blocks: [blockWithHarness, cleanBlock, missingArchBlock],
      archiveDir: dir,
      readFile: (p) => { reads.push(p); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; },
      log: (m) => logs.push(m),
    });

    assert.equal(res.stats.items, 3);
    assert.equal(res.stats.blocks, 1);
    assert.equal(reads.includes(cleanBlock.attrs.archive), false, 'lazy read: clean block archive never opened');
    // Preserved items keep their original n numbers (2, 5, 6) without renumbering!
    const remainingUserNs = res.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.n);
    assert.deepEqual(remainingUserNs, [2, 5], 'real owner (#2) and unarchived harness (#5) preserved with original numbers');
    assert.ok(res.blocks[0].items.some((it) => it.kind === 'channel' && it.n === 6), 'channel item preserved');
    assert.equal(res.blocks[2].items[0].text, sysMsg, 'negative control: missing archive keeps harness item untouched');
    assert.ok(logs.some((l) => /legacy harness cleanup: removed 3 archived harness item\(s\) across 1 block\(s\)/.test(l)), logs.join('\n'));

    // Idempotent second run returns exact same blocks reference
    const again = dropArchivedLegacyHarness({ blocks: res.blocks, archiveDir: dir });
    assert.equal(again.blocks, res.blocks);
    assert.equal(again.stats.items, 0);

    // Wired into Trigger.run(): cleans legacy harness items from carried blocks and survives cleanup errors
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const pad = 'x'.repeat(20_000);
    const msgs = [
      msg('user', [{ type: 'text', text: 'open' }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      ...Array.from({ length: 12 }, (_, i) => [
        msg('user', [{ type: 'text', text: `q${i}` }]),
        msg('assistant', [{ type: 'text', text: `a${i}${pad}` }]),
      ]).flat(),
      msg('user', [{ type: 'text', text: 'tail' }]),
    ];
    const trigLogs = [];
    const tr = new Trigger({
      store,
      trigger: 10,
      fraction: 0.5,
      hardCap: 1e9,
      retryMs: 0,
      archiveDir: dir,
      render: renderStack,
      cleanup: dropArchivedLegacyHarness,
      log: (m) => trigLogs.push(m),
      compact: async () => {
        const blocks = [blockWithHarness];
        return { blocks, summary: renderStack(blocks) };
      },
    });
    const body = { tools: [{ name: 'Read' }], messages: msgs };
    tr.onRequest('sess-clean', body);
    const rule = await tr.onUsage('sess-clean', { input_tokens: 1e6 }, body);
    assert.ok(rule);
    assert.deepEqual(rule.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.n), [2, 5]);
    assert.ok(trigLogs.some((l) => /legacy harness cleanup: removed 3 archived harness item\(s\)/.test(l)), trigLogs.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-A: compactionHeader is byte-identical for <= 20 rounds and compacts > 20 rounds to first 3 + omitted + last 15', () => {
  const mkTimes = (n) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString());

  // Exact byte-identity for 1 and 20 rounds
  const t1 = mkTimes(1);
  assert.equal(
    compactionHeader(t1),
    `<compaction-info rounds="1" last="${t1[0]}">\n`
    + 'This conversation has been compacted 1 time by the context proxy: 2026-12-01 05:00 Tashkent (2026-12-01T00:00Z). '
    + 'The compacted history below replaces the earlier part of the conversation; everything after it is verbatim.\n'
    + '</compaction-info>',
  );

  const t20 = mkTimes(20);
  const h20 = compactionHeader(t20);
  assert.equal(h20.includes('earlier omitted'), false, '20 rounds must not compact');
  assert.equal((h20.match(/Tashkent/g) || []).length, 20);

  // 25 rounds: first 3 + "… (7 earlier omitted) …" + last 15
  const t25 = mkTimes(25);
  const h25 = compactionHeader(t25);
  assert.ok(h25.startsWith(`<compaction-info rounds="25" last="${t25[24]}">\n`));
  assert.ok(h25.includes('; … (7 earlier omitted) …; '), h25);
  assert.equal((h25.match(/Tashkent/g) || []).length, 18);
  assert.ok(h25.includes('2026-12-01T00:02Z)'), '3rd round kept');
  assert.equal(h25.includes('2026-12-01T00:03Z)'), false, '4th round omitted');
  assert.equal(h25.includes('2026-12-01T00:09Z)'), false, '10th round omitted');
  assert.ok(h25.includes('2026-12-01T00:10Z)'), '11th round (first of last 15) kept');

  // 447 rounds: first 3 + "… (429 earlier omitted) …" + last 15, bounded length
  const t447 = mkTimes(447);
  const h447 = compactionHeader(t447, true);
  assert.ok(h447.startsWith(`<compaction-info rounds="447" last="${t447[446]}">\n`));
  assert.ok(h447.includes('; … (429 earlier omitted) …; '), h447);
  assert.ok(h447.includes(', plus earlier compaction(s) whose times were not recorded.'), h447);
  assert.ok(h447.length < 1500, `header should stay compact, got ${h447.length} chars`);
});

// ============================================================================
// Item 5 (P1-B): Refresh stale carried SKILL.md copies from disk
// ============================================================================

test('P1-B: refreshCarriedSkills updates changed SKILL.md from disk (stripping frontmatter) and enforces all security negative controls', { skip: POSIX }, () => {
  const dir = tmpDir();
  const outside = tmpDir('pc-pr13-out-');
  try {
    const w = (root, rel, text) => {
      const p = path.join(root, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      return p;
    };

    // 1) Updated skill with frontmatter -> refreshed, k.name preserved, log emitted
    const skUpdated = w(dir, 'ws/.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: v2\n---\n\n# Deploy v2\nNew checklist.\n');
    const carriedUpdated = { name: 'custom-deploy', text: `Base directory for this skill: ${path.dirname(skUpdated)}\n\n# Deploy v1\nOld checklist.` };

    // 2) Unchanged skill -> same reference, no log
    const skSame = w(dir, 'ws/.agents/skills/steady/SKILL.md', '# Steady\nSame body.\n');
    const carriedSame = { name: 'steady', text: `Base directory for this skill: ${path.dirname(skSame)}\n\n# Steady\nSame body.` };

    // 3) Negative control: missing file keeps carried copy intact
    const carriedMissing = { name: 'gone', text: `Base directory for this skill: ${path.join(dir, 'ws/.claude/skills/gone')}\n\n# Gone v1\nStill here.` };

    // 4) Negative control: outside readRoots keeps carried copy intact
    const skOutside = w(outside, 'ext/.claude/skills/ext-skill/SKILL.md', '# External v2\n');
    const carriedOutside = { name: 'ext-skill', text: `Base directory for this skill: ${path.dirname(skOutside)}\n\n# External v1` };

    // 5) Negative control: direct file symlink keeps carried copy intact
    const realTarget = w(dir, 'ws/.claude/skills/real-one/SKILL.md', '# Target v2\n');
    const linkDir = path.join(dir, 'ws/.claude/skills/linked-file');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(realTarget, path.join(linkDir, 'SKILL.md'));
    const carriedLink = { name: 'linked-file', text: `Base directory for this skill: ${linkDir}\n\n# Link v1` };

    // 6) Negative control: credential-like content (SECRET_TEXT) keeps carried copy intact
    const skLeaky = w(dir, 'ws/.claude/skills/leaky/SKILL.md', '# Leaky v2\napi_key = abcd1234efgh5678\n');
    const carriedLeaky = { name: 'leaky', text: `Base directory for this skill: ${path.dirname(skLeaky)}\n\n# Leaky v1` };

    // 7) Negative control: oversized file (> PIN_FILE_CHARS) keeps carried copy intact
    const skBig = w(dir, 'ws/.claude/skills/huge/SKILL.md', `# Huge\n${'a'.repeat(PIN_FILE_CHARS + 50)}\n`);
    const carriedBig = { name: 'huge', text: `Base directory for this skill: ${path.dirname(skBig)}\n\n# Huge v1` };

    // 8) Negative control: traversal in dir keeps carried copy intact
    const carriedTrav = { name: 'trav', text: `Base directory for this skill: ${dir}/ws/.claude/skills/../skills/deploy\n\n# Trav v1` };

    const logs = [];
    const out = refreshCarriedSkills(
      [carriedUpdated, carriedSame, carriedMissing, carriedOutside, carriedLink, carriedLeaky, carriedBig, carriedTrav],
      [dir],
      (m) => logs.push(m),
    );

    assert.equal(out[0].name, 'custom-deploy', 'k.name preserved on refresh');
    assert.equal(out[0].text, `Base directory for this skill: ${path.dirname(skUpdated)}\n\n# Deploy v2\nNew checklist.`);
    assert.equal(logs.length, 1, `only updated skill logged: ${logs.join(' | ')}`);
    assert.match(logs[0], /skill refreshed from disk: custom-deploy/);

    assert.equal(out[1], carriedSame, 'unchanged skill returned as-is');
    assert.equal(out[2], carriedMissing, 'missing file keeps carried copy');
    assert.equal(out[3], carriedOutside, 'outside readRoots keeps carried copy');
    assert.equal(out[4], carriedLink, 'direct file symlink keeps carried copy');
    assert.equal(out[5], carriedLeaky, 'credential-like content keeps carried copy');
    assert.equal(out[6], carriedBig, 'oversized file keeps carried copy');
    assert.equal(out[7], carriedTrav, 'path traversal keeps carried copy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('P1-B: Trigger.run refreshes carried SKILL.md across compactions with explicit readRoots', { skip: POSIX }, async () => {
  const dir = tmpDir();
  try {
    const skFile = path.join(dir, 'ws/.agents/skills/release-flow/SKILL.md');
    fs.mkdirSync(path.dirname(skFile), { recursive: true });
    fs.writeFileSync(skFile, '---\nname: release-flow\n---\n\n# Release Flow v1\nStep 1.\n');

    const pad = 'x'.repeat(20_000);
    const mkBody = (k, extra = []) => ({
      metadata: { user_id: JSON.stringify({ session_id: '77777777-0000-4000-8000-000000000001' }) },
      tools: [{ name: 'Read' }],
      messages: [
        msg('user', [{ type: 'text', text: 'open' }]),
        msg('assistant', [{ type: 'text', text: 'ok' }]),
        ...extra,
        ...Array.from({ length: k }, (_, i) => [
          msg('user', [{ type: 'text', text: `q${i}` }]),
          msg('assistant', [{ type: 'text', text: `a${i}${pad}` }]),
        ]).flat(),
        msg('user', [{ type: 'text', text: 'tail' }]),
      ],
    });
    const readCall = [
      msg('assistant', [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: skFile } }]),
      msg('user', [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }]),
    ];

    const logs = [];
    const tr = new Trigger({
      store: new RuleStore(path.join(dir, 'store'), () => {}),
      trigger: 10,
      fraction: 0.5,
      hardCap: 1e9,
      retryMs: 0,
      readRoots: [dir],
      render: renderStack,
      log: (m) => logs.push(m),
      compact: async () => {
        const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did work.' }] }];
        return { blocks, summary: renderStack(blocks) };
      },
    });

    const key = '77777777-0000-4000-8000-000000000001-aaaaaaaaaa';
    const b1 = mkBody(8, readCall);
    tr.onRequest(key, b1);
    const r1 = await tr.onUsage(key, { cache_read_input_tokens: 1e6 }, b1);
    assert.ok(r1?.skills?.[0]?.text.includes('Release Flow v1'));

    // Edit SKILL.md on disk; next compaction carries skill from prev.skills (Read is in compacted span) and refreshes it
    fs.writeFileSync(skFile, '---\nname: release-flow\n---\n\n# Release Flow v2\nStep 1 and Step 2.\n');
    const b2 = mkBody(20, readCall);
    tr.onRequest(key, b2);
    const r2 = await tr.onUsage(key, { cache_read_input_tokens: 2e6 }, b2);
    assert.ok(r2?.skills?.[0]?.text.includes('Release Flow v2'), 'carried skill refreshed from disk');
    assert.ok(logs.some((l) => /skill refreshed from disk: release-flow/.test(l)), logs.join('\n'));

    // Delete SKILL.md on disk; next compaction keeps v2 intact (never lost)
    fs.rmSync(skFile);
    const b3 = mkBody(36, readCall);
    tr.onRequest(key, b3);
    const r3 = await tr.onUsage(key, { cache_read_input_tokens: 3e6 }, b3);
    assert.ok(r3?.skills?.[0]?.text.includes('Release Flow v2'), 'deleted disk file never drops carried skill');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Audit Round-1 Approved Hardening Regression Tests (H1-H3, M1-M6, L1-L3)
// ============================================================================

test('H1: suspended compaction retains snapshotted prev attachments even when concurrent lookup dehydrates prev mid-await', async () => {
  const dir = tmpDir();
  try {
    const pad = 'x'.repeat(16_000);
    const mkMsgs = (turns) => [
      msg('user', [{ type: 'text', text: 'open' }]),
      msg('assistant', [{ type: 'text', text: 'ready' }]),
      ...Array.from({ length: turns }, (_, i) => [
        msg('user', [{ type: 'text', text: `u${i}` }]),
        msg('assistant', [{ type: 'text', text: `a${i}${pad}` }]),
      ]).flat(),
      msg('user', [{ type: 'text', text: 'tail' }]),
    ];
    const allMsgs = mkMsgs(16);
    const attFor = (tag) => [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(tag.repeat(400)).toString('base64') } }];
    const mkRule = (len, tag, at) => ({
      keepHead: 1,
      prefixLen: len,
      prefixHash: resume2PrefixHash(allMsgs, len, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(allMsgs, 1, len),
      summary: `<compacted-history>\nsummary-${tag}\n</compacted-history>`,
      attachments: attFor(tag),
      toolRefs: [],
      toolAdds: [],
      made: { at, atTokens: 1000, messages: len + 2, base: 1, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });

    const session = 'sess-h1-0123456789';
    // keepHydrated=1 so hydrating an older rule immediately dehydrates any non-top rule
    const store = new RuleStore(path.join(dir, 'store'), () => {}, { keepHydrated: 1, dehydrateBytes: 256 });
    const rOld = store.publish(session, mkRule(4, 'OLD', '2026-12-10T01:00:00.000Z'));
    const rMid = store.publish(session, mkRule(8, 'MID', '2026-12-10T02:00:00.000Z'));
    // A longer rule from another branch that stays top-1 hydrated; our request diverges after len 8 so it matches rMid!
    const otherBranch = [...allMsgs.slice(0, 10), msg('user', [{ type: 'text', text: 'other-branch' }]), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'end' }])];
    store.publish(session, {
      keepHead: 1,
      prefixLen: 12,
      prefixHash: resume2PrefixHash(otherBranch, 12, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(otherBranch, 1, 12),
      summary: '<compacted-history>\nsummary-TOP\n</compacted-history>',
      attachments: attFor('TOP'),
      toolRefs: [],
      toolAdds: [],
      made: { at: '2026-12-10T03:00:00.000Z', atTokens: 1000, messages: 13, base: 1, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });
    assert.equal(rMid._dehydrated, true, 'rMid starts dehydrated behind prefixLen 12');

    let releaseCompact;
    let seenOffset = -1;
    const compactStarted = new Promise((resolve) => {
      releaseCompact = resolve;
    });
    let compactResolve;
    const tr = new Trigger({
      store,
      trigger: 10,
      fraction: 0.5,
      hardCap: 1e9,
      retryMs: 0,
      render: renderStack,
      log: () => {},
      compact: async ({ attachmentOffset }) => {
        seenOffset = attachmentOffset;
        releaseCompact();
        await new Promise((res) => { compactResolve = res; });
        const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Compacted span.' }] }];
        return { blocks, summary: renderStack(blocks) };
      },
    });

    const reqBody = { tools: [{ name: 'Read' }], messages: allMsgs };
    tr.onRequest(session, reqBody);
    const pending = tr.onUsage(session, { input_tokens: 1e6 }, reqBody);
    await compactStarted;
    assert.equal(seenOffset, 1, 'compactor saw snapshotted prev attachment count');

    // While compaction is suspended on await, another lookup hydrates rOld -> dehydrates rMid in place!
    assert.ok(tr.ruleById(session, ruleId(rOld)));
    assert.equal(rMid._dehydrated, true, 'concurrent hydration dehydrated rMid during await');
    assert.equal(rMid.attachments.length, 0);

    compactResolve();
    const published = await pending;
    assert.ok(published, 'successor rule published cleanly');
    assert.equal(published.attachments.length, 1, 'successor retained snapshotted prev attachment');
    assert.equal(published.attachments[0].source.data, attFor('MID')[0].source.data);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-B hardening: tampered digest fails closed with safe log, aligned view stays synced with hydration & addSig, UTF-8 bytes & cold-load tie ranking', () => {
  const dir = tmpDir();
  try {
    const effort = { role: 'system', content: [], output_config: { effort: 'high' } };
    const baseMsgs = [
      msg('user', [{ type: 'text', text: 'open' }]),
      effort,
      msg('assistant', [{ type: 'text', text: 'ready' }]),
      msg('user', [{ type: 'text', text: 'u1' }]),
      msg('assistant', [{ type: 'text', text: 'a1' }]),
      msg('user', [{ type: 'text', text: 'u2' }]),
      msg('assistant', [{ type: 'text', text: 'a2' }]),
      msg('user', [{ type: 'text', text: 'tail' }]),
    ];
    // Multi-byte UTF-8 attachment: 40 chars of 4-byte emoji = 160 UTF-8 bytes (exceeds limit 120 even though .length=80)
    const utf8Att = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '🚀'.repeat(40) } }];
    const session = 'sess-p0b-hard-0123456789';
    const logs = [];
    const store1 = new RuleStore(path.join(dir, 'store'), (m) => logs.push(m), { keepHydrated: 1, dehydrateBytes: 120 });

    const r1 = store1.publish(session, {
      keepHead: 2,
      prefixLen: 5,
      prefixHash: resume2PrefixHash(baseMsgs, 5, 2),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(baseMsgs, 2, 5),
      headControls: [{ at: 1, message: effort }],
      summary: 'sum-1',
      attachments: utf8Att,
      toolRefs: [],
      toolAdds: [],
      made: { at: '2026-12-10T01:00:00.000Z', atTokens: 1000, messages: 8, base: 2, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });
    const r2a = store1.publish(session, {
      keepHead: 2,
      prefixLen: 7,
      prefixHash: resume2PrefixHash(baseMsgs, 7, 2),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(baseMsgs, 2, 7),
      summary: 'sum-2a',
      attachments: utf8Att,
      toolRefs: [],
      toolAdds: [],
      made: { at: '2026-12-10T02:00:00.000Z', atTokens: 1000, messages: 8, base: 2, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });
    // Same prefixLen=7 tie with a NEWER made.at (on a divergent prefix so it gets a distinct filename)
    const altMsgs = [...baseMsgs.slice(0, 6), msg('assistant', [{ type: 'text', text: 'a2-alt' }]), msg('user', [{ type: 'text', text: 'tail' }])];
    const r2b = store1.publish(session, {
      keepHead: 2,
      prefixLen: 7,
      prefixHash: resume2PrefixHash(altMsgs, 7, 2),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(altMsgs, 2, 7),
      summary: 'sum-2b-newer',
      attachments: utf8Att,
      toolRefs: [],
      toolAdds: [],
      made: { at: '2026-12-10T05:00:00.000Z', atTokens: 1000, messages: 8, base: 2, spanTokensEst: 100, boundary: 'user', ms: 5 },
    });

    // UTF-8 multi-byte threshold dehydrated r1 and older tie r2a while keeping newer tie r2b hydrated
    assert.equal(r1._dehydrated, true, 'UTF-8 multi-byte attachment exceeded byte threshold and dehydrated');
    assert.equal(r2a._dehydrated, true, 'older prefixLen tie dehydrated');
    assert.equal(r2b._dehydrated, false, 'newer prefixLen tie kept hydrated');

    // Cold reload: cutoff tie ranking matches publish() (r2b hydrated, r2a and r1 dehydrated)
    const logs2 = [];
    const store2 = new RuleStore(path.join(dir, 'store'), (m) => logs2.push(m), { keepHydrated: 1, dehydrateBytes: 120 });
    const reloaded = store2.rules(session);
    const bySum = new Map(reloaded.map((r) => [r.summary, r]));
    assert.equal(bySum.get('sum-2b-newer')._dehydrated, false, 'cold load keeps newer tie hydrated');
    assert.equal(bySum.get('sum-2a')._dehydrated, true, 'cold load dehydrates older tie');
    assert.equal(bySum.get('sum-1')._dehydrated, true, 'cold load dehydrates older rule');

    // Aligned-view match (effort message omitted from request head) transparently hydrates r1 and shares _sigFile
    const unalignedReq = [baseMsgs[0], ...baseMsgs.slice(2, 6), msg('user', [{ type: 'text', text: 'branch' }])];
    const alignedHit = store2.matchAny(unalignedReq, session);
    assert.ok(alignedHit?.rule.aligned === -1, 'matched via aligned view');
    assert.equal(alignedHit.rule._dehydrated, false);
    assert.equal(alignedHit.rule.attachments.length, 1);
    assert.equal(alignedHit.rule.attachments[0].source.data, utf8Att[0].source.data);
    const sig = `${'c'.repeat(32)}:${'d'.repeat(16)}`;
    assert.equal(store2.addSig(alignedHit.rule, sig), true);
    assert.equal(fs.existsSync(bySum.get('sum-1')._sigFile), true, 'aligned view addSig wrote to original _sigFile');

    // Tampered disk file: validRule passes, but summary/attachments digest mismatches _sigFile -> fails closed!
    const rawR2a = JSON.parse(fs.readFileSync(bySum.get('sum-2a')._file, 'utf8'));
    rawR2a.attachments = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'TAMPERED_SECRET_MARKER' } }];
    fs.writeFileSync(bySum.get('sum-2a')._file, JSON.stringify(rawR2a));
    logs2.length = 0;
    const tamperedHit = store2.matchAny(baseMsgs, session);
    assert.equal(tamperedHit, null, 'tampered dehydrated rule fails closed');
    assert.ok(logs2.some((l) => /ALARM rule store: failed to hydrate rule/.test(l)), logs2.join('\n'));
    assert.equal(logs2.join('\n').includes('TAMPERED_SECRET_MARKER'), false, 'error log never leaks stored content');

    // Corrupt JSON on disk: error log must not leak JSON content excerpt (L3)
    const store3 = new RuleStore(path.join(dir, 'store'), (m) => logs2.push(m), { keepHydrated: 1, dehydrateBytes: 120 });
    const l1 = store3.rules(session).find((r) => r.summary === 'sum-1');
    assert.equal(l1._dehydrated, true);
    fs.writeFileSync(l1._file, '{"secret":"DO_NOT_LEAK_TOKEN"');
    logs2.length = 0;
    assert.equal(store3.hydrate(l1, session), null);
    assert.ok(logs2.some((l) => /ALARM rule store: failed to hydrate rule .*\(SyntaxError\)/.test(l)), logs2.join('\n'));
    assert.equal(logs2.join('\n').includes('DO_NOT_LEAK_TOKEN'), false, 'SyntaxError log never leaks raw file excerpt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H2, M3 & P1-A hardening: mixed [harness+owner] never deleted, work-summary placement repaired, merged archives supported, cleanup errors survived, 20-round exact header', async () => {
  const dir = tmpDir();
  try {
    const peerOnly = '[Message from hub agent "worker-a"]: build ok';
    const ownerPart = 'Please deploy to staging after QA signs off.';
    // Archive has two separate blocks joined with \n\n; legacy classifier hypothetically fused them with \n
    const mixedFused = `${peerOnly}\n${ownerPart}`;
    const closedPlusOwner = `<SYSTEM_MESSAGE>\nautomated event\n</SYSTEM_MESSAGE>\n\n${ownerPart}`;

    const arch1 = path.join(dir, '000001-000004-111111111111.md');
    const arch2 = path.join(dir, '000005-000008-222222222222.md');
    const sysOnly = '<SYSTEM_MESSAGE>\n[Message] priority=LOW content=heartbeat\n</SYSTEM_MESSAGE>';
    fs.writeFileSync(arch1, renderArchive([
      msg('user', [{ type: 'text', text: peerOnly }, { type: 'text', text: ownerPart }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      msg('user', [{ type: 'text', text: closedPlusOwner }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 4).text);
    fs.writeFileSync(arch2, renderArchive([
      msg('user', [{ type: 'text', text: sysOnly }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 2).text);

    const mergedBlock = {
      header: 'H',
      layout: 2,
      attrs: { archive: arch1, turns: 'T0-T5' },
      archives: [{ turns: 'T0-T3', path: arch1 }, { turns: 'T4-T5', path: arch2 }],
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: peerOnly },
        { kind: 'user', n: 2, text: mixedFused },
        { kind: 'user', n: 3, text: closedPlusOwner },
        { kind: 'user', n: 4, text: sysOnly },
        { kind: 'user', n: 5, text: ownerPart },
        // Work summaries referencing dropped #1 and #4
        { kind: 'work-summary', first: 1, last: 5, text: 'Span across 1..5.' },
        { kind: 'work-summary', after: 4, text: 'Work after 4.' },
      ],
    };

    const res = dropArchivedLegacyHarness({ blocks: [mergedBlock], archiveDir: dir });
    assert.equal(res.stats.items, 2, 'only pure archived harness items (#1 from arch1 and #4 from arch2) removed');
    const keptUsers = res.blocks[0].items.filter((it) => it.kind === 'user');
    assert.deepEqual(keptUsers.map((it) => it.n), [2, 3, 5], 'mixed fused (#2), closed+owner (#3), and pure owner (#5) preserved');
    // Work-summary placement repaired (M3): first=1..last=5 -> first=2..last=5; after=4 -> after=3
    const workItems = res.blocks[0].items.filter((it) => it.kind === 'work-summary');
    assert.deepEqual({ first: workItems[0].first, last: workItems[0].last }, { first: 2, last: 5 });
    assert.equal(workItems[1].after, 3);
    assert.doesNotThrow(() => renderStack(res.blocks));

    // Throwing and malformed cleanup hooks are survived safely by Trigger.runOnce()
    const pad = 'x'.repeat(20_000);
    const msgs = [
      msg('user', [{ type: 'text', text: 'open' }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      ...Array.from({ length: 12 }, (_, i) => [
        msg('user', [{ type: 'text', text: `q${i}` }]),
        msg('assistant', [{ type: 'text', text: `a${i}${pad}` }]),
      ]).flat(),
      msg('user', [{ type: 'text', text: 'tail' }]),
    ];
    for (const badCleanup of [() => { throw new Error('boom'); }, () => ({ blocks: [] })]) {
      const trigLogs = [];
      const tr = new Trigger({
        store: new RuleStore(path.join(dir, `store-${Math.random().toString(16).slice(2)}`), () => {}),
        trigger: 10,
        fraction: 0.5,
        hardCap: 1e9,
        retryMs: 0,
        archiveDir: dir,
        render: renderStack,
        cleanup: badCleanup,
        log: (m) => trigLogs.push(m),
        compact: async () => {
          const b = [{ header: 'H', layout: 2, attrs: { archive: arch1, turns: 'T0-T3' }, recompacted: 0, items: [{ kind: 'user', n: 1, text: peerOnly }, { kind: 'work-summary', first: 1, last: 1, text: 'Did.' }] }];
          return { blocks: b, summary: renderStack(b) };
        },
      });
      const body = { tools: [{ name: 'Read' }], messages: msgs };
      tr.onRequest('sess-bad-cleanup', body);
      const r = await tr.onUsage('sess-bad-cleanup', { input_tokens: 1e6 }, body);
      assert.ok(r, 'compaction still publishes when cleanup throws or returns malformed blocks');
      assert.equal(r.blocks[0].items[0].text, peerOnly, 'blocks kept untouched on cleanup failure');
      assert.ok(trigLogs.some((l) => /ALARM \[compact\] sess-bad-cleanup: legacy harness cleanup failed/.test(l)), trigLogs.join('\n'));
    }

    // Exact byte-equality assertion for 20-round compactionHeader()
    const t20 = Array.from({ length: 20 }, (_, i) => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString());
    const expectedList20 = t20.map((iso) => {
      const tash = new Date(new Date(iso).getTime() + 5 * 3600_000).toISOString().replace('T', ' ').slice(0, 16);
      return `${tash} Tashkent (${iso.slice(0, 16)}Z)`;
    }).join('; ');
    assert.equal(
      compactionHeader(t20),
      `<compaction-info rounds="20" last="${t20[19]}">\n`
      + `This conversation has been compacted 20 times by the context proxy: ${expectedList20}. `
      + 'The compacted history below replaces the earlier part of the conversation; everything after it is verbatim.\n'
      + '</compaction-info>',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H3: refreshed prev.skills v2 is not overwritten by stale v1 skill item in historical blocks when disk file disappears', { skip: POSIX }, async () => {
  const dir = tmpDir();
  try {
    const skFile = path.join(dir, 'ws/.claude/skills/ops-check/SKILL.md');
    fs.mkdirSync(path.dirname(skFile), { recursive: true });
    fs.writeFileSync(skFile, '# Ops Check v1\nInitial rules.\n');
    const v1Text = `Base directory for this skill: ${path.dirname(skFile)}\n\n# Ops Check v1\nInitial rules.`;

    const pad = 'x'.repeat(20_000);
    const mkBody = (k) => ({
      metadata: { user_id: JSON.stringify({ session_id: '88888888-0000-4000-8000-000000000001' }) },
      tools: [{ name: 'Read' }],
      messages: [
        msg('user', [{ type: 'text', text: 'open' }]),
        msg('assistant', [{ type: 'text', text: 'ok' }]),
        ...Array.from({ length: k }, (_, i) => [
          msg('user', [{ type: 'text', text: `q${i}` }]),
          msg('assistant', [{ type: 'text', text: `a${i}${pad}` }]),
        ]).flat(),
        msg('user', [{ type: 'text', text: 'tail' }]),
      ],
    });

    let round = 0;
    const tr = new Trigger({
      store: new RuleStore(path.join(dir, 'store'), () => {}),
      trigger: 10,
      fraction: 0.5,
      hardCap: 1e9,
      retryMs: 0,
      readRoots: [dir],
      render: renderStack,
      log: () => {},
      compact: async () => {
        round++;
        const items = round === 1
          ? [{ kind: 'skill', name: 'ops-check', text: v1Text }, { kind: 'work-summary', text: 'Round 1.' }]
          : [{ kind: 'work-summary', text: `Round ${round}.` }];
        const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items }];
        return { blocks, summary: renderStack(blocks) };
      },
    });

    const key = '88888888-0000-4000-8000-000000000001-aaaaaaaaaa';
    const b1 = mkBody(6);
    tr.onRequest(key, b1);
    const r1 = await tr.onUsage(key, { cache_read_input_tokens: 1e6 }, b1);
    assert.ok(r1.skills?.[0]?.text.includes('Ops Check v1'));
    assert.ok(r1.blocks[0].items.some((it) => it.kind === 'skill' && it.text.includes('Ops Check v1')), 'historical block holds v1');

    // Update SKILL.md to v2 -> round 2 refreshes rule.skills to v2 (historical block 0 still carries v1)
    fs.writeFileSync(skFile, '# Ops Check v2\nUpdated rules.\n');
    const b2 = mkBody(14);
    tr.onRequest(key, b2);
    const r2 = await tr.onUsage(key, { cache_read_input_tokens: 2e6 }, b2);
    assert.ok(r2.skills?.[0]?.text.includes('Ops Check v2'), 'round 2 refreshed to v2');

    // Now delete SKILL.md on disk -> round 3 must keep v2 from prev.skills and NOT revert to historical block 0 v1!
    fs.rmSync(skFile);
    const b3 = mkBody(28);
    tr.onRequest(key, b3);
    const r3 = await tr.onUsage(key, { cache_read_input_tokens: 3e6 }, b3);
    assert.ok(r3.skills?.[0]?.text.includes('Ops Check v2'), 'v2 retained when disk file disappears; stale historical block v1 did not overwrite it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M1 & M2: inline literal <system-reminder> examples stay ambiguous without sha; nested reminders strip cleanly; multi-block blank-line sha recovers unambiguously', () => {
  const dir = tmpDir();
  try {
    // M1 negative control: two distinct messages with inline literal <system-reminder> examples (no newline)
    const litA = `Use this exact example in the docs. ${'Include the full tag verbatim when testing: '.repeat(12)}<system-reminder>alpha</system-reminder>`;
    const litB = `Use this exact example in the docs. ${'Include the full tag verbatim when testing: '.repeat(12)}<system-reminder>beta</system-reminder>`;
    const litArchive = renderArchive([
      msg('user', [{ type: 'text', text: litA }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
      msg('user', [{ type: 'text', text: litB }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 4).text;
    const litPath = path.join(dir, 'lit.md');
    fs.writeFileSync(litPath, litArchive);
    const litFolded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: litPath, turns: 'T0-T3' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: litA },
        { kind: 'work-summary', first: 1, last: 1, text: LONG_NOTE },
      ],
    });
    const litPtr = ownerPointers({ blocks: [litFolded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') }).blocks[0].items[0];
    assert.equal(litPtr.pointer, true);
    const { sha: _dropLitSha, ...litLegacyPtr } = litPtr;
    const rLitLegacy = recoverPointers(litArchive, [litLegacyPtr]);
    assert.deepEqual(rLitLegacy.missing, ['#1 (ambiguous)'], 'inline literal <system-reminder> examples must remain ambiguous without sha');
    const rLitSha = recoverPointers(litArchive, [litPtr]);
    assert.deepEqual(rLitSha.missing, []);
    assert.equal(rLitSha.texts.get(litPtr), litA);

    // M1 nested trailing <system-reminder> tags
    const nestedOwner = `Keep the staging cluster frozen during release. ${'Wait for explicit sign-off before unfreezing any deployment pipeline. '.repeat(5)}`;
    const nestedRem = '<system-reminder>\nOuter note <system-reminder>inner example</system-reminder> trailing note\n</system-reminder>';
    const nestedArchive = renderArchive([
      msg('user', [{ type: 'text', text: nestedOwner }, { type: 'text', text: nestedRem }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 2).text;
    const nestedPath = path.join(dir, 'nested.md');
    fs.writeFileSync(nestedPath, nestedArchive);
    const nestedFolded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: nestedPath, turns: 'T0-T1' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: nestedOwner },
        { kind: 'work-summary', first: 1, last: 1, text: LONG_NOTE },
      ],
    });
    const nestedPtr = ownerPointers({ blocks: [nestedFolded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') }).blocks[0].items[0];
    const { sha: _dropNestedSha, ...nestedLegacyPtr } = nestedPtr;
    const rNested = recoverPointers(nestedArchive, [nestedLegacyPtr]);
    assert.deepEqual(rNested.missing, []);
    assert.equal(rNested.texts.get(nestedLegacyPtr), nestedOwner.trim());

    // M2: multi-block owner message with blank lines stored as A\n\nB\nC while archive joins blocks as A\n\nB\n\nC
    const partA = `First paragraph of the multi-block instruction. ${'Keep every detail aligned with the release checklist. '.repeat(10)}`;
    const partB = 'Second block paragraph B.';
    const partC = 'Third block paragraph C.';
    const storedJoined = `${partA}\n\n${partB}\n${partC}`;
    const multiArchive = renderArchive([
      msg('user', [{ type: 'text', text: `${partA}\n\n${partB}` }, { type: 'text', text: partC }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 2).text;
    const multiPath = path.join(dir, 'multi.md');
    fs.writeFileSync(multiPath, multiArchive);
    const multiFolded = foldBlock3({
      header: 'H',
      layout: 2,
      attrs: { archive: multiPath, turns: 'T0-T1' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: storedJoined },
        { kind: 'work-summary', first: 1, last: 1, text: LONG_NOTE },
      ],
    });
    const multiPtr = ownerPointers({ blocks: [multiFolded], keepNewest: 0, readFile: (p) => fs.readFileSync(p, 'utf8') }).blocks[0].items[0];
    assert.equal(multiPtr.pointer, true);
    const rMulti = recoverPointers(multiArchive, [multiPtr]);
    assert.deepEqual(rMulti.missing, [], 'multi-block blank-line sha recovers unambiguously');
    assert.equal(rMulti.texts.get(multiPtr), `${partA}\n\n${partB}\n\n${partC}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M6 & L1: refreshCarriedSkills rejects non-skill symlink alias, strips CRLF frontmatter, and keeps carried copy on frontmatter-only EOF file', { skip: POSIX }, () => {
  const dir = tmpDir();
  try {
    const w = (rel, text) => {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      return p;
    };

    // M6: non-skill symlinked directory pointing to a valid .claude/skills/<name> directory -> rejected by SKILL_FILE.test(p)
    const realSkill = w('ws/.claude/skills/real-ops/SKILL.md', '# Real Ops v2\nUpdated.\n');
    const aliasDir = path.join(dir, 'ws/not-a-skill-dir');
    fs.symlinkSync(path.dirname(realSkill), aliasDir);
    const carriedAlias = { name: 'real-ops', text: `Base directory for this skill: ${aliasDir}\n\n# Real Ops v1` };

    // L1a: CRLF frontmatter stripped cleanly
    const crlfSkill = w('ws/.claude/skills/crlf-ops/SKILL.md', '---\r\nname: crlf-ops\r\n---\r\n\r\n# CRLF Ops v2\r\nBody.\r\n');
    const carriedCrlf = { name: 'crlf-ops', text: `Base directory for this skill: ${path.dirname(crlfSkill)}\n\n# CRLF Ops v1` };

    // L1b: frontmatter-only file with EOF (no body after closing ---) -> keeps carried copy intact
    const fmOnlySkill = w('ws/.claude/skills/fm-only/SKILL.md', '---\nname: fm-only\n---');
    const carriedFmOnly = { name: 'fm-only', text: `Base directory for this skill: ${path.dirname(fmOnlySkill)}\n\n# FM Only v1` };

    const out = refreshCarriedSkills([carriedAlias, carriedCrlf, carriedFmOnly], [dir]);
    assert.equal(out[0], carriedAlias, 'M6: non-skill symlink directory alias rejected before resolving realpath');
    assert.ok(out[1].text.includes('# CRLF Ops v2') && !out[1].text.includes('name: crlf-ops'), 'L1: CRLF frontmatter stripped');
    assert.equal(out[2], carriedFmOnly, 'L1: frontmatter-only EOF file keeps carried copy intact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 polish: cold-load equal-prefixLen heap bound, mixed watcher+owner-delivery prose guard, and CRLF frontmatter-only EOF', () => {
  const dir = tmpDir();
  try {
    // 1) Cold-load with 4 equal-prefixLen heavy rules and keepHydrated=2 leaves only the newest 2 (by made.at) hydrated
    const heavy = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Z'.repeat(400) } }];
    const store1 = new RuleStore(path.join(dir, 'store-ties'), () => {}, { keepHydrated: 2, dehydrateBytes: 128 });
    const session = 'sess-equal-len-0123456789';
    const times = [
      '2026-12-10T01:00:00.000Z',
      '2026-12-10T04:00:00.000Z',
      '2026-12-10T02:00:00.000Z',
      '2026-12-10T03:00:00.000Z',
    ];
    for (let i = 0; i < times.length; i++) {
      const m = [
        msg('user', [{ type: 'text', text: 'open' }]),
        msg('assistant', [{ type: 'text', text: `branch-${i}` }]),
        msg('user', [{ type: 'text', text: `u-${i}` }]),
        msg('assistant', [{ type: 'text', text: `a-${i}` }]),
        msg('user', [{ type: 'text', text: 'tail' }]),
      ];
      store1.publish(session, {
        keepHead: 1,
        prefixLen: 4,
        prefixHash: resume2PrefixHash(m, 4, 1),
        prefixCanon: RESUME2_CANON,
        media: resumeMediaDigests(m, 1, 4),
        summary: `tie-${i}`,
        attachments: heavy,
        toolRefs: [],
        toolAdds: [],
        made: { at: times[i], atTokens: 1000, messages: 5, base: 1, spanTokensEst: 100, boundary: 'user', ms: 5 },
      });
    }
    const store2 = new RuleStore(path.join(dir, 'store-ties'), () => {}, { keepHydrated: 2, dehydrateBytes: 128 });
    const loaded = store2.rules(session);
    assert.equal(loaded.length, 4);
    const hydratedSummaries = loaded.filter((r) => !r._dehydrated).map((r) => r.summary).sort();
    assert.deepEqual(hydratedSummaries, ['tie-1', 'tie-3'], 'only the newest 2 equal-prefixLen rules by made.at stay hydrated');
    assert.equal(loaded.filter((r) => r._dehydrated).every((r) => r.attachments.length === 0), true);

    // 2) Exact-match mixed prose `[Watcher event from ...]\n[Owner follow-up ...]\nDo not deploy` is preserved
    const mixedWatcherOwner = '[Watcher event from "ci"]: build failed\n[Owner follow-up (msg 9)]:\nDo not deploy';
    const archPath = path.join(dir, '000001-000003-333333333333.md');
    fs.writeFileSync(archPath, renderArchive([
      msg('user', [{ type: 'text', text: mixedWatcherOwner }]),
      msg('assistant', [{ type: 'text', text: 'ok' }]),
    ], 0, 2).text);
    const blk = {
      header: 'H',
      layout: 2,
      attrs: { archive: archPath, turns: 'T0-T1' },
      recompacted: 0,
      items: [
        { kind: 'user', n: 1, text: mixedWatcherOwner },
        { kind: 'work-summary', first: 1, last: 1, text: 'Noted.' },
      ],
    };
    const res = dropArchivedLegacyHarness({ blocks: [blk], archiveDir: dir });
    assert.equal(res.stats.items, 0, 'mixed watcher + owner follow-up prose must never be dropped');
    assert.equal(res.blocks[0].items[0].text, mixedWatcherOwner);

    // 3) Frontmatter-only SKILL.md ending in ---\r\n keeps carried skill intact
    if (process.platform !== 'win32') {
      const crlfFmOnly = path.join(dir, 'ws/.claude/skills/crlf-fm-only/SKILL.md');
      fs.mkdirSync(path.dirname(crlfFmOnly), { recursive: true });
      fs.writeFileSync(crlfFmOnly, '---\r\nname: crlf-fm-only\r\n---\r\n');
      const carried = { name: 'crlf-fm-only', text: `Base directory for this skill: ${path.dirname(crlfFmOnly)}\n\n# Carried v1` };
      const refreshed = refreshCarriedSkills([carried], [dir]);
      assert.equal(refreshed[0], carried, 'CRLF frontmatter-only SKILL.md ending in ---\\r\\n keeps carried skill intact');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
