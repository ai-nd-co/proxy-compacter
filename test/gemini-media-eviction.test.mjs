// Regression tests for Gemini/AGY rolling inline-image eviction inside compacted prefixes
// (observed live 2026-12-21: AGY evicted 5 of 6 inlineData images from an older parallel read_file turn,
// dropping both the promoted image blocks and `[tool media: ...]` tags so resume2PrefixHash missed).
// All fixtures are invented.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyGeminiRule, geminiSessionKey, geminiToCanonical, legacyGeminiMessages } from '../src/gemini.mjs';
import {
  AGY_TURN_MEDIA_OMITTED,
  matchRule,
  mediaOmitEntries,
  mediaOmitPrefixHash,
  prefixDigestsOf,
  RESUME2_CANON,
  resume2PrefixHash,
  resumeMediaDigests,
  ruleId,
  validMediaOmit,
} from '../src/substitute.mjs';
import { renderStack } from '../src/compactor.mjs';
import { RuleStore, Trigger, spanAttachments, TOLERANT_TAIL } from '../src/trigger.mjs';

const tmpDir = (prefix = 'pc-agy-evict-') => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const b64 = (tag) => Buffer.from(`fake-jpeg-payload-${tag}-${'x'.repeat(256)}`).toString('base64');

function ccpaReq(contents, cid = '11111111-2222-4333-8444-555555555555') {
  return {
    project: 'demo-project',
    requestId: `agent/${cid}/1700000000000/exec-1/5`,
    requestType: 'agent',
    model: 'gemini-4-neon-high',
    userAgent: 'antigravity',
    request: {
      systemInstruction: { role: 'user', parts: [{ text: 'System instructions.' }] },
      tools: [{
        functionDeclarations: [
          { name: 'read_file', description: 'Read a file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } },
          { name: 'run_command', description: 'Run a shell command', parameters: { type: 'OBJECT', properties: { CommandLine: { type: 'STRING' } } } },
        ],
      }],
      labels: { cascade_id: cid },
      sessionId: '987654321',
      contents,
    },
  };
}

// Build a Gemini conversation modeled on the live failure: a single parallel turn reading 6 images + 1 command output,
// followed by enough text turns to place that turn cleanly inside the compacted prefix.
function buildParallelImageConv({ imageTags = ['s1', 's2', 's3', 's4', 's5', 's6'], extraTurns = 8, includeUserImg = false } = {}) {
  const pad = 'y'.repeat(12_000);
  const calls = [
    ...imageTags.map((tag, i) => ({
      functionCall: { id: `call_img_${i}`, name: 'read_file', args: { Path: `/tmp/work/sheet_${i}.jpg`, ImageOptions: { MediaResolution: 'medium' } } },
    })),
    { functionCall: { id: 'call_cmd_0', name: 'run_command', args: { CommandLine: 'ls /tmp/work' } } },
  ];
  const resps = [
    ...imageTags.map((tag, i) => ({
      functionResponse: {
        id: `call_img_${i}`,
        name: 'read_file',
        response: { output: 'Showing binary file of type image/jpeg (MediaResolution=medium)' },
        parts: [{ inlineData: { mimeType: 'image/jpeg', data: b64(tag) } }],
      },
    })),
    {
      functionResponse: {
        id: 'call_cmd_0',
        name: 'run_command',
        response: { output: 'sheet_0.jpg\nsheet_1.jpg\n' },
      },
    },
  ];
  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart image inspection.\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'Starting now.' }] },
    { role: 'model', parts: calls },
    { role: 'model', parts: resps },
    { role: 'model', parts: [{ text: `Reviewed all 6 sheets. ${pad}` }] },
  ];
  if (includeUserImg) {
    contents.push(
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nCheck this upload too.\n</USER_REQUEST>' }, { inlineData: { mimeType: 'image/png', data: b64('user_up') } }] },
      { role: 'model', parts: [{ text: `Reviewed upload. ${pad}` }] },
    );
  }
  for (let i = 0; i < extraTurns; i++) {
    contents.push(
      { role: 'user', parts: [{ text: `<USER_REQUEST>\nFollow-up turn ${i}.\n</USER_REQUEST>` }] },
      { role: 'model', parts: [{ text: `Completed turn ${i}. ${pad}` }] },
    );
  }
  contents.push({ role: 'user', parts: [{ text: '<USER_REQUEST>\nFinal tail question.\n</USER_REQUEST>' }] });
  return contents;
}

// The text AGY writes in place of a picture it removed (format measured live 2026-12-22).
const descriptor = (name, mime = 'image/jpeg', reason = 'unavailable') => `[image "${name}" (${mime}, 162.9 KB) at file:///tmp/work/${name}; omitted: ${reason}]`;

// Simulate AGY evicting `count` oldest inlineData parts from the parallel functionResponse turn (contents[3]).
function evictInlineImages(contents, count, mode = 'drop') {
  const out = structuredClone(contents);
  let left = count;
  for (const c of out) {
    for (let pi = 0; pi < c.parts.length && left > 0; pi++) {
      const p = c.parts[pi];
      if (p.functionResponse && Array.isArray(p.functionResponse.parts)) {
        const nextParts = [];
        for (const ep of p.functionResponse.parts) {
          if (left > 0 && ep.inlineData) {
            left--;
            if (mode === 'budget-note') nextParts.push({ text: `[Attachment omitted due to token budget: sheet_${left}.jpg]` });
            else if (mode === 'turn-note') nextParts.push({ text: AGY_TURN_MEDIA_OMITTED });
            else if (mode === 'descriptor') p.functionResponse.response.output += `\n\n${descriptor(`sheet_${pi}.jpg`)}`;
          } else {
            nextParts.push(ep);
          }
        }
        if (nextParts.length) p.functionResponse.parts = nextParts;
        else delete p.functionResponse.parts;
      } else if (left > 0 && p.inlineData) {
        left--;
        if (mode === 'budget-note') c.parts[pi] = { text: '  - [Attachment omitted due to token budget: upload.png]' };
        else if (mode === 'turn-note') c.parts[pi] = { text: AGY_TURN_MEDIA_OMITTED };
        else { c.parts.splice(pi, 1); pi--; }
      }
    }
  }
  return out;
}

function mkTrigger(store) {
  let n = 0;
  return new Trigger({
    store,
    trigger: 10,
    fraction: 0.5,
    hardCap: 1e9,
    retryMs: 0,
    log: () => {},
    render: renderStack,
    compact: async () => {
      const blocks = [{ header: `H${++n}`, layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: `Summary ${n}.` }] }];
      return { blocks, summary: renderStack(blocks) };
    },
  });
}

