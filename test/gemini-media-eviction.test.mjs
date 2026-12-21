// Regression tests for Gemini/AGY rolling inline-image eviction inside compacted prefixes
// (observed live 2026-12-21: AGY evicted 5 of 6 inlineData images from an older parallel read_file turn,
// dropping both the promoted image blocks and `[tool media: ...]` tags so resume2PrefixHash missed).
// All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyGeminiRule, geminiSessionKey, geminiToCanonical } from '../src/gemini.mjs';
import {
  AGY_TURN_MEDIA_OMITTED,
  matchRule,
  mediaOmitEntries,
  mediaOmitPrefixHash,
  RESUME2_CANON,
  resume2PrefixHash,
  resumeMediaDigests,
  ruleId,
  validMediaOmit,
} from '../src/substitute.mjs';
import { renderStack } from '../src/compactor.mjs';
import { RuleStore, Trigger, spanAttachments } from '../src/trigger.mjs';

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

test('Gemini rule survives AGY rolling eviction of 5 of 6 inlineData images (drop, budget-note, and turn-note modes)', async () => {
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

    for (const mode of ['drop', 'budget-note', 'turn-note']) {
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
    const allEvictedRaw = ccpaReq(evictInlineImages(raw.request.contents, 7, 'drop'));
    const allEvictedCanon = geminiToCanonical(allEvictedRaw);
    assert.equal(reloaded.matchAny(allEvictedCanon.messages, session)?.rule.prefixLen, rule.prefixLen);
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