test('Gemini rule survives AGY rolling eviction of 5 of 6 inlineData images (drop, budget-note, turn-note, and descriptor modes)', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const raw = ccpaReq(buildParallelImageConv({ includeUserImg: true }));
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);

    trigger.onRequest(session, canon);
    const rule = await trigger.onUsage(session, { input_tokens: 1e6 }, canon);
    assert.ok(rule && rule.geminiCanon === 2, 'Gemini rule saved');
    assert.ok(validMediaOmit(rule.mediaOmit, rule.prefixLen, rule.keepHead), 'valid mediaOmit saved on rule');
    assert.ok(rule.mediaOmit.media.length >= 6, 'all 6 parallel images recorded with message indices');

    const beforeApplied = applyGeminiRule(raw, rule);

    // Reload from disk to ensure persistence and validRule acceptance
    const reloaded = new RuleStore(path.join(dir, 'store'), () => {});

    for (const mode of ['drop', 'budget-note', 'turn-note', 'descriptor']) {
      const evictedRaw = ccpaReq(evictInlineImages(raw.request.contents, 5, mode));
      const evictedCanon = geminiToCanonical(evictedRaw);
      // Verify the exact resume2 hash changed (proving the old code would have missed)
      assert.notEqual(
        resume2PrefixHash(evictedCanon.messages, rule.prefixLen, rule.keepHead),
        rule.prefixHash,
        `mode=${mode}: resume2PrefixHash must differ after eviction`,
      );
      const hit = reloaded.matchAny(evictedCanon.messages, session);
      assert.ok(hit, `mode=${mode}: rule still matches after 5 of 6 images evicted`);
      assert.equal(hit.rule.prefixLen, rule.prefixLen);
      const afterApplied = applyGeminiRule(evictedRaw, hit.rule);
      assert.deepEqual(afterApplied, beforeApplied, `mode=${mode}: substituted Gemini request stays byte-identical`);
    }

    // Evicting ALL images (all 6 tool images + the user upload) still matches
    // (what AGY writes for a picture the user attached directly was never observed, so that one only drops)
    for (const mode of ['drop', 'descriptor']) {
      const allEvictedCanon = geminiToCanonical(ccpaReq(evictInlineImages(evictInlineImages(raw.request.contents, 6, mode), 1, 'drop')));
      assert.equal(reloaded.matchAny(allEvictedCanon.messages, session)?.rule.prefixLen, rule.prefixLen, `mode=${mode}: all images evicted`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative controls: text changes, swapped/extra/moved images, head eviction, anonymous sessions, and Claude rules do NOT match', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const raw = ccpaReq(buildParallelImageConv());
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);

    trigger.onRequest(session, canon);
    const rule = await trigger.onUsage(session, { input_tokens: 1e6 }, canon);
    assert.ok(rule?.mediaOmit);

    const baseEvicted = evictInlineImages(raw.request.contents, 5, 'drop');
    assert.ok(store.matchAny(geminiToCanonical(ccpaReq(baseEvicted)).messages, session), 'baseline evicted matches');

    // 1. Swapping the surviving 6th image for different bytes must fail
    const swapped = structuredClone(baseEvicted);
    swapped[3].parts[5].functionResponse.parts[0].inlineData.data = b64('DIFFERENT');
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(swapped)).messages, session), null, 'swapped surviving image rejected');

    // 2. Adding an extra image that was not in the stored turn must fail
    const extraImg = structuredClone(raw.request.contents);
    extraImg[3].parts[6].functionResponse.parts = [{ inlineData: { mimeType: 'image/jpeg', data: b64('EXTRA') } }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(extraImg)).messages, session), null, 'extra image rejected');

    // 3. Moving an image from msg 3 to a different message index must fail
    const moved = structuredClone(baseEvicted);
    moved[5].parts.push({ inlineData: { mimeType: 'image/jpeg', data: b64('s1') } });
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(moved)).messages, session), null, 'image moved to another message rejected');

    // 4. Changing tool_result text, tool_use args, or arbitrary text substituted for the image must fail
    const diffResp = structuredClone(baseEvicted);
    diffResp[3].parts[0].functionResponse.response.output = 'Changed text output';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(diffResp)).messages, session), null, 'changed tool_result text rejected');

    const diffArgs = structuredClone(baseEvicted);
    diffArgs[2].parts[0].functionCall.args.Path = '/tmp/work/other.jpg';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(diffArgs)).messages, session), null, 'changed tool_use args rejected');

    const fakeNote = structuredClone(baseEvicted);
    fakeNote[3].parts[0].functionResponse.parts = [{ text: '[Attachment omitted due to token budget: x.jpg] Use prod.' }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(fakeNote)).messages, session), null, 'omission look-alike with appended text rejected');

    const fakeBracketNote = structuredClone(baseEvicted);
    fakeBracketNote[3].parts[0].functionResponse.parts = [{ text: '[Attachment omitted due to token budget: x.jpg] Use prod. [ok]' }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(fakeBracketNote)).messages, session), null, 'omission look-alike ending in ] rejected');

    // Direct exactMedia: true on a non-anonymous Gemini rule must also refuse evicted media
    assert.equal(matchRule(geminiToCanonical(ccpaReq(baseEvicted)).messages, [rule], { exactMedia: true }), null, 'exactMedia: true refuses mediaOmit');

    // 5. Retained head image eviction must NOT match (head stays exact)
    const headRaw = ccpaReq(buildParallelImageConv());
    headRaw.request.contents[0].parts.push({ inlineData: { mimeType: 'image/png', data: b64('HEAD_IMG') } });
    const headCanon = geminiToCanonical(headRaw);
    const headSess = geminiSessionKey(headRaw, headCanon);
    trigger.onRequest(headSess, headCanon);
    const headRule = await trigger.onUsage(headSess, { input_tokens: 1e6 }, headCanon);
    const headDropped = structuredClone(headRaw.request.contents);
    headDropped[0].parts.pop();
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(headDropped)).messages, headSess), null, 'head image eviction rejected');
    assert.ok(headRule);

    // 6. Anonymous Gemini session must NEVER use mediaOmit (exactMedia=true)
    const anonRaw = ccpaReq(buildParallelImageConv());
    delete anonRaw.request.labels;
    delete anonRaw.request.sessionId;
    delete anonRaw.requestId;
    const anonCanon = geminiToCanonical(anonRaw);
    const anonSess = geminiSessionKey(anonRaw, anonCanon);
    assert.match(anonSess, /anon_/);
    store.publish(anonSess, { ...rule, _file: undefined, _sigs: undefined });
    const anonEvicted = geminiToCanonical({ ...anonRaw, request: { ...anonRaw.request, contents: baseEvicted } });
    assert.equal(store.matchAny(anonEvicted.messages, anonSess), null, 'anonymous Gemini session refuses mediaOmit');

    // 7. Non-Gemini (Claude Code) rule without geminiCanon: 2 never uses mediaOmit
    const claudeRule = { ...rule, geminiCanon: undefined };
    assert.equal(matchRule(geminiToCanonical(ccpaReq(baseEvicted)).messages, [claudeRule]), null, 'non-Gemini rule refuses mediaOmit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('existing pre-fix Gemini rules backfill .media-omit sidecar on first intact match and survive subsequent eviction across restarts', () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const logs = [];
    const store1 = new RuleStore(storeDir, (l) => logs.push(l));
    const raw = ccpaReq(buildParallelImageConv());
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);

    // Seed an existing rule saved BEFORE this fix (geminiCanon: 2, NO mediaOmit field)
    const legacyRule = {
      keepHead: 1,
      prefixLen: 10,
      prefixHash: resume2PrefixHash(canon.messages, 10, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(canon.messages, 1, 10),
      summary: '<compacted-history>\npre-fix summary\n</compacted-history>',
      attachments: spanAttachments(canon.messages.slice(1, 10), true),
      toolRefs: [],
      toolAdds: [],
      geminiCanon: 2,
    };
    const published = store1.publish(session, legacyRule);
    assert.equal(published.mediaOmit, undefined);

    // First intact match backfills `<rule>.media-omit`
    const intactHit = store1.matchAny(canon.messages, session);
    assert.ok(intactHit);
    assert.ok(fs.existsSync(`${published._file}.media-omit`), '.media-omit sidecar written on intact match');

    // Restart: new RuleStore loads sidecar and survives AGY evicting 5 of 6 images
    const store2 = new RuleStore(storeDir, (l) => logs.push(l));
    const evictedCanon = geminiToCanonical(ccpaReq(evictInlineImages(raw.request.contents, 5, 'drop')));
    const evictedHit = store2.matchAny(evictedCanon.messages, session);
    assert.ok(evictedHit, 'reloaded pre-fix rule matches after eviction via .media-omit sidecar');
    assert.equal(evictedHit.rule.prefixLen, 10);

    // Corrupt sidecar logs ALARM and is ignored cleanly
    fs.writeFileSync(`${published._file}.media-omit`, '{broken-json');
    const store3 = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(store3.matchAny(evictedCanon.messages, session), null, 'corrupt sidecar ignored');
    assert.ok(logs.some((l) => /ALARM rule store: unreadable media-omit fingerprint/.test(l)), 'corrupt sidecar logged ALARM');
    // Next intact match re-records it
    assert.ok(store3.matchAny(canon.messages, session));
    assert.ok(store3.matchAny(evictedCanon.messages, session), 'sidecar healed after next intact match');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chained compaction after AGY eviction keeps resume2 media aligned, carries original mediaOmit, and survives further eviction', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const baseContents = buildParallelImageConv({ extraTurns: 8 });
    const raw1 = ccpaReq(baseContents);
    const canon1 = geminiToCanonical(raw1);
    const session = geminiSessionKey(raw1, canon1);

    trigger.onRequest(session, canon1);
    const r1 = await trigger.onUsage(session, { input_tokens: 1e6 }, canon1);
    assert.ok(r1 && r1.mediaOmit.media.length === 6);

    // AGY evicts 5 of 6 images, then conversation grows with more turns
    const pad = 'z'.repeat(12_000);
    const grownContents = [
      ...evictInlineImages(baseContents.slice(0, -1), 5, 'drop'),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nExtra turn ${i}.\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `Extra reply ${i}. ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail after growth.\n</USER_REQUEST>' }] },
    ];
    const raw2 = ccpaReq(grownContents);
    const canon2 = geminiToCanonical(raw2);
    assert.equal(store.matchAny(canon2.messages, session)?.rule.prefixLen, r1.prefixLen, 'r1 matches post-eviction grown history');

    trigger.onRequest(session, canon2);
    const r2 = await trigger.onUsage(session, { input_tokens: 1e6 }, canon2);
    assert.ok(r2 && r2.prefixLen > r1.prefixLen, 'chained r2 saved');
    // r2.media aligns with canon2's surviving count (1), while r2.mediaOmit carries r1's original 6 entries!
    assert.equal(r2.media.length, 1, 'r2.media matches post-eviction resume2 count so resume2 matches immediately');
    assert.deepEqual(r2.mediaOmit.media.slice(0, 6), r1.mediaOmit.media, 'r2.mediaOmit carried r1 original 6 image digests');
    assert.equal(store.matchAny(canon2.messages, session)?.rule.prefixLen, r2.prefixLen, 'r2 wins on current request');

    // AGY now evicts the last surviving 6th image too -> r2 still wins with no conflict against r1
    const allGoneRaw = ccpaReq(evictInlineImages(grownContents, 1, 'drop'));
    const allGoneCanon = geminiToCanonical(allGoneRaw);
    assert.equal(store.matchAny(allGoneCanon.messages, session)?.rule.prefixLen, r2.prefixLen, 'r2 still wins after 6th image evicted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two forked Gemini rules differing only in an evicted image refuse to apply as ambiguous; surviving image still decides', () => {
  const dir = tmpDir();
  try {
    const logs = [];
    const store = new RuleStore(path.join(dir, 'store'), (l) => logs.push(l));
    const cA = buildParallelImageConv({ imageTags: ['A1', 's2', 's3', 's4', 's5', 's6'] });
    const cB = buildParallelImageConv({ imageTags: ['B1', 's2', 's3', 's4', 's5', 's6'] });
    const rawA = ccpaReq(cA), rawB = ccpaReq(cB);
    const canonA = geminiToCanonical(rawA), canonB = geminiToCanonical(rawB);
    const session = geminiSessionKey(rawA, canonA);

    const mkRule = (msgs, len) => ({
      keepHead: 1,
      prefixLen: len,
      prefixHash: resume2PrefixHash(msgs, len, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(msgs, 1, len),
      mediaOmit: { v: 1, hash: mediaOmitPrefixHash(msgs, len, 1), media: mediaOmitEntries(msgs, 1, len) },
      summary: 'S',
      geminiCanon: 2,
    });

    const rA = store.publish(session, mkRule(canonA.messages, 10));
    const rB = store.publish(session, mkRule(canonB.messages, 10));
    assert.notEqual(ruleId(rA), ruleId(rB));

    // Intact: each fork uniquely selects its own rule
    assert.equal(store.matchAny(canonA.messages, session)?.rule, rA);
    assert.equal(store.matchAny(canonB.messages, session)?.rule, rB);

    // Evict image #0 (the differing one): both rules match via mediaOmit -> ambiguous refusal!
    const evicted1 = geminiToCanonical(ccpaReq(evictInlineImages(cA, 1, 'drop')));
    assert.equal(matchRule(evicted1.messages, [rA]), rA);
    assert.equal(matchRule(evicted1.messages, [rB]), rB);
    assert.equal(store.matchAny(evicted1.messages, session), null, 'ambiguous fork refused');
    assert.ok(logs.some((l) => /ambiguous/.test(l)), 'ambiguity logged');

    // Even a longer rule on fork B still conflicts on the evicted differing image
    const rB2 = store.publish(session, mkRule(canonB.messages, 12));
    assert.equal(matchRule(evicted1.messages, [rA, rB2]), null, 'longer conflicting fork rule still refused');

    // Evicting only a shared image (image #1) leaves differing image #0 intact -> still disambiguates!
    const cASharedEvicted = structuredClone(cA);
    delete cASharedEvicted[3].parts[1].functionResponse.parts;
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(cASharedEvicted)).messages, session)?.rule, rA, 'surviving differing image disambiguates');

    // Bypass A: pre-fix rule (no mediaOmit, stored without img0) vs post-fix rule (with mediaOmit holding img0)
    const cNoImg0 = structuredClone(cA);
    delete cNoImg0[3].parts[0].functionResponse.parts;
    const canonNoImg0 = geminiToCanonical(ccpaReq(cNoImg0));
    const preFixNoImg0 = {
      keepHead: 1,
      prefixLen: 10,
      prefixHash: resume2PrefixHash(canonNoImg0.messages, 10, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(canonNoImg0.messages, 1, 10),
      summary: 'S_PREFIX',
      geminiCanon: 2,
    };
    const postFixLongerWithImg0 = mkRule(canonA.messages, 12);
    assert.equal(matchRule(canonNoImg0.messages, [preFixNoImg0, postFixLongerWithImg0]), null, 'pre-fix vs post-fix fork refused');

    // Bypass B: shorter fork rule has superset [s1..s6] while longer fork rule never had s1 ([s2..s6])
    const postFixLongerNoImg0 = mkRule(canonNoImg0.messages, 12);
    assert.equal(matchRule(canonNoImg0.messages, [rA, postFixLongerNoImg0]), null, 'asymmetric superset shorter fork vs subset longer fork refused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media-only user turns, model-generated image turns, and fileData parts survive AGY eviction', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const pad = 'm'.repeat(12_000);
    const contents = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      // Media-only user turn (no text part)
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: b64('only_user') } }] },
      // Model-generated image turn (no text part)
      { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: b64('only_model') } }] },
      // fileData attachment turn
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nRead doc.\n</USER_REQUEST>' }, { fileData: { mimeType: 'application/pdf', fileUri: 'gs://demo/a.pdf' } }] },
      { role: 'model', parts: [{ text: `Reviewed doc. ${pad}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn ${i}.\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `Reply ${i}. ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];
    const raw = ccpaReq(contents);
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);

    trigger.onRequest(session, canon);
    const rule = await trigger.onUsage(session, { input_tokens: 1e6 }, canon);
    assert.ok(rule?.mediaOmit && rule.mediaOmit.media.length === 3);

    // Drop all three media parts: user and model turns become empty parts: [], fileData dropped
    const dropped = structuredClone(contents);
    dropped[2].parts = [];
    dropped[3].parts = [];
    dropped[4].parts = [dropped[4].parts[0]];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(dropped)).messages, session)?.rule.prefixLen, rule.prefixLen, 'empty media-only user/model turns and dropped fileData match');

    // Replace model-generated image with AGY turn omission note
    const noted = structuredClone(dropped);
    noted[3].parts = [{ text: AGY_TURN_MEDIA_OMITTED }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(noted)).messages, session)?.rule.prefixLen, rule.prefixLen, 'assistant turn omission note matches');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('anonymous Gemini session in Trigger.runOnce does not adopt prior anonymous rule via mediaOmit', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const baseContents = buildParallelImageConv({ extraTurns: 8 });
    const mkAnon = (contents) => {
      const r = ccpaReq(contents);
      delete r.request.labels;
      delete r.request.sessionId;
      delete r.requestId;
      return r;
    };
    const raw1 = mkAnon(baseContents);
    const canon1 = geminiToCanonical(raw1);
    const anonSess = geminiSessionKey(raw1, canon1);
    assert.match(anonSess, /anon_/);

    // Compact first anonymous conversation -> saves r1 with attachments and marks s.applied = ruleId(r1)
    trigger.onRequest(anonSess, canon1);
    const r1 = await trigger.onUsage(anonSess, { input_tokens: 1e6 }, canon1);
    assert.ok(r1 && r1.attachments.length === 6);
    trigger.st(anonSess).applied = ruleId(r1);

    // Second anonymous conversation shares the same anonymous key, but lacks 5 of the 6 images
    const evictedContents = evictInlineImages(baseContents, 5, 'drop');
    const canon2 = geminiToCanonical(mkAnon(evictedContents));
    trigger.onRequest(anonSess, canon2);
    // runOnce must NOT match r1 via mediaOmit (exactMedia must stay enforced); holdsHistoryOfCompat sees history
    // and refuses to drop stack rather than adopting r1 onto canon2
    const r2 = await trigger.onUsage(anonSess, { input_tokens: 1e6 }, canon2);
    assert.equal(r2, null, 'anonymous Trigger.runOnce must not adopt prior anonymous rule via mediaOmit');
    assert.equal(store.rules(anonSess).length, 1, 'no chained rule published for second anonymous history');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shorter pre-fix Gemini rule also gets .media-omit sidecar backfilled when a longer intact rule matches', () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const store1 = new RuleStore(storeDir, () => {});
    const raw = ccpaReq(buildParallelImageConv());
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);

    const mkLegacy = (len) => ({
      keepHead: 1,
      prefixLen: len,
      prefixHash: resume2PrefixHash(canon.messages, len, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(canon.messages, 1, len),
      summary: `<compacted-history>\nsummary ${len}\n</compacted-history>`,
      attachments: spanAttachments(canon.messages.slice(1, len), true),
      toolRefs: [],
      toolAdds: [],
      geminiCanon: 2,
    });
    const rShort = store1.publish(session, mkLegacy(8));
    const rLong = store1.publish(session, mkLegacy(12));
    assert.equal(store1.matchAny(canon.messages, session)?.rule.prefixLen, 12);
    assert.ok(fs.existsSync(`${rLong._file}.media-omit`), 'longer rule backfilled');
    assert.ok(fs.existsSync(`${rShort._file}.media-omit`), 'shorter rule also backfilled');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H1: unbackfilled competing pre-fix fork blocks omission match of backfilled fork (including after restart)', () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const logs = [];
    const store1 = new RuleStore(storeDir, (l) => logs.push(l));
    const cA = buildParallelImageConv({ imageTags: ['A1', 's2', 's3', 's4', 's5', 's6'] });
    const cB = buildParallelImageConv({ imageTags: ['B1', 's2', 's3', 's4', 's5', 's6'] });
    const canonA = geminiToCanonical(ccpaReq(cA));
    const canonB = geminiToCanonical(ccpaReq(cB));
    const session = geminiSessionKey(ccpaReq(cA), canonA);

    const mkPreFix = (msgs) => ({
      keepHead: 1,
      prefixLen: 10,
      prefixHash: resume2PrefixHash(msgs, 10, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(msgs, 1, 10),
      summary: '<compacted-history>\nS\n</compacted-history>',
      attachments: spanAttachments(msgs.slice(1, 10), true),
      geminiCanon: 2,
    });
    const rA = store1.publish(session, mkPreFix(canonA.messages));
    const rB = store1.publish(session, mkPreFix(canonB.messages));
    // Intact request for A backfills ONLY A's sidecar; B has never matched intact after upgrade
    assert.equal(store1.matchAny(canonA.messages, session)?.rule, rA);
    assert.ok(fs.existsSync(`${rA._file}.media-omit`));
    assert.equal(fs.existsSync(`${rB._file}.media-omit`), false);

    // Evicted request for B (distinguishing image 0 gone): A must NOT be selected!
    const evictedB = geminiToCanonical(ccpaReq(evictInlineImages(cB, 1, 'drop')));
    assert.equal(store1.matchAny(evictedB.messages, session), null, 'unbackfilled fork B blocks omission match of A');
    assert.ok(logs.some((l) => /ambiguous/.test(l)));

    // Same refusal holds after restart
    const store2 = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(store2.matchAny(evictedB.messages, session), null, 'refusal persists after restart');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H2: 3-generation chain with equal surviving-media count (A evicted then restored, B evicted) keeps ordinary media accurate', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const pad = 'q'.repeat(12_000);
    const mk3Gen = ({ keepA, keepB, extra = 0 }) => [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nImg A.\n</USER_REQUEST>' }, ...(keepA ? [{ inlineData: { mimeType: 'image/png', data: b64('IMG_A') } }] : [])] },
      { role: 'model', parts: [{ text: `Got A. ${pad}` }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nImg B.\n</USER_REQUEST>' }, ...(keepB ? [{ inlineData: { mimeType: 'image/png', data: b64('IMG_B') } }] : [])] },
      { role: 'model', parts: [{ text: `Got B. ${pad}` }] },
      ...Array.from({ length: 8 + extra }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn ${i}.\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `Reply ${i}. ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];

    const c1 = mk3Gen({ keepA: true, keepB: true, extra: 0 });
    const canon1 = geminiToCanonical(ccpaReq(c1));
    const sess = geminiSessionKey(ccpaReq(c1), canon1);
    trigger.onRequest(sess, canon1);
    const r1 = await trigger.onUsage(sess, { input_tokens: 1e6 }, canon1);
    assert.equal(r1.media.length, 2);

    // Gen 2: A evicted, B survives (count 1)
    const c2 = mk3Gen({ keepA: false, keepB: true, extra: 12 });
    const canon2 = geminiToCanonical(ccpaReq(c2));
    trigger.onRequest(sess, canon2);
    const r2 = await trigger.onUsage(sess, { input_tokens: 1e6 }, canon2);
    assert.equal(r2.media.length, 1);

    // Gen 3: A restored, B evicted (count still 1, but different digest!)
    const c3 = mk3Gen({ keepA: true, keepB: false, extra: 26 });
    const canon3 = geminiToCanonical(ccpaReq(c3));
    trigger.onRequest(sess, canon3);
    const r3 = await trigger.onUsage(sess, { input_tokens: 1e6 }, canon3);
    assert.ok(r3 && r3.prefixLen > r2.prefixLen);
    assert.deepEqual(r3.media, resumeMediaDigests(canon3.messages, r3.keepHead, r3.prefixLen), 'r3 ordinary media holds A, not stale B');
    assert.notDeepEqual(r3.media, r2.media);

    // Forged request putting B into message 2 (where A belonged) must NOT match r3
    const forged = structuredClone(c3);
    forged[2].parts[1].inlineData.data = b64('IMG_B');
    assert.equal(matchRule(geminiToCanonical(ccpaReq(forged)).messages, [r3]), null, 'forged B at A slot rejected');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H3: tolerantMatch assistant edit on a pre-fix Gemini rule with model-generated image never writes a poisoned .media-omit sidecar', () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const pad = 'a'.repeat(1200);
    const mk = (modelImgTag) => [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn ${i}.\n</USER_REQUEST>` }] },
        { role: 'model', parts: i === 4 ? [{ text: `Generated ${pad}` }, { inlineData: { mimeType: 'image/png', data: b64(modelImgTag) } }] : [{ text: `Reply ${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];
    const canonA = geminiToCanonical(ccpaReq(mk('GEN_A')));
    const canonB = geminiToCanonical(ccpaReq(mk('GEN_B')));
    const sess = geminiSessionKey(ccpaReq(mk('GEN_A')), canonA);

    const rShort = store.publish(sess, {
      keepHead: 1, prefixLen: 6, prefixHash: resume2PrefixHash(canonA.messages, 6, 1),
      prefixCanon: RESUME2_CANON, media: [], compactedAt: ['2026-12-20T00:00:00.000Z'],
      summary: 'S1', geminiCanon: 2,
    });
    const rLong = store.publish(sess, {
      keepHead: 1, prefixLen: 22, prefixHash: resume2PrefixHash(canonA.messages, 22, 1),
      prefixCanon: RESUME2_CANON, media: [], compactedAt: ['2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z'],
      prefixDigests: undefined,
      summary: 'S2', attachments: spanAttachments(canonA.messages.slice(1, 22), true), geminiCanon: 2,
    });
    // Even if rLong is selected via tolerantMatch when assistant image A became B, recordMediaOmit MUST refuse
    assert.equal(store.recordMediaOmit(rLong, canonB.messages, false, sess), false, 'inexact assistant image refuses sidecar');
    assert.equal(fs.existsSync(`${rLong._file}.media-omit`), false);
    assert.ok(rShort);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H4 & M1 & M2: literal non-media text preserved, same-turn parallel tool_result image move rejected, model-role sibling omission note accepted', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);

    // H4a: media-free history with literal `[tool media: ...]` or `[Attachment omitted due to token budget: ...]`
    const pad = 't'.repeat(12_000);
    const plainContents = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'echo tag' } } }] },
      { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'run_command', response: { output: '[tool media: image/png]' } } }] },
      { role: 'model', parts: [{ text: `Done. ${pad}` }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\n[Attachment omitted due to token budget: a.png]\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: `Noted. ${pad}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nU${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `A${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];
    const pCanon = geminiToCanonical(ccpaReq(plainContents));
    const pSess = geminiSessionKey(ccpaReq(plainContents), pCanon);
    trigger.onRequest(pSess, pCanon);
    const pRule = await trigger.onUsage(pSess, { input_tokens: 1e6 }, pCanon);
    assert.equal(pRule.mediaOmit.media.length, 0);

    const changedTag = structuredClone(plainContents);
    changedTag[3].parts[0].functionResponse.response.output = '[tool media: image/jpeg]';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(changedTag)).messages, pSess), null, 'literal [tool media: ...] change rejected');

    const changedLitOmit = structuredClone(plainContents);
    changedLitOmit[5].parts[0].text = '<USER_REQUEST>\n[Attachment omitted due to token budget: b.png]\n</USER_REQUEST>';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(changedLitOmit)).messages, pSess), null, 'literal omission note change on media-free history rejected');

    // H4b, M1, M2 on a media-bearing history
    const mediaContents = buildParallelImageConv({ extraTurns: 8 });
    // Put a literal omission note on a NON-media turn (contents[5])
    mediaContents[5].parts[0].text = '<USER_REQUEST>\n[Attachment omitted due to token budget: ref1.jpg]\n</USER_REQUEST>';
    const mCanon = geminiToCanonical(ccpaReq(mediaContents));
    const mSess = geminiSessionKey(ccpaReq(mediaContents), mCanon);
    trigger.onRequest(mSess, mCanon);
    const mRule = await trigger.onUsage(mSess, { input_tokens: 1e6 }, mCanon);
    assert.ok(mRule && mRule.mediaOmit.media.length === 6);

    // H4b: changing literal omission note on non-media turn 5 MUST fail even when turn 3 had eviction
    const diffNonMediaTurn = evictInlineImages(mediaContents, 5, 'drop');
    diffNonMediaTurn[5].parts[0].text = '<USER_REQUEST>\n[Attachment omitted due to token budget: ref2.jpg]\n</USER_REQUEST>';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(diffNonMediaTurn)).messages, mSess), null, 'non-media turn stays strict resume2');

    // H4c: generic `[Attachment omitted: ...]` (without `due to token budget`) is NOT stripped
    const genericOmit = evictInlineImages(mediaContents, 5, 'drop');
    genericOmit[3].parts[0].functionResponse.parts = [{ text: '[Attachment omitted: sheet_0.jpg]' }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(genericOmit)).messages, mSess), null, 'generic [Attachment omitted:] without token budget rejected');

    // M1: moving image s1 from call_img_0 to call_img_1 inside the SAME parallel message 3 MUST fail
    const movedWithinTurn = structuredClone(mediaContents);
    delete movedWithinTurn[3].parts[0].functionResponse.parts;
    movedWithinTurn[3].parts[1].functionResponse.parts = [{ inlineData: { mimeType: 'image/jpeg', data: b64('s1') } }];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(movedWithinTurn)).messages, mSess), null, 'same-message parallel tool_result image move rejected');

    // M2: model-role functionResponse turn with sibling omission note text (wrapped in <system-reminder> by gemini.mjs)
    const siblingNote = evictInlineImages(mediaContents, 5, 'drop');
    siblingNote[3].parts.push({ text: AGY_TURN_MEDIA_OMITTED });
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(siblingNote)).messages, mSess)?.rule.prefixLen, mRule.prefixLen, 'model-role functionResponse sibling omission note matches');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 & M4 & M5 & M6: rollback->compact->reupgrade chain, valid-shaped sidecar heal, shorter backfill under evicted winner, exactMedia on chained rule, and dehydration', async () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const logs = [];
    const store1 = new RuleStore(storeDir, (l) => logs.push(l));
    const trigger1 = mkTrigger(store1);
    const pad = 'r'.repeat(12_000);
    const base = buildParallelImageConv({ extraTurns: 8 });
    const canon1 = geminiToCanonical(ccpaReq(base));
    const sess = geminiSessionKey(ccpaReq(base), canon1);

    // R1 saved on HEAD with 6 images
    trigger1.onRequest(sess, canon1);
    const r1 = await trigger1.onUsage(sess, { input_tokens: 1e6 }, canon1);

    // Evict 5 images, grow, save R2 on HEAD (ordinary media=[s6], mediaOmit=[s1..s6], made.from=ruleId(r1))
    const grown1 = [
      ...evictInlineImages(base.slice(0, -1), 5, 'drop'),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nG1_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R1_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail1\n</USER_REQUEST>' }] },
    ];
    const canon2 = geminiToCanonical(ccpaReq(grown1));
    trigger1.onRequest(sess, canon2);
    const r2 = await trigger1.onUsage(sess, { input_tokens: 1e6 }, canon2);
    assert.equal(r2.media.length, 1);
    assert.equal(r2.mediaOmit.media.length, 6);

    // M6: direct exactMedia: true on chained R2 MUST reject post-eviction canon2 (missing 5 of 6 original images)
    assert.equal(matchRule(canon2.messages, [r2], { exactMedia: true }), null, 'M6: exactMedia rejects post-eviction chained rule missing original media');

    // M3: simulate rollback to a13576c saving R3 (no mediaOmit, made.from = ruleId(r2)) on top of grown2
    const grown2 = [
      ...grown1.slice(0, -1),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nG2_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R2_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail2\n</USER_REQUEST>' }] },
    ];
    const canon3 = geminiToCanonical(ccpaReq(grown2));
    const r3Len = r2.prefixLen + 10;
    const r3 = store1.publish(sess, {
      keepHead: 1,
      prefixLen: r3Len,
      prefixHash: resume2PrefixHash(canon3.messages, r3Len, 1),
      prefixCanon: RESUME2_CANON,
      media: resumeMediaDigests(canon3.messages, 1, r3Len),
      summary: '<compacted-history>\nR3\n</compacted-history>',
      attachments: r2.attachments,
      geminiCanon: 2,
      made: { at: '2026-12-21T00:00:00.000Z', from: ruleId(r2) },
    });
    // Re-upgrade: R3 wins cleanly (no false ambiguity with R2) and backfills .media-omit carrying R2's 6 original entries!
    const store2 = new RuleStore(storeDir, (l) => logs.push(l));
    const hit3 = store2.matchAny(canon3.messages, sess);
    assert.equal(hit3?.rule.prefixLen, r3Len, 'M3: rollback successor R3 wins without false ambiguity');
    assert.equal(hit3.rule.mediaOmit?.media.length, 6, 'M3: R3 backfilled sidecar carried R2 original 6 entries');
    // Evicting the last surviving image too still matches R3 cleanly
    const allEvicted3 = geminiToCanonical(ccpaReq(evictInlineImages(grown2, 1, 'drop')));
    assert.equal(store2.matchAny(allEvicted3.messages, sess)?.rule.prefixLen, r3Len, 'M3: R3 survives further eviction');

    // M4: valid-shaped sidecar corruption (wrong rule id, flipped hash digit, or flipped media digest -> ALARM on load, healed on intact match)
    const sidecarPath = `${r3._file}.media-omit`;
    const goodSidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    fs.writeFileSync(sidecarPath, JSON.stringify({ ...goodSidecar, id: 'f'.repeat(64) }));
    const storeWrongId = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(storeWrongId.rules(sess).find((x) => x.prefixLen === r3Len).mediaOmit, undefined, 'M4: wrong-id sidecar rejected on load');
    assert.ok(logs.some((l) => /unreadable media-omit fingerprint/.test(l)));

    const badHash = (goodSidecar.hash[0] === '0' ? '1' : '0') + goodSidecar.hash.slice(1);
    fs.writeFileSync(sidecarPath, JSON.stringify({ ...goodSidecar, hash: badHash }));
    const storeBadHash = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(storeBadHash.rules(sess).find((x) => x.prefixLen === r3Len).mediaOmit, undefined, 'R2-H4: tampered hash fails sig at load time');
    assert.equal(storeBadHash.matchAny(canon3.messages, sess)?.rule.prefixLen, r3Len);
    const storeAfterHeal = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(storeAfterHeal.matchAny(allEvicted3.messages, sess)?.rule.prefixLen, r3Len, 'M4: healed sidecar survives restart');

    // R2-H4: tampered media entry inside sidecar fails sig at load time and never blocks intact matching or self-repair
    const tamperedMedia = goodSidecar.media.slice();
    tamperedMedia[0] = tamperedMedia[0].slice(0, -1) + (tamperedMedia[0].endsWith('0') ? '1' : '0');
    fs.writeFileSync(sidecarPath, JSON.stringify({ ...goodSidecar, media: tamperedMedia }));
    const storeBadMedia = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(storeBadMedia.matchAny(canon3.messages, sess)?.rule.prefixLen, r3Len, 'R2-H4: tampered media digest never blocks intact match and heals');
    const storeAfterMediaHeal = new RuleStore(storeDir, (l) => logs.push(l));
    assert.equal(storeAfterMediaHeal.matchAny(allEvicted3.messages, sess)?.rule.prefixLen, r3Len, 'R2-H4: healed media sidecar survives restart');

    // M5: shorter intact pre-fix rule still gets backfilled when longer winner had a later image evicted
    const m5Dir = path.join(dir, 'm5-store');
    const m5Store = new RuleStore(m5Dir, () => {});
    const m5Contents = [
      ...base.slice(0, -1),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nLate img.\n</USER_REQUEST>' }, { inlineData: { mimeType: 'image/png', data: b64('LATE_IMG') } }] },
      { role: 'model', parts: [{ text: `Got late img. ${pad}` }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd.\n</USER_REQUEST>' }] },
    ];
    const m5Full = geminiToCanonical(ccpaReq(m5Contents));
    const m5Sess = geminiSessionKey(ccpaReq(m5Contents), m5Full);
    const m5Short = m5Store.publish(m5Sess, {
      keepHead: 1, prefixLen: 10, prefixHash: resume2PrefixHash(m5Full.messages, 10, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(m5Full.messages, 1, 10),
      summary: 'SHORT', geminiCanon: 2,
    });
    const longLen = m5Full.messages.length - 1;
    const m5Long = m5Store.publish(m5Sess, {
      keepHead: 1, prefixLen: longLen, prefixHash: resume2PrefixHash(m5Full.messages, longLen, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(m5Full.messages, 1, longLen),
      mediaOmit: { v: 1, hash: mediaOmitPrefixHash(m5Full.messages, longLen, 1), media: mediaOmitEntries(m5Full.messages, 1, longLen) },
      summary: 'LONG', geminiCanon: 2,
      made: { at: '2026-12-21T00:00:00.000Z', from: ruleId(m5Short) },
    });
    // Evict ONLY the late image (after prefixLen=10): m5Long matches via mediaOmit (!canFingerprint), while m5Short is still intact!
    const m5LateEvicted = structuredClone(m5Contents);
    m5LateEvicted[m5LateEvicted.length - 3].parts.pop();
    const m5Hit = m5Store.matchAny(geminiToCanonical(ccpaReq(m5LateEvicted)).messages, m5Sess);
    assert.equal(m5Hit?.rule.prefixLen, m5Long.prefixLen);
    assert.ok(fs.existsSync(`${m5Short._file}.media-omit`), 'M5: intact shorter rule backfilled even when longer winner had later eviction');

    // Dehydration + eviction + rehydration check (low threshold forces dehydration)
    const dehStore = new RuleStore(storeDir, () => {}, { keepHydrated: 0, dehydrateBytes: 100 });
    const dehHit = dehStore.matchAny(allEvicted3.messages, sess);
    assert.equal(dehHit?.rule.prefixLen, r3Len, 'dehydrated rule matches after eviction and rehydrates');
    assert.equal(dehHit.rule.attachments.length, r2.attachments.length, 'rehydrated attachments intact');
    assert.ok(r1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-H1 & R2-M1: assistant-only unbackfilled fork blocked, while surviving distinguishing image, rewind, and unbackfilled descendant still match', () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const logs = [];
    const store = new RuleStore(storeDir, (l) => logs.push(l));
    const pad = 'k'.repeat(1200);
    const mkAsst = (tag) => [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nDraw it.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: `Drew ${pad}` }, { inlineData: { mimeType: 'image/png', data: b64(tag) } }] },
      ...Array.from({ length: 6 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nT${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd.\n</USER_REQUEST>' }] },
    ];
    const cA = mkAsst('ASST_A'), cB = mkAsst('ASST_B');
    const canonA = geminiToCanonical(ccpaReq(cA)), canonB = geminiToCanonical(ccpaReq(cB));
    const sess = geminiSessionKey(ccpaReq(cA), canonA);
    const mkPre = (msgs) => ({
      keepHead: 1, prefixLen: 10, prefixHash: resume2PrefixHash(msgs, 10, 1),
      prefixCanon: RESUME2_CANON, media: [], summary: 'S',
      attachments: spanAttachments(msgs.slice(1, 10), true), geminiCanon: 2,
    });
    const rA = store.publish(sess, mkPre(canonA.messages));
    const rB = store.publish(sess, mkPre(canonB.messages));
    // Backfill ONLY A (B stays unbackfilled with media=[] but attachments.length=1)
    assert.equal(store.matchAny(canonA.messages, sess)?.rule, rA);
    assert.equal(fs.existsSync(`${rB._file}.media-omit`), false);
    const evictedAsst = structuredClone(cB);
    evictedAsst[3].parts.pop();
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(evictedAsst)).messages, sess), null, 'R2-H1: assistant-only unbackfilled fork blocks A');

    // R2-M1a: surviving distinguishing user image A1 rules out unbackfilled fork B (which has B1)
    const uStore = new RuleStore(path.join(dir, 'ustore'), () => {});
    const uA = buildParallelImageConv({ imageTags: ['A1', 's2', 's3', 's4', 's5', 's6'] });
    const uB = buildParallelImageConv({ imageTags: ['B1', 's2', 's3', 's4', 's5', 's6'] });
    const uCanonA = geminiToCanonical(ccpaReq(uA)), uCanonB = geminiToCanonical(ccpaReq(uB));
    const uSess = geminiSessionKey(ccpaReq(uA), uCanonA);
    const uPre = (msgs, len = 10, from = undefined) => ({
      keepHead: 1, prefixLen: len, prefixHash: resume2PrefixHash(msgs, len, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(msgs, 1, len),
      summary: 'S', attachments: spanAttachments(msgs.slice(1, len), true), geminiCanon: 2,
      ...(from ? { made: { at: '2026-12-21T00:00:00.000Z', from } } : {}),
    });
    const urA = uStore.publish(uSess, uPre(uCanonA.messages, 10));
    uStore.publish(uSess, uPre(uCanonB.messages, 10));
    assert.equal(uStore.matchAny(uCanonA.messages, uSess)?.rule, urA);
    // Evict only s2 (leaving distinguishing A1 intact) -> urA STILL matches!
    const uAS2Evicted = structuredClone(uA);
    delete uAS2Evicted[3].parts[1].functionResponse.parts;
    assert.equal(uStore.matchAny(geminiToCanonical(ccpaReq(uAS2Evicted)).messages, uSess)?.rule, urA, 'R2-M1: surviving A1 rules out unbackfilled fork B');

    // R2-M1b: unbackfilled longer descendant does not block its shorter ancestor
    const dStore = new RuleStore(path.join(dir, 'dstore'), () => {});
    const dShort = dStore.publish(uSess, uPre(uCanonA.messages, 10));
    assert.equal(dStore.matchAny(uCanonA.messages, uSess)?.rule, dShort);
    dStore.publish(uSess, uPre(uCanonA.messages, 14, ruleId(dShort)));
    const rewound = geminiToCanonical(ccpaReq(evictInlineImages(uA.slice(0, 12), 2, 'drop')));
    assert.equal(dStore.matchAny(rewound.messages, uSess)?.rule.prefixLen, 10, 'R2-M1: unbackfilled longer descendant does not block rewound shorter rule');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-H2 & R4-M2: end-to-end matchAny -> runOnce never selects a Gemini rule via tolerantMatch when assistant image changed', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const pad = 'e'.repeat(12_000);
    // Place the assistant image at i === 3 (message index 9): strictly inside [max(keepHead, rShort.prefixLen), rA.prefixLen - TOLERANT_TAIL)
    const mk = (tag) => [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      ...Array.from({ length: 30 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nTurn ${i}.\n</USER_REQUEST>` }] },
        { role: 'model', parts: i === 3 ? [{ text: `Img ${pad}` }, { inlineData: { mimeType: 'image/png', data: b64(tag) } }] : [{ text: `Reply ${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];
    const canonA = geminiToCanonical(ccpaReq(mk('GEN_A')));
    const canonB = geminiToCanonical(ccpaReq(mk('GEN_B')));
    const sess = geminiSessionKey(ccpaReq(mk('GEN_A')), canonA);
    // Compact A in scratch `store` purely to obtain real prefixLen / prefixHash / prefixDigests / attachments
    trigger.onRequest(sess, canonA);
    const rA = await trigger.onUsage(sess, { input_tokens: 1e6 }, canonA);
    assert.ok(rA && rA.attachments.length === 1);
    const editedIdx = 9;
    assert.ok(editedIdx >= 6 && editedIdx < rA.prefixLen - TOLERANT_TAIL, `editedIdx=${editedIdx} must lie outside TOLERANT_TAIL (prefixLen=${rA.prefixLen})`);

    // Publish rShort + genuine pre-fix rPreFixA (NO mediaOmit) DIRECTLY into fresh store2 (no ruleId collision!)
    const store2 = new RuleStore(path.join(dir, 'store2'), () => {});
    const trigger2 = mkTrigger(store2);
    const rShort = store2.publish(sess, {
      keepHead: 1, prefixLen: 6, prefixHash: resume2PrefixHash(canonA.messages, 6, 1),
      prefixCanon: RESUME2_CANON, media: [], compactedAt: ['2026-12-20T00:00:00.000Z'],
      summary: 'S0', geminiCanon: 2,
    });
    const rPreFixA = store2.publish(sess, {
      keepHead: 1, prefixLen: rA.prefixLen, prefixHash: rA.prefixHash,
      prefixCanon: RESUME2_CANON, media: [], prefixDigests: rA.prefixDigests,
      compactedAt: ['2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z'],
      summary: 'SA', attachments: rA.attachments, geminiCanon: 2,
    });
    assert.equal(rPreFixA.mediaOmit, undefined, 'R4-M2: rPreFixA truly has no mediaOmit');
    assert.equal(rPreFixA.compactedAt[0], rShort.compactedAt[0], 'R4-M2: carriesStack(rPreFixA, rShort) holds');

    // Negative control: an identical Claude session (non-gemini session key, no geminiCanon) DOES select rPreFixA via tolerantMatch
    const claudeStore = new RuleStore(path.join(dir, 'cstore'), () => {});
    const claudeSess = 'claude-session-12345678';
    claudeStore.publish(claudeSess, { ...rShort, geminiCanon: undefined, _file: undefined, _sigs: undefined });
    claudeStore.publish(claudeSess, { ...rPreFixA, geminiCanon: undefined, _file: undefined, _sigs: undefined });
    assert.equal(claudeStore.matchAny(canonB.messages, claudeSess)?.rule.prefixLen, rPreFixA.prefixLen, 'R4-M2/R5-H2 neg control: Claude session still uses tolerantMatch on this fixture');

    // R5-H2 & R6-H1: legacy Gemini rules (no geminiCanon, under gemini-* session key) ALSO refuse tolerantMatch,
    // never contaminate v2 successors, AND participate in ambiguity detection when the distinguishing image is evicted!
    const legacyLogs = [];
    const legacyDir = path.join(dir, 'lstore');
    const legacyStore = new RuleStore(legacyDir, (l) => legacyLogs.push(l));
    const legacyTrigger = mkTrigger(legacyStore);
    legacyStore.publish(sess, { ...rShort, geminiCanon: undefined, _file: undefined, _sigs: undefined });
    legacyStore.publish(sess, { ...rPreFixA, geminiCanon: undefined, _file: undefined, _sigs: undefined });
    assert.equal(legacyStore.matchAny(canonB.messages, sess)?.rule.prefixLen, rShort.prefixLen, 'R5-H2: legacy Gemini rule does NOT match via tolerantMatch');
    legacyTrigger.onRequest(sess, canonB);
    const rLegacyB = await legacyTrigger.onUsage(sess, { input_tokens: 1e6 }, canonB);
    assert.ok(rLegacyB && rLegacyB.geminiCanon === 2 && rLegacyB.attachments.length === 1 && rLegacyB.attachments[0].source.data === b64('GEN_B'), 'R5-H2: v2 successor after legacy Gemini rules carries GEN_B, never GEN_A');

    // R6-H1: evict GEN_A/GEN_B at message index 9 -> v2 rLegacyB MUST refuse as ambiguous against legacy rPreFixA (and NOT fall back to legacy rShort!), before AND after reopen!
    const evictedMixed = mk('GEN_B');
    evictedMixed[9].parts.pop();
    const canonEvMixed = geminiToCanonical(ccpaReq(evictedMixed));
    assert.equal(legacyStore.matchAny(canonEvMixed.messages, sess), null, 'R6-H1: evicted mixed-generation legacy/v2 fork refused as ambiguous');
    assert.ok(legacyLogs.some((l) => /ambiguous/.test(l)), 'R6-H1: ambiguity logged for legacy vs v2 fork');
    const legacyStoreReopened = new RuleStore(legacyDir, () => {});
    assert.equal(legacyStoreReopened.matchAny(canonEvMixed.messages, sess), null, 'R6-H1: mixed-generation refusal persists after reopen');

    // R6-H1 positive control: healthy legacy predecessor -> v2 successor (made.from chain) still matches after eviction!
    const linStore = new RuleStore(path.join(dir, 'lin-legacy'), () => {});
    const linTrigger = mkTrigger(linStore);
    const linPre = linStore.publish(sess, { ...rPreFixA, geminiCanon: undefined, _file: undefined, _sigs: undefined });
    const linGrown = [...mk('GEN_A').slice(0, -1),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nGrow ${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `GR ${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEndGrow.\n</USER_REQUEST>' }] },
    ];
    const canonLinGrown = geminiToCanonical(ccpaReq(linGrown));
    assert.equal(linStore.matchAny(canonLinGrown.messages, sess)?.rule.prefixLen, linPre.prefixLen);
    linTrigger.onRequest(sess, canonLinGrown);
    const linV2Succ = await linTrigger.onUsage(sess, { input_tokens: 1e6 }, canonLinGrown);
    assert.ok(linV2Succ && linV2Succ.geminiCanon === 2 && linV2Succ.made?.from === ruleId(linPre));
    const linEvicted = structuredClone(linGrown);
    linEvicted[9].parts.pop();
    assert.equal(linStore.matchAny(geminiToCanonical(ccpaReq(linEvicted)).messages, sess)?.rule.prefixLen, linV2Succ.prefixLen, 'R6-H1 pos: v2 successor of legacy media predecessor still matches after eviction');

    // Incoming Gemini request with edited assistant image GEN_B must NOT match rPreFixA via tolerantMatch
    const hitB = store2.matchAny(canonB.messages, sess);
    assert.equal(hitB?.rule.prefixLen, rShort.prefixLen, 'R2-H2/R4-M2: Gemini tolerantMatch disabled, rPreFixA not selected');
    // And running full compaction on GEN_B publishes a rule carrying GEN_B (never GEN_A from rPreFixA)
    trigger2.onRequest(sess, canonB);
    const rB = await trigger2.onUsage(sess, { input_tokens: 1e6 }, canonB);
    assert.ok(rB && rB.attachments.length === 1 && rB.attachments[0].source.data === b64('GEN_B'), 'R2-H2/R4-M2: published successor carries GEN_B, never contaminated by GEN_A');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-H3 & R2-M3: sibling run_command omission text preserved, intact-media text change rejected, Claude markers ignored, within-message order enforced', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const base = buildParallelImageConv({ extraTurns: 8 });
    // Put literal omission-shaped text in the sibling run_command output (call_cmd_0 has NO media)
    base[3].parts[6].functionResponse.response.output = '[Attachment omitted due to token budget: a.jpg]';
    const canon = geminiToCanonical(ccpaReq(base));
    const sess = geminiSessionKey(ccpaReq(base), canon);
    trigger.onRequest(sess, canon);
    const rule = await trigger.onUsage(sess, { input_tokens: 1e6 }, canon);
    assert.ok(rule);

    // R2-H3a: with all 6 images still intact, changing sibling run_command text MUST fail
    const intactDiffCmd = structuredClone(base);
    intactDiffCmd[3].parts[6].functionResponse.response.output = '[Attachment omitted due to token budget: b.jpg]';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(intactDiffCmd)).messages, sess), null, 'R2-H3: intact-media sibling command text change rejected');

    // R2-H3b: even WITH 5 of 6 images evicted, changing sibling run_command text MUST fail (call_cmd_0 had no media)
    const evictedDiffCmd = evictInlineImages(base, 5, 'drop');
    evictedDiffCmd[3].parts[6].functionResponse.response.output = '[Attachment omitted due to token budget: b.jpg]';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(evictedDiffCmd)).messages, sess), null, 'R2-H3: evicted-turn sibling command text change rejected');

    // R2-H3c: literal Claude removal marker in a media-free Gemini turn never creates a mediaOmit entry
    const claudeMarkerConv = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\n(media removed — rejected by API)\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: `Ok. ${'w'.repeat(12_000)}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nM${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R${i} ${'w'.repeat(12_000)}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd.\n</USER_REQUEST>' }] },
    ];
    const cmCanon = geminiToCanonical(ccpaReq(claudeMarkerConv));
    assert.equal(mediaOmitEntries(cmCanon.messages, 1, cmCanon.messages.length).length, 0, 'R2-H3: Claude marker text not counted as Gemini media');

    // R2-M3: reordering tool-response media vs standalone media within the SAME message rejected
    const mixedContents = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c0', name: 'read_file', args: { Path: '/tmp/a.jpg' } } }] },
      { role: 'model', parts: [
        { functionResponse: { id: 'c0', name: 'read_file', response: { output: 'ok' }, parts: [{ inlineData: { mimeType: 'image/jpeg', data: b64('M_A') } }] } },
        { inlineData: { mimeType: 'image/jpeg', data: b64('M_B') } },
        { inlineData: { mimeType: 'image/jpeg', data: b64('M_C') } },
      ] },
      { role: 'model', parts: [{ text: `Done. ${'p'.repeat(12_000)}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nT${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R${i} ${'p'.repeat(12_000)}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd.\n</USER_REQUEST>' }] },
    ];
    const mixCanon = geminiToCanonical(ccpaReq(mixedContents));
    const mixSess = geminiSessionKey(ccpaReq(mixedContents), mixCanon);
    trigger.onRequest(mixSess, mixCanon);
    const mixRule = await trigger.onUsage(mixSess, { input_tokens: 1e6 }, mixCanon);
    // Drop M_C so mediaOmit activates, AND swap standalone M_B before functionResponse c0 (M_A)
    const reordered = structuredClone(mixedContents);
    reordered[3].parts = [reordered[3].parts[1], reordered[3].parts[0]];
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(reordered)).messages, mixSess), null, 'R2-M3: within-message reordering of standalone vs tool media rejected');
    assert.ok(mixRule);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-M2 & R2-M4: two consecutive rollback compactions (R1->R2->R3->R4) reconstruct full lineage and enforce exactMedia before backfill', async () => {
  const dir = tmpDir();
  try {
    const storeDir = path.join(dir, 'store');
    const store1 = new RuleStore(storeDir, () => {});
    const trigger1 = mkTrigger(store1);
    const pad = 'v'.repeat(12_000);
    const base = buildParallelImageConv({ extraTurns: 8 });
    const canon1 = geminiToCanonical(ccpaReq(base));
    const sess = geminiSessionKey(ccpaReq(base), canon1);

    trigger1.onRequest(sess, canon1);
    const r1 = await trigger1.onUsage(sess, { input_tokens: 1e6 }, canon1);

    const grow = (prev, tag) => [
      ...prev.slice(0, -1),
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\n${tag}_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `Reply ${tag}_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: `<USER_REQUEST>\nTail_${tag}\n</USER_REQUEST>` }] },
    ];

    const g2 = grow(evictInlineImages(base, 5, 'drop'), 'G2');
    const canon2 = geminiToCanonical(ccpaReq(g2));
    trigger1.onRequest(sess, canon2);
    const r2 = await trigger1.onUsage(sess, { input_tokens: 1e6 }, canon2);

    // Two consecutive rollback compactions R3 and R4 (no mediaOmit, carrying r2's 6 attachments)
    const g3 = grow(g2, 'G3');
    const canon3 = geminiToCanonical(ccpaReq(g3));
    const r3Len = r2.prefixLen + 8;
    const r3 = store1.publish(sess, {
      keepHead: 1, prefixLen: r3Len, prefixHash: resume2PrefixHash(canon3.messages, r3Len, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canon3.messages, 1, r3Len),
      summary: 'R3', attachments: r2.attachments, geminiCanon: 2,
      made: { at: '2026-12-21T00:00:00.000Z', from: ruleId(r2) },
    });
    const g4 = grow(g3, 'G4');
    const canon4 = geminiToCanonical(ccpaReq(g4));
    const r4Len = r3Len + 8;
    const r4 = store1.publish(sess, {
      keepHead: 1, prefixLen: r4Len, prefixHash: resume2PrefixHash(canon4.messages, r4Len, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canon4.messages, 1, r4Len),
      summary: 'R4', attachments: r2.attachments, geminiCanon: 2,
      made: { at: '2026-12-21T01:00:00.000Z', from: ruleId(r3) },
    });

    // R2-M4: before backfill, exactMedia: true rejects unbackfilled rollback successor carrying 6 attachments when only 1 image survives
    assert.equal(matchRule(canon4.messages, [r4], { exactMedia: true }), null, 'R2-M4: exactMedia rejects unbackfilled rollback successor missing original attachments');

    // R2-M2: re-upgrade matches R4, backfills R3 then R4 both with all 6 original entries, and stays consistent across repeated matches and restart
    const store2 = new RuleStore(storeDir, () => {});
    const h1 = store2.matchAny(canon4.messages, sess);
    assert.equal(h1?.rule.prefixLen, r4Len);
    assert.equal(h1.rule.mediaOmit?.media.length, 6, 'R2-M2: R4 reconstructed all 6 original entries');
    // Repeated match after both R3 and R4 have mediaOmit must NOT conflict
    assert.equal(store2.matchAny(canon4.messages, sess)?.rule.prefixLen, r4Len, 'R2-M2: second match after backfill succeeds without conflict');
    const store3 = new RuleStore(storeDir, () => {});
    const allEv4 = geminiToCanonical(ccpaReq(evictInlineImages(g4, 1, 'drop')));
    assert.equal(store3.matchAny(allEv4.messages, sess)?.rule.prefixLen, r4Len, 'R2-M2: R4 survives restart and final image eviction');

    // R3-H2: corrupting ONLY intermediate R3's sidecar beneath healthy R4 must NOT block matching or self-repair!
    const r3Sidecar = `${r3._file}.media-omit`;
    const r3Good = JSON.parse(fs.readFileSync(r3Sidecar, 'utf8'));
    fs.writeFileSync(r3Sidecar, JSON.stringify({ ...r3Good, hash: (r3Good.hash[0] === '0' ? '1' : '0') + r3Good.hash.slice(1) }));
    const storeInterCorrupt = new RuleStore(storeDir, () => {});
    assert.equal(storeInterCorrupt.matchAny(canon4.messages, sess)?.rule.prefixLen, r4Len, 'R3-H2: corrupt intermediate R3 sidecar does not block R4');
    // Verify R3's sidecar was repaired on disk and survives another restart
    const storeInterHealed = new RuleStore(storeDir, () => {});
    assert.equal(storeInterHealed.rules(sess).find((x) => x.prefixLen === r3Len).mediaOmit?.media.length, 6, 'R3-H2: intermediate R3 sidecar healed on disk');
    assert.equal(storeInterHealed.matchAny(allEv4.messages, sess)?.rule.prefixLen, r4Len, 'R3-H2: healed chain survives final eviction after restart');

    // R3-M1: cold-loaded DEHYDRATED unbackfilled rollback successor R4 must STILL fail exactMedia: true!
    fs.rmSync(`${r4._file}.media-omit`, { force: true });
    const dehStore = new RuleStore(storeDir, () => {}, { keepHydrated: 0, dehydrateBytes: 100 });
    const dehR4 = dehStore.rules(sess).find((x) => x.prefixLen === r4Len);
    assert.equal(dehR4._dehydrated, true);
    assert.equal(dehR4.mediaOmit, undefined);
    assert.equal(matchRule(canon4.messages, [dehR4], { exactMedia: true }), null, 'R3-M1: dehydrated unbackfilled R4 rejects exactMedia: true');

    // R3-H1: first request after re-upgrade with an unbackfilled competing fork B alongside unbackfilled rollback R4 refuses immediately!
    const forkBContents = buildParallelImageConv({ imageTags: ['FORK_B', 's2', 's3', 's4', 's5', 's6'], extraTurns: 8 });
    const forkBCanon = geminiToCanonical(ccpaReq(forkBContents));
    const r1ForkStore = new RuleStore(storeDir, () => {});
    r1ForkStore.publish(sess, {
      keepHead: 1, prefixLen: r1.prefixLen, prefixHash: resume2PrefixHash(forkBCanon.messages, r1.prefixLen, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(forkBCanon.messages, 1, r1.prefixLen),
      summary: 'FORK_B', attachments: spanAttachments(forkBCanon.messages.slice(1, r1.prefixLen), true), geminiCanon: 2,
    });
    const storeWithFork = new RuleStore(storeDir, () => {});
    assert.equal(storeWithFork.matchAny(canon4.messages, sess), null, 'R3-H1: first request after re-upgrade refuses when unbackfilled competing fork B exists');
    assert.ok(r1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-H3 & R3-M2: unaffected tool slot response.output stays verbatim during eviction, Claude markers stay exact on Gemini, and full restoration keeps reduced chained rule', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const base = buildParallelImageConv({ extraTurns: 8 });
    // Put literal omission text in call_img_5's response.output (intact media slot) AND a Claude marker on non-media turn 5
    base[3].parts[5].functionResponse.response.output = '[Attachment omitted due to token budget: a.jpg]';
    base[5].parts[0].text = '<USER_REQUEST>\n(media removed — rejected by API)\n</USER_REQUEST>';
    const canon = geminiToCanonical(ccpaReq(base));
    const sess = geminiSessionKey(ccpaReq(base), canon);
    trigger.onRequest(sess, canon);
    const r1 = await trigger.onUsage(sess, { input_tokens: 1e6 }, canon);
    assert.ok(r1);

    // R3-H3a: evict call_img_0 (real eviction!), keep call_img_5 intact, change call_img_5 response.output -> MUST reject!
    const diffIntactSlotOutput = evictInlineImages(base, 1, 'drop');
    diffIntactSlotOutput[3].parts[5].functionResponse.response.output = '[Attachment omitted due to token budget: b.jpg]';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(diffIntactSlotOutput)).messages, sess), null, 'R3-H3: response.output change in unaffected media slot rejected');

    // R3-H3b: evict call_img_0 AND change non-media turn 5 from one Claude marker string to the other -> MUST reject!
    const diffClaudeMarker = evictInlineImages(base, 1, 'drop');
    diffClaudeMarker[5].parts[0].text = '<USER_REQUEST>\n[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]\n</USER_REQUEST>';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(diffClaudeMarker)).messages, sess), null, 'R3-H3: Claude marker swap on non-media Gemini turn rejected');

    // R3-M2: chained reduced rule R2 (saved with 5 evicted, 1 surviving) STILL wins when ALL 6 original images are restored!
    const pad = 'f'.repeat(12_000);
    const suffix = [
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nS_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nFinal.\n</USER_REQUEST>' }] },
    ];
    const evictedGrown = [...evictInlineImages(base.slice(0, -1), 5, 'drop'), ...suffix];
    const canonEvGrown = geminiToCanonical(ccpaReq(evictedGrown));
    trigger.onRequest(sess, canonEvGrown);
    const r2 = await trigger.onUsage(sess, { input_tokens: 1e6 }, canonEvGrown);
    assert.ok(r2 && r2.prefixLen > r1.prefixLen);
    assert.equal(r2.media.filter((d) => d.startsWith('m:')).length, 1, 'r2.media holds 1 surviving real image');
    assert.equal(r2.mediaOmit.media.length, 6, 'r2.mediaOmit carries all 6 original real images');
    assert.equal(r2.mediaOmit.reduced, true, 'r2.mediaOmit marks reduced chained rule');

    const fullyRestored = [...base.slice(0, -1), ...suffix];
    const canonRestored = geminiToCanonical(ccpaReq(fullyRestored));
    assert.equal(store.matchAny(canonRestored.messages, sess)?.rule.prefixLen, r2.prefixLen, 'R3-M2: full restoration of all 6 original images still matches reduced chained rule R2');

    // Negative control on restored R2: changing text on the restored request still fails
    const restoredDiffText = structuredClone(fullyRestored);
    restoredDiffText[3].parts[5].functionResponse.response.output = '[Attachment omitted due to token budget: b.jpg]';
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(restoredDiffText)).messages, sess), null, 'R3-M2 neg: text change on fully restored request is rejected');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-H1, R4-M1, R4-M3: intact subset refuses unbackfilled superset fork, repeated eviction after prior omission survives, and ordinary Gemini rejects Claude markers', async () => {
  const dir = tmpDir();
  try {
    // R4-H1: A has [s2..s6] (5 images, fingerprinted); B has [B1, s2..s6] (6 images, pre-fix unbackfilled).
    // When B1 is evicted from B, the request matches A intact — MUST still refuse as ambiguous (before & after restart)!
    const h1Dir = path.join(dir, 'h1');
    const cB = buildParallelImageConv({ imageTags: ['B1', 's2', 's3', 's4', 's5', 's6'] });
    const cA = evictInlineImages(cB, 1, 'drop');
    const canonA = geminiToCanonical(ccpaReq(cA));
    const canonB = geminiToCanonical(ccpaReq(cB));
    const sess1 = geminiSessionKey(ccpaReq(cB), canonB);
    const h1Store1 = new RuleStore(h1Dir, () => {});
    h1Store1.publish(sess1, {
      keepHead: 1, prefixLen: 10, prefixHash: resume2PrefixHash(canonA.messages, 10, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canonA.messages, 1, 10),
      mediaOmit: { v: 1, hash: mediaOmitPrefixHash(canonA.messages, 10, 1), media: mediaOmitEntries(canonA.messages, 1, 10) },
      summary: 'SA', attachments: spanAttachments(canonA.messages.slice(1, 10), true), geminiCanon: 2,
    });
    h1Store1.publish(sess1, {
      keepHead: 1, prefixLen: 10, prefixHash: resume2PrefixHash(canonB.messages, 10, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canonB.messages, 1, 10),
      summary: 'SB', attachments: spanAttachments(canonB.messages.slice(1, 10), true), geminiCanon: 2,
    });
    assert.equal(h1Store1.matchAny(canonA.messages, sess1), null, 'R4-H1: intact subset A refused against unbackfilled superset B');
    const h1Store2 = new RuleStore(h1Dir, () => {});
    assert.equal(h1Store2.matchAny(canonA.messages, sess1), null, 'R4-H1: refusal persists across restart');
    // Intact B (all 6 images present) still matches B cleanly (A is subset, not superset)
    assert.equal(h1Store2.matchAny(canonB.messages, sess1)?.rule.summary, 'SB', 'R4-H1 pos: intact superset B still matches cleanly');

    // R4-M1a: tool slot starts with an existing fr.parts omission note + surviving image B -> save R1 -> evict B silently AND with note -> still matches!
    const m1Store = new RuleStore(path.join(dir, 'm1'), () => {});
    const m1Trigger = mkTrigger(m1Store);
    const partialTool = buildParallelImageConv({ imageTags: ['imgB'], extraTurns: 8 });
    partialTool[3].parts[0].functionResponse.parts = [
      { text: '[Attachment omitted due to token budget: a.jpg]' },
      { inlineData: { mimeType: 'image/jpeg', data: b64('imgB') } },
    ];
    const canonPartialTool = geminiToCanonical(ccpaReq(partialTool));
    const sessTool = geminiSessionKey(ccpaReq(partialTool), canonPartialTool);
    m1Trigger.onRequest(sessTool, canonPartialTool);
    const rTool = await m1Trigger.onUsage(sessTool, { input_tokens: 1e6 }, canonPartialTool);
    assert.ok(rTool && rTool.mediaOmit.media.length === 1);
    const toolDropB = structuredClone(partialTool);
    toolDropB[3].parts[0].functionResponse.parts = [{ text: '[Attachment omitted due to token budget: a.jpg]' }];
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(toolDropB)).messages, sessTool)?.rule.prefixLen, rTool.prefixLen, 'R4-M1a: silent eviction of B after prior fr.parts omission note still matches');
    const toolNoteB = structuredClone(partialTool);
    toolNoteB[3].parts[0].functionResponse.parts = [
      { text: '[Attachment omitted due to token budget: a.jpg]' },
      { text: '[Attachment omitted due to token budget: b.jpg]' },
    ];
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(toolNoteB)).messages, sessTool)?.rule.prefixLen, rTool.prefixLen, 'R4-M1a: note-based eviction of B after prior fr.parts omission note still matches');

    // R4-M1b: standalone user media turn starts with existing omission note + surviving image B -> save R1 -> evict B -> still matches!
    const pad = 'm'.repeat(12_000);
    const partialUser = [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ok.' }] },
      { role: 'user', parts: [
        { text: '[Attachment omitted due to token budget: prev.jpg]' },
        { inlineData: { mimeType: 'image/jpeg', data: b64('surviving_u') } },
        { text: '<USER_REQUEST>\nInspect.\n</USER_REQUEST>' },
      ] },
      { role: 'model', parts: [{ text: `Done. ${pad}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nU${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `A${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nTail.\n</USER_REQUEST>' }] },
    ];
    const reqUser = ccpaReq(partialUser, '22222222-3333-4444-8555-666666666666');
    const canonPartialUser = geminiToCanonical(reqUser);
    const sessUser = geminiSessionKey(reqUser, canonPartialUser);
    m1Trigger.onRequest(sessUser, canonPartialUser);
    const rUser = await m1Trigger.onUsage(sessUser, { input_tokens: 1e6 }, canonPartialUser);
    assert.ok(rUser && rUser.mediaOmit.media.length === 1);
    const userDropB = structuredClone(partialUser);
    userDropB[2].parts.splice(1, 1);
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(userDropB, '22222222-3333-4444-8555-666666666666')).messages, sessUser)?.rule.prefixLen, rUser.prefixLen, 'R4-M1b: standalone user turn silent eviction after prior omission note still matches');
    const userNoteB = structuredClone(partialUser);
    userNoteB[2].parts[1] = { text: '[Attachment omitted due to token budget: surviving_u.jpg]' };
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(userNoteB, '22222222-3333-4444-8555-666666666666')).messages, sessUser)?.rule.prefixLen, rUser.prefixLen, 'R4-M1b: standalone user turn second-note eviction after prior omission note still matches');

    // R4-M3: ordinary Gemini resume2 matching MUST reject replacing a standalone user image with a Claude removal marker!
    const userClaudeMarker = structuredClone(partialUser);
    userClaudeMarker[2].parts[1] = { text: '(media removed — rejected by API)' };
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(userClaudeMarker, '22222222-3333-4444-8555-666666666666')).messages, sessUser), null, 'R4-M3: Gemini rejects substituting a user image with Claude removal-marker text');

    // R5-H1: explicit owner <USER_REQUEST> text that resembles an AGY omission note on a media turn is NEVER stripped!
    const ownerOmitConv = structuredClone(partialUser);
    ownerOmitConv[2].parts = [
      { inlineData: { mimeType: 'image/jpeg', data: b64('owner_img') } },
      { text: '<USER_REQUEST>\n[Attachment omitted due to token budget: a.jpg]\n</USER_REQUEST>' },
    ];
    const reqOwner = ccpaReq(ownerOmitConv, '33333333-4444-4555-8666-777777777777');
    const canonOwner = geminiToCanonical(reqOwner);
    const sessOwner = geminiSessionKey(reqOwner, canonOwner);
    m1Trigger.onRequest(sessOwner, canonOwner);
    const rOwner = await m1Trigger.onUsage(sessOwner, { input_tokens: 1e6 }, canonOwner);
    assert.ok(rOwner && rOwner.mediaOmit.media.length === 1);
    // Evicting the image while keeping the exact owner <USER_REQUEST> text still matches:
    const ownerEvictSame = structuredClone(ownerOmitConv);
    ownerEvictSame[2].parts.shift();
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(ownerEvictSame, '33333333-4444-4555-8666-777777777777')).messages, sessOwner)?.rule.prefixLen, rOwner.prefixLen, 'R5-H1 pos: eviction with verbatim omission-shaped owner text matches');
    // Evicting the image AND changing the owner <USER_REQUEST> text from a.jpg to b.jpg MUST reject!
    const ownerEvictDiff = structuredClone(ownerEvictSame);
    ownerEvictDiff[2].parts[0] = { text: '<USER_REQUEST>\n[Attachment omitted due to token budget: b.jpg]\n</USER_REQUEST>' };
    assert.equal(m1Store.matchAny(geminiToCanonical(ccpaReq(ownerEvictDiff, '33333333-4444-4555-8666-777777777777')).messages, sessOwner), null, 'R5-H1 neg: changing explicit owner omission-shaped text during eviction is rejected');

    // R5-M1 & R6-L1: unbackfilled superset competitor with a demonstrably incompatible retained head (two leading user turns -> keepHead=2, different msg[1]) does NOT suppress intact A!
    const khStore = new RuleStore(path.join(dir, 'kh'), () => {});
    const mkKH2 = (headSecondUser, withImg) => [
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nShared head 0.\n</USER_REQUEST>' }] },
      { role: 'user', parts: [{ text: `<USER_REQUEST>\n${headSecondUser}\n</USER_REQUEST>` }] },
      { role: 'model', parts: [{ text: 'First model reply.' }] },
      { role: 'user', parts: withImg
        ? [{ inlineData: { mimeType: 'image/jpeg', data: b64('kh_img') } }, { text: '<USER_REQUEST>\nBody.\n</USER_REQUEST>' }]
        : [{ text: '<USER_REQUEST>\nBody.\n</USER_REQUEST>' }] },
      ...Array.from({ length: 6 }, (_, i) => [
        { role: 'model', parts: [{ text: `M${i} ${pad}` }] },
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nQ${i}\n</USER_REQUEST>` }] },
      ]).flat(),
    ];
    const reqKhA = ccpaReq(mkKH2('Head user A', false), '44444444-5555-4666-8777-888888888888');
    const reqKhB = ccpaReq(mkKH2('Head user B', true), '44444444-5555-4666-8777-888888888888');
    const canonKhA = geminiToCanonical(reqKhA), canonKhB = geminiToCanonical(reqKhB);
    const sessKh = geminiSessionKey(reqKhA, canonKhA);
    khStore.publish(sessKh, {
      keepHead: 2, prefixLen: 10, prefixHash: resume2PrefixHash(canonKhA.messages, 10, 2),
      prefixCanon: RESUME2_CANON, media: [], prefixDigests: prefixDigestsOf(canonKhA.messages, 10, 2),
      summary: 'KHA', attachments: [], geminiCanon: 2,
    });
    khStore.publish(sessKh, {
      keepHead: 2, prefixLen: 10, prefixHash: resume2PrefixHash(canonKhB.messages, 10, 2),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canonKhB.messages, 2, 10),
      prefixDigests: prefixDigestsOf(canonKhB.messages, 10, 2),
      summary: 'KHB', attachments: spanAttachments(canonKhB.messages.slice(2, 10), true), geminiCanon: 2,
    });
    assert.equal(khStore.matchAny(canonKhA.messages, sessKh)?.rule.summary, 'KHA', 'R5-M1: unbackfilled superset with incompatible retained head does not block intact A');

    // R6-M1: named direct Gemini (non-CCPA) user text with omission-shaped literal text stays protected during silent eviction!
    const directConv = [
      { role: 'user', parts: [{ text: 'Direct start.' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [
        { inlineData: { mimeType: 'image/jpeg', data: b64('direct_img') } },
        { text: '[Attachment omitted due to token budget: a.jpg]' },
      ] },
      { role: 'model', parts: [{ text: `Seen. ${pad}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `Direct Q${i}` }] },
        { role: 'model', parts: [{ text: `Direct A${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: 'Direct tail.' }] },
    ];
    const directReq = (contents) => ({ model: 'gemini-4-neon-high', sessionId: 'direct-sess-r6m1', contents });
    const canonDirect = geminiToCanonical(directReq(directConv));
    const sessDirect = geminiSessionKey(directReq(directConv), canonDirect);
    assert.match(sessDirect, /^gemini-direct-/);
    m1Trigger.onRequest(sessDirect, canonDirect);
    const rDirect = await m1Trigger.onUsage(sessDirect, { input_tokens: 1e6 }, canonDirect);
    assert.ok(rDirect && rDirect.mediaOmit.media.length === 1);
    // Silent drop of direct_img with unchanged omission-shaped literal user text matches:
    const directDropSame = structuredClone(directConv);
    directDropSame[2].parts.shift();
    assert.equal(m1Store.matchAny(geminiToCanonical(directReq(directDropSame)).messages, sessDirect)?.rule.prefixLen, rDirect.prefixLen, 'R6-M1 pos: direct Gemini silent eviction with verbatim omission-shaped user text matches');
    // Changing literal user text from a.jpg to b.jpg during eviction MUST reject!
    const directDropDiff = structuredClone(directDropSame);
    directDropDiff[2].parts[0] = { text: '[Attachment omitted due to token budget: b.jpg]' };
    assert.equal(m1Store.matchAny(geminiToCanonical(directReq(directDropDiff)).messages, sessDirect), null, 'R6-M1 neg: direct Gemini rejects changed literal omission-shaped user text during eviction');

    // R7-M1: direct Gemini user text beside a functionResponse in the SAME raw user turn is also protected!
    const directToolConv = [
      { role: 'user', parts: [{ text: 'Direct tool start.' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c_direct_0', name: 'read_file', args: { Path: '/tmp/a.jpg' } } }] },
      { role: 'user', parts: [
        { functionResponse: { id: 'c_direct_0', name: 'read_file', response: { output: 'ok' }, parts: [{ inlineData: { mimeType: 'image/jpeg', data: b64('direct_tool_img') } }] } },
        { text: '[Attachment omitted due to token budget: a.jpg]' },
      ] },
      { role: 'model', parts: [{ text: `Reviewed. ${pad}` }] },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', parts: [{ text: `DTQ${i}` }] },
        { role: 'model', parts: [{ text: `DTA${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: 'Direct tool tail.' }] },
    ];
    const dtReq = (contents) => ({ model: 'gemini-4-neon-high', sessionId: 'direct-sess-r7m1', contents });
    const canonDT = geminiToCanonical(dtReq(directToolConv));
    const sessDT = geminiSessionKey(dtReq(directToolConv), canonDT);
    m1Trigger.onRequest(sessDT, canonDT);
    const rDT = await m1Trigger.onUsage(sessDT, { input_tokens: 1e6 }, canonDT);
    assert.ok(rDT && rDT.mediaOmit.media.length === 1);
    const dtDropSame = structuredClone(directToolConv);
    delete dtDropSame[2].parts[0].functionResponse.parts;
    assert.equal(m1Store.matchAny(geminiToCanonical(dtReq(dtDropSame)).messages, sessDT)?.rule.prefixLen, rDT.prefixLen, 'R7-M1 pos: direct Gemini tool-turn eviction with verbatim sibling user text matches');
    const dtDropDiff = structuredClone(dtDropSame);
    dtDropDiff[2].parts[1] = { text: '[Attachment omitted due to token budget: b.jpg]' };
    assert.equal(m1Store.matchAny(geminiToCanonical(dtReq(dtDropDiff)).messages, sessDT), null, 'R7-M1 neg: direct Gemini tool-turn rejects changed sibling user text during eviction');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R7-H1 & R7-H2: sibling legacy-key ambiguity holds across runOnce, and exact media-free legacy-parser forks refuse v2 eviction match', async () => {
  const dir = tmpDir();
  try {
    const pad = 'l'.repeat(12_000);
    // Use an opening user message whose legacy vs v2 AGY unwrapping genuinely differs (inline prose before <USER_REQUEST>)
    // so `legacyKey !== session` AND `prefixHash` under legacy vs v2 unwrapping genuinely differs!
    const mkDivConv = (withImg, imgTag = 'DIV_IMG', diffOpener = true) => [
      { role: 'user', parts: [{ text: diffOpener ? 'Intro prose <USER_REQUEST>\nStart.\n</USER_REQUEST>' : '<USER_REQUEST>\nStart.\n</USER_REQUEST>' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [
        ...(withImg ? [{ inlineData: { mimeType: 'image/jpeg', data: b64(imgTag) } }] : []),
        { text: 'Context note <USER_REQUEST>\nCheck turn.\n</USER_REQUEST>' },
      ] },
      { role: 'model', parts: [{ text: `Reply. ${pad}` }] },
      ...Array.from({ length: 10 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nT${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `R${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd.\n</USER_REQUEST>' }] },
    ];

    // R7-H1: sibling legacyKey competitor with different image; previously applied v2 rule A must NOT be adopted by runOnce after eviction!
    const h1Dir = path.join(dir, 'r7h1');
    const h1Store = new RuleStore(h1Dir, () => {});
    const h1Trigger = mkTrigger(h1Store);
    const reqA = ccpaReq(mkDivConv(true, 'IMG_A', true), '55555555-6666-4777-8888-999999999999');
    const reqB = ccpaReq(mkDivConv(true, 'IMG_B', true), '55555555-6666-4777-8888-999999999999');
    const canonA = geminiToCanonical(reqA);
    const canonB = geminiToCanonical(reqB);
    const sess = geminiSessionKey(reqA, canonA);
    const legB = legacyGeminiMessages(canonB.messages);
    assert.ok(legB && JSON.stringify(legB[0]) !== JSON.stringify(canonB.messages[0]), 'R7-H1: legacy unwrapping genuinely changes messages[0]');
    const legacyKey = geminiSessionKey(reqB, { messages: legB });
    assert.notEqual(legacyKey, sess, 'R7-H1: legacyKey genuinely differs from v2 session key');

    // Compact v2 rule A under `sess`, and simulate an earlier intact request applying A (so s.applied = ruleId(A))
    h1Trigger.onRequest(sess, canonA);
    const rV2A = await h1Trigger.onUsage(sess, { input_tokens: 1e6 }, canonA);
    assert.ok(rV2A && rV2A.geminiCanon === 2 && rV2A.mediaOmit.media.length === 1);
    h1Trigger.st(sess).applied = ruleId(rV2A);

    // Publish competing legacy rule B (with IMG_B) under sibling `legacyKey`
    h1Store.publish(legacyKey, {
      keepHead: 1, prefixLen: rV2A.prefixLen,
      prefixHash: resume2PrefixHash(legB, rV2A.prefixLen, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(legB, 1, rV2A.prefixLen),
      prefixDigests: prefixDigestsOf(legB, rV2A.prefixLen, 1),
      summary: 'LEG_B', attachments: spanAttachments(legB.slice(1, rV2A.prefixLen), true),
    });

    // Evict distinguishing image -> matchAny refuses AND runOnce refuses (never adopts ambiguous rV2A via recovery branch!)
    const evH1 = mkDivConv(false, 'IMG_A', true);
    const canonEvH1 = geminiToCanonical(ccpaReq(evH1, '55555555-6666-4777-8888-999999999999'));
    assert.equal(h1Store.matchAny(canonEvH1.messages, sess), null, 'R7-H1: matchAny refuses v2 A against sibling legacyKey competitor B');
    const rulesBefore = h1Store.rules(sess).length;
    h1Trigger.onRequest(sess, canonEvH1);
    const rAfterAmbig = await h1Trigger.onUsage(sess, { input_tokens: 1e6 }, canonEvH1);
    assert.equal(rAfterAmbig, null, 'R7-H1: runOnce refuses to compact/adopt ambiguous predecessor');
    assert.equal(h1Store.rules(sess).length, rulesBefore, 'R7-H1: no successor rule published while ambiguous');

    // R7-H2: exact media-free legacy fork under legacy parser (both same-key AND changed-opener legacyKey) refuses v2 eviction match, before & after restart!
    for (const diffOpener of [false, true]) {
      const tag = diffOpener ? 'diff-opener' : 'same-key';
      const cid = diffOpener ? '66666666-7777-4888-8999-aaaaaaaaaaaa' : '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
      const h2Dir = path.join(dir, `r7h2-${tag}`);
      const h2Logs = [];
      const h2Store = new RuleStore(h2Dir, (l) => h2Logs.push(l));
      const h2Trigger = mkTrigger(h2Store);
      const reqImg = ccpaReq(mkDivConv(true, 'FORK_IMG', diffOpener), cid);
      const reqNoImg = ccpaReq(mkDivConv(false, 'FORK_IMG', diffOpener), cid);
      const canonImg = geminiToCanonical(reqImg);
      const canonNoImg = geminiToCanonical(reqNoImg);
      const s2 = geminiSessionKey(reqImg, canonImg);
      const legNoImg = legacyGeminiMessages(canonNoImg.messages);
      assert.ok(legNoImg);
      const lKey2 = geminiSessionKey(reqNoImg, { messages: legNoImg });
      if (diffOpener) assert.notEqual(lKey2, s2);
      else assert.equal(lKey2, s2);

      // Save v2 rule A (with 1 inline image) under s2
      h2Trigger.onRequest(s2, canonImg);
      const rA = await h2Trigger.onUsage(s2, { input_tokens: 1e6 }, canonImg);
      assert.ok(rA && rA.geminiCanon === 2 && rA.mediaOmit.media.length === 1);
      // Confirm legacy hash genuinely differs from v2 hash at rA.prefixLen
      assert.notEqual(resume2PrefixHash(legNoImg, rA.prefixLen, 1), resume2PrefixHash(canonNoImg.messages, rA.prefixLen, 1), `R7-H2 (${tag}): legacy vs v2 prefixHash genuinely differs`);

      // Publish equal-cut media-free legacy rule B under lKey2
      h2Store.publish(lKey2, {
        keepHead: 1, prefixLen: rA.prefixLen,
        prefixHash: resume2PrefixHash(legNoImg, rA.prefixLen, 1),
        prefixCanon: RESUME2_CANON, media: [],
        prefixDigests: prefixDigestsOf(legNoImg, rA.prefixLen, 1),
        summary: 'LEGACY_NO_IMG', attachments: [],
      });

      // Request without image (identical to B AND to A-after-eviction) -> MUST refuse as ambiguous, before & after restart!
      assert.equal(h2Store.matchAny(canonNoImg.messages, s2), null, `R7-H2 (${tag}): media-free exact legacy fork refuses v2 eviction match`);
      assert.ok(h2Logs.some((l) => /ambiguous/.test(l)), `R7-H2 (${tag}): ambiguity logged`);
      const h2Reopened = new RuleStore(h2Dir, () => {});
      assert.equal(h2Reopened.matchAny(canonNoImg.messages, s2), null, `R7-H2 (${tag}): refusal persists across restart`);
      // Intact request WITH image still uniquely selects v2 rule A (verified by exact ruleId!)
      const intactHit = h2Reopened.matchAny(canonImg.messages, s2);
      assert.ok(intactHit && ruleId(intactHit.rule) === ruleId(rA), `R7-H2/R8-L1 (${tag}) pos: intact image request still selects v2 A by ruleId`);
    }

    // R8-H1: unbackfilled rollback successor R3 (no mediaOmit, inherits evicted image from R1->R2) vs equal-cut media-free legacy fork B
    // MUST refuse as ambiguous on the VERY FIRST lookup, repeated lookup, restart, and runOnce!
    const r8Dir = path.join(dir, 'r8h1');
    const r8Logs = [];
    const r8Store = new RuleStore(r8Dir, (l) => r8Logs.push(l));
    const r8Trigger = mkTrigger(r8Store);
    const cid8 = '88888888-9999-4aaa-8bbb-cccccccccccc';
    const base8 = mkDivConv(true, 'RB_IMG', false);
    const canon8_1 = geminiToCanonical(ccpaReq(base8, cid8));
    const sess8 = geminiSessionKey(ccpaReq(base8, cid8), canon8_1);
    r8Trigger.onRequest(sess8, canon8_1);
    const r8_1 = await r8Trigger.onUsage(sess8, { input_tokens: 1e6 }, canon8_1);
    assert.ok(r8_1 && r8_1.mediaOmit.media.length === 1);
    // Evict RB_IMG completely, grow conversation -> save reduced v2 R2 (media=[], mediaOmit carries RB_IMG)
    const evBase8 = mkDivConv(false, 'RB_IMG', false);
    const grown8_2 = [...evBase8.slice(0, -1),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nG2_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `A2_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd2.\n</USER_REQUEST>' }] },
    ];
    const canon8_2 = geminiToCanonical(ccpaReq(grown8_2, cid8));
    r8Trigger.onRequest(sess8, canon8_2);
    const r8_2 = await r8Trigger.onUsage(sess8, { input_tokens: 1e6 }, canon8_2);
    assert.ok(r8_2 && r8_2.prefixLen > r8_1.prefixLen && r8_2.media.length === 0 && r8_2.mediaOmit.media.length === 1 && r8_2.mediaOmit.reduced === true);
    // Grow further -> simulate rollback compaction R3 (no mediaOmit, made.from = ruleId(r8_2), carries r8_2.attachments)
    const grown8_3 = [...grown8_2.slice(0, -1),
      ...Array.from({ length: 12 }, (_, i) => [
        { role: 'user', parts: [{ text: `<USER_REQUEST>\nG3_${i}\n</USER_REQUEST>` }] },
        { role: 'model', parts: [{ text: `A3_${i} ${pad}` }] },
      ]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nEnd3.\n</USER_REQUEST>' }] },
    ];
    const canon8_3 = geminiToCanonical(ccpaReq(grown8_3, cid8));
    const cut3 = r8_2.prefixLen + 10;
    const r8_3 = r8Store.publish(sess8, {
      keepHead: 1, prefixLen: cut3,
      prefixHash: resume2PrefixHash(canon8_3.messages, cut3, 1),
      prefixCanon: RESUME2_CANON, media: [],
      prefixDigests: prefixDigestsOf(canon8_3.messages, cut3, 1),
      summary: 'RB_R3', attachments: r8_2.attachments, geminiCanon: 2,
      made: { at: '2026-12-21T01:00:00.000Z', from: ruleId(r8_2) },
    });
    assert.equal(r8_3.mediaOmit, undefined, 'R8-H1: rollback R3 starts unbackfilled');
    // Seed equal-cut media-free legacy fork B under legacy parser
    const leg8_3 = legacyGeminiMessages(canon8_3.messages);
    assert.ok(leg8_3);
    assert.notEqual(resume2PrefixHash(leg8_3, cut3, 1), resume2PrefixHash(canon8_3.messages, cut3, 1));
    r8Store.publish(sess8, {
      keepHead: 1, prefixLen: cut3,
      prefixHash: resume2PrefixHash(leg8_3, cut3, 1),
      prefixCanon: RESUME2_CANON, media: [],
      prefixDigests: prefixDigestsOf(leg8_3, cut3, 1),
      summary: 'LEG_B3', attachments: [],
    });
    // First lookup, second lookup, restart, and runOnce MUST all refuse!
    assert.equal(r8Store.matchAny(canon8_3.messages, sess8), null, 'R8-H1: first lookup refuses unbackfilled rollback R3 against equal-cut media-free legacy B');
    assert.ok(r8Logs.some((l) => /ambiguous/.test(l)), 'R8-H1: ambiguity logged on first lookup');
    assert.equal(r8Store.matchAny(canon8_3.messages, sess8), null, 'R8-H1: second lookup also refuses');
    const r8Reopened = new RuleStore(r8Dir, () => {});
    assert.equal(r8Reopened.matchAny(canon8_3.messages, sess8), null, 'R8-H1: refusal persists across restart');
    const r8CountBefore = r8Reopened.rules(sess8).length;
    const r8Trig2 = mkTrigger(r8Reopened);
    r8Trig2.onRequest(sess8, canon8_3);
    assert.equal(await r8Trig2.onUsage(sess8, { input_tokens: 1e6 }, canon8_3), null, 'R8-H1: runOnce refuses to publish while ambiguous');
    assert.equal(r8Reopened.rules(sess8).length, r8CountBefore);

    // R8-M1: Claude local marker ambiguity still allows safe exact shorter rule from another Claude conversation
    const clDir = path.join(dir, 'r8m1-claude');
    const clStore = new RuleStore(clDir, () => {});
    const mkClaude = (imgOrMarker) => [
      { role: 'user', content: [{ type: 'text', text: 'Claude head.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Ok.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Step 1.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done 1.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Step 2.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done 2.' }] },
      { role: 'user', content: [imgOrMarker, { type: 'text', text: 'Check img.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Checked.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Final.' }] },
    ];
    const clA = mkClaude({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64('CL_A') } });
    const clB = mkClaude({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64('CL_B') } });
    const clMarker = mkClaude({ type: 'text', text: '(media removed — rejected by API)' });
    const sOwn = 'claude-own-1111';
    const sOther = 'claude-other-2222';
    clStore.publish(sOwn, {
      keepHead: 1, prefixLen: 8, prefixHash: resume2PrefixHash(clA, 8, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(clA, 1, 8), summary: 'CL_A',
    });
    clStore.publish(sOwn, {
      keepHead: 1, prefixLen: 8, prefixHash: resume2PrefixHash(clB, 8, 1),
      prefixCanon: RESUME2_CANON, media: resumeMediaDigests(clB, 1, 8), summary: 'CL_B',
    });
    clStore.publish(sOther, {
      keepHead: 1, prefixLen: 6, prefixHash: resume2PrefixHash(clMarker, 6, 1),
      prefixCanon: RESUME2_CANON, media: [], summary: 'CL_SHORT_OTHER',
    });
    const clHit = clStore.matchAny(clMarker, sOwn);
    assert.ok(clHit && clHit.session === sOther && clHit.rule.summary === 'CL_SHORT_OTHER', 'R8-M1: Claude local marker ambiguity still falls back to safe exact shorter cross-conversation rule');

    // R9-M1: shorter intact v2 rule S still backfills (and heals corrupt sidecars) when a longer legacy Gemini rule L wins
    // (tested for BOTH same-key and changed-opener legacy lookup, surviving restart + rewind + image eviction!)
    for (const diffOpener of [false, true]) {
      const tag = diffOpener ? 'diff-opener' : 'same-key';
      const cid9 = diffOpener ? '99999999-aaaa-4bbb-8ccc-dddddddddddd' : 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const r9Dir = path.join(dir, `r9m1-${tag}`);
      const r9Store = new RuleStore(r9Dir, () => {});
      const conv9 = mkDivConv(true, 'R9_IMG', diffOpener);
      const req9 = ccpaReq(conv9, cid9);
      const canon9 = geminiToCanonical(req9);
      const sess9 = geminiSessionKey(req9, canon9);
      const leg9 = legacyGeminiMessages(canon9.messages);
      assert.ok(leg9);
      const lKey9 = geminiSessionKey(req9, { messages: leg9 });
      if (diffOpener) assert.notEqual(lKey9, sess9);
      else assert.equal(lKey9, sess9);

      // Shorter pre-fix v2 rule S (cut=8, holding R9_IMG, no mediaOmit) + longer legacy rule L (cut=14, same intact R9_IMG)
      const rShortV2 = r9Store.publish(sess9, {
        keepHead: 1, prefixLen: 8,
        prefixHash: resume2PrefixHash(canon9.messages, 8, 1),
        prefixCanon: RESUME2_CANON, media: resumeMediaDigests(canon9.messages, 1, 8),
        prefixDigests: prefixDigestsOf(canon9.messages, 8, 1),
        summary: 'V2_SHORT', attachments: spanAttachments(canon9.messages.slice(1, 8), true), geminiCanon: 2,
      });
      const rLongLegacy = r9Store.publish(lKey9, {
        keepHead: 1, prefixLen: 14,
        prefixHash: resume2PrefixHash(leg9, 14, 1),
        prefixCanon: RESUME2_CANON, media: resumeMediaDigests(leg9, 1, 14),
        prefixDigests: prefixDigestsOf(leg9, 14, 1),
        summary: 'LEG_LONG', attachments: spanAttachments(leg9.slice(1, 14), true),
      });
      assert.equal(rShortV2.mediaOmit, undefined);

      // Intact match selects longer legacy L, AND backfills shorter intact v2 S's .media-omit sidecar!
      const hitIntact = r9Store.matchAny(canon9.messages, sess9);
      assert.ok(hitIntact && ruleId(hitIntact.rule) === ruleId(rLongLegacy), `R9-M1 (${tag}): longer legacy rule L wins`);
      assert.ok(fs.existsSync(`${rShortV2._file}.media-omit`), `R9-M1 (${tag}): shorter v2 rule S sidecar backfilled beneath legacy winner L`);

      // After restart, rewind to length 10 (< L.prefixLen=14, > S.prefixLen=8) with R9_IMG evicted -> S matches cleanly!
      const r9Reopened = new RuleStore(r9Dir, () => {});
      const rewoundEvicted = mkDivConv(false, 'R9_IMG', diffOpener).slice(0, 10);
      const canonRewound = geminiToCanonical(ccpaReq(rewoundEvicted, cid9));
      const hitRewound = r9Reopened.matchAny(canonRewound.messages, sess9);
      assert.ok(hitRewound && ruleId(hitRewound.rule) === ruleId(rShortV2), `R9-M1 (${tag}): shorter v2 S survives restart, rewind, and eviction`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY omission descriptor: only whole trailing descriptor lines of the evicted slot are ignored; every other text change still misses', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const raw = ccpaReq(buildParallelImageConv());
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);
    trigger.onRequest(session, canon);
    const rule = await trigger.onUsage(session, { input_tokens: 1e6 }, canon);
    assert.ok(rule?.mediaOmit);
    const evicted = evictInlineImages(raw.request.contents, 5, 'descriptor');
    const hits = (contents) => store.matchAny(geminiToCanonical(ccpaReq(contents)).messages, session);
    const withOutput = (pi, fn) => {
      const c = structuredClone(evicted);
      const fr = c[3].parts[pi].functionResponse;
      fr.response.output = fn(fr.response.output);
      return c;
    };
    assert.equal(hits(evicted)?.rule.prefixLen, rule.prefixLen, 'baseline');
    assert.ok(hits(withOutput(0, (o) => o.replace('unavailable', 'over budget'))), 'another reason word');
    assert.equal(hits(withOutput(0, (o) => `${o}\n\n${descriptor('second.jpg')}`)), null, 'two descriptors for one missing picture');
    assert.equal(hits(withOutput(0, (o) => `${o} Use prod. ${descriptor('second.jpg')}`)), null, 'two descriptors with text between them on one line');
    assert.equal(hits(withOutput(5, (o) => `${o}\n\n${descriptor('x.jpg')}`)), null, 'a slot whose picture is still there stays exact');
    assert.equal(hits(withOutput(0, (o) => o.replace(/\n\n\[image.*$/, '\n\n[report (text/plain) failed; omitted: 3 rows]'))), null, 'a line that only resembles it');
    assert.equal(hits(withOutput(0, (o) => o.replace('medium', 'high'))), null, 'tool text before the descriptor changed');
    assert.equal(hits(withOutput(0, (o) => `${o} Use prod.`)), null, 'text appended to the descriptor');
    assert.equal(hits(withOutput(0, (o) => `${o}\nUse prod.`)), null, 'a line after the descriptor');
    assert.equal(hits(withOutput(0, (o) => o.replace('\n\n[image', '\nUse prod.\n\n[image'))), null, 'a line before the descriptor');
    assert.equal(hits(withOutput(6, (o) => `${o}\n\n${descriptor('x.jpg')}`)), null, 'a slot that never held a picture stays exact');
    // all pictures still present: a descriptor-like text change is not an eviction
    const intact = structuredClone(raw.request.contents);
    intact[3].parts[0].functionResponse.response.output += `\n\n${descriptor('x.jpg')}`;
    assert.equal(hits(intact), null, 'nothing was evicted');
    // hostile outputs stay fast: many blank lines, and near-limit lines that almost match
    const t0 = Date.now();
    hits(withOutput(0, () => `${'\n'.repeat(300_000)}${'[image '.repeat(50_000)}]`));
    hits(withOutput(0, () => `x\n\n[image "a" (image/jpeg, 1.0 KB) at file://${'; omitted: '.repeat(700)}\t]]`));
    assert.ok(Date.now() - t0 < 3000, 'bounded on hostile output');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chained compaction after AGY replaced pictures with descriptors keeps matching as more are replaced', async () => {
  const dir = tmpDir();
  try {
    const store = new RuleStore(path.join(dir, 'store'), () => {});
    const trigger = mkTrigger(store);
    const raw = ccpaReq(buildParallelImageConv({ includeUserImg: true }));
    const canon = geminiToCanonical(raw);
    const session = geminiSessionKey(raw, canon);
    trigger.onRequest(session, canon);
    const r1 = await trigger.onUsage(session, { input_tokens: 1e6 }, canon);
    assert.ok(r1);
    const grown = [...raw.request.contents];
    for (let i = 0; i < 10; i++) grown.push({ role: 'model', parts: [{ text: `Later ${i}. ${'z'.repeat(12_000)}` }] }, { role: 'user', parts: [{ text: `<USER_REQUEST>\nLater question ${i}.\n</USER_REQUEST>` }] });
    const c2 = geminiToCanonical(ccpaReq(evictInlineImages(grown, 3, 'descriptor')));
    assert.equal(store.matchAny(c2.messages, session)?.rule.prefixLen, r1.prefixLen);
    trigger.onRequest(session, c2);
    const r2 = await trigger.onUsage(session, { input_tokens: 1e6 }, c2);
    assert.ok(r2 && r2.prefixLen > r1.prefixLen, 'a second compaction is stacked, not refused');
    assert.equal(r2.blocks.length, r1.blocks.length + 1);
    // the reduced second rule: every picture back, plus a descriptor-like line, is a changed text and not an eviction
    const restored = structuredClone(grown);
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(restored)).messages, session)?.rule.prefixLen, r2.prefixLen, 'all pictures restored');
    restored[3].parts[0].functionResponse.response.output += `\n\n${descriptor('x.jpg')}`;
    assert.equal(store.matchAny(geminiToCanonical(ccpaReq(restored)).messages, session), null, 'restored, with changed text');
    const again = new RuleStore(path.join(dir, 'store'), () => {});
    const c3 = geminiToCanonical(ccpaReq(evictInlineImages(grown, 6, 'descriptor')));
    assert.equal(again.matchAny(c3.messages, session)?.rule.prefixLen, r2.prefixLen);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a descriptor-like line that was in the original output keeps its identity: forks stay apart, and a rule saved after a partial eviction keeps matching', async () => {
  const dir = tmpDir();
  try {
    const save = async (name, contents) => {
      const store = new RuleStore(path.join(dir, name), () => {});
      const trigger = mkTrigger(store);
      const c = geminiToCanonical(ccpaReq(contents));
      const session = geminiSessionKey(ccpaReq(contents), c);
      trigger.onRequest(session, c);
      const rule = await trigger.onUsage(session, { input_tokens: 1e6 }, c);
      assert.ok(rule);
      return { rule, hit: (x) => store.matchAny(geminiToCanonical(ccpaReq(x)).messages, session)?.rule ?? null };
    };
    const plain = buildParallelImageConv();
    const literal = structuredClone(plain);
    literal[3].parts[0].functionResponse.response.output += `\n\n${descriptor('literal.jpg')}`;
    const a = await save('literal', literal), b = await save('plain', plain);
    const evict = (x) => evictInlineImages(x, 5, 'descriptor');
    assert.ok(a.hit(evict(literal)) && b.hit(evict(plain)), 'each matches its own history after eviction');
    assert.equal(a.hit(evict(plain)), null);
    assert.equal(b.hit(evict(literal)), null);

    // one result with two pictures, one of them already replaced when the rule is saved
    const two = structuredClone(plain);
    const fr = two[3].parts[0].functionResponse;
    fr.response.output += `\n\n${descriptor('first.jpg')}`;
    const part = await save('partial', two);
    assert.equal(part.rule.mediaOmit.media.filter((e) => e.startsWith('3@u_call_img_0:')).length, 1);
    assert.ok(part.hit(evict(two)), 'the second picture replaced too');

    // the stored fingerprint is of the original text, so its format is the one existing rules have
    const c = geminiToCanonical(ccpaReq(plain)).messages;
    const e = geminiToCanonical(ccpaReq(evict(plain))).messages;
    const { prefixLen, keepHead, mediaOmit } = b.rule;
    assert.equal(mediaOmitPrefixHash(c, prefixLen, keepHead), mediaOmit.hash);
    assert.equal(mediaOmitPrefixHash(e, prefixLen, keepHead, mediaOmit.media), mediaOmit.hash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
