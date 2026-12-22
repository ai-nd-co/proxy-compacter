// Hard-cap stack-drop recovery: below hardCap (background trigger and idle-wake) and on transient single-request
// misses or ambiguous forks, the stack-drop guard refuses compaction as before. Only on the hard-cap blocking path
// (`ensureUnder`), after `STACK_RECOVERY_MISSES` consecutive unambiguous misses while the request still holds the full
// uncompacted history, the proxy recovers by re-compacting fresh from the longest verified matching ancestor (or turn
// 0), retiring only this conversation's own uncarried mismatched lineage into `superseded/` after atomic publication,
// preserving thinking-signature journals in `summaryThinkingKeys`, and advancing `calibration.json`.
// All fixtures are invented.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compact, dropSuperseded, renderStack, validateBlocks, OPEN_HEADING } from '../src/compactor.mjs';
import { GEMINI_PROTOCOL, geminiSessionKey, geminiToCanonical, legacyGeminiMessages } from '../src/gemini.mjs';
import { prefixDigestsOf, resume2PrefixHash, resumeMediaDigests, resumePrefixHash, RESUME2_CANON, sha } from '../src/substitute.mjs';
import { CALIBRATION_FILE, RuleStore, STACK_RECOVERY_MISSES, Trigger, carriesStack, ruleIdOf, sessionKey } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const NOTES = `Task: verify hard-cap stack recovery.\n- checked build and tests ${'and passed again '.repeat(55)}\n${OPEN_HEADING}\nClosed: none\n- none`;
const SID = '77777777-1111-4222-8333-444444444444';
const FORK_SID = '88888888-1111-4222-8333-555555555555';
const _tmpDirs = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-hardcap-rec-'));
  _tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of _tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});
const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); }
}

function stubGlm() {
  return {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1,
    async fetch() {
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: NOTES }], stop_reason: 'end_turn', usage: {} }; } };
    },
  };
}

function claudeConv(n, { sid = SID, editAt = null, editText = null, firstText = 'context: synthetic workspace' } = {}) {
  const m = [
    msg('user', [{ type: 'text', text: firstText }]),
    msg('assistant', [{ type: 'tool_use', id: 'toolu_0', name: 'Bash', input: { command: 'npm test' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_0', content: `pass ${'ok '.repeat(300)}` }]),
  ];
  for (let i = 0; i < n; i++) {
    m.push(
      msg('assistant', [{ type: 'text', text: `step ${i} ${'z'.repeat(1200)}` }]),
      msg('user', [{ type: 'text', text: `owner note ${i}` }]),
    );
  }
  if (editAt != null && m[editAt]) {
    m[editAt] = msg(m[editAt].role, [{ type: 'text', text: editText ?? 'edited user turn' }]);
  }
  return { metadata: { user_id: JSON.stringify({ session_id: sid }) }, tools: [{}], messages: m };
}

function makeHarness(dir, { hardCap = 1000, trigger = 1e12, idleMinTokens = 0, idleSecs = 3600, pin = null, roleDir = null, readRoots = null } = {}) {
  const logs = [];
  const glm = stubGlm();
  const store = new RuleStore(path.join(dir, 'store'), (m) => logs.push(m));
  const t = new Trigger({
    store,
    archiveDir: path.join(dir, 'archive'),
    trigger,
    fraction: 0.5,
    hardCap,
    retryMs: 0,
    idleMinTokens,
    idleSecs,
    pin,
    roleDir,
    readRoots,
    log: (m) => logs.push(m),
    render: renderStack,
    dedupe: dropSuperseded,
    validate: validateBlocks,
    summaryBudget: 1e9,
    compact: (a) => compact({ ...a, glm, layout: 3, openMaxAge: 3 }),
  });
  return { store, t, logs };
}

function geminiRaw(turns, { cascadeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', evicted = new Set() } = {}) {
  const contents = [
    { role: 'user', parts: [{ text: '<USER_REQUEST>\ncontext: synthetic gemini session\n</USER_REQUEST>' }] },
    { role: 'model', parts: [{ text: 'Ready.' }] },
    { role: 'user', parts: [{ text: '<USER_REQUEST>\nStart inspecting screenshots\n</USER_REQUEST>' }] },
  ];
  for (let i = 0; i < turns; i++) {
    const callId = `call_${i}`;
    contents.push({
      role: 'model',
      parts: [
        { text: `Checking screenshot ${i} ${'x'.repeat(2400)}` },
        { functionCall: { id: callId, name: 'read_file', args: { Path: `/tmp/shot_${i}.png` } } },
      ],
    });
    const hasImg = i < 6 && !evicted.has(i);
    const respParts = hasImg
      ? [{ inlineData: { mimeType: 'image/png', data: Buffer.from(`fake-png-payload-${i}-${'A'.repeat(200)}`).toString('base64') } }]
      : [];
    contents.push({
      role: 'user',
      parts: [
        { functionResponse: { id: callId, name: 'read_file', response: { output: `loaded shot_${i}` }, ...(respParts.length ? { parts: respParts } : {}) } },
        { text: `<USER_REQUEST>\nowner follow-up ${i}\n</USER_REQUEST>` },
      ],
    });
  }
  return {
    project: 'proj-synthetic',
    requestType: 'agent',
    request: {
      contents,
      systemInstruction: { parts: [{ text: 'Synthetic system prompt.' }] },
      tools: [{ functionDeclarations: [{ name: 'read_file', description: 'read' }] }],
      labels: { cascade_id: cascadeId },
    },
  };
}

function geminiBody(raw) {
  const canon = geminiToCanonical(raw);
  assert.ok(canon, 'geminiToCanonical must succeed');
  const key = geminiSessionKey(raw, canon, 'cred-synthetic');
  return { body: canon, key };
}

test('negative controls: background, idle-wake, single-miss hard-cap, and ambiguous matches never trigger recovery', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 500, trigger: 100, idleMinTokens: 100, idleSecs: 60 });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  assert.ok(r1, logs.join('\n'));
  t.onUsage(key, { input_tokens: 50 }, b1, 1000, ruleIdOf(r1), { start: false });
  assert.equal(t.st(key).applied, ruleIdOf(r1));

  // Mutate a user message inside r1's prefix so r1 no longer matches while its tail digests remain intact.
  const editIdx = r1.keepHead + 3;
  assert.equal(b1.messages[editIdx].role, 'user');
  const b2 = claudeConv(35, { editAt: editIdx, editText: 'mutated earlier user turn' });
  assert.equal(store.matchAny(b2.messages, key), null);

  // Even after 5 observed misses, background compaction (onUsage) MUST refuse.
  for (let i = 0; i < 5; i++) {
    t.onRequest(key, b2, false);
    t.observeMatch(key, b2.messages, store.matchAnyDetailed(b2.messages, key), { requestSeq: t.st(key).lastReqSeq });
  }
  assert.equal(t.st(key).refMisses, 5);
  logs.length = 0;
  const bg = await t.onUsage(key, { input_tokens: 1e6 }, b2, 1000, null);
  assert.equal(bg, null);
  assert.ok(logs.some((l) => l.startsWith('ALARM [compact]') && l.includes('not compacting:')));
  assert.equal(store.rules(key).length, 1);

  // idleWake passes blocking=true internally, yet MUST NOT trigger hard-cap recovery even with 5 misses.
  logs.length = 0;
  const woke = await t.idleWake(key, b2, { idleMs: 120_000, context: () => ({ tokens: 1e6, source: 'estimate' }) });
  assert.equal(woke?.outcome, 'failed');
  assert.ok(logs.some((l) => l.startsWith('ALARM [compact]') && l.includes('not compacting:')));
  assert.equal(store.rules(key).length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'store', key, 'superseded')));

  // A matching request immediately resets refMisses back to 0.
  t.onRequest(key, b1, false);
  t.observeMatch(key, b1.messages, store.matchAnyDetailed(b1.messages, key), { requestSeq: t.st(key).lastReqSeq });
  assert.equal(t.st(key).refMisses, 0);

  // Single transient miss at hardCap (even if idleWake retries twice before ensureUnder on the same request) MUST refuse.
  t.onRequest(key, b2, false);
  const req1Seq = t.st(key).lastReqSeq;
  t.observeMatch(key, b2.messages, store.matchAnyDetailed(b2.messages, key), { requestSeq: req1Seq });
  assert.equal(t.st(key).refMisses, 1);
  await t.idleWake(key, b2, { idleMs: 120_000, context: () => ({ tokens: 1e6, source: 'estimate' }) });
  assert.equal(t.st(key).refMisses, 1, 'idleWake retries must not inflate refMisses');
  logs.length = 0;
  const firstHardCap = await t.ensureUnder(key, b2, undefined, undefined, { requestSeq: req1Seq });
  assert.equal(firstHardCap, null, '1st consecutive miss at hardCap stays blocked');
  assert.equal(t.st(key).refMisses, 1, 'ensureUnder on the same requestSeq must not double-count');
  assert.ok(logs.some((l) => l.startsWith('ALARM [compact]') && l.includes('not compacting:')));
  assert.equal(store.rules(key).length, 1);

  // Ambiguous match MUST fail closed at hardCap even when refMisses >= STACK_RECOVERY_MISSES.
  const origMatch = store.matchAnyDetailed.bind(store);
  t.st(key).refMisses = STACK_RECOVERY_MISSES + 3;
  store.matchAnyDetailed = () => ({ hit: null, ambiguous: true });
  logs.length = 0;
  const ambigRes = await t.ensureUnder(key, b2);
  store.matchAnyDetailed = origMatch;
  assert.equal(ambigRes, null);
  assert.ok(logs.some((l) => l.includes('skipping compaction while rule matching is ambiguous')));
  assert.equal(store.rules(key).length, 1);
});

test('Gemini pre-PR-#17 eviction wedge heals automatically on 2nd hard-cap miss without unbackfilledForkConflict', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 25000 });
  const raw1 = geminiRaw(34);
  const g1 = geminiBody(raw1);
  const r1 = await t.run(g1.key, g1.body, 5e5, true);
  assert.ok(r1 && r1.geminiCanon === 2 && r1.mediaOmit, logs.join('\n'));
  t.onUsage(g1.key, { input_tokens: 5000 }, g1.body, 5000, ruleIdOf(r1));

  // Simulate a legacy pre-PR-#17 rule on disk by stripping inline `mediaOmit` (exact pre-PR-#17 shape).
  const r1File = r1._file;
  const r1Disk = JSON.parse(fs.readFileSync(r1File, 'utf8'));
  delete r1Disk.mediaOmit;
  fs.writeFileSync(r1File, JSON.stringify(r1Disk));
  assert.ok(r1.prefixLen >= 20, `r1.prefixLen (${r1.prefixLen}) must extend well past evicted early turns 0..3`);

  // Restart with a fresh RuleStore + Trigger (loads calibration.json -> applied = r1 without mediaOmit).
  const h2 = makeHarness(dir, { hardCap: 25000 });
  assert.equal(h2.t.st(g1.key).applied, ruleIdOf(r1));
  const preFixLoaded = h2.store.rules(g1.key)[0];
  assert.equal(preFixLoaded.mediaOmit, undefined);
  assert.ok(preFixLoaded.attachments.length >= 4, 'pre-fix rule holds attachments');

  // Evict images 0..3 (inside r1's prefix) and grow the conversation past hardCap.
  const rawEvicted = geminiRaw(45, { evicted: new Set([0, 1, 2, 3]) });
  const g2 = geminiBody(rawEvicted);
  assert.equal(g2.key, g1.key);
  assert.equal(h2.store.matchAny(g2.body.messages, g2.key), null, 'pre-fix rule misses after eviction');

  // Miss 1 at hardCap: blocked (transient-glitch guard).
  h2.t.onRequest(g2.key, g2.body, false);
  const gSeq1 = h2.t.st(g2.key).lastReqSeq;
  h2.t.observeMatch(g2.key, g2.body.messages, h2.store.matchAnyDetailed(g2.body.messages, g2.key), { requestSeq: gSeq1 });
  assert.equal(await h2.t.ensureUnder(g2.key, g2.body, undefined, undefined, { requestSeq: gSeq1 }), null);
  assert.equal(h2.store.rules(g2.key).length, 1);

  // Miss 2 at hardCap: hard-cap recovery succeeds!
  h2.logs.length = 0;
  h2.t.onRequest(g2.key, g2.body, false);
  const gSeq2 = h2.t.st(g2.key).lastReqSeq;
  h2.t.observeMatch(g2.key, g2.body.messages, h2.store.matchAnyDetailed(g2.body.messages, g2.key), { requestSeq: gSeq2 });
  const r2 = await h2.t.ensureUnder(g2.key, g2.body, undefined, undefined, { requestSeq: gSeq2 });
  assert.ok(r2, h2.logs.join('\n'));
  assert.equal(r2.made.recoveredFrom, ruleIdOf(r1));
  assert.equal(r2.geminiCanon, 2);
  assert.ok(r2.mediaOmit && r2.mediaOmit.media.length === r2.attachments.length, 'fresh rule carries inline mediaOmit');
  assert.ok(h2.logs.some((l) => l.includes('hard-cap stack recovery published') && l.includes('retired 1 rule(s)')));

  // Old pre-fix rule moved into superseded/ (preserved, not deleted), active dir holds only r2.
  const supDir = path.join(dir, 'store', g2.key, 'superseded');
  assert.ok(fs.existsSync(path.join(supDir, path.basename(r1File))), 'old rule preserved in superseded/');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'store', g2.key)).filter((f) => f.endsWith('.json')), [path.basename(r2._file)]);
  assert.equal(h2.t.st(g2.key).applied, ruleIdOf(r2));
  assert.equal(h2.t.st(g2.key).refMisses, 0);
  const calib = JSON.parse(fs.readFileSync(path.join(dir, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(calib[g2.key].applied, ruleIdOf(r2));

  // Next turn (and fresh RuleStore reload) matches r2 cleanly with ZERO unbackfilledForkConflict ambiguity!
  const h3 = makeHarness(dir, { hardCap: 15000 });
  const mRes = h3.store.matchAnyDetailed(g2.body.messages, g2.key);
  assert.equal(mRes.ambiguous, false);
  assert.equal(ruleIdOf(mRes.hit?.rule), ruleIdOf(r2));

  // Subsequent onUsage accepts r2 with zero alarms, and further rolling eviction (image 4 evicted too) still matches r2!
  h3.t.onUsage(g2.key, { input_tokens: 4000 }, g2.body, 1000, ruleIdOf(r2));
  assert.equal(h3.t.st(g2.key).applied, ruleIdOf(r2));
  assert.ok(!h3.logs.some((l) => l.startsWith('ALARM')), h3.logs.join('\n'));
  const rawMoreEvicted = geminiRaw(48, { evicted: new Set([0, 1, 2, 3, 4]) });
  const g3 = geminiBody(rawMoreEvicted);
  const mRes3 = h3.store.matchAnyDetailed(g3.body.messages, g3.key);
  assert.equal(mRes3.ambiguous, false);
  assert.equal(ruleIdOf(mRes3.hit?.rule), ruleIdOf(r2));
});

test('multi-block stack recovery keeps verified ancestor R1, retires dead lineage R2/R3/R4, and reflects edited turn', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 18000 });
  const b1 = claudeConv(15);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  t.onUsage(key, { input_tokens: 2000 }, b1, 2000, ruleIdOf(r1));
  const b2 = claudeConv(30);
  const r2 = await t.run(key, b2, 5e5, true);
  t.onUsage(key, { input_tokens: 3000 }, b2, 3000, ruleIdOf(r2));
  const b3 = claudeConv(45);
  const r3 = await t.run(key, b3, 5e5, true);
  t.onUsage(key, { input_tokens: 4000 }, b3, 4000, ruleIdOf(r3));
  // Unanswered descendant R4 built on top of R3 (not yet applied in calibration).
  const b4 = claudeConv(60);
  const r4 = await t.run(key, b4, 5e5, true);
  assert.equal(r4.blocks.length, 4);
  assert.equal(t.st(key).applied, ruleIdOf(r3));

  // Edit a user message between R1.prefixLen and R2.prefixLen -> R1 still matches, while R2/R3/R4 all miss!
  const editIdx = b4.messages.findIndex((m, i) => i > r1.prefixLen && i < r2.prefixLen - 3 && m.role === 'user');
  assert.ok(editIdx > r1.prefixLen);
  const editedText = 'owner updated requirement after R1 cut';
  const bEdited = claudeConv(70, { editAt: editIdx, editText: editedText });
  assert.equal(ruleIdOf(store.matchAny(bEdited.messages, key)?.rule), ruleIdOf(r1));

  // Two consecutive misses -> hard-cap recovery starts from verified ancestor R1.
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    t.onRequest(key, bEdited, false);
    t.observeMatch(key, bEdited.messages, store.matchAnyDetailed(bEdited.messages, key), { requestSeq: t.st(key).lastReqSeq });
  }
  logs.length = 0;
  const r5 = await t.ensureUnder(key, bEdited);
  assert.ok(r5, logs.join('\n'));
  assert.equal(r5.made.from, ruleIdOf(r1), 're-compacted from verified ancestor R1');
  assert.equal(r5.made.recoveredFrom, ruleIdOf(r3));
  assert.equal(r5.blocks.length, 2, 'carries R1 block + fresh block covering edited span');
  assert.ok(r5.summary.includes(editedText), 'fresh summary reflects the edited user message verbatim');
  assert.ok(carriesStack(r5, r1));
  assert.ok(logs.some((l) => l.includes('retired 3 rule(s)')));

  // R1 and R5 remain active; R2, R3, R4 are retired in superseded/.
  const activeFiles = fs.readdirSync(path.join(dir, 'store', key)).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(activeFiles, [path.basename(r1._file), path.basename(r5._file)].sort());
  const supFiles = fs.readdirSync(path.join(dir, 'store', key, 'superseded')).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(supFiles, [path.basename(r2._file), path.basename(r3._file), path.basename(r4._file)].sort());
});

test('Claude recovery preserves thinking signatures in superseded/.sigs, protects borrowed parent rules & anonymous dirs, and carries skills/pins/hubName', async () => {
  const dir = fs.realpathSync.native(tmp());
  const roleDir = path.join(dir, 'prompts', 'tracks');
  fs.mkdirSync(roleDir, { recursive: true });
  const roleFile = path.join(roleDir, 'demo-track.md');
  fs.writeFileSync(roleFile, '# Demo Track\nRules here.\n');

  const { store, t, logs } = makeHarness(dir, { hardCap: 9000, pin: /[/\\]prompts[/\\]tracks[/\\][^/\\]+\.md$/, roleDir, readRoots: [dir] });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  // Seed carried metadata and thinking-signature journal on r1.
  const sigKey = 'a'.repeat(32);
  assert.equal(store.addSig(r1, `${sigKey}:${'1'.repeat(16)}`), true);
  r1.skills = [{ name: 'demo-skill', text: 'Base directory for this skill: /nonexistent/demo-skill\n\nFollow the demo checklist.' }];
  r1.pinned = [roleFile];
  r1.hubName = 'demo-track';
  t.onUsage(key, { input_tokens: 4000 }, b1, 4000, ruleIdOf(r1));

  // Mutate early message inside r1's prefix so r1 misses, then recover at hardCap.
  const b2 = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'changed message' });
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    t.onRequest(key, b2, false);
    t.observeMatch(key, b2.messages, store.matchAnyDetailed(b2.messages, key), { requestSeq: t.st(key).lastReqSeq });
  }
  const r2 = await t.ensureUnder(key, b2);
  assert.ok(r2, logs.join('\n'));
  assert.ok(r2.skills?.some((s) => s.name === 'demo-skill'), 'carried skill preserved across recovery');
  assert.ok(r2.pinned?.includes(roleFile), 'carried live role pin preserved across recovery');
  assert.equal(r2.hubName, 'demo-track', 'carried hubName preserved across recovery');

  // Superseded .sigs journal is moved to superseded/ AND still returned by summaryThinkingKeys (fresh reload too!).
  const supSigs = fs.readdirSync(path.join(dir, 'store', key, 'superseded')).filter((f) => f.endsWith('.sigs'));
  assert.equal(supSigs.length, 1);
  const freshStore = new RuleStore(path.join(dir, 'store'), () => {});
  const keys = freshStore.summaryThinkingKeys(key);
  assert.ok(keys && keys.has(sigKey), 'summaryThinkingKeys still includes signatures from superseded rules');
  assert.equal(freshStore.everSubstituted(key), true);

  // Corrupted .sigs inside superseded/ fails closed (null without partial, frozen with partial).
  fs.appendFileSync(path.join(dir, 'store', key, 'superseded', supSigs[0]), 'corrupt-line-no-newline');
  assert.equal(freshStore.summaryThinkingKeys(key), null);
  const partialKeys = freshStore.summaryThinkingKeys(key, { partial: true });
  assert.equal(partialKeys.frozen, true);
  assert.ok(partialKeys.has(sigKey));

  // Borrowed parent rule protection: fork session B borrows parent session A's rule, diverges, recovers -> parent untouched!
  const dir2 = tmp();
  const h = makeHarness(dir2, { hardCap: 9000 });
  const parentBody = claudeConv(20, { sid: SID });
  const parentKey = sessionKey(parentBody);
  const rParent = await h.t.run(parentKey, parentBody, 5e5, true);
  h.t.onUsage(parentKey, { input_tokens: 4000 }, parentBody, 4000, ruleIdOf(rParent));

  const forkBody1 = claudeConv(25, { sid: FORK_SID });
  const forkKey = sessionKey(forkBody1);
  assert.notEqual(forkKey, parentKey);
  assert.equal(ruleIdOf(h.store.matchAny(forkBody1.messages, forkKey)?.rule), ruleIdOf(rParent), 'fork borrows parent rule');
  h.t.onUsage(forkKey, { input_tokens: 4500 }, forkBody1, 4500, ruleIdOf(rParent));

  // Fork diverges from parent prefix and hits hardCap recovery.
  const forkBody2 = claudeConv(35, { sid: FORK_SID, editAt: rParent.keepHead + 3, editText: 'fork-only edit' });
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    h.t.onRequest(forkKey, forkBody2, false);
    h.t.observeMatch(forkKey, forkBody2.messages, h.store.matchAnyDetailed(forkBody2.messages, forkKey), { requestSeq: h.t.st(forkKey).lastReqSeq });
  }
  const rFork = await h.t.ensureUnder(forkKey, forkBody2);
  assert.ok(rFork, h.logs.join('\n'));
  assert.equal(h.t.st(forkKey).applied, ruleIdOf(rFork));
  assert.ok(fs.existsSync(rParent._file), 'parent rule in parent directory MUST NOT be moved or superseded');
  assert.equal(h.store.rules(parentKey).length, 1);

  // Anonymous default-* session does not supersede rules in the shared anonymous directory.
  const dir3 = tmp();
  const ha = makeHarness(dir3, { hardCap: 9000 });
  const anonBody1 = { tools: [{}], messages: claudeConv(20).messages };
  const anonKey = sessionKey(anonBody1);
  assert.ok(anonKey.startsWith('default-'));
  const rAnon1 = await ha.t.run(anonKey, anonBody1, 5e5, true);
  ha.t.onUsage(anonKey, { input_tokens: 4000 }, anonBody1, 4000, ruleIdOf(rAnon1));
  const anonBody2 = { tools: [{}], messages: claudeConv(35, { editAt: rAnon1.keepHead + 3, editText: 'anon edit' }).messages };
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    ha.t.onRequest(anonKey, anonBody2, false);
    ha.t.observeMatch(anonKey, anonBody2.messages, ha.store.matchAnyDetailed(anonBody2.messages, anonKey), { requestSeq: ha.t.st(anonKey).lastReqSeq });
  }
  const rAnon2 = await ha.t.ensureUnder(anonKey, anonBody2);
  assert.ok(rAnon2, ha.logs.join('\n'));
  assert.ok(fs.existsSync(rAnon1._file), 'shared default-* rule is not moved to superseded/');
  assert.equal(ha.t.st(anonKey).applied, ruleIdOf(rAnon2));
});

test('recovery aborts without retiring ref if ref matches again during compaction or if compaction fails', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 500 });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  t.onUsage(key, { input_tokens: 4000 }, b1, 4000, ruleIdOf(r1));

  const b2 = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'transient edit' });
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    t.onRequest(key, b2, false);
    t.observeMatch(key, b2.messages, store.matchAnyDetailed(b2.messages, key), { requestSeq: t.st(key).lastReqSeq });
  }

  // Case A: ref heals mid-compaction -> recovery aborts before publishing/retiring.
  let release;
  const gate = new Promise((r) => { release = r; });
  const origCompact = t.compact;
  t.compact = async (a) => { await gate; return origCompact(a); };
  const pending = t.ensureUnder(key, b2);
  await sleep(20);
  // Another request matches r1 cleanly while recovery is in flight -> resets refMisses to 0 and bumps refGen!
  t.observeMatch(key, b1.messages, store.matchAnyDetailed(b1.messages, key), { requestSeq: ++t._reqSeq });
  assert.equal(t.st(key).refMisses, 0);
  release();
  assert.equal(await pending, null);
  assert.ok(logs.some((l) => l.includes('not publishing hard-cap stack recovery: applied stack state changed or matched again during compaction')));
  assert.ok(fs.existsSync(r1._file));
  assert.equal(t.st(key).applied, ruleIdOf(r1));

  // Case B: compactor throws -> ref untouched on disk and in calibration.
  t.compact = async () => { throw new Error('simulated summariser failure'); };
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    t.onRequest(key, b2, false);
    t.observeMatch(key, b2.messages, store.matchAnyDetailed(b2.messages, key), { requestSeq: t.st(key).lastReqSeq });
  }
  await assert.rejects(() => t.ensureUnder(key, b2), /simulated summariser failure/);
  assert.ok(fs.existsSync(r1._file));
  assert.equal(t.st(key).applied, ruleIdOf(r1));
  assert.equal(store.rules(key).length, 1);
});

test('proxy e2e: 1st hard-cap miss stays blocked; 2nd consecutive miss recovers, retires dead rule, and applies new rule immediately', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 200 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer();
  const port = await listen(probe);
  probe.close();
  const storeDir = tmp();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      UPSTREAM: `http://127.0.0.1:${upPort}`,
      STORE_DIR: storeDir,
      COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'),
      COMPACT_TEST_DELAY_MS: '10',
      COMPACT_TRIGGER: '1000000000',
      COMPACT_MIN_SPAN: '0',
      COMPACT_HARD_CAP: '2500',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); upstream.closeAllConnections?.(); });
  await until(() => log.includes('proxy on'));

  const post = (bodyObj) => new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    req.end(JSON.stringify({ ...bodyObj, model: 'm', stream: false }));
  });

  // Request #1: compacts cleanly under hard cap -> R1 applied and recorded in calibration.
  const b1 = claudeConv(25);
  assert.equal((await post(b1)).status, 200);
  await until(() => /#1 \/v1\/messages .* applied=[0-9a-f]{12}/.test(log));
  const h1 = /#1 \/v1\/messages .* applied=([0-9a-f]{12})/.exec(log)[1];

  // Mutate an early user turn so R1 misses while conversation stays over hardCap.
  const bMut = claudeConv(30, { editAt: 4, editText: 'mutated earlier message' });

  // Request #2 (1st miss over hardCap): blocked by stack-drop guard, forwarded uncompacted (applied=null).
  assert.equal((await post(bMut)).status, 200);
  await until(() => /#2 \/v1\/messages .* applied=null/.test(log));
  assert.match(log, /ALARM \[compact\].*not compacting:/);

  // Request #3 (2nd consecutive miss over hardCap): recovers automatically, retires R1, applies R2 on Request #3 itself!
  assert.equal((await post(bMut)).status, 200);
  await until(() => /#3 \/v1\/messages .* applied=[0-9a-f]{12}/.test(log));
  const h2 = /#3 \/v1\/messages .* applied=([0-9a-f]{12})/.exec(log)[1];
  assert.notEqual(h2, h1, 'new recovery rule applied immediately');
  assert.match(log, /hard-cap stack recovery published/);
  assert.match(log, /retired [1-9]\d* rule\(s\)/);

  // Request #4: continues cleanly under R2 with no new ALARM!
  const beforeAlarms = (log.match(/ALARM \[compact\]/g) || []).length;
  const bNext = claudeConv(31, { editAt: 4, editText: 'mutated earlier message' });
  assert.equal((await post(bNext)).status, 200);
  await until(() => new RegExp(`#4 /v1/messages .* applied=${h2}`).test(log));
  assert.equal((log.match(/ALARM \[compact\]/g) || []).length, beforeAlarms, 'zero new ALARMs after recovery');

  // Verify upstream forwarded bodies, calibration.json, and exact active vs superseded files on disk.
  assert.equal(seen.length, 4);
  assert.ok(JSON.stringify(seen[1].messages).includes('mutated earlier message'), 'Req #2 forwarded uncompacted');
  assert.ok(seen[2].messages.length < bMut.messages.length, 'Req #3 forwarded compacted under recovered rule');
  assert.ok(seen[3].messages.length < bNext.messages.length, 'Req #4 forwarded compacted under recovered rule');
  const key = sessionKey(b1);
  const activeJson = fs.readdirSync(path.join(storeDir, key)).filter((f) => f.endsWith('.json'));
  const supJson = fs.readdirSync(path.join(storeDir, key, 'superseded')).filter((f) => f.endsWith('.json'));
  assert.ok(activeJson.length >= 1 && supJson.length >= 1);
  assert.ok(supJson.every((f) => !activeJson.includes(f)), 'superseded rules are no longer active');
  const calib = JSON.parse(fs.readFileSync(path.join(storeDir, CALIBRATION_FILE), 'utf8'));
  const freshE2eStore = new RuleStore(storeDir, () => {});
  const appliedActive = freshE2eStore.rules(key).find((r) => r.prefixHash.startsWith(h2));
  assert.ok(appliedActive, 'active rule matching applied hash h2 exists on disk');
  assert.equal(calib[key]?.applied, ruleIdOf(appliedActive), 'calibration.json names exact active recovered rule ID');
});

test('unrelated fork rules stay untouched, direct ensureUnder enforces miss threshold, and late onUsage cannot reset refMisses', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 9000 });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  const r1Seq = ++t._reqSeq;
  const tBefore = Date.now() - 10_000;
  t.onUsage(key, { input_tokens: 4000 }, b1, 4000, ruleIdOf(r1), { requestAt: tBefore, requestSeq: r1Seq });
  // Advance to a 2-round stack r1 -> r1b so r1b.compactedAt has length 2 while unrelated rule has strictly shorter [t0] (R2-L1 / M6!).
  const b1b = claudeConv(26);
  const r1b = await t.run(key, b1b, 5e5, true);
  const r1bSeq = ++t._reqSeq;
  t.onUsage(key, { input_tokens: 4200 }, b1b, 4200, ruleIdOf(r1b), { requestAt: tBefore + 500, requestSeq: r1bSeq });
  assert.equal(r1b.compactedAt.length, 2);

  // Place an unrelated non-lineage rule whose compactedAt is a STRICT PREFIX of r1b.compactedAt (would fool old timestamp heuristic!).
  const unrelated = {
    keepHead: r1b.keepHead,
    prefixLen: r1.prefixLen - 2,
    prefixCanon: RESUME2_CANON,
    prefixHash: sha('unrelated-branch-prefix'),
    media: [],
    summary: 'unrelated branch summary',
    compactedAt: [r1b.compactedAt[0]],
    made: { at: r1b.compactedAt[0] },
  };
  const unrelatedFile = path.join(dir, 'store', key, `${String(unrelated.prefixLen).padStart(6, '0')}-${sha('unrelated').slice(0, 16)}.json`);
  fs.writeFileSync(unrelatedFile, JSON.stringify(unrelated));
  store.cache.delete(key);
  assert.equal(store.rules(key).length, 3);

  // Direct ensureUnder without calling onRequest/observeMatch: 1st call stays blocked, increments refMisses to 1.
  const b2 = claudeConv(40, { editAt: r1.keepHead + 3, editText: 'direct hard-cap edit' });
  assert.equal(await t.ensureUnder(key, b2), null);
  assert.equal(t.st(key).refMisses, 1);

  // Same-millisecond late onUsage under r1b with an older requestSeq MUST NOT reset refMisses (M1)!
  t.onUsage(key, { input_tokens: 4300 }, b1b, 4300, ruleIdOf(r1b), { requestAt: Date.now(), requestSeq: r1bSeq });
  assert.equal(t.st(key).refMisses, 1, 'older requestSeq response must not clear newer miss even in same ms');

  // Late background compaction under matching b1b MUST NOT clear newer refMisses either (R2-M1)!
  await t.run(key, b1b, 5e5, false);
  assert.equal(t.st(key).refMisses, 1, 'late background compaction must not reset newer miss streak');

  // 2nd direct ensureUnder call hits threshold and recovers, retiring r1 + r1b while leaving the unrelated rule untouched!
  const r2 = await t.ensureUnder(key, b2);
  assert.ok(r2, logs.join('\n'));
  assert.equal(r2.made.recoveredFrom, ruleIdOf(r1b));
  assert.ok(fs.existsSync(unrelatedFile), 'unrelated non-lineage rule (even with strict prefix compactedAt) MUST NOT be superseded');
  assert.ok(fs.existsSync(path.join(dir, 'store', key, 'superseded', path.basename(r1b._file))), 'r1b moved to superseded/');
});

test('H1/H2/H3/H4: real Claude ambiguity blocks recovery; tolerantMatch skipped; digest-free/truncated/grafted refuse; anonymous imports no metadata', async () => {
  // H1: Real Claude media-marker ambiguity (no mocked matcher!) must reset misses and block recovery.
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 500 });
  const imgA = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFB' } };
  const imgB = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QkJC' } };
  const makeMediaConv = (imgBlock) => {
    const b = claudeConv(20);
    b.messages[4] = msg('user', [imgBlock, { type: 'text', text: 'look at image' }]);
    return b;
  };
  const bA = makeMediaConv(imgA);
  const bB = makeMediaConv(imgB);
  const key1 = sessionKey(bA);
  const rA = await h1.t.run(key1, bA, 5e5, true);
  const rB = await h1.t.run(key1, bB, 5e5, true);
  assert.ok(rA && rB && ruleIdOf(rA) !== ruleIdOf(rB));
  h1.t.onUsage(key1, { input_tokens: 4000 }, bA, 4000, ruleIdOf(rA));
  const MARK = '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]';
  const bMarker = makeMediaConv({ type: 'text', text: MARK });
  const ambigMatch = h1.store.matchAnyDetailed(bMarker.messages, key1);
  assert.equal(ambigMatch.ambiguous, true, 'real Claude matcher reports media ambiguity');
  // Even after a prior miss, intervening ambiguity resets the streak (M1) and blocks recovery!
  h1.t.st(key1).refMisses = 1;
  h1.t.observeMatch(key1, bMarker.messages, ambigMatch, { requestSeq: 10 });
  assert.equal(h1.t.st(key1).refMisses, 0, 'intervening ambiguity resets consecutive miss streak');
  assert.equal(await h1.t.ensureUnder(key1, bMarker), null);
  assert.equal(await h1.t.ensureUnder(key1, bMarker), null);
  assert.equal(h1.store.rules(key1).length, 2, 'ambiguous Claude rules never retired');

  // H2: Recovery skips tolerantMatch predecessor R2 and starts from exact made.from ancestor R1.
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 18000 });
  const c1 = claudeConv(15);
  const k2 = sessionKey(c1);
  const anc1 = await h2.t.run(k2, c1, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 2000 }, c1, 2000, ruleIdOf(anc1));
  const c2 = claudeConv(35);
  const anc2 = await h2.t.run(k2, c2, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 3000 }, c2, 3000, ruleIdOf(anc2));
  const c3 = claudeConv(55);
  const anc3 = await h2.t.run(k2, c3, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 4000 }, c3, 4000, ruleIdOf(anc3));
  // Mutate 1 assistant msg between anc1 and anc2 (so anc2 matches ONLY via tolerantMatch!) AND 1 user msg between anc2 and anc3.
  const asstIdx = c3.messages.findIndex((m, i) => i > anc1.prefixLen && i < anc2.prefixLen - 4 && m.role === 'assistant');
  const userIdx = c3.messages.findIndex((m, i) => i > anc2.prefixLen && i < anc3.prefixLen - 4 && m.role === 'user');
  const cMut = claudeConv(70);
  cMut.messages[asstIdx] = msg('assistant', [{ type: 'text', text: `changed assistant content ${'y'.repeat(1200)}` }]);
  cMut.messages[userIdx] = msg('user', [{ type: 'text', text: 'changed user requirement' }]);
  assert.equal(ruleIdOf(h2.store.matchAny(cMut.messages, k2)?.rule), ruleIdOf(anc2), 'normal match picks tolerantMatch anc2');
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    h2.t.onRequest(k2, cMut, false);
    h2.t.observeMatch(k2, cMut.messages, h2.store.matchAnyDetailed(cMut.messages, k2), { requestSeq: h2.t.st(k2).lastReqSeq });
  }
  const rec2 = await h2.t.ensureUnder(k2, cMut);
  assert.ok(rec2, h2.logs.join('\n'));
  assert.equal(rec2.made.from, ruleIdOf(anc1), 'recovery skipped tolerantMatch anc2 and started from exact anc1');
  assert.ok(fs.existsSync(path.join(dir2, 'store', k2, 'superseded', path.basename(anc2._file))), 'tolerant-only anc2 retired');

  // H3: Digest-free rule, truncated history, and grafted stack must all refuse recovery.
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const c3a = claudeConv(25);
  const k3 = sessionKey(c3a);
  const r3 = await h3.t.run(k3, c3a, 5e5, true);
  h3.t.onUsage(k3, { input_tokens: 4000 }, c3a, 4000, ruleIdOf(r3));
  // Case 3a: grafted block in ref -> refused!
  r3.blocks[0].attrs = { ...(r3.blocks[0].attrs || {}), grafted: '1' };
  const c3Mut = claudeConv(38, { editAt: r3.keepHead + 3, editText: 'mutated' });
  assert.equal(await h3.t.ensureUnder(k3, c3Mut), null);
  h3.logs.length = 0;
  assert.equal(await h3.t.ensureUnder(k3, c3Mut), null);
  assert.ok(h3.logs.some((l) => l.includes('would drop grafted history')));
  delete r3.blocks[0].attrs.grafted;
  // Case 3b: truncated history (missing earlier turns, tail shifted) -> refused!
  const c3Trunc = { ...c3Mut, messages: [c3Mut.messages[0], ...c3Mut.messages.slice(5)] };
  h3.logs.length = 0;
  assert.equal(await h3.t.ensureUnder(k3, c3Trunc), null);
  assert.ok(h3.logs.some((l) => l.includes('cannot be positively verified')));
  // Case 3c: digest-free rule -> refused!
  const savedDigests = r3.prefixDigests;
  delete r3.prefixDigests;
  h3.logs.length = 0;
  assert.equal(await h3.t.ensureUnder(k3, c3Mut), null);
  assert.ok(h3.logs.some((l) => l.includes('cannot be positively verified')));
  r3.prefixDigests = savedDigests;

  // H4: Anonymous default-* recovery must NOT import skills/pins/hubName from ref.
  const dir4 = fs.realpathSync.native(tmp());
  const rDir4 = path.join(dir4, 'prompts', 'tracks');
  fs.mkdirSync(rDir4, { recursive: true });
  const rFile4 = path.join(rDir4, 'anon-role.md');
  fs.writeFileSync(rFile4, '# Anon Role\n');
  const h4 = makeHarness(dir4, { hardCap: 9000, pin: /[/\\]prompts[/\\]tracks[/\\][^/\\]+\.md$/, roleDir: rDir4, readRoots: [dir4] });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await h4.t.run(aKey, a1, 5e5, true);
  ra1.skills = [{ name: 'secret-skill', text: 'Base directory for this skill: /nonexistent/secret-skill\n\nPrivate.' }];
  ra1.pinned = [rFile4];
  ra1.hubName = 'other-agent';
  h4.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'anon b' }).messages };
  assert.equal(await h4.t.ensureUnder(aKey, a2), null);
  const ra2 = await h4.t.ensureUnder(aKey, a2);
  assert.ok(ra2);
  assert.equal(ra2.skills, undefined, 'anonymous recovery must not import ref.skills');
  assert.equal(ra2.pinned, undefined, 'anonymous recovery must not import ref.pinned');
  assert.equal(ra2.hubName, undefined, 'anonymous recovery must not import ref.hubName');
  // M4: Recovery metadata has strictly lowest priority (stale ref.pinned never overrides current roleByHubName).
  const dirM4 = fs.realpathSync.native(tmp());
  const rDirM4 = path.join(dirM4, 'prompts', 'tracks');
  fs.mkdirSync(rDirM4, { recursive: true });
  const oldRole = path.join(rDirM4, 'old-role.md');
  const curRole = path.join(rDirM4, 'cur-role.md');
  fs.writeFileSync(oldRole, '# Old Role\n');
  fs.writeFileSync(curRole, '# Cur Role\n');
  const hM4 = makeHarness(dirM4, { hardCap: 9000, pin: /[/\\]prompts[/\\]tracks[/\\][^/\\]+\.md$/, roleDir: rDirM4, readRoots: [dirM4] });
  const m4Body1 = claudeConv(20, { firstText: 'You are the cur-role track' });
  const m4Key = sessionKey(m4Body1);
  const m4r1 = await hM4.t.run(m4Key, m4Body1, 5e5, true);
  m4r1.pinned = [oldRole];
  hM4.t.onUsage(m4Key, { input_tokens: 4000 }, m4Body1, 4000, ruleIdOf(m4r1));
  const m4Body2 = claudeConv(35, { firstText: 'You are the cur-role track', editAt: m4r1.keepHead + 3, editText: 'm4 edit' });
  assert.equal(await hM4.t.ensureUnder(m4Key, m4Body2), null);
  const m4r2 = await hM4.t.ensureUnder(m4Key, m4Body2);
  assert.ok(m4r2);
  assert.deepEqual(m4r2.pinned, [curRole], 'current opener/hub role beats stale ref.pinned');
});

test('H5/H6/H7/M2/M5: queued non-main request cannot double-count; refGen blocks heal+remiss; preflight aborts blocked superseded; in-flight addSig redirects; borrower keeps ref', async () => {
  // H5: Queued main request A + intervening non-main onRequest must NOT count A twice.
  const dir5 = tmp();
  const h5 = makeHarness(dir5, { hardCap: 9000 });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await h5.t.run(key, b1, 5e5, true);
  h5.t.onUsage(key, { input_tokens: 4000 }, b1, 4000, ruleIdOf(r1));
  const bMut = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'single miss' });
  h5.t.onRequest(key, bMut, false);
  const reqSeqA = h5.t.st(key).lastReqSeq;
  h5.t.observeMatch(key, bMut.messages, h5.store.matchAnyDetailed(bMut.messages, key), { requestSeq: reqSeqA });
  assert.equal(h5.t.st(key).refMisses, 1);
  // Intervening non-main request increments lastReqSeq without observeMatch!
  h5.t.onRequest(key, bMut, false);
  assert.equal(h5.t.st(key).lastReqSeq, reqSeqA + 1);
  // Request A runs ensureUnder with its captured immutable reqSeqA + observeGenA -> MUST still see 1 miss and block!
  const observeGenA = h5.t.st(key).refGen;
  assert.equal(await h5.t.ensureUnder(key, bMut, undefined, undefined, { requestSeq: reqSeqA, observeGen: observeGenA, observed: true }), null);
  assert.equal(h5.t.st(key).refMisses, 1, 'immutable requestSeq prevented double-counting');

  // H6: Intervening heal + 2 renewed misses during in-flight compaction aborts publication via refGen!
  h5.t.onRequest(key, bMut, false);
  const reqSeqB = h5.t.st(key).lastReqSeq;
  h5.t.observeMatch(key, bMut.messages, h5.store.matchAnyDetailed(bMut.messages, key), { requestSeq: reqSeqB });
  const observeGenB = h5.t.st(key).refGen;
  assert.equal(h5.t.st(key).refMisses, 2);
  let release;
  const gate = new Promise((r) => { release = r; });
  const origCompact = h5.t.compact;
  h5.t.compact = async (a) => { await gate; return origCompact(a); };
  const inflight = h5.t.ensureUnder(key, bMut, undefined, undefined, { requestSeq: reqSeqB, observeGen: observeGenB, observed: true });
  await sleep(20);
  // Intervening match heals (bumps refGen!), then 2 new misses bring refMisses back to 2!
  h5.t.onRequest(key, b1, false);
  h5.t.observeMatch(key, b1.messages, h5.store.matchAnyDetailed(b1.messages, key), { requestSeq: h5.t.st(key).lastReqSeq });
  for (let i = 0; i < STACK_RECOVERY_MISSES; i++) {
    h5.t.onRequest(key, bMut, false);
    h5.t.observeMatch(key, bMut.messages, h5.store.matchAnyDetailed(bMut.messages, key), { requestSeq: h5.t.st(key).lastReqSeq });
  }
  assert.equal(h5.t.st(key).refMisses, 2);
  release();
  assert.equal(await inflight, null, 'refGen invalidated stale in-flight recovery after intervening heal');
  assert.equal(h5.store.rules(key).length, 1);
  h5.t.compact = origCompact;

  // H7: Non-directory file blocking `<dir>/superseded` triggers preflight abort before writing archive, rule, or calibration!
  const supBlocker = path.join(dir5, 'store', key, 'superseded');
  fs.writeFileSync(supBlocker, 'not a directory');
  const beforeFiles = fs.readdirSync(path.join(dir5, 'store', key)).sort();
  const beforeArchives = fs.readdirSync(path.join(dir5, 'archive', key)).sort();
  const beforeCalib = fs.readFileSync(path.join(dir5, 'store', CALIBRATION_FILE), 'utf8');
  h5.logs.length = 0;
  assert.equal(await h5.t.ensureUnder(key, bMut), null);
  assert.ok(h5.logs.some((l) => l.includes('retirement preflight failed')));
  assert.deepEqual(fs.readdirSync(path.join(dir5, 'store', key)).sort(), beforeFiles, 'store dir untouched on preflight failure');
  assert.deepEqual(fs.readdirSync(path.join(dir5, 'archive', key)).sort(), beforeArchives, 'archive dir untouched on preflight failure');
  assert.equal(fs.readFileSync(path.join(dir5, 'store', CALIBRATION_FILE), 'utf8'), beforeCalib, 'calibration untouched on preflight failure');
  fs.rmSync(supBlocker);

  // M2 + M5 + R2-H2: In-flight addSig on superseded rule writes to superseded/*.sigs AND borrower B keeps guard AND can later recover!
  const bFork = claudeConv(22, { sid: FORK_SID });
  const forkKey = sessionKey(bFork);
  assert.equal(ruleIdOf(h5.store.matchAny(bFork.messages, forkKey)?.rule), ruleIdOf(r1));
  h5.t.onUsage(forkKey, { input_tokens: 4000 }, bFork, 4000, ruleIdOf(r1));
  // Recover parent key (retires r1 into superseded/ while r1 had 0 sigs written yet!).
  const r2 = await h5.t.ensureUnder(key, bMut);
  assert.ok(r2, h5.logs.join('\n'));
  // Late in-flight response for r1 appends a signature AFTER r1 was superseded!
  const lateSig = 'b'.repeat(32);
  assert.equal(h5.store.addSig(r1, `${lateSig}:${'2'.repeat(16)}`), true);
  assert.equal(fs.readdirSync(path.join(dir5, 'store', key)).filter((f) => f.endsWith('.sigs')).length, 0, 'no orphan .sigs in active dir');
  const freshStore = new RuleStore(path.join(dir5, 'store'), () => {});
  assert.ok(freshStore.summaryThinkingKeys(key).has(lateSig), 'late in-flight signature landed in superseded/ and is discovered');
  // Borrower B still resolves r1 via includeSuperseded so its background/idle-wake stack guard stays active...
  const bForkMut = claudeConv(35, { sid: FORK_SID, editAt: r1.keepHead + 3, editText: 'fork mut' });
  h5.logs.length = 0;
  assert.equal(await h5.t.run(forkKey, bForkMut, 5e5, false), null, 'borrower still protected by stack-drop guard after parent retired r1');
  assert.ok(h5.logs.some((l) => l.startsWith('ALARM [compact]') && l.includes('not compacting:')));
  // ...AND borrower B can successfully complete hard-cap recovery after 2 misses (R2-H2) and survive restart!
  assert.equal(await h5.t.ensureUnder(forkKey, bForkMut), null);
  const rForkRec = await h5.t.ensureUnder(forkKey, bForkMut);
  assert.ok(rForkRec, h5.logs.join('\n'));
  assert.equal(rForkRec.made.recoveredFrom, ruleIdOf(r1));
  assert.equal(h5.t.st(forkKey).applied, ruleIdOf(rForkRec));
  const h5Reload = makeHarness(dir5, { hardCap: 9000 });
  assert.equal(h5Reload.t.st(forkKey).applied, ruleIdOf(rForkRec));
  assert.equal(ruleIdOf(h5Reload.store.matchAny(bForkMut.messages, forkKey)?.rule), ruleIdOf(rForkRec));
});

test('R2-H1/H3/H4/H5/H6 & R2-M2/M5/M6: failed activation restores A; queued miss->heal->miss rejected; Gemini tail eviction heals; merged graft refused; unrelated publish rejected; aligned Claude & direct Gemini ancestor & crash reconciliation work', async () => {
  // R2-H1: Post-publish ambiguity against an unrelated unbackfilled Gemini fork restores prior active rule A cleanly!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 25000 });
  const rawA = geminiRaw(34);
  const gA = geminiBody(rawA);
  const rA = await h1.t.run(gA.key, gA.body, 5e5, true);
  h1.t.onUsage(gA.key, { input_tokens: 5000 }, gA.body, 5000, ruleIdOf(rA));
  // Strip mediaOmit from rA (pre-fix) and plant an unrelated unbackfilled media-bearing superset fork B in the same dir.
  const rADisk = JSON.parse(fs.readFileSync(rA._file, 'utf8'));
  delete rADisk.mediaOmit;
  fs.writeFileSync(rA._file, JSON.stringify(rADisk));
  const forkB = {
    ...rADisk,
    prefixHash: sha('unrelated-unbackfilled-gemini-fork'),
    compactedAt: ['2026-09-01T00:00:00.000Z'],
    made: { at: '2026-09-01T00:00:00.000Z' },
  };
  const forkBFile = path.join(dir1, 'store', gA.key, `${String(forkB.prefixLen).padStart(6, '0')}-${sha('forkB').slice(0, 16)}.json`);
  fs.writeFileSync(forkBFile, JSON.stringify(forkB));
  h1.store.cache.delete(gA.key);
  const gEv = geminiBody(geminiRaw(45, { evicted: new Set([0, 1, 2, 3]) }));
  assert.equal(await h1.t.ensureUnder(gA.key, gEv.body), null);
  h1.logs.length = 0;
  assert.equal(await h1.t.ensureUnder(gA.key, gEv.body), null, 'post-publish ambiguity against unrelated fork B aborts activation');
  assert.ok(h1.logs.some((l) => l.includes('restoring prior active stack')));
  assert.ok(fs.existsSync(rA._file), 'prior applied rule A restored active on disk');
  assert.ok(fs.existsSync(forkBFile), 'unrelated fork B untouched');
  assert.equal(h1.t.st(gA.key).applied, ruleIdOf(rA), 'applied state stays on A');
  assert.ok(h1.store.rules(gA.key).some((r) => ruleIdOf(r) === ruleIdOf(rA)), 'A restored in active cache');
  assert.ok(!fs.existsSync(path.join(dir1, 'store', gA.key, 'PENDING_RECOVERY')), 'PENDING_RECOVERY cleared after clean rollback');
  const calib1 = JSON.parse(fs.readFileSync(path.join(dir1, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(calib1[gA.key]?.applied, ruleIdOf(rA), 'persisted calibration.json still names A');
  const h1Reload = makeHarness(dir1, { hardCap: 25000 });
  assert.equal(h1Reload.t.st(gA.key).applied, ruleIdOf(rA), 'fresh reload keeps applied=A');
  assert.ok(h1Reload.store.rules(gA.key).some((r) => ruleIdOf(r) === ruleIdOf(rA)), 'fresh reload keeps A active');

  // R2-H3: Queued miss A -> intervening heal B -> single renewed miss C -> stale queued A rejected by observeGen!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const c1 = claudeConv(20);
  const k3 = sessionKey(c1);
  const r3 = await h3.t.run(k3, c1, 5e5, true);
  h3.t.onUsage(k3, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r3));
  const cMut = claudeConv(35, { editAt: r3.keepHead + 3, editText: 'queued miss' });
  // Hold lock to simulate request A queued behind an active operation.
  let unlock;
  const blocker = new Promise((r) => { unlock = r; });
  h3.t.locked(k3, () => blocker);
  h3.t.onRequest(k3, cMut, false);
  const seqA = h3.t.st(k3).lastReqSeq;
  h3.t.observeMatch(k3, cMut.messages, h3.store.matchAnyDetailed(cMut.messages, k3), { requestSeq: seqA });
  const genA = h3.t.st(k3).refGen;
  assert.equal(h3.t.st(k3).refMisses, 1);
  const queuedA = h3.t.ensureUnder(k3, cMut, undefined, undefined, { requestSeq: seqA, observeGen: genA, observed: true });
  // Intervening request B heals (resets misses -> 0, bumps refGen!), then request C misses once (misses -> 1).
  h3.t.onRequest(k3, c1, false);
  h3.t.observeMatch(k3, c1.messages, h3.store.matchAnyDetailed(c1.messages, k3), { requestSeq: h3.t.st(k3).lastReqSeq });
  assert.equal(h3.t.st(k3).refMisses, 0);
  h3.t.onRequest(k3, cMut, false);
  h3.t.observeMatch(k3, cMut.messages, h3.store.matchAnyDetailed(cMut.messages, k3), { requestSeq: h3.t.st(k3).lastReqSeq });
  assert.equal(h3.t.st(k3).refMisses, 1);
  unlock();
  assert.equal(await queuedA, null, 'stale queued A rejected after intervening heal + single renewed miss');
  assert.equal(h3.t.st(k3).refMisses, 1, 'queued A did not recount and authorize recovery');
  assert.equal(h3.store.rules(k3).length, 1);

  // R2-H4: Pre-fix Gemini rule with image evicted inside the LAST 3 prefix messages is NOT misclassified as a rewind and heals cleanly!
  const dir4 = tmp();
  const h4 = makeHarness(dir4, { hardCap: 25000 });
  // Put an image on turn 15 (which lands right near r4.prefixLen!) by building a custom raw with image at turn 14.
  const rawTail = geminiRaw(34);
  const targetTurn = 14;
  const targetContentIdx = 3 + targetTurn * 2 + 1;
  rawTail.request.contents[targetContentIdx].parts[0].functionResponse.parts = [
    { inlineData: { mimeType: 'image/png', data: Buffer.from(`tail-img-${'T'.repeat(200)}`).toString('base64') } },
  ];
  const gTail1 = geminiBody(rawTail);
  const rTail1 = await h4.t.run(gTail1.key, gTail1.body, 5e5, true);
  h4.t.onUsage(gTail1.key, { input_tokens: 5000 }, gTail1.body, 5000, ruleIdOf(rTail1));
  // Strip mediaOmit from rTail1 to simulate pre-fix rule.
  const rtDisk = JSON.parse(fs.readFileSync(rTail1._file, 'utf8'));
  delete rtDisk.mediaOmit;
  fs.writeFileSync(rTail1._file, JSON.stringify(rtDisk));
  h4.store.cache.delete(gTail1.key);
  // Evict the image sitting right inside the last 3 messages of rTail1's prefix (find which turn is at prefixLen - 1).
  const tailMsgIdx = rTail1.prefixLen - 1;
  const rawTailEv = geminiRaw(45);
  // Put the exact same image in rawTail1 at tailMsgIdx and evict it in rawTailEv!
  const dir4b = tmp();
  const h4b = makeHarness(dir4b, { hardCap: 25000 });
  const rawT1 = geminiRaw(34, { evicted: new Set([0, 1, 2, 3, 4, 5]) });
  const rProbe = await h4b.t.run(geminiBody(rawT1).key, geminiBody(rawT1).body, 5e5, true);
  const pLen = rProbe.prefixLen;
  // Clean dir4b and place an image at the exact user message right at pLen - 1 (inside last 3 prefix messages!).
  const dir4c = tmp();
  const h4c = makeHarness(dir4c, { hardCap: 25000 });
  const rawPre = geminiRaw(34, { evicted: new Set([0, 1, 2, 3, 4, 5]) });
  const imgUserPos = pLen - 1;
  assert.equal(rawPre.request.contents[imgUserPos].role, 'user');
  rawPre.request.contents[imgUserPos].parts[0].functionResponse.parts = [
    { inlineData: { mimeType: 'image/png', data: Buffer.from(`tail-evict-${'Z'.repeat(200)}`).toString('base64') } },
  ];
  const gPre = geminiBody(rawPre);
  const rPre = await h4c.t.run(gPre.key, gPre.body, 5e5, true);
  assert.ok(rPre.prefixLen >= imgUserPos + 1 && rPre.prefixLen <= imgUserPos + 3, `image at ${imgUserPos} is inside last 3 messages of prefixLen=${rPre.prefixLen}`);
  h4c.t.onUsage(gPre.key, { input_tokens: 5000 }, gPre.body, 5000, ruleIdOf(rPre));
  const preDisk = JSON.parse(fs.readFileSync(rPre._file, 'utf8'));
  delete preDisk.mediaOmit;
  fs.writeFileSync(rPre._file, JSON.stringify(preDisk));
  h4c.store.cache.delete(gPre.key);
  // Evict that tail image and grow past hardCap:
  const gAfterEv = geminiBody(geminiRaw(45, { evicted: new Set([0, 1, 2, 3, 4, 5]) }));
  // Background compaction MUST refuse (NOT misclassify as rewind!).
  assert.equal(await h4c.t.run(gPre.key, gAfterEv.body, 5e5, false), null, 'tail eviction is NOT misclassified as rewind');
  // 1st hard-cap miss blocked, 2nd recovers cleanly and retires rPre!
  assert.equal(await h4c.t.ensureUnder(gPre.key, gAfterEv.body), null);
  const rTailRec = await h4c.t.ensureUnder(gPre.key, gAfterEv.body);
  assert.ok(rTailRec && rTailRec.made.recoveredFrom === ruleIdOf(rPre), h4c.logs.join('\n'));
  const mAfter = h4c.store.matchAnyDetailed(gAfterEv.body.messages, gPre.key);
  assert.equal(mAfter.ambiguous, false);
  assert.equal(ruleIdOf(mAfter.hit?.rule), ruleIdOf(rTailRec));

  // R2-H5: Merged grafted history (`hasGraftedHistory: true` persisted on disk & reloaded with NO `grafted="1"` block attrs) refuses recovery!
  const dir5 = tmp();
  const h5 = makeHarness(dir5, { hardCap: 9000 });
  const c5 = claudeConv(20);
  const k5 = sessionKey(c5);
  const r5 = await h5.t.run(k5, c5, 5e5, true);
  h5.t.onUsage(k5, { input_tokens: 4000 }, c5, 4000, ruleIdOf(r5));
  const r5Disk = JSON.parse(fs.readFileSync(r5._file, 'utf8'));
  r5Disk.hasGraftedHistory = true;
  if (Array.isArray(r5Disk.blocks)) for (const b of r5Disk.blocks) if (b?.attrs) delete b.attrs.grafted;
  fs.writeFileSync(r5._file, JSON.stringify(r5Disk));
  const h5Reload = makeHarness(dir5, { hardCap: 9000 });
  const r5Loaded = h5Reload.store.rules(k5)[0];
  assert.equal(r5Loaded.hasGraftedHistory, true);
  assert.equal(h5Reload.t.st(k5).applied, ruleIdOf(r5Loaded));
  const c5Mut = claudeConv(35, { editAt: r5Loaded.keepHead + 3, editText: 'merged graft edit' });
  assert.equal(await h5Reload.t.ensureUnder(k5, c5Mut), null);
  h5Reload.logs.length = 0;
  assert.equal(await h5Reload.t.ensureUnder(k5, c5Mut), null);
  assert.ok(h5Reload.logs.some((l) => l.includes('would drop grafted history')), 'persisted & reloaded merged grafted stack without grafted="1" attr still refused');

  // R2-H6: Existing unrelated rule at same prefix identity returned by publish (`published !== rule`) does NOT retire ref!
  const dir6 = tmp();
  const h6 = makeHarness(dir6, { hardCap: 9000 });
  const c6 = claudeConv(20);
  const k6 = sessionKey(c6);
  const r6 = await h6.t.run(k6, c6, 5e5, true);
  h6.t.onUsage(k6, { input_tokens: 4000 }, c6, 4000, ruleIdOf(r6));
  const c6Mut = claudeConv(35, { editAt: r6.keepHead + 3, editText: 'collision edit' });
  const origPub = h6.store.publish.bind(h6.store);
  h6.store.publish = (sess, rule) => {
    // Simulate an unrelated pre-existing rule returned by publish (no recoveredFrom === ruleId(r6)).
    const existing = { ...rule, summary: 'pre-existing unrelated summary', made: { at: '2026-10-01T00:00:00Z' } };
    return existing;
  };
  assert.equal(await h6.t.ensureUnder(k6, c6Mut), null);
  h6.logs.length = 0;
  assert.equal(await h6.t.ensureUnder(k6, c6Mut), null);
  h6.store.publish = origPub;
  assert.ok(h6.logs.some((l) => l.includes('unrelated rule already exists')));
  assert.ok(fs.existsSync(r6._file), 'ref not retired when publish returned unrelated existing rule');
  assert.equal(h6.t.st(k6).applied, ruleIdOf(r6));

  // R2-M2: Shifted Claude effort-control fallback + early user edit passes canRebuildHistoryOf and recovers!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const effortMsg = { role: 'system', content: [], output_config: { effort: 'medium' } };
  const baseWithEffort = claudeConv(22);
  baseWithEffort.messages.splice(1, 0, effortMsg);
  const kM2 = sessionKey(baseWithEffort);
  const rM2 = await hM2.t.run(kM2, baseWithEffort, 5e5, true);
  assert.equal(rM2.keepHead, 2);
  hM2.t.onUsage(kM2, { input_tokens: 4000 }, baseWithEffort, 4000, ruleIdOf(rM2));
  // Drop effort message (shift by -1) AND edit an early user turn inside rM2's prefix!
  const shiftedEdit = claudeConv(35, { editAt: 4, editText: 'edited after effort drop' });
  assert.equal(await hM2.t.ensureUnder(kM2, shiftedEdit), null);
  const rM2Rec = await hM2.t.ensureUnder(kM2, shiftedEdit);
  assert.ok(rM2Rec && rM2Rec.made.recoveredFrom === ruleIdOf(rM2), hM2.logs.join('\n'));

  // R2-M6 -> R3-H1 & R3-H2 (v2 manifest WAL): committed finish vs uncommitted rollback vs regenerated A!
  const dirM6 = tmp();
  const hM6 = makeHarness(dirM6, { hardCap: 25000 });
  const gM6a = geminiBody(geminiRaw(34));
  const rM6a = await hM6.t.run(gM6a.key, gM6a.body, 5e5, true);
  hM6.t.onUsage(gM6a.key, { input_tokens: 5000 }, gM6a.body, 5000, ruleIdOf(rM6a));
  const m6Disk = JSON.parse(fs.readFileSync(rM6a._file, 'utf8'));
  delete m6Disk.mediaOmit;
  fs.writeFileSync(rM6a._file, JSON.stringify(m6Disk));
  hM6.store.cache.delete(gM6a.key);
  const gM6b = geminiBody(geminiRaw(45, { evicted: new Set([0, 1, 2, 3]) }));
  assert.equal(await hM6.t.ensureUnder(gM6a.key, gM6b.body), null);
  const rM6b = await hM6.t.ensureUnder(gM6a.key, gM6b.body);
  assert.ok(rM6b);
  assert.ok(!fs.existsSync(path.join(dirM6, 'store', gM6a.key, 'PENDING_RECOVERY')), 'PENDING_RECOVERY cleared after commit');
  // R3-H1: Rewind and regenerate A after completed recovery -> restart MUST NOT retire regenerated A!
  const supDirM6 = path.join(dirM6, 'store', gM6a.key, 'superseded');
  const supM6a = path.join(supDirM6, path.basename(rM6a._file));
  fs.copyFileSync(supM6a, rM6a._file);
  const reloadRegen = new RuleStore(path.join(dirM6, 'store'), () => {});
  assert.ok(fs.existsSync(rM6a._file), 'R3-H1: regenerated A stays active when no PENDING_RECOVERY exists');
  assert.equal(reloadRegen.rules(gM6a.key).length, 2);
  // R3-H2 (Case A — committed crash): v2 PENDING_RECOVERY present AND calibration already names rM6b -> reload finishes retirement!
  const shaFile = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const aBase = path.basename(rM6a._file);
  const bBase = path.basename(rM6b._file);
  const aSha = shaFile(rM6a._file);
  const bSha = shaFile(rM6b._file);
  const committedDst = `${aBase.slice(0, -5)}.tx1.json`;
  hM6.store.writePendingRecovery(gM6a.key, {
    v: 2, txId: 'tx1', session: gM6a.key, allowedKeys: [gM6a.key],
    refId: ruleIdOf(rM6a), candidateId: ruleIdOf(rM6b), candidateSha256: bSha, candidateFile: bBase, candidateExisted: false,
    candidateSupFile: bBase,
    moves: [{ key: gM6a.key, kind: 'json', srcName: aBase, dstName: committedDst, sha256: aSha }],
  });
  const committedLogs = [];
  const reloadCommitted = new RuleStore(path.join(dirM6, 'store'), (m) => committedLogs.push(m));
  const postCommitted = reloadCommitted.matchAnyDetailed(gM6b.body.messages, gM6a.key);
  assert.equal(postCommitted.ambiguous, false);
  assert.equal(ruleIdOf(postCommitted.hit?.rule), ruleIdOf(rM6b));
  assert.ok(committedLogs.some((l) => l.includes('completed committed PENDING_RECOVERY')));
  assert.ok(!fs.existsSync(rM6a._file) && !fs.existsSync(path.join(dirM6, 'store', gM6a.key, 'PENDING_RECOVERY')));
  // R3-H2 (Case B — uncommitted crash with pre-recovery calibration naming rM6a AND collision-renamed victim in superseded/): reload rolls back C and restores A to exact original filename!
  const calibM6Path = path.join(dirM6, 'store', CALIBRATION_FILE);
  const calibM6 = JSON.parse(fs.readFileSync(calibM6Path, 'utf8'));
  calibM6[gM6a.key].applied = ruleIdOf(rM6a);
  fs.writeFileSync(calibM6Path, JSON.stringify(calibM6));
  reloadCommitted.writePendingRecovery(gM6a.key, {
    v: 2, txId: 'tx2', session: gM6a.key, allowedKeys: [gM6a.key],
    refId: ruleIdOf(rM6a), candidateId: ruleIdOf(rM6b), candidateSha256: bSha, candidateFile: bBase, candidateExisted: false,
    candidateSupFile: `${bBase.slice(0, -5)}.tx2.json`,
    moves: [{ key: gM6a.key, kind: 'json', srcName: aBase, dstName: committedDst, sha256: aSha }],
  });
  const rbLogs = [];
  const reloadRb = new RuleStore(path.join(dirM6, 'store'), (m) => rbLogs.push(m));
  const rbRules = reloadRb.rules(gM6a.key);
  assert.ok(rbLogs.some((l) => l.includes('rolled back uncommitted PENDING_RECOVERY')));
  assert.ok(fs.existsSync(rM6a._file), 'uncommitted crash restores collision-renamed A to exact original active filename');
  assert.ok(!fs.existsSync(rM6b._file), 'uncommitted candidate C moved to superseded/');
  assert.equal(rbRules.length, 1);
  assert.equal(ruleIdOf(rbRules[0]), ruleIdOf(rM6a));
  assert.ok(!fs.existsSync(path.join(dirM6, 'store', gM6a.key, 'PENDING_RECOVERY')));
  // R3-H2 (Case C — uncommitted crash while A is STILL active and an older copy already sits in superseded/): never duplicates A!
  reloadRb.writePendingRecovery(gM6a.key, {
    v: 2, txId: 'tx3', session: gM6a.key, allowedKeys: [gM6a.key],
    refId: ruleIdOf(rM6a), candidateId: ruleIdOf(rM6b), candidateSha256: bSha, candidateFile: bBase, candidateExisted: false,
    candidateSupFile: `${bBase.slice(0, -5)}.tx3.json`,
    moves: [{ key: gM6a.key, kind: 'json', srcName: aBase, dstName: `${aBase.slice(0, -5)}.tx3.json`, sha256: aSha }],
  });
  const reloadNoDup = new RuleStore(path.join(dirM6, 'store'), () => {});
  assert.equal(reloadNoDup.rules(gM6a.key).length, 1, 'uncommitted crash does not duplicate still-active A from superseded/');
});

test('R3-H3/H4 & R3-M1/M2/M3/M4 & R2-M5: tail edit recovers; thrown matchAnyDetailed restores; legacy .resume2 borrower recovers; same-ms diff-rule late seq ignored; subagent not blocked by main graft; failed-activation cooldown; direct Gemini legacy ancestor', async () => {
  // R3-H3: Claude final-prefix user edit (prefixLen - 1) stays protected below hardCap and recovers cleanly at hardCap!
  const dirH3 = tmp();
  const hH3 = makeHarness(dirH3, { hardCap: 9000 });
  const cH3 = claudeConv(25);
  const kH3 = sessionKey(cH3);
  const rH3 = await hH3.t.run(kH3, cH3, 5e5, true);
  hH3.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3));
  const lastIdx = rH3.prefixLen - 1;
  const cTailEdit = claudeConv(38, { editAt: lastIdx, editText: 'edited final prefix turn' });
  assert.equal(await hH3.t.run(kH3, cTailEdit, 5e5, false), null, 'final-prefix edit protected below hardCap');
  assert.equal(await hH3.t.ensureUnder(kH3, cTailEdit), null);
  const rH3Rec = await hH3.t.ensureUnder(kH3, cTailEdit);
  assert.ok(rH3Rec && rH3Rec.made.recoveredFrom === ruleIdOf(rH3), hH3.logs.join('\n'));
  // Negative control (R3-M5): wholesale replacement of last 12 prefix messages does NOT match continuity!
  const cWholesale = claudeConv(38);
  for (let i = Math.max(rH3.keepHead, rH3.prefixLen - 12); i < rH3.prefixLen; i++) {
    cWholesale.messages[i] = msg(cWholesale.messages[i].role, [{ type: 'text', text: `replaced wholesale ${i}` }]);
  }
  const hH3b = makeHarness(tmp(), { hardCap: 9000 });
  const rH3b = await hH3b.t.run(kH3, cH3, 5e5, true);
  hH3b.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3b));
  // Wholesale suffix replacement is treated as a rewind (not protected-and-wedged), so ordinary compaction proceeds without recoveredFrom.
  const rWhole = await hH3b.t.run(kH3, cWholesale, 5e5, false);
  assert.ok(rWhole && !rWhole.made.recoveredFrom, 'wholesale tail replacement not falsely treated as in-place continuity');

  // R3-H4: Thrown matchAnyDetailed after retirement still restores all retired rules cleanly!
  const dirH4 = tmp();
  const hH4 = makeHarness(dirH4, { hardCap: 9000 });
  const cH4 = claudeConv(20);
  const kH4 = sessionKey(cH4);
  const rH4 = await hH4.t.run(kH4, cH4, 5e5, true);
  hH4.t.onUsage(kH4, { input_tokens: 4000 }, cH4, 4000, ruleIdOf(rH4));
  const cH4Mut = claudeConv(35, { editAt: rH4.keepHead + 3, editText: 'throw test edit' });
  assert.equal(await hH4.t.ensureUnder(kH4, cH4Mut), null);
  const origDetailed = hH4.store.matchAnyDetailed.bind(hH4.store);
  const origSupersede = hH4.store.supersedeRules.bind(hH4.store);
  let supersededOnce = false;
  hH4.store.supersedeRules = (...args) => {
    const out = origSupersede(...args);
    supersededOnce = true;
    return out;
  };
  hH4.store.matchAnyDetailed = (msgs, sess) => {
    if (supersededOnce) {
      supersededOnce = false;
      throw new Error('simulated postMatch failure');
    }
    return origDetailed(msgs, sess);
  };
  hH4.logs.length = 0;
  assert.equal(await hH4.t.ensureUnder(kH4, cH4Mut), null);
  hH4.store.matchAnyDetailed = origDetailed;
  hH4.store.supersedeRules = origSupersede;
  assert.ok(hH4.logs.some((l) => l.includes('simulated postMatch failure') && l.includes('restoring prior active stack')));
  assert.ok(fs.existsSync(rH4._file), 'R3-H4: retired rule restored after postMatch threw');
  assert.equal(hH4.t.st(kH4).applied, ruleIdOf(rH4));
  assert.ok(!fs.existsSync(path.join(dirH4, 'store', kH4, 'PENDING_RECOVERY')));

  // R3-M4: Failed-activation cooldown skips repeating expensive summariser while active rule set is unchanged!
  let compactCalls = 0;
  const origComp = hH4.t.compact;
  hH4.t.compact = async (a) => { compactCalls++; return origComp(a); };
  hH4.t.retryMs = 60_000;
  hH4.logs.length = 0;
  assert.equal(await hH4.t.ensureUnder(kH4, cH4Mut), null);
  assert.equal(compactCalls, 0, 'R3-M4: cooldown skipped redundant summariser work for unchanged active rule set');
  assert.ok(hH4.logs.some((l) => l.includes('skipping repeated hard-cap stack recovery')));
  hH4.t.compact = origComp;

  // R3-M1: Legacy .resume2 sidecar rule retired by parent -> borrower resolves resume2.digests from superseded/ and recovers!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20, { sid: SID });
  const kM1 = sessionKey(cM1);
  const rM1 = await hM1.t.run(kM1, cM1, 5e5, true);
  // Convert rM1 on disk to legacy pre-resume2 shape with digests ONLY in `.resume2` sidecar!
  const legacyDisk = JSON.parse(fs.readFileSync(rM1._file, 'utf8'));
  const r2Digests = legacyDisk.prefixDigests;
  const r2Hash = legacyDisk.prefixHash;
  const r2Media = legacyDisk.media;
  delete legacyDisk.prefixCanon;
  delete legacyDisk.media;
  delete legacyDisk.prefixDigests;
  fs.writeFileSync(rM1._file, JSON.stringify(legacyDisk));
  fs.writeFileSync(`${rM1._file}.resume2`, JSON.stringify({ v: 2, hash: r2Hash, media: r2Media, digests: r2Digests }));
  hM1.store.cache.delete(kM1);
  const rM1Loaded = hM1.store.rules(kM1)[0];
  assert.ok(!rM1Loaded.prefixDigests && rM1Loaded.resume2?.digests === r2Digests);
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1Loaded));
  // Borrower borrows legacy rule rM1Loaded.
  const bM1Fork = claudeConv(22, { sid: FORK_SID });
  const fkM1 = sessionKey(bM1Fork);
  hM1.t.onUsage(fkM1, { input_tokens: 4000 }, bM1Fork, 4000, ruleIdOf(rM1Loaded));
  // Parent retires rM1Loaded (moving .json AND .resume2 into superseded/).
  const cM1Mut = claudeConv(35, { sid: SID, editAt: rM1Loaded.keepHead + 3, editText: 'parent mut' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  assert.ok(await hM1.t.ensureUnder(kM1, cM1Mut));
  // Borrower now diverges and recovers using moved `.resume2` digests from parent's `superseded/`!
  const bM1ForkMut = claudeConv(35, { sid: FORK_SID, editAt: rM1Loaded.keepHead + 3, editText: 'borrower legacy mut' });
  assert.equal(await hM1.t.ensureUnder(fkM1, bM1ForkMut), null);
  const rForkLegacyRec = await hM1.t.ensureUnder(fkM1, bM1ForkMut);
  assert.ok(rForkLegacyRec && rForkLegacyRec.made.recoveredFrom === ruleIdOf(rM1Loaded), hM1.logs.join('\n'));

  // R3-M2: Same-millisecond late different-rule rewind answer with older requestSeq does NOT overwrite newer applied!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2a = claudeConv(15);
  const kM2 = sessionKey(cM2a);
  const rM2a = await hM2.t.run(kM2, cM2a, 5e5, true);
  const sameTs = Date.now();
  hM2.t.onUsage(kM2, { input_tokens: 2000 }, cM2a, 2000, ruleIdOf(rM2a), { requestAt: sameTs, requestSeq: 1 });
  const cM2b = claudeConv(30);
  const rM2b = await hM2.t.run(kM2, cM2b, 5e5, true);
  hM2.t.onUsage(kM2, { input_tokens: 3000 }, cM2b, 3000, ruleIdOf(rM2b), { requestAt: sameTs, requestSeq: 5 });
  // Late shorter rewind request sent at seq=2 (SAME ms timestamp!) answers after seq=5 -> MUST NOT roll applied back to rM2a!
  hM2.t.onUsage(kM2, { input_tokens: 1500 }, cM2a, 1500, ruleIdOf(rM2a), { requestAt: sameTs, requestSeq: 2 });
  assert.equal(hM2.t.st(kM2).applied, ruleIdOf(rM2b), 'R3-M2: older requestSeq different-rule answer in same ms rejected');

  // R3-M3: Unrelated subagent sharing a Claude session ID with a grafted main conversation is NOT blocked by graft-done.json!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const subBody = claudeConv(20, { sid: SID, firstText: 'subagent distinct task prompt' });
  const subKey = sessionKey(subBody);
  const mainKey = `${SID}-aaaaaaaaaa`;
  assert.notEqual(subKey, mainKey);
  fs.mkdirSync(path.join(dirM3, 'store'), { recursive: true });
  fs.writeFileSync(path.join(dirM3, 'store', 'graft-done.json'), JSON.stringify({
    [SID]: { status: 'grafted', at: '2026-12-07T00:00:00Z', from: `/tmp/${mainKey}/old.json`, into: path.join(dirM3, 'store', mainKey, '000020-main.json') },
  }));
  const rSub = await hM3.t.run(subKey, subBody, 5e5, true);
  hM3.t.onUsage(subKey, { input_tokens: 4000 }, subBody, 4000, ruleIdOf(rSub));
  const subMut = claudeConv(35, { sid: SID, firstText: 'subagent distinct task prompt', editAt: rSub.keepHead + 3, editText: 'sub mut' });
  assert.equal(await hM3.t.ensureUnder(subKey, subMut), null);
  const rSubRec = await hM3.t.ensureUnder(subKey, subMut);
  assert.ok(rSubRec && rSubRec.made.recoveredFrom === ruleIdOf(rSub), 'R3-M3: unrelated subagent not blocked by main conversation graft-done.json');

  // R2-M5 / R3-L1: Direct Gemini (non-CCPA, no legacyGeminiMessages) legacy ancestor without geminiCanon selected as recovery predecessor!
  const dirDirG = tmp();
  const hDirG = makeHarness(dirDirG, { hardCap: 15000 });
  const directRaw = (turns, editTurn = null) => {
    const contents = [
      { role: 'user', parts: [{ text: 'direct gemini synthetic opener' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
    ];
    for (let i = 0; i < turns; i++) {
      contents.push(
        { role: 'user', parts: [{ text: editTurn === i ? 'edited direct gemini turn' : `direct user ${i}` }] },
        { role: 'model', parts: [{ text: `direct answer ${i} ${'d'.repeat(1800)}` }] },
      );
    }
    return {
      contents,
      systemInstruction: { parts: [{ text: 'Direct system prompt.' }] },
      tools: [{ functionDeclarations: [{ name: 'read_file', description: 'r' }] }],
      sessionId: 'direct-sess-1234',
    };
  };
  const dg1Raw = directRaw(16);
  const dg1 = geminiToCanonical(dg1Raw);
  const dgKey = geminiSessionKey(dg1Raw, dg1, 'direct-cred');
  const dr1 = await hDirG.t.run(dgKey, dg1, 5e5, true);
  // Strip geminiCanon from dr1 on disk so dr1 is a pre-v2 direct Gemini legacy rule!
  const dr1Disk = JSON.parse(fs.readFileSync(dr1._file, 'utf8'));
  delete dr1Disk.geminiCanon;
  delete dr1Disk.mediaOmit;
  fs.writeFileSync(dr1._file, JSON.stringify(dr1Disk));
  hDirG.store.cache.delete(dgKey);
  const dr1Loaded = hDirG.store.rules(dgKey)[0];
  assert.equal(dr1Loaded.geminiCanon, undefined);
  hDirG.t.onUsage(dgKey, { input_tokens: 3000 }, dg1, 3000, ruleIdOf(dr1Loaded));
  // Build dr2 on top of dr1Loaded, then mutate a user turn AFTER dr1Loaded.prefixLen!
  const dg2 = geminiToCanonical(directRaw(32));
  const dr2 = await hDirG.t.run(dgKey, dg2, 5e5, true);
  assert.equal(dr2.made.from, ruleIdOf(dr1Loaded));
  hDirG.t.onUsage(dgKey, { input_tokens: 5000 }, dg2, 5000, ruleIdOf(dr2));
  const editDirectTurn = Math.floor((dr1Loaded.prefixLen + 2) / 2);
  const dgMut = geminiToCanonical(directRaw(48, editDirectTurn));
  assert.equal(await hDirG.t.ensureUnder(dgKey, dgMut), null);
  const drRec = await hDirG.t.ensureUnder(dgKey, dgMut);
  assert.ok(drRec, hDirG.logs.join('\n'));
  assert.equal(drRec.made.from, ruleIdOf(dr1Loaded), 'R2-M5: direct Gemini legacy ancestor selected as recovery predecessor');
  assert.equal(drRec.made.recoveredFrom, ruleIdOf(dr2));
});

test('R4-H1/H2/H3/H4/H5 & R4-M1/M2/M3/M4: distinct-generation WAL restore; partial sig/sidecar crash + re-crash; fail-closed corrupt calib/journal/foreign key; calib-failure rollback prevents successor; dense Gemini eviction recovers; unrelated publish cooldown; symmetric legacy graft predecessor; same-ms scale seq', async () => {
  const shaBytes = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

  // R4-H1 + R4-H2 + R4-H3 + R4-M1: Generation-specific WAL, partial sig/sidecar crashes, corrupt calibration & foreign-key fail-closed!
  const dirW = tmp();
  const hW = makeHarness(dirW, { hardCap: 9000 });
  const cW = claudeConv(20);
  const kW = sessionKey(cW);
  const rW = await hW.t.run(kW, cW, 5e5, true);
  hW.t.onUsage(kW, { input_tokens: 4000 }, cW, 4000, ruleIdOf(rW));
  const wDir = path.join(dirW, 'store', kW);
  const wSup = path.join(wDir, 'superseded');
  fs.mkdirSync(wSup, { recursive: true });
  const wBase = path.basename(rW._file);
  // Plant OLDER generation GEN-1 at original basename in superseded/, while active disk holds NEWER generation GEN-2 (SAME prefix ID!).
  const gen1 = JSON.parse(fs.readFileSync(rW._file, 'utf8'));
  gen1.summary = `${gen1.header || ''}OLD-GEN-1-SUMMARY`;
  fs.writeFileSync(path.join(wSup, wBase), JSON.stringify(gen1));
  const gen2 = JSON.parse(fs.readFileSync(rW._file, 'utf8'));
  gen2.summary = `${gen2.header || ''}NEW-GEN-2-SUMMARY`;
  fs.writeFileSync(rW._file, JSON.stringify(gen2));
  // Add a `.resume2` sidecar and `.sigs` journal (matching GEN-2's actual replacement digest) to active GEN-2.
  const sidecarName = `${wBase}.resume2`;
  const gen2Reloaded = new RuleStore(path.join(dirW, 'store'), () => {}).rules(kW)[0];
  const sigName = path.basename(gen2Reloaded._sigFile);
  const sigLine1 = `${'c'.repeat(32)}:${'3'.repeat(16)}\n`;
  fs.writeFileSync(path.join(wDir, sidecarName), JSON.stringify({ v: 2, hash: gen2.prefixHash, media: gen2.media || [], digests: gen2.prefixDigests }));
  fs.writeFileSync(path.join(wDir, sigName), sigLine1);
  const gen2Dst = `${wBase.slice(0, -5)}.txgen2.json`;
  const sideDst = `${gen2Dst}.resume2`;
  const sigDst = `${gen2Dst}${sigName.slice(wBase.length)}`;
  const fakeCandId = sha('fake-cand-id');
  const txManifest = {
    v: 2, txId: 'txgen2', session: kW, allowedKeys: [kW],
    refId: ruleIdOf(rW), candidateId: fakeCandId, candidateSha256: sha('fake-cand-bytes'),
    candidateFile: `000030-${fakeCandId.slice(0, 16)}.json`,
    candidateExisted: false, candidateSupFile: `000030-${fakeCandId.slice(0, 16)}.txgen2.json`,
    moves: [
      { key: kW, kind: 'sig', srcName: sigName, dstName: sigDst, sha256: shaBytes(path.join(wDir, sigName)), size: Buffer.byteLength(sigLine1) },
      { key: kW, kind: 'json', srcName: wBase, dstName: gen2Dst, sha256: shaBytes(path.join(wDir, wBase)) },
      { key: kW, kind: 'sidecar', srcName: sidecarName, dstName: sideDst, sha256: shaBytes(path.join(wDir, sidecarName)) },
    ],
  };

  // Case 1 (R4-H2): Crash after ONLY `.sigs` moved while JSON + sidecar remain active -> uncommitted reload restores `.sigs` with intact provenance!
  fs.renameSync(path.join(wDir, sigName), path.join(wSup, sigDst));
  hW.store.writePendingRecovery(kW, txManifest);
  const sRec1 = new RuleStore(path.join(dirW, 'store'), () => {});
  assert.equal(sRec1.rules(kW).length, 1);
  assert.equal(fs.readFileSync(path.join(wDir, sigName), 'utf8'), sigLine1, 'R4-H2: moved .sigs restored with exact contents');
  assert.ok(sRec1.summaryThinkingKeys(kW).has('c'.repeat(32)), 'R4-H2: restored .sigs loaded into active rule provenance');
  assert.ok(!fs.existsSync(path.join(wDir, 'PENDING_RECOVERY')));

  // Case 2 (R4-H1 + R4-H2 second crash mid-restoration): Move GEN-2 + sidecar + sigs to collision-renamed destinations,
  // then simulate crash after JSON returned to active while `.resume2` and `.sigs` are still in superseded/!
  fs.renameSync(path.join(wDir, sidecarName), path.join(wSup, sideDst));
  fs.renameSync(path.join(wDir, sigName), path.join(wSup, sigDst));
  // First also test full restore from collision-renamed GEN-2 (NOT GEN-1 at wBase!):
  fs.renameSync(path.join(wDir, wBase), path.join(wSup, gen2Dst));
  hW.store.writePendingRecovery(kW, txManifest);
  const sRec2 = new RuleStore(path.join(dirW, 'store'), () => {});
  const loadedGen2 = sRec2.rules(kW);
  assert.equal(loadedGen2.length, 1);
  assert.ok(loadedGen2[0].summary.endsWith('NEW-GEN-2-SUMMARY'), 'R4-H1: restored exact GEN-2 generation, NOT older GEN-1 at original basename');
  assert.ok(fs.existsSync(path.join(wDir, sidecarName)), 'R4-H2: sidecar restored alongside GEN-2');
  assert.ok(fs.existsSync(path.join(wDir, sigName)), 'R4-H2: sigs restored alongside GEN-2');
  // Now simulate second crash mid-restoration (JSON already active, sidecar still in superseded/):
  fs.renameSync(path.join(wDir, sidecarName), path.join(wSup, sideDst));
  sRec2.writePendingRecovery(kW, txManifest);
  const sRec3 = new RuleStore(path.join(dirW, 'store'), () => {});
  assert.equal(sRec3.rules(kW).length, 1);
  assert.ok(fs.existsSync(path.join(wDir, sidecarName)), 'R4-H2: re-crash recovery restores remaining sidecar even when JSON is already active');
  assert.ok(!fs.existsSync(path.join(wDir, 'PENDING_RECOVERY')));

  // Case 3 (R4-H3): Corrupt calibration.json while PENDING_RECOVERY exists -> fail-closed (no matching, no publish, journal kept)!
  const calibWPath = path.join(dirW, 'store', CALIBRATION_FILE);
  const savedCalibW = fs.readFileSync(calibWPath, 'utf8');
  fs.writeFileSync(calibWPath, '{corrupt json');
  sRec3.writePendingRecovery(kW, txManifest);
  const failLogs = [];
  const sCorrupt = new RuleStore(path.join(dirW, 'store'), (m) => failLogs.push(m));
  const mCorrupt = sCorrupt.matchAnyDetailed(cW.messages, kW);
  assert.equal(mCorrupt.ambiguous, true, 'R4-H3: corrupt calibration holds session fail-closed');
  assert.equal(mCorrupt.hit, null);
  assert.equal(sCorrupt.publish(kW, gen2), null, 'R4-H3: publish refused while PENDING_RECOVERY is unresolved');
  assert.ok(fs.existsSync(path.join(wDir, 'PENDING_RECOVERY')), 'R4-H3: journal preserved on calibration read error');
  // Repair calibration.json -> next load reconciles cleanly!
  fs.writeFileSync(calibWPath, savedCalibW);
  const mRepaired = sCorrupt.matchAnyDetailed(cW.messages, kW);
  assert.equal(mRepaired.ambiguous, false, 'reconciles cleanly once calibration is repaired');
  assert.ok(mRepaired.hit && !fs.existsSync(path.join(wDir, 'PENDING_RECOVERY')));

  // Case 4 (R4-M1): Foreign victim key in PENDING_RECOVERY -> rejected fail-closed and NOT deleted!
  sCorrupt.writePendingRecovery(kW, { ...txManifest, allowedKeys: [kW, 'foreign-session-key'] });
  const sForeign = new RuleStore(path.join(dirW, 'store'), () => {});
  const mForeign = sForeign.matchAnyDetailed(cW.messages, kW);
  assert.equal(mForeign.ambiguous, true, 'R4-M1: foreign victim key rejected fail-closed');
  assert.ok(fs.existsSync(path.join(wDir, 'PENDING_RECOVERY')), 'malformed/foreign journal preserved for inspection');
  fs.rmSync(path.join(wDir, 'PENDING_RECOVERY'));

  // R4-H4: Calibration persistence failure during hard-cap recovery rolls back cleanly and NEVER publishes dependent successor C!
  const dirCalib = tmp();
  const hCalib = makeHarness(dirCalib, { hardCap: 9000 });
  const cCal = claudeConv(20);
  const kCal = sessionKey(cCal);
  const rCal = await hCalib.t.run(kCal, cCal, 5e5, true);
  hCalib.t.onUsage(kCal, { input_tokens: 4000 }, cCal, 4000, ruleIdOf(rCal));
  const cCalMut = claudeConv(50, { editAt: rCal.keepHead + 3, editText: 'calib fail edit' });
  assert.equal(await hCalib.t.ensureUnder(kCal, cCalMut), null);
  const origWriteCalib = hCalib.t.writeCalibration.bind(hCalib.t);
  hCalib.t.writeCalibration = () => { hCalib.t.calibFailed = true; };
  hCalib.logs.length = 0;
  const rCalFail = await hCalib.t.ensureUnder(kCal, cCalMut);
  hCalib.t.writeCalibration = origWriteCalib;
  assert.equal(rCalFail, null, 'R4-H4: recovery aborts cleanly when calibration persistence fails');
  assert.ok(hCalib.logs.some((l) => l.includes('calibration persistence failed')));
  assert.ok(fs.existsSync(rCal._file), 'R4-H4: original rule A restored active');
  assert.equal(hCalib.store.rules(kCal).length, 1, 'R4-H4: no dependent successor C published');
  assert.equal(hCalib.t.st(kCal).applied, ruleIdOf(rCal), 'R4-H4: in-memory applied stays on A');
  assert.ok(!fs.existsSync(path.join(dirCalib, 'store', kCal, 'PENDING_RECOVERY')), 'R4-H4: PENDING_RECOVERY cleared after clean rollback');

  // R4-H5: Dense Gemini eviction (12 media-bearing user turns evicted including last 3 -> ~70% overall, 100% assistant)
  // stays protected on background (NO unbackfilledForkConflict!) and heals cleanly at hardCap!
  const dirDense = tmp();
  const hDense = makeHarness(dirDense, { hardCap: 60000 });
  const denseRaw = (turns, evicted = new Set()) => {
    const contents = [
      { role: 'user', parts: [{ text: 'dense opener' }] },
      { role: 'model', parts: [{ text: 'ok' }] },
      { role: 'user', parts: [{ text: 'start dense session' }] },
    ];
    for (let i = 0; i < turns; i++) {
      contents.push({ role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: `/dense/${i}.png` } } }] });
      const fr = { name: 'read_file', response: { ok: true } };
      if (!evicted.has(i)) fr.parts = [{ inlineData: { mimeType: 'image/png', data: Buffer.from(`dense-${i}-${'D'.repeat(200)}`).toString('base64') } }];
      else fr.parts = [{ text: 'File omitted from history' }];
      contents.push({ role: 'user', parts: [{ functionResponse: fr }, { text: `dense turn ${i} ${'z'.repeat(1400)}` }] });
    }
    return {
      requestType: 'agent',
      request: {
        contents,
        systemInstruction: { parts: [{ text: 'Dense system.' }] },
        tools: [{ functionDeclarations: [{ name: 'read_file', description: 'r' }] }],
        labels: { cascade_id: 'dense-evict-cascade' },
      },
    };
  };
  const gD1 = geminiBody(denseRaw(34));
  const rD1 = await hDense.t.run(gD1.key, gD1.body, 5e5, true);
  hDense.t.onUsage(gD1.key, { input_tokens: 5000 }, gD1.body, 5000, ruleIdOf(rD1));
  const d1Disk = JSON.parse(fs.readFileSync(rD1._file, 'utf8'));
  delete d1Disk.mediaOmit;
  fs.writeFileSync(rD1._file, JSON.stringify(d1Disk));
  hDense.store.cache.delete(gD1.key);
  // Evict 12 user turns including the very last user turn inside rD1.prefixLen!
  const lastUserTurn = Math.floor((rD1.prefixLen - 4) / 2);
  const evSet = new Set();
  for (let i = 0; i < 11; i++) evSet.add(i);
  evSet.add(lastUserTurn);
  const gD2 = geminiBody(denseRaw(48, evSet));
  // Background compaction MUST refuse (NOT treat as rewind and create unbackfilledForkConflict!).
  assert.equal(await hDense.t.run(gD1.key, gD2.body, 5e5, false), null, 'R4-H5: dense Gemini eviction protected below hardCap');
  assert.equal(await hDense.t.ensureUnder(gD1.key, gD2.body), null);
  const rD2 = await hDense.t.ensureUnder(gD1.key, gD2.body);
  assert.ok(rD2, hDense.logs.join('\n'));
  assert.ok(!fs.existsSync(rD1._file), 'R4-H5: unbackfilled dense-evicted rule retired');
  assert.ok(hDense.store.rules(gD1.key).some((r) => r.made?.recoveredFrom === ruleIdOf(rD1)), 'R4-H5: recovery rule records recoveredFrom=rD1');
  const mDense = hDense.store.matchAnyDetailed(gD2.body.messages, gD1.key);
  assert.equal(mDense.ambiguous, false, 'R4-H5: zero ambiguity after dense-eviction recovery');
  assert.equal(ruleIdOf(mDense.hit?.rule), ruleIdOf(rD2));

  // R4-M2: Unrelated existing publication ALSO sets failedRecovery cooldown!
  const dirM2c = tmp();
  const hM2c = makeHarness(dirM2c, { hardCap: 9000 });
  hM2c.t.retryMs = 60_000;
  const cM2c = claudeConv(20);
  const kM2c = sessionKey(cM2c);
  const rM2c = await hM2c.t.run(kM2c, cM2c, 5e5, true);
  hM2c.t.onUsage(kM2c, { input_tokens: 4000 }, cM2c, 4000, ruleIdOf(rM2c));
  const cM2cMut = claudeConv(35, { editAt: rM2c.keepHead + 3, editText: 'unrel cooldown' });
  hM2c.store.publish = (sess, rule) => ({ ...rule, summary: 'pre-existing', made: { at: '2026-10-01T00:00:00Z' } });
  assert.equal(await hM2c.t.ensureUnder(kM2c, cM2cMut), null);
  assert.equal(await hM2c.t.ensureUnder(kM2c, cM2cMut), null);
  let callsM2c = 0;
  const origCompM2c = hM2c.t.compact;
  hM2c.t.compact = async (a) => { callsM2c++; return origCompM2c(a); };
  assert.equal(await hM2c.t.ensureUnder(kM2c, cM2cMut), null);
  assert.equal(callsM2c, 0, 'R4-M2: unrelated existing rule triggers failedRecovery cooldown');

  // R4-M3: Legacy predecessor with `made.graft` (no `hasGraftedHistory` / `grafted="1"`) is recognized symmetrically!
  const dirM3g = tmp();
  const hM3g = makeHarness(dirM3g, { hardCap: 15000 });
  const cG1 = claudeConv(15);
  const kG = sessionKey(cG1);
  const rG1 = await hM3g.t.run(kG, cG1, 5e5, true);
  const g1Disk = JSON.parse(fs.readFileSync(rG1._file, 'utf8'));
  g1Disk.made = { ...(g1Disk.made || {}), graft: { from: 'old.json', parts: 1 } };
  fs.writeFileSync(rG1._file, JSON.stringify(g1Disk));
  hM3g.store.cache.delete(kG);
  const rG1L = hM3g.store.rules(kG)[0];
  hM3g.t.onUsage(kG, { input_tokens: 2000 }, cG1, 2000, ruleIdOf(rG1L));
  const cG2 = claudeConv(35);
  const rG2 = await hM3g.t.run(kG, cG2, 5e5, true);
  hM3g.t.onUsage(kG, { input_tokens: 4000 }, cG2, 4000, ruleIdOf(rG2));
  const cGMut = claudeConv(55, { editAt: rG1L.prefixLen + 3, editText: 'post-graft edit' });
  assert.equal(await hM3g.t.ensureUnder(kG, cGMut), null);
  const rGRec = await hM3g.t.ensureUnder(kG, cGMut);
  assert.ok(rGRec && rGRec.made.from === ruleIdOf(rG1L), 'R4-M3: legacy made.graft predecessor recognized symmetrically and recovery succeeds');

  // R4-M4: Same-millisecond late usage with older requestSeq MUST NOT overwrite s.scale!
  const dirM4s = tmp();
  const hM4s = makeHarness(dirM4s, { hardCap: 9000 });
  const cS = claudeConv(15);
  const kS = sessionKey(cS);
  const sameMs = Date.now();
  hM4s.t.onUsage(kS, { input_tokens: 6000 }, cS, 3000, null, { requestAt: sameMs, requestSeq: 10, start: false });
  assert.equal(hM4s.t.st(kS).scale, 2);
  // Older requestSeq=3 in the SAME ms with scale=1 MUST NOT overwrite scale=2 or usageSample!
  hM4s.t.onUsage(kS, { input_tokens: 3000 }, cS, 3000, null, { requestAt: sameMs, requestSeq: 3, start: false });
  assert.equal(hM4s.t.st(kS).scale, 2, 'R4-M4: older requestSeq in same ms did not overwrite s.scale');
  assert.equal(hM4s.t.st(kS).usageSample.total, 6000, 'R5-L1: older requestSeq in same ms retained newer usageSample');
});

test('R5-H1/H2/H3: failed clearPendingRecovery holds session unresolved; committed/uncommitted candidate digest verified; sig prefix verified with append-only tolerance', async () => {
  const shaBytes = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

  // R5-H1: Failed clearPendingRecovery after successful commit marks unresolvedPending, blocks calibration/publication, then heals when unlink succeeds.
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const c1 = claudeConv(20);
  const k1 = sessionKey(c1);
  const r1 = await h1.t.run(k1, c1, 5e5, true);
  h1.t.onUsage(k1, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r1));
  const cMut = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'r5-h1 edit' });
  assert.equal(await h1.t.ensureUnder(k1, cMut), null);
  const origClear = h1.store.clearPendingRecovery.bind(h1.store);
  h1.store.clearPendingRecovery = () => false;
  const r2 = await h1.t.ensureUnder(k1, cMut);
  assert.ok(r2, 'commit succeeded even though unlink failed');
  assert.equal(h1.store.unresolvedPending.has(k1), true, 'R5-H1: failed journal removal holds session unresolved');
  // While unresolved, matching fails closed, publish refuses, and saveCalibration does NOT advance applied!
  assert.equal(h1.store.matchAnyDetailed(cMut.messages, k1).ambiguous, true, 'R5-H1: unresolved cleanup fails closed');
  h1.t.saveCalibration(k1, { scale: 1, applied: sha('later-successor-id') });
  const calibDuring = JSON.parse(fs.readFileSync(path.join(dir1, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(calibDuring[k1].applied, ruleIdOf(r2), 'R5-H1: calibration not overwritten while cleanup unresolved');
  // Once unlink succeeds, next lookup reconciles cleanly and removes PENDING_RECOVERY!
  h1.store.clearPendingRecovery = origClear;
  const mHealed = h1.store.matchAnyDetailed(cMut.messages, k1);
  assert.equal(mHealed.ambiguous, false);
  assert.equal(ruleIdOf(mHealed.hit?.rule), ruleIdOf(r2));
  assert.ok(!fs.existsSync(path.join(dir1, 'store', k1, 'PENDING_RECOVERY')));

  // R5-H2: Committed replay refuses to retire A when candidate B is missing or digest-mismatched; uncommitted replay fails closed on unexpected candidate!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const c2 = claudeConv(20);
  const k2 = sessionKey(c2);
  const r2a = await h2.t.run(k2, c2, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a));
  const c2Mut = claudeConv(35, { editAt: r2a.keepHead + 3, editText: 'r5-h2 edit' });
  assert.equal(await h2.t.ensureUnder(k2, c2Mut), null);
  const r2b = await h2.t.ensureUnder(k2, c2Mut);
  assert.ok(r2b);
  // Restore A alongside B and plant a committed PENDING_RECOVERY with WRONG candidateSha256!
  const supDir2 = path.join(dir2, 'store', k2, 'superseded');
  const aBase2 = path.basename(r2a._file);
  const bBase2 = path.basename(r2b._file);
  fs.copyFileSync(path.join(supDir2, aBase2), r2a._file);
  const badCandTx = {
    v: 2, txId: 'txh2', session: k2, allowedKeys: [k2],
    refId: ruleIdOf(r2a), candidateId: ruleIdOf(r2b), candidateSha256: sha('wrong-candidate-digest'),
    candidateFile: bBase2, candidateExisted: false, candidateSupFile: `${bBase2.slice(0, -5)}.txh2.json`,
    moves: [{ key: k2, kind: 'json', srcName: aBase2, dstName: `${aBase2.slice(0, -5)}.txh2.json`, sha256: shaBytes(r2a._file) }],
  };
  h2.store.writePendingRecovery(k2, badCandTx);
  const sBadComm = new RuleStore(path.join(dir2, 'store'), () => {});
  assert.equal(sBadComm.matchAnyDetailed(c2Mut.messages, k2).ambiguous, true, 'R5-H2: committed mismatch holds fail-closed');
  assert.ok(fs.existsSync(r2a._file), 'R5-H2: A NOT retired when committed candidate digest mismatches');
  assert.ok(fs.existsSync(path.join(dir2, 'store', k2, 'PENDING_RECOVERY')));
  // Uncommitted calibration + unexpected candidate digest -> ALSO fails closed!
  const calib2Path = path.join(dir2, 'store', CALIBRATION_FILE);
  const calib2 = JSON.parse(fs.readFileSync(calib2Path, 'utf8'));
  calib2[k2].applied = ruleIdOf(r2a);
  fs.writeFileSync(calib2Path, JSON.stringify(calib2));
  const sBadUncomm = new RuleStore(path.join(dir2, 'store'), () => {});
  assert.equal(sBadUncomm.matchAnyDetailed(c2Mut.messages, k2).ambiguous, true, 'R5-H2: uncommitted unexpected candidate fails closed');
  assert.ok(fs.existsSync(path.join(dir2, 'store', k2, 'PENDING_RECOVERY')));

  // R5-H3: Signature journal prefix verified: truncated/substituted fails closed; valid append-only growth succeeds!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const c3 = claudeConv(20);
  const k3 = sessionKey(c3);
  const r3 = await h3.t.run(k3, c3, 5e5, true);
  h3.t.onUsage(k3, { input_tokens: 4000 }, c3, 4000, ruleIdOf(r3));
  const d3 = path.join(dir3, 'store', k3);
  const sup3 = path.join(d3, 'superseded');
  fs.mkdirSync(sup3, { recursive: true });
  const sig1 = `${'a'.repeat(32)}:${'1'.repeat(16)}`;
  const sig2 = `${'b'.repeat(32)}:${'2'.repeat(16)}`;
  assert.equal(h3.store.addSig(r3, sig1), true);
  const r3Base = path.basename(r3._file);
  const sigBase = path.basename(r3._sigFile);
  // Use REAL planSupersedeManifest!
  const plan3 = h3.store.planSupersedeManifest(
    k3, new Map([[k3, new Set([ruleIdOf(r3)])]]),
    `000030-${sha('c3').slice(0, 16)}.json`, sha('c3'), sha('c3-bytes'), false, ruleIdOf(r3), new Set([k3]),
  );
  const sigMove = plan3.tx.moves.find((m) => m.kind === 'sig');
  assert.ok(sigMove && sigMove.size > 0, 'planSupersedeManifest records sig size + sha256');
  // Move sig to superseded/ and TRUNCATE it -> replay MUST fail closed!
  fs.renameSync(path.join(d3, sigMove.srcName), path.join(sup3, sigMove.dstName));
  const origSigContent = fs.readFileSync(path.join(sup3, sigMove.dstName), 'utf8');
  fs.writeFileSync(path.join(sup3, sigMove.dstName), origSigContent.slice(0, 10));
  h3.store.writePendingRecovery(k3, plan3.tx);
  const sTruncSig = new RuleStore(path.join(dir3, 'store'), () => {});
  assert.equal(sTruncSig.matchAnyDetailed(c3.messages, k3).ambiguous, true, 'R5-H3: truncated .sigs rejected fail-closed');
  assert.ok(!fs.existsSync(path.join(d3, sigMove.srcName)));
  // Substitute with same-length DIFFERENT record -> MUST fail closed!
  fs.writeFileSync(path.join(sup3, sigMove.dstName), `${'f'.repeat(32)}:${'9'.repeat(16)}\n`);
  const sSubSig = new RuleStore(path.join(dir3, 'store'), () => {});
  assert.equal(sSubSig.matchAnyDetailed(c3.messages, k3).ambiguous, true, 'R5-H3: substituted .sigs rejected fail-closed');
  // Restore exact original prefix + append a valid second signature record (legitimate late addSig!) -> succeeds cleanly!
  fs.writeFileSync(path.join(sup3, sigMove.dstName), `${origSigContent}${sig2}\n`);
  const sAppendSig = new RuleStore(path.join(dir3, 'store'), () => {});
  const loaded3 = sAppendSig.rules(k3);
  assert.equal(loaded3.length, 1);
  const keys3 = sAppendSig.summaryThinkingKeys(k3);
  assert.ok(keys3.has('a'.repeat(32)) && keys3.has('b'.repeat(32)), 'R5-H3: valid append-only .sigs growth restored cleanly');
  assert.ok(!fs.existsSync(path.join(d3, 'PENDING_RECOVERY')));
});

test('R5-H4/H5 & R5-M1/M2/M3/M4: proxy startup preserves corrupt calibration & rehydrates live state; noproj legacy manifest & strictPlan; cold publish fail-closed; calib exception rollback preserves calibDirty; schema checks', async () => {
  // R5-H4 + R5-M1 + R6-H2 + R6-L1: Genuine Claude SessionStart hub-name hook through Trigger.onRequest with corrupt
  // calibration + PENDING_RECOVERY never clobbers calibration, cold publish refuses, and repair rehydrates st(k4).applied!
  const dir4 = tmp();
  const h4 = makeHarness(dir4, { hardCap: 9000 });
  const trustedHookOpener = '<system-reminder>\nSessionStart:startup hook success: [agent-hub] This session is already on the hub as "hub-test-agent"\n</system-reminder>\nTask.';
  const c4 = claudeConv(20, { firstText: trustedHookOpener });
  const k4 = sessionKey(c4);
  const r4 = await h4.t.run(k4, c4, 5e5, true);
  h4.t.onUsage(k4, { input_tokens: 4000 }, c4, 4000, ruleIdOf(r4));
  const plan4 = h4.store.planSupersedeManifest(
    k4, new Map([[k4, new Set([ruleIdOf(r4)])]]),
    `000030-${sha('c4').slice(0, 16)}.json`, sha('c4'), sha('c4-bytes'), false, ruleIdOf(r4), new Set([k4]),
  );
  h4.store.writePendingRecovery(k4, plan4.tx);
  const calib4Path = path.join(dir4, 'store', CALIBRATION_FILE);
  const savedCalib4 = fs.readFileSync(calib4Path, 'utf8');
  fs.writeFileSync(calib4Path, '{broken calibration');
  // Reopen fresh Trigger + RuleStore (real proxy startup sequence: onRequest BEFORE matchAnyDetailed!)
  const h4Boot = makeHarness(dir4, { hardCap: 9000 });
  h4Boot.t.onRequest(k4, c4, false);
  assert.equal(h4Boot.t.st(k4).hubName, 'hub-test-agent', 'R6-L1: trusted SessionStart hubName actually recognized');
  assert.equal(fs.readFileSync(calib4Path, 'utf8'), '{broken calibration', 'R5-H4: onRequest with trusted hubName did NOT overwrite corrupt calibration.json');
  assert.equal(h4Boot.store.matchAnyDetailed(c4.messages, k4).ambiguous, true, 'R5-H4: matchAnyDetailed still fails closed');
  // R5-M1: Cold publish as FIRST operation on a fresh RuleStore with corrupt calibration + PENDING_RECOVERY refuses cleanly!
  const coldStore = new RuleStore(path.join(dir4, 'store'), () => {});
  assert.equal(coldStore.publish(k4, { ...r4, prefixLen: r4.prefixLen + 2, prefixHash: sha('cold-pub') }), null, 'R5-M1: cold publish refused on unresolved PENDING_RECOVERY');
  assert.equal(coldStore.cache.has(k4), false, 'R5-M1: cold publish did not populate cache');
  // Repair calibration -> Trigger refreshes cached calibration AND rehydrates provisional live st(k4).applied (R6-H2)!
  fs.writeFileSync(calib4Path, savedCalib4);
  assert.equal(h4Boot.store.matchAnyDetailed(c4.messages, k4).ambiguous, false);
  assert.equal(h4Boot.t.calibration().get(k4)?.applied, ruleIdOf(r4), 'R5-H4: Trigger reloaded repaired calibration');
  assert.equal(h4Boot.t.st(k4).applied, ruleIdOf(r4), 'R6-H2: existing provisional st(k4) rehydrated applied stack after calibration repair');

  // R5-H5: `gemini-ccpa-noproj-...` legacy key allowed in isAllowedVictimKey & planned in planSupersedeManifest; strictPlan rejects unplanned files!
  const dir5 = tmp();
  const s5 = new RuleStore(path.join(dir5, 'store'), () => {});
  const sessNoProj = `gemini-ccpa-noproj-my-cascade-1111111111`;
  const legNoProj = `gemini-ccpa-noproj-my-cascade-2222222222`;
  const otherCascade = `gemini-ccpa-noproj-other-cascade-2222222222`;
  const anonNoProj = `gemini-ccpa-noproj-anon_deadbeef-1111111111`;
  assert.equal(s5.isAllowedVictimKey(sessNoProj, legNoProj), true, 'R5-H5: noproj legacy key recognized');
  assert.equal(s5.isAllowedVictimKey(sessNoProj, otherCascade), false, 'different cascade rejected');
  assert.equal(s5.isAllowedVictimKey(anonNoProj, anonNoProj), false, 'R5-M4: anonymous session rejected by isAllowedVictimKey');
  const legDir = path.join(dir5, 'store', legNoProj);
  fs.mkdirSync(legDir, { recursive: true });
  const legRule = { keepHead: 1, prefixLen: 5, prefixHash: sha('leg5'), summary: 'leg5', made: { at: '2026-10-01T00:00:00Z' } };
  const legFile = path.join(legDir, `000005-${ruleIdOf(legRule).slice(0, 16)}.json`);
  fs.writeFileSync(legFile, JSON.stringify(legRule));
  const plan5 = s5.planSupersedeManifest(
    sessNoProj, new Map([[legNoProj, new Set([ruleIdOf(legRule)])]]),
    `000020-${sha('c5').slice(0, 16)}.json`, sha('c5'), sha('c5-bytes'), false, ruleIdOf(legRule), new Set([sessNoProj, legNoProj]),
  );
  assert.equal(plan5.tx.moves.length, 1, 'R5-H5: noproj legacy victim included in v2 manifest');
  assert.equal(plan5.tx.moves[0].key, legNoProj);
  // strictPlan rejects retirement if manifest map omits a file!
  const strictRes = s5.supersedeRules(new Map([[legNoProj, new Set([ruleIdOf(legRule)])]]), new Map(), { strictPlan: true });
  assert.equal(strictRes.failed, 1, 'R5-H5: strictPlan rejects unplanned victim move');
  assert.ok(fs.existsSync(legFile), 'unplanned victim kept active');

  // R5-M2: Escaping exception from saveCalibration triggers rollback AND preserves pre-existing calibDirty!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2 = claudeConv(20);
  const kM2 = sessionKey(cM2);
  const rM2 = await hM2.t.run(kM2, cM2, 5e5, true);
  hM2.t.onUsage(kM2, { input_tokens: 4000 }, cM2, 4000, ruleIdOf(rM2));
  const cM2Mut = claudeConv(35, { editAt: rM2.keepHead + 3, editText: 'calib throw' });
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  hM2.t.calibDirty = true;
  const origSave = hM2.t.saveCalibration.bind(hM2.t);
  hM2.t.saveCalibration = () => { throw new Error('disk EIO'); };
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  hM2.t.saveCalibration = origSave;
  assert.ok(fs.existsSync(rM2._file), 'R5-M2: escaping saveCalibration exception rolled back and restored A');
  assert.equal(hM2.t.calibDirty, true, 'R5-M2: pre-existing calibDirty preserved across failed recovery');

  // R5-M4: Semantic manifest validation rejects bad kind/extension, unassociated sidecar, duplicate moves, and invalid calibration applied field!
  const dirM4 = tmp();
  const sM4 = new RuleStore(path.join(dirM4, 'store'), () => {});
  const kM4 = `${SID}-1234567890`;
  const cid = sha('m4-cand');
  const baseValid = {
    v: 2, txId: 'txm4', session: kM4, allowedKeys: [kM4],
    refId: sha('m4-ref'), candidateId: cid, candidateSha256: sha('m4-bytes'),
    candidateFile: `000020-${cid.slice(0, 16)}.json`, candidateExisted: false,
    candidateSupFile: `000020-${cid.slice(0, 16)}.json`,
    moves: [],
  };
  for (const bad of [
    { ...baseValid, moves: [{ key: kM4, kind: 'json', srcName: 'not-json.txt', dstName: 'not-json.txt', sha256: sha('x') }] },
    { ...baseValid, moves: [{ key: kM4, kind: 'sidecar', srcName: '000010-aaaaaaaaaaaaaaaa.json.resume2', dstName: '000010-aaaaaaaaaaaaaaaa.json.resume2', sha256: sha('x') }] },
    { ...baseValid, moves: [
      { key: kM4, kind: 'json', srcName: '000010-aaaaaaaaaaaaaaaa.json', dstName: '000010-aaaaaaaaaaaaaaaa.json', sha256: sha('x') },
      { key: kM4, kind: 'json', srcName: '000010-aaaaaaaaaaaaaaaa.json', dstName: '000010-aaaaaaaaaaaaaaaa.2.json', sha256: sha('x') },
    ] },
  ]) {
    sM4.writePendingRecovery(kM4, bad);
    assert.equal(sM4.reconcilePendingRecovery(kM4), false, 'R5-M4: malformed manifest rejected fail-closed');
  }
  // Invalid calibration `applied` field -> fail-closed!
  sM4.writePendingRecovery(kM4, baseValid);
  fs.writeFileSync(path.join(dirM4, 'store', CALIBRATION_FILE), JSON.stringify({ [kM4]: { applied: 'not-a-64-hex' } }));
  assert.equal(sM4.reconcilePendingRecovery(kM4), false, 'R5-M4: invalid calibration applied field fails closed');
});

test('R6-H1/H3/H4/H5 & R6-M1/M2/M3/M4: unreadable candidate fails closed; cross-session calibration preserves invalid & dormant pending entries; 4-msg & exact 45% dense Gemini eviction; anon rollback; same-provenance reuse digest; failed rejection cleanup heals; candidate/victim overlap & missing planned sidecar rejected', async () => {
  // R6-H1: Uncommitted crash with a non-regular / unreadable candidate file holds fail-closed (never treated as absent!).
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const c1 = claudeConv(20);
  const k1 = sessionKey(c1);
  const r1 = await h1.t.run(k1, c1, 5e5, true);
  h1.t.onUsage(k1, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r1));
  const candId1 = sha('r6h1-cand');
  const candFile1 = `000030-${candId1.slice(0, 16)}.json`;
  const plan1 = h1.store.planSupersedeManifest(
    k1, new Map([[k1, new Set([ruleIdOf(r1)])]]),
    candFile1, candId1, sha('r6h1-bytes'), false, ruleIdOf(r1), new Set([k1]),
  );
  // Put a directory (non-regular file -> fileState error!) at candFile1.
  fs.mkdirSync(path.join(dir1, 'store', k1, candFile1));
  h1.store.writePendingRecovery(k1, plan1.tx);
  const s1Reload = new RuleStore(path.join(dir1, 'store'), () => {});
  assert.equal(s1Reload.reconcilePendingRecovery(k1), false, 'R6-H1: unreadable/non-regular uncommitted candidate held fail-closed');
  assert.ok(fs.existsSync(path.join(dir1, 'store', k1, 'PENDING_RECOVERY')), 'R6-H1: journal NOT cleared on candidate error');
  // Remove blocking dir (genuine ENOENT) -> reconciles cleanly!
  fs.rmdirSync(path.join(dir1, 'store', k1, candFile1));
  assert.equal(s1Reload.reconcilePendingRecovery(k1), true, 'R6-H1: genuine ENOENT reconciles cleanly');
  assert.ok(!fs.existsSync(path.join(dir1, 'store', k1, 'PENDING_RECOVERY')));

  // R6-H3: Unrelated Session B calibration write preserves Session A's invalid entry AND dormant Session C's 35-day-old committed entry!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const kA = `${SID}-aaaaaaaaaa`;
  const kB = `${SID}-bbbbbbbbbb`;
  const kC = `${SID}-cccccccccc`;
  const cidC = sha('dormant-c');
  const calib3Path = path.join(dir3, 'store', CALIBRATION_FILE);
  fs.mkdirSync(path.join(dir3, 'store', kA), { recursive: true });
  fs.mkdirSync(path.join(dir3, 'store', kC), { recursive: true });
  h3.store.writePendingRecovery(kA, {
    v: 2, txId: 'txa', session: kA, allowedKeys: [kA], refId: sha('ra'), candidateId: sha('ca'),
    candidateSha256: sha('cb'), candidateFile: `000010-${sha('ca').slice(0, 16)}.json`,
    candidateExisted: false, candidateSupFile: `000010-${sha('ca').slice(0, 16)}.json`, moves: [],
  });
  h3.store.writePendingRecovery(kC, {
    v: 2, txId: 'txc', session: kC, allowedKeys: [kC], refId: sha('rc'), candidateId: cidC,
    candidateSha256: sha('cc'), candidateFile: `000010-${cidC.slice(0, 16)}.json`,
    candidateExisted: false, candidateSupFile: `000010-${cidC.slice(0, 16)}.json`, moves: [],
  });
  const expiredAt = Date.now() - 35 * 86400e3;
  fs.writeFileSync(calib3Path, JSON.stringify({
    [kA]: { applied: 'invalid-entry', scale: 1, at: Date.now() },
    [kC]: { applied: cidC, scale: 1, at: expiredAt },
  }));
  const h3Boot = makeHarness(dir3, { hardCap: 9000 });
  h3Boot.t.saveCalibration(kB, { scale: 1, applied: sha('rule-b') });
  const calib3After = JSON.parse(fs.readFileSync(calib3Path, 'utf8'));
  assert.equal(calib3After[kA]?.applied, 'invalid-entry', 'R6-H3: unrelated session write preserved Session A invalid entry verbatim');
  assert.equal(calib3After[kC]?.applied, cidC, 'R6-H3: unrelated session write did not prune dormant pending Session C');
  assert.equal(calib3After[kB]?.applied, sha('rule-b'));

  // R6-H4 + R7-L1: Short 4-message dense Gemini eviction (2/4 = 50%, 2/2 = 100% assistant -> protected & recovers),
  // exact 45.0% boundary (9/20 = 45.0% accepted; 8/18 = 44.4% rejected; 9/18 = 50% accepted), with stable cascade_id!
  const makeShortDense = (turns, cascadeId, evicted = new Set(), textMutAsst = new Set()) => {
    const contents = [
      { role: 'user', parts: [{ text: 'short dense opener' }] },
    ];
    for (let i = 0; i < turns; i++) {
      contents.push({ role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: textMutAsst.has(i) ? `/mut/${i}` : `/d/${i}.png` } } }] });
      const fr = { name: 'read_file', response: { ok: true, output: `out-${i}-${'a'.repeat(2400)}` } };
      if (!evicted.has(i)) fr.parts = [{ inlineData: { mimeType: 'image/png', data: Buffer.from(`sd-${i}-${'S'.repeat(100)}`).toString('base64') } }];
      else fr.parts = [{ text: 'File omitted from history' }];
      contents.push({ role: 'user', parts: [{ functionResponse: fr }, { text: `turn ${i}` }] });
    }
    return geminiBody({
      requestType: 'agent',
      request: {
        contents,
        systemInstruction: { parts: [{ text: 'Sys.' }] },
        tools: [{ functionDeclarations: [{ name: 'read_file', description: 'r' }] }],
        labels: { cascade_id: cascadeId },
      },
    });
  };
  // 4-message span (keepHead=1, prefixLen=5 -> 2 assistant + 2 user): both user images evicted -> 2/4 = 50% overall, 2/2 = 100% assistant!
  const dir4s = tmp();
  const h4s = makeHarness(dir4s, { hardCap: 1000 });
  const g4Base = makeShortDense(3, 'short-dense-4');
  const r4Short = {
    keepHead: 1, prefixLen: 5, prefixCanon: RESUME2_CANON, geminiCanon: 2,
    prefixHash: resume2PrefixHash(g4Base.body.messages, 5, 1),
    media: resumeMediaDigests(g4Base.body.messages, 1, 5),
    prefixDigests: prefixDigestsOf(g4Base.body.messages, 5, 1),
    summary: 'short dense summary', blocks: [{ tag: 'p', attrs: {}, items: ['x'] }],
    attachments: [], made: { at: '2026-10-01T00:00:00Z' },
  };
  h4s.store.publish(g4Base.key, r4Short);
  h4s.t.onUsage(g4Base.key, { input_tokens: 500 }, g4Base.body, 500, ruleIdOf(r4Short));
  const g4Ev = makeShortDense(5, 'short-dense-4', new Set([0, 1]));
  assert.equal(g4Ev.key, g4Base.key, 'R7-L1: derived Gemini session keys match across baseline and extended requests');
  assert.equal(await h4s.t.run(g4Ev.key, g4Ev.body, 5e5, false), null, 'R6-H4: 4-message dense eviction (2/4=50%, 2/2 asst) protected below hardCap');
  assert.equal(await h4s.t.ensureUnder(g4Ev.key, g4Ev.body), null);
  const r4Rec = await h4s.t.ensureUnder(g4Ev.key, g4Ev.body);
  assert.ok(r4Rec && r4Rec.made.recoveredFrom === ruleIdOf(r4Short), 'R6-H4: 4-message dense Gemini eviction recovers cleanly');

  // Exact 45.0% equality on a 20-message span (keepHead=1, prefixLen=21 -> 10 assistant + 10 user):
  // All 10 user evicted + 1 assistant mutated -> 9/20 = 45.0% overall, 9/10 = 90% assistant -> MUST be protected!
  const dir20 = tmp();
  const h20 = makeHarness(dir20, { hardCap: 50000 });
  const g20Base = makeShortDense(12, 'short-dense-20');
  const r20 = {
    keepHead: 1, prefixLen: 21, prefixCanon: RESUME2_CANON, geminiCanon: 2,
    prefixHash: resume2PrefixHash(g20Base.body.messages, 21, 1),
    media: resumeMediaDigests(g20Base.body.messages, 1, 21),
    prefixDigests: prefixDigestsOf(g20Base.body.messages, 21, 1),
    summary: 'span 20 summary', blocks: [{ tag: 'p', attrs: {}, items: ['x'] }],
    attachments: [], made: { at: '2026-10-01T00:00:00Z' },
  };
  h20.store.publish(g20Base.key, r20);
  h20.t.onUsage(g20Base.key, { input_tokens: 500 }, g20Base.body, 500, ruleIdOf(r20));
  const g20Exact = makeShortDense(14, 'short-dense-20', new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), new Set([0]));
  assert.equal(g20Exact.key, g20Base.key);
  assert.equal(await h20.t.run(g20Exact.key, g20Exact.body, 5e5, false), null, 'R7-L1: exact 9/20 (45.0%, 9/10=90% asst) protected');

  // Exact 45% boundary on an 18-message span (keepHead=1, prefixLen=19 -> 9 assistant + 9 user):
  // All 9 user evicted + 1 assistant mutated -> 8/18 = 44.44% (< 45%) MUST be rejected (not protected)!
  // All 9 user evicted + 0 assistant mutated -> 9/18 = 50.0% (>= 45%) MUST be protected!
  const dir18 = tmp();
  const h18 = makeHarness(dir18, { hardCap: 50000 });
  const g18Base = makeShortDense(12, 'short-dense-18');
  const r18 = {
    keepHead: 1, prefixLen: 19, prefixCanon: RESUME2_CANON, geminiCanon: 2,
    prefixHash: resume2PrefixHash(g18Base.body.messages, 19, 1),
    media: resumeMediaDigests(g18Base.body.messages, 1, 19),
    prefixDigests: prefixDigestsOf(g18Base.body.messages, 19, 1),
    summary: 'span 18 summary', blocks: [{ tag: 'p', attrs: {}, items: ['x'] }],
    attachments: [], made: { at: '2026-10-01T00:00:00Z' },
  };
  h18.store.publish(g18Base.key, r18);
  h18.t.onUsage(g18Base.key, { input_tokens: 500 }, g18Base.body, 500, ruleIdOf(r18));
  const all9Users = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // 9/18 = 50% (>= 45%): protected below hardCap!
  const g18Pass = makeShortDense(14, 'short-dense-18', all9Users);
  assert.equal(g18Pass.key, g18Base.key);
  assert.equal(await h18.t.run(g18Pass.key, g18Pass.body, 5e5, false), null, 'R6-H4: 9/18 (50%) dense eviction protected');
  // 8/18 = 44.44% (< 45%, even with 8/9 = 88.9% assistant!): NOT protected (treated as rewind)!
  const g18Fail = makeShortDense(14, 'short-dense-18', all9Users, new Set([0]));
  assert.equal(g18Fail.key, g18Base.key);
  const r18Rewind = await h18.t.run(g18Fail.key, g18Fail.body, 5e5, false);
  assert.ok(r18Rewind && !r18Rewind.made.recoveredFrom, 'R6-H4: 8/18 (44.44% < 45%) rejected by exact ceil threshold');

  // R6-H5: Anonymous default-* recovery rolls back its newly created candidate on calibration failure without touching pre-existing anon rules!
  const dirAnon = tmp();
  const hAnon = makeHarness(dirAnon, { hardCap: 9000 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await hAnon.t.run(aKey, a1, 5e5, true);
  hAnon.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'anon calib fail' }).messages };
  assert.equal(await hAnon.t.ensureUnder(aKey, a2), null);
  const origWriteAnon = hAnon.t.writeCalibration.bind(hAnon.t);
  hAnon.t.writeCalibration = () => { hAnon.t.calibFailed = true; };
  assert.equal(await hAnon.t.ensureUnder(aKey, a2), null, 'R6-H5: anon recovery aborts on calibration failure');
  hAnon.t.writeCalibration = origWriteAnon;
  assert.equal(hAnon.store.rules(aKey).length, 1, 'R6-H5: failed anon candidate rolled back, pre-existing rule preserved');
  assert.equal(ruleIdOf(hAnon.store.rules(aKey)[0]), ruleIdOf(ra1));
  assert.equal(hAnon.store.matchAnyDetailed(a2.messages, aKey).hit, null, 'R6-H5: immediate rematch does not see failed anon candidate');
  const anonReload = new RuleStore(path.join(dirAnon, 'store'), () => {});
  assert.equal(anonReload.rules(aKey).length, 1, 'R6-H5: fresh reload does not see failed anon candidate');

  // R6-M1: Reusing an existing same-provenance candidate records its exact persisted digest so committed replay after interrupted cleanup succeeds!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1a = await hM1.t.run(kM1, cM1, 5e5, true);
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1a));
  const cM1Mut = claudeConv(35, { editAt: rM1a.keepHead + 3, editText: 'r6m1 reuse' });
  // Run one recovery to produce rM1b, then restore rM1a active & modify rM1b's persisted summary (different bytes, same prefix ID & recoveredFrom=rM1a!)
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  const rM1b = await hM1.t.ensureUnder(kM1, cM1Mut);
  assert.ok(rM1b);
  const bDisk = JSON.parse(fs.readFileSync(rM1b._file, 'utf8'));
  bDisk.summary = `${bDisk.header || ''}REUSED-EXISTING-GENERATION`;
  fs.writeFileSync(rM1b._file, JSON.stringify(bDisk));
  // Move rM1a back active and set calibration back to rM1a, then recover with unlink failure!
  fs.copyFileSync(path.join(dirM1, 'store', kM1, 'superseded', path.basename(rM1a._file)), rM1a._file);
  const hM1Reuse = makeHarness(dirM1, { hardCap: 9000 });
  hM1Reuse.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1a));
  // Force miss streak on cM1Mut by temporarily hiding rM1b from matching? No, test planSupersedeManifest + runOnce by calling on a fresh copy where rM1b is pre-seeded at exact candidateFile:
  const dirM1b = tmp();
  const hM1b = makeHarness(dirM1b, { hardCap: 9000 });
  const rM1a2 = await hM1b.t.run(kM1, cM1, 5e5, true);
  hM1b.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1a2));
  assert.equal(await hM1b.t.ensureUnder(kM1, cM1Mut), null);
  // Pre-seed exact same-provenance candidate file on disk RIGHT BEFORE 2nd ensureUnder publishes (simulating prior reuse):
  const origPre = hM1b.store.preflightSupersede.bind(hM1b.store);
  hM1b.store.preflightSupersede = (byKey) => {
    const res = origPre(byKey);
    fs.writeFileSync(path.join(dirM1b, 'store', kM1, path.basename(rM1b._file)), JSON.stringify(bDisk));
    return res;
  };
  const origClrM1 = hM1b.store.clearPendingRecovery.bind(hM1b.store);
  hM1b.store.clearPendingRecovery = () => false;
  const rReused = await hM1b.t.ensureUnder(kM1, cM1Mut);
  hM1b.store.clearPendingRecovery = origClrM1;
  assert.ok(rReused, 'R6-M1: same-provenance existing rule reused and committed');
  const sM1Reload = new RuleStore(path.join(dirM1b, 'store'), () => {});
  assert.equal(sM1Reload.reconcilePendingRecovery(kM1), true, 'R6-M1: committed replay matches reused persisted candidate digest');
  assert.ok(!fs.existsSync(path.join(dirM1b, 'store', kM1, 'PENDING_RECOVERY')));

  // R6-M2: Failed clearPendingRecovery on unrelated-existing-rule rejection invalidates cache and heals once unlink succeeds!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2 = claudeConv(20);
  const kM2 = sessionKey(cM2);
  const rM2 = await hM2.t.run(kM2, cM2, 5e5, true);
  hM2.t.onUsage(kM2, { input_tokens: 4000 }, cM2, 4000, ruleIdOf(rM2));
  const cM2Mut = claudeConv(35, { editAt: rM2.keepHead + 3, editText: 'r6m2 unrel' });
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  const origPubM2 = hM2.store.publish.bind(hM2.store);
  const origClrM2 = hM2.store.clearPendingRecovery.bind(hM2.store);
  hM2.store.publish = (sess, rule) => ({ ...rule, summary: 'pre-existing-other', made: { at: '2026-10-01T00:00:00Z' } });
  hM2.store.clearPendingRecovery = () => false;
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  assert.equal(hM2.store.unresolvedPending.has(kM2), true);
  assert.equal(hM2.store.cache.has(kM2), false, 'R6-M2: cache invalidated on failed rejection cleanup');
  hM2.store.publish = origPubM2;
  hM2.store.clearPendingRecovery = origClrM2;
  assert.equal(hM2.store.matchAnyDetailed(cM2.messages, kM2).ambiguous, false, 'R6-M2: healed automatically once unlink succeeded');

  // R6-M3: Malformed manifest with candidateFile overlapping a victim move is rejected fail-closed!
  const dirM3 = tmp();
  const sM3 = new RuleStore(path.join(dirM3, 'store'), () => {});
  const kM3 = `${SID}-3333333333`;
  const cid3 = sha('overlap-cand');
  const cFile3 = `000020-${cid3.slice(0, 16)}.json`;
  sM3.writePendingRecovery(kM3, {
    v: 2, txId: 'txm3', session: kM3, allowedKeys: [kM3], refId: sha('ref3'),
    candidateId: cid3, candidateSha256: sha('cb3'), candidateFile: cFile3,
    candidateExisted: false, candidateSupFile: `${cFile3.slice(0, -5)}.txm3.json`,
    moves: [{ key: kM3, kind: 'json', srcName: cFile3, dstName: `${cFile3.slice(0, -5)}.v.json`, sha256: sha('cb3') }],
  });
  assert.equal(sM3.reconcilePendingRecovery(kM3), false, 'R6-M3: candidate/victim overlap rejected fail-closed');

  // R6-M4: Missing planned sidecar between planning and strict supersedeRules execution fails cleanly and keeps victim active!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  const sidePath = `${rM4._file}.resume2`;
  fs.writeFileSync(sidePath, JSON.stringify({ v: 2, hash: rM4.prefixHash, media: rM4.media || [], digests: rM4.prefixDigests }));
  const planM4 = hM4.store.planSupersedeManifest(
    kM4, new Map([[kM4, new Set([ruleIdOf(rM4)])]]),
    `000030-${sha('c4m').slice(0, 16)}.json`, sha('c4m'), sha('c4m-b'), false, ruleIdOf(rM4), new Set([kM4]),
  );
  // Delete the planned sidecar right before execution!
  fs.rmSync(sidePath);
  const resM4 = hM4.store.supersedeRules(
    new Map([[kM4, new Set([ruleIdOf(rM4)])]]),
    planM4.plannedByKeySrc,
    { strictPlan: true, plannedMoves: planM4.tx.moves },
  );
  assert.equal(resM4.failed, 1, 'R6-M4: missing planned sidecar rejected by strict manifest execution');
  assert.ok(fs.existsSync(rM4._file), 'R6-M4: victim kept active when planned sidecar disappeared');
});

test('R7-H1/H2/H3 & R7-M1/M2/M3/M4: per-session calibration repair rehydrates & survives B write; late onUsage cannot regress B during unresolved cleanup; anon blocked superseded preflight prevents publish; uncommitted reused candidate verified; case-insensitive overlap rejected; preflight cooldown skips summarizer; summaryThinkingKeys fails closed when unresolved', async () => {
  // R7-H1: Valid calibration JSON with one invalid entry for Session A + PENDING_RECOVERY -> repair A -> write B -> A's live applied, persisted calibration, and 1st-miss guard all hold!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const cA = claudeConv(20);
  const kA = sessionKey(cA);
  const kB = `${SID}-bbbbbbbbbb`;
  const rA = await h1.t.run(kA, cA, 5e5, true);
  const planA = h1.store.planSupersedeManifest(
    kA, new Map([[kA, new Set([ruleIdOf(rA)])]]),
    `000030-${sha('cand-a').slice(0, 16)}.json`, sha('cand-a'), sha('cand-a-b'), false, ruleIdOf(rA), new Set([kA]),
  );
  h1.store.writePendingRecovery(kA, planA.tx);
  const calib1Path = path.join(dir1, 'store', CALIBRATION_FILE);
  fs.writeFileSync(calib1Path, JSON.stringify({ [kA]: { applied: 'corrupt-per-session-entry', scale: 1, at: Date.now() } }));
  const h1Boot = makeHarness(dir1, { hardCap: 9000 });
  h1Boot.t.onRequest(kA, cA, false);
  assert.equal(h1Boot.t.st(kA).calibProvisional, true, 'R7-H1: per-session invalid entry marks st(A) provisional');
  assert.equal(h1Boot.store.matchAnyDetailed(cA.messages, kA).ambiguous, true);
  // Repair A's entry on disk, reconcile A, then write unrelated B!
  fs.writeFileSync(calib1Path, JSON.stringify({ [kA]: { applied: ruleIdOf(rA), scale: 1, at: Date.now() } }));
  assert.equal(h1Boot.store.matchAnyDetailed(cA.messages, kA).ambiguous, false);
  h1Boot.t.saveCalibration(kB, { scale: 1, applied: sha('rule-b-r7') });
  const calib1Disk = JSON.parse(fs.readFileSync(calib1Path, 'utf8'));
  assert.equal(calib1Disk[kA]?.applied, ruleIdOf(rA), 'R7-H1: B write did NOT overwrite repaired A with stale malformed entry');
  assert.equal(h1Boot.t.st(kA).applied, ruleIdOf(rA), 'R7-H1: live st(A) rehydrated repaired applied rule');
  const cAMut = claudeConv(35, { editAt: rA.keepHead + 3, editText: 'r7-h1 miss' });
  assert.equal(await h1Boot.t.ensureUnder(kA, cAMut), null, 'R7-H1: 1st-miss stack guard still holds after repair');
  assert.equal(h1Boot.t.st(kA).refMisses, 1);

  // R7-H2: Older in-flight Q1 onUsage(A) arriving while committed B's journal unlink is failing MUST NOT regress s.applied back to A!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const c2 = claudeConv(20);
  const k2 = sessionKey(c2);
  const r2a = await h2.t.run(k2, c2, 5e5, true);
  const q1Seq = ++h2.t._reqSeq;
  h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a), { requestSeq: q1Seq });
  const c2Mut = claudeConv(35, { editAt: r2a.keepHead + 3, editText: 'r7-h2 edit' });
  assert.equal(await h2.t.ensureUnder(k2, c2Mut), null);
  const origClr2 = h2.store.clearPendingRecovery.bind(h2.store);
  h2.store.clearPendingRecovery = () => false;
  const r2b = await h2.t.ensureUnder(k2, c2Mut);
  assert.ok(r2b);
  assert.equal(h2.store.unresolvedPending.has(k2), true);
  // Late Q1 response (older sequence!) arrives under A while k2 is unresolved!
  h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a), { requestSeq: q1Seq });
  assert.equal(h2.t.st(k2).applied, ruleIdOf(r2b), 'R7-H2: late onUsage(A) did NOT regress live applied from B');
  h2.store.clearPendingRecovery = origClr2;
  assert.equal(h2.store.matchAnyDetailed(c2Mut.messages, k2).ambiguous, false);
  assert.equal(h2.t.st(k2).applied, ruleIdOf(r2b), 'R7-H2: live applied still B after cleanup heals');
  const calib2Disk = JSON.parse(fs.readFileSync(path.join(dir2, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(calib2Disk[k2]?.applied, ruleIdOf(r2b), 'R7-H2: persisted calibration still B');

  // R7-H3 + R7-M3: Anonymous recovery with blocked `superseded` file aborts at preflight BEFORE calling summarizer, sets cooldown, and never exposes B!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  h3.t.retryMs = 60_000;
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await h3.t.run(aKey, a1, 5e5, true);
  h3.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  // Block `<anonDir>/superseded` with a regular file!
  fs.writeFileSync(path.join(dir3, 'store', aKey, 'superseded'), 'not a dir');
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'anon blocked sup' }).messages };
  assert.equal(await h3.t.ensureUnder(aKey, a2), null);
  let anonCompactCalls = 0;
  const origAnonComp = h3.t.compact;
  h3.t.compact = async (args) => { anonCompactCalls++; return origAnonComp(args); };
  assert.equal(await h3.t.ensureUnder(aKey, a2), null, 'R7-H3: anon blocked superseded refused pre-publish');
  h3.logs.length = 0;
  assert.equal(await h3.t.ensureUnder(aKey, a2), null, 'R7-M3: cooldown blocks repeat attempt');
  assert.ok(h3.logs.some((l) => l.includes('skipping repeated hard-cap stack recovery')), 'R8-L1: 2nd attempt hit explicit cooldown (not merely repeated preflight)');
  assert.equal(anonCompactCalls, 0, 'R7-H3/M3: pre-summarizer preflight + cooldown avoided calling summarizer');
  assert.equal(h3.store.rules(aKey).length, 1, 'R7-H3: only original anon rule active; B never published');
  assert.equal(h3.store.matchAnyDetailed(a2.messages, aKey).hit, null, 'R7-H3: immediate rematch cannot see B');
  assert.equal(new RuleStore(path.join(dir3, 'store'), () => {}).rules(aKey).length, 1, 'R7-H3: fresh reload cannot see B');

  // R7-M1: Uncommitted replay with `candidateExisted: true` verifies reused candidate and fails closed if tampered/missing!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1 = await hM1.t.run(kM1, cM1, 5e5, true);
  const reusedCandId = sha('reused-uncomm');
  const reusedFile = `000030-${reusedCandId.slice(0, 16)}.json`;
  const reusedTx = {
    v: 2, txId: 'txm1u', session: kM1, allowedKeys: [kM1], refId: ruleIdOf(rM1),
    candidateId: reusedCandId, candidateSha256: sha('expected-reused-bytes'),
    candidateFile: reusedFile, candidateExisted: true, candidateSupFile: `${reusedFile.slice(0, -5)}.txm1u.json`,
    moves: [],
  };
  hM1.store.writePendingRecovery(kM1, reusedTx);
  // Missing reused pre-existing candidate -> MUST fail closed!
  const sM1Miss = new RuleStore(path.join(dirM1, 'store'), () => {});
  assert.equal(sM1Miss.reconcilePendingRecovery(kM1), false, 'R7-M1: uncommitted missing reused candidate fails closed');
  assert.ok(fs.existsSync(path.join(dirM1, 'store', kM1, 'PENDING_RECOVERY')));

  // R7-M2 + R8-L1: Case-insensitive alias overlap between candidateFile and victim move is rejected by malformed-manifest validation!
  const dirM2 = tmp();
  const m2Logs = [];
  const sM2 = new RuleStore(path.join(dirM2, 'store'), (m) => m2Logs.push(m));
  const kM2 = `${SID}-4444444444`;
  const cid2 = 'abcdef0123456789'.repeat(4);
  const cFileLower = `000020-${cid2.slice(0, 16)}.json`;
  const cFileUpper = `000020-${cid2.slice(0, 16).toUpperCase()}.json`;
  sM2.writePendingRecovery(kM2, {
    v: 2, txId: 'txm2ci', session: kM2, allowedKeys: [kM2], refId: sha('refm2'),
    candidateId: cid2, candidateSha256: sha('cbm2'), candidateFile: cFileLower,
    candidateExisted: false, candidateSupFile: `${cFileLower.slice(0, -5)}.txm2ci.json`,
    moves: [{ key: kM2, kind: 'json', srcName: cFileUpper, dstName: `${cFileLower.slice(0, -5)}.v.json`, sha256: sha('cbm2') }],
  });
  assert.equal(sM2.reconcilePendingRecovery(kM2), false, 'R7-M2: case-insensitive candidate/victim alias rejected fail-closed');
  assert.ok(m2Logs.some((l) => l.includes('malformed PENDING_RECOVERY')), 'R8-L1: rejected specifically by manifest schema validation');

  // R7-M4: summaryThinkingKeys returns null in strict mode and marks frozen in partial mode while directory is unresolved!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  assert.equal(hM4.store.addSig(rM4, `${'d'.repeat(32)}:${'4'.repeat(16)}`), true);
  // Plant malformed PENDING_RECOVERY so kM4 is unresolved!
  fs.writeFileSync(path.join(dirM4, 'store', kM4, 'PENDING_RECOVERY'), '{bad');
  const sM4Unres = new RuleStore(path.join(dirM4, 'store'), () => {});
  assert.equal(sM4Unres.summaryThinkingKeys(kM4), null, 'R7-M4: strict summaryThinkingKeys fails closed when dir unresolved');
  const partialKeys = sM4Unres.summaryThinkingKeys(kM4, { partial: true });
  assert.equal(partialKeys.frozen, true, 'R7-M4: partial summaryThinkingKeys marks result frozen when dir unresolved');
});

test('R8-H1/H2 & R8-M1/M2/M3/M4: anon candidate rollback failure stays durably fail-closed; B-first init + repaired A first trusted hook preserves A; thrown publish cooldown & post-write cleanup; missing applied rule late onUsage null-safe; hydration failure preserves Claude ambiguity; candidate sidecars swept on interruption', async () => {
  // R8-H1: Anonymous recovery passes preflight, fails calibration, AND fails candidate retirement -> durable PENDING_RECOVERY holds fail-closed immediately AND across restart, then heals when fault clears!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await h1.t.run(aKey, a1, 5e5, true);
  h1.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'anon rb fail' }).messages };
  assert.equal(await h1.t.ensureUnder(aKey, a2), null);
  const origWrite1 = h1.t.writeCalibration.bind(h1.t);
  const origSup1 = h1.store.supersedeRules.bind(h1.store);
  h1.t.writeCalibration = () => { h1.t.calibFailed = true; };
  h1.store.supersedeRules = () => ({ retired: 0, failed: 1, rollbackFailed: 0, movedRecords: [] });
  assert.equal(await h1.t.ensureUnder(aKey, a2), null);
  h1.t.writeCalibration = origWrite1;
  h1.store.supersedeRules = origSup1;
  assert.equal(h1.store.unresolvedPending.has(aKey), true, 'R8-H1: unresolvedPending retained after anon rollback failure');
  assert.ok(fs.existsSync(path.join(dir1, 'store', aKey, 'PENDING_RECOVERY')), 'R8-H1: durable candidate-only PENDING_RECOVERY kept on disk');
  // Simulate transient fault persisting via blocked moveExclusive -> immediate rematch AND fresh store MUST fail closed without exposing B!
  const origMove1 = h1.store.moveExclusive.bind(h1.store);
  h1.store.moveExclusive = () => { throw new Error('transient EIO'); };
  const immMatch = h1.store.matchAnyDetailed(a2.messages, aKey);
  assert.equal(immMatch.ambiguous, true, 'R8-H1: immediate rematch fails closed while rollback fault persists');
  assert.equal(immMatch.hit, null);
  assert.equal(h1.store.publish(aKey, { ...ra1, prefixLen: ra1.prefixLen + 4, prefixHash: sha('dep-anon') }), null, 'R8-H1: dependent publication refused while unresolved');
  h1.store.moveExclusive = origMove1;
  // Fresh process after transient fault clears rolls back uncommitted anon candidate B and leaves pre-existing ra1 active!
  const s1Fresh = new RuleStore(path.join(dir1, 'store'), () => {});
  const freshRules = s1Fresh.rules(aKey);
  assert.equal(freshRules.length, 1, 'R8-H1: fresh reload rolled back uncommitted anon candidate B');
  assert.equal(ruleIdOf(freshRules[0]), ruleIdOf(ra1), 'R8-H1: pre-existing anon rule untouched');
  assert.equal(s1Fresh.matchAnyDetailed(a2.messages, aKey).hit, null, 'R8-H1: B absent from fresh-process matching');
  assert.ok(!fs.existsSync(path.join(dir1, 'store', aKey, 'PENDING_RECOVERY')));

  // R8-H2: Session B initializes calibration while A has invalid entry -> A is repaired BEFORE its first request -> A's first request carries genuine trusted SessionStart hook -> live state, map, disk, and fresh Trigger's 1st-miss guard ALL preserve A!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const hookOpener = '<system-reminder>\nSessionStart:startup hook success: [agent-hub] This session is already on the hub as "hub-r8-agent"\n</system-reminder>\nTask.';
  const cA = claudeConv(20, { firstText: hookOpener });
  const kA = sessionKey(cA);
  const kB = `${SID}-bbbbbbbbbb`;
  const rA = await h2.t.run(kA, cA, 5e5, true);
  const calib2Path = path.join(dir2, 'store', CALIBRATION_FILE);
  fs.writeFileSync(calib2Path, JSON.stringify({
    [kA]: { applied: 'invalid-before-repair', scale: 1, at: Date.now() },
    [kB]: { applied: sha('rule-b-init'), scale: 1, at: Date.now() },
  }));
  const h2Boot = makeHarness(dir2, { hardCap: 9000 });
  // B initializes calibration map first (st(A) does NOT exist yet!).
  assert.equal(h2Boot.t.st(kB).applied, sha('rule-b-init'));
  assert.equal(h2Boot.t.state.has(kA), false);
  // Repair A's calibration entry on disk BEFORE A's first request arrives!
  fs.writeFileSync(calib2Path, JSON.stringify({
    [kA]: { applied: ruleIdOf(rA), scale: 1, at: Date.now() },
    [kB]: { applied: sha('rule-b-init'), scale: 1, at: Date.now() },
  }));
  // Send A's first request with trusted SessionStart hook!
  h2Boot.t.onRequest(kA, cA, false);
  assert.equal(h2Boot.t.st(kA).hubName, 'hub-r8-agent');
  assert.equal(h2Boot.t.st(kA).applied, ruleIdOf(rA), 'R8-H2: st(A) initialized with repaired applied rule');
  assert.equal(h2Boot.t.calibration().get(kA)?.applied, ruleIdOf(rA), 'R8-H2: calibration map preserved repaired applied rule');
  const calib2Disk = JSON.parse(fs.readFileSync(calib2Path, 'utf8'));
  assert.equal(calib2Disk[kA]?.applied, ruleIdOf(rA), 'R8-H2: disk calibration preserved repaired applied rule after hubName save');
  const h2Fresh = makeHarness(dir2, { hardCap: 9000 });
  const cAMut = claudeConv(35, { firstText: hookOpener, editAt: rA.keepHead + 3, editText: 'r8-h2 miss' });
  assert.equal(await h2Fresh.t.ensureUnder(kA, cAMut), null, 'R8-H2: fresh Trigger 1st-miss guard holds');
  assert.equal(h2Fresh.t.st(kA).refMisses, 1);

  // R8-M1: Thrown publication sets cooldown (before write) AND keeps PENDING_RECOVERY fail-closed when fault happens after candidate write!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  hM1.t.retryMs = 60_000;
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1 = await hM1.t.run(kM1, cM1, 5e5, true);
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1));
  const cM1Mut = claudeConv(35, { editAt: rM1.keepHead + 3, editText: 'r8m1 throw' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  // Case A: throw BEFORE candidate installation (e.g. SUBSTITUTED dir blocker) -> sets cooldown!
  const origPubM1 = hM1.store.publish.bind(hM1.store);
  hM1.store.publish = () => { throw new Error('simulated EISDIR on SUBSTITUTED'); };
  await assert.rejects(() => hM1.t.ensureUnder(kM1, cM1Mut), /EISDIR/);
  hM1.store.publish = origPubM1;
  let compCallsM1 = 0;
  const origCompM1 = hM1.t.compact;
  hM1.t.compact = async (args) => { compCallsM1++; return origCompM1(args); };
  hM1.logs.length = 0;
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  assert.equal(compCallsM1, 0, 'R8-M1: cooldown skipped summarizer after thrown publish');
  assert.ok(hM1.logs.some((l) => l.includes('skipping repeated hard-cap stack recovery')));
  hM1.t.compact = origCompM1;
  // Case B: throw AFTER candidate file was installed -> keeps PENDING_RECOVERY and rolls candidate back on next reload!
  hM1.t.st(kM1).failedRecovery = null;
  hM1.store.publish = (sess, rule, opts) => { origPubM1(sess, rule, opts); throw new Error('post-write cache error'); };
  await assert.rejects(() => hM1.t.ensureUnder(kM1, cM1Mut), /post-write cache error/);
  hM1.store.publish = origPubM1;
  assert.ok(fs.existsSync(path.join(dirM1, 'store', kM1, 'PENDING_RECOVERY')), 'R8-M1: PENDING_RECOVERY preserved after post-write publish throw');
  assert.equal(hM1.store.unresolvedPending.has(kM1), true);
  const sM1After = new RuleStore(path.join(dirM1, 'store'), () => {});
  assert.equal(sM1After.rules(kM1).length, 1, 'R8-M1: reload rolled back candidate from thrown post-write publish');
  assert.equal(ruleIdOf(sM1After.rules(kM1)[0]), ruleIdOf(rM1));

  // R8-M2: Older late onUsage with an unavailable applied rule does NOT throw TypeError and retains newer applied ID!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2 = claudeConv(20);
  const kM2 = sessionKey(cM2);
  const rM2a = await hM2.t.run(kM2, cM2, 5e5, true);
  const missingNewerId = sha('missing-newer-rule');
  hM2.t.st(kM2).applied = missingNewerId;
  hM2.t.st(kM2).appliedSeq = 10;
  hM2.t.st(kM2).appliedAt = Date.now();
  assert.doesNotThrow(() => hM2.t.onUsage(kM2, { input_tokens: 4000 }, cM2, 4000, ruleIdOf(rM2a), { requestSeq: 2, start: false }));
  assert.equal(hM2.t.st(kM2).applied, missingNewerId, 'R8-M2: late onUsage with missing old rule stayed null-safe and kept newer applied ID');

  // R8-M3 + R9-L1: Failed hydration of a demonstrably matching shorter cross-conversation fallback preserves accumulated Claude media-marker ambiguity!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 500 });
  const imgA = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFB' } };
  const imgB = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QkJC' } };
  // Place image/marker at message 14 (AFTER the shorter fallback's cut!) so the shorter cross-conversation rule matches independently!
  const mkMedia = (imgBlock, sid = SID) => {
    const b = claudeConv(24, { sid });
    b.messages[14] = msg('user', [imgBlock, { type: 'text', text: 'inspect img' }]);
    return b;
  };
  const bA3 = mkMedia(imgA);
  const bB3 = mkMedia(imgB);
  const k3 = sessionKey(bA3);
  await hM3.t.run(k3, bA3, 5e5, true);
  await hM3.t.run(k3, bB3, 5e5, true);
  // Plant a shorter exact rule (prefixLen <= 12, strictly before msg 14!) in another conversation directory!
  const bOther = claudeConv(10, { sid: FORK_SID });
  const kOther = sessionKey(bOther);
  const rOther = await hM3.t.run(kOther, bOther, 5e5, true);
  assert.ok(rOther.prefixLen < 14, `shorter fallback cut (${rOther.prefixLen}) precedes divergent msg 14`);
  const MARK = '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]';
  const bMark = mkMedia({ type: 'text', text: MARK });
  // First prove the shorter fallback independently matches bMark before dehydration!
  const preHydrate = hM3.store.matchAnyDetailed(bMark.messages, k3);
  assert.equal(ruleIdOf(preHydrate.hit?.rule), ruleIdOf(rOther), 'R9-L1: shorter fallback demonstrably matches before hydration failure');
  assert.equal(preHydrate.ambiguous, true);
  // Now dehydrate rOther, remove its file so hydrate() genuinely fails, and assert hydrate() was called & ambiguity preserved!
  rOther._dehydrated = true;
  fs.rmSync(rOther._file);
  let hydrateCalls = 0;
  const origHydrate = hM3.store.hydrate.bind(hM3.store);
  hM3.store.hydrate = (rule, sess) => { hydrateCalls++; return origHydrate(rule, sess); };
  const m3 = hM3.store.matchAnyDetailed(bMark.messages, k3);
  assert.equal(hydrateCalls, 1, 'R9-L1: hydrate() was actually invoked on the shorter fallback');
  assert.equal(m3.hit, null);
  assert.equal(m3.ambiguous, true, 'R8-M3: failed hydration preserved accumulated Claude ambiguity');

  // R8-M4: Interrupted candidate rollback sweeps orphaned candidate sidecars/sigs even after candidate JSON is already absent!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  const candId4 = sha('r8m4-cand');
  const candFile4 = `000030-${candId4.slice(0, 16)}.json`;
  const candSup4 = `${candFile4.slice(0, -5)}.txm4.json`;
  const orphanSide = `${candFile4}.resume2`;
  const orphanSig = `${candFile4}.abcdef0123456789.sigs`;
  const kDir4 = path.join(dirM4, 'store', kM4);
  fs.writeFileSync(path.join(kDir4, orphanSide), JSON.stringify({ v: 2, hash: sha('h'), media: [] }));
  fs.writeFileSync(path.join(kDir4, orphanSig), `${'e'.repeat(32)}:${'5'.repeat(16)}\n`);
  hM4.store.writePendingRecovery(kM4, {
    v: 2, txId: 'txm4', session: kM4, allowedKeys: [kM4], refId: ruleIdOf(rM4),
    candidateId: candId4, candidateSha256: sha('cb4'), candidateFile: candFile4,
    candidateExisted: false, candidateSupFile: candSup4, moves: [],
  });
  const sM4Reload = new RuleStore(path.join(dirM4, 'store'), () => {});
  assert.equal(sM4Reload.reconcilePendingRecovery(kM4), true, 'R8-M4: swept orphaned candidate sidecars cleanly');
  assert.ok(!fs.existsSync(path.join(kDir4, orphanSide)) && !fs.existsSync(path.join(kDir4, orphanSig)), 'R8-M4: active dir has zero orphaned candidate sidecars/sigs');
  assert.ok(fs.existsSync(path.join(kDir4, 'superseded', `${candSup4}.resume2`)), 'R8-M4: orphaned sidecar moved to superseded/ with matching stem');
  assert.ok(fs.existsSync(path.join(kDir4, 'superseded', `${candSup4}.abcdef0123456789.sigs`)), 'R8-M4: orphaned sig moved to superseded/');
});

test('R9-H1/H2 & R9-M1/M2/M3/M4: thrown publish non-ENOENT stat retains WAL & post-replay cooldown holds; provisional onUsage cannot replace repaired R2; exact-file anon rollback preserves alt-named same-ID rule; calibration refresh error holds write; failed hard-link cleanup propagates rollbackFailed', async () => {
  // R9-H1 + R9-M1: Post-write publish throw where candidate stat fails (non-ENOENT!) retains PENDING_RECOVERY, fails closed,
  // rolls back B on replay, AND preserves pre-activation ruleSetSig so the next over-cap request hits cooldown!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  h1.t.retryMs = 60_000;
  const c1 = claudeConv(20);
  const k1 = sessionKey(c1);
  const r1 = await h1.t.run(k1, c1, 5e5, true);
  h1.t.onUsage(k1, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r1));
  const c1Mut = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'r9h1 edit' });
  assert.equal(await h1.t.ensureUnder(k1, c1Mut), null);
  const origPub1 = h1.store.publish.bind(h1.store);
  const origLstat = fs.lstatSync;
  let injectedFile = null;
  h1.store.publish = (sess, rule, opts) => {
    const p = origPub1(sess, rule, opts);
    injectedFile = p._file;
    throw new Error('post-write fault');
  };
  // Simulate transient EIO on lstatSync of the newly written candidate inside the catch handler AND immediate rematch!
  let failStat = true;
  let catchHandlerStatHits = 0;
  let rematchPhase = false;
  fs.lstatSync = (p, ...rest) => {
    if (failStat && injectedFile && p === injectedFile) {
      if (!rematchPhase) catchHandlerStatHits++;
      throw Object.assign(new Error('transient EIO'), { code: 'EIO' });
    }
    return origLstat.call(fs, p, ...rest);
  };
  try {
    await assert.rejects(() => h1.t.ensureUnder(k1, c1Mut), /post-write fault/);
    assert.ok(catchHandlerStatHits >= 1, 'R10-L1: publish exception handler itself invoked lstatSync on candidate and hit EIO');
    assert.ok(fs.existsSync(path.join(dir1, 'store', k1, 'PENDING_RECOVERY')), 'R9-H1: non-ENOENT stat retained PENDING_RECOVERY');
    assert.equal(h1.store.unresolvedPending.has(k1), true, 'R9-H1: session marked unresolved');
    // Immediate matching while stat fault persists MUST fail closed (ambiguous=true, hit=null)!
    rematchPhase = true;
    const blockedMatch = h1.store.matchAnyDetailed(c1Mut.messages, k1);
    assert.equal(blockedMatch.ambiguous, true, 'R9-H1: immediate matching fails closed while candidate stat fault persists');
    assert.equal(blockedMatch.hit, null);
  } finally {
    failStat = false;
    fs.lstatSync = origLstat;
    h1.store.publish = origPub1;
  }
  // Fault cleared: replay reconciles cleanly (rolling back uncommitted B and restoring active set to r1), then next over-cap request hits cooldown!
  assert.equal(h1.store.reconcilePendingRecovery(k1), true);
  assert.equal(h1.store.rules(k1).length, 1);
  assert.equal(ruleIdOf(h1.store.rules(k1)[0]), ruleIdOf(r1));
  let compCalls1 = 0;
  const origComp1 = h1.t.compact;
  h1.t.compact = async (args) => { compCalls1++; return origComp1(args); };
  h1.logs.length = 0;
  assert.equal(await h1.t.ensureUnder(k1, c1Mut), null);
  assert.equal(compCalls1, 0, 'R9-M1: pre-activation ruleSetSig cooldown skipped summarizer after replay');
  assert.ok(h1.logs.some((l) => l.includes('skipping repeated hard-cap stack recovery')));

  // R9-H2: Older-rule onUsage(R1) during provisional calibration (malformed entry, no journal) MUST NOT replace repaired R2!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 15000 });
  const c2a = claudeConv(15);
  const k2 = sessionKey(c2a);
  const r2a = await h2.t.run(k2, c2a, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 2000 }, c2a, 2000, ruleIdOf(r2a));
  const c2b = claudeConv(32);
  const r2b = await h2.t.run(k2, c2b, 5e5, true);
  const calib2Path = path.join(dir2, 'store', CALIBRATION_FILE);
  fs.writeFileSync(calib2Path, JSON.stringify({ [k2]: { applied: 'malformed-entry', scale: 1, at: Date.now() } }));
  const h2Boot = makeHarness(dir2, { hardCap: 15000 });
  assert.equal(h2Boot.t.st(k2).calibProvisional, true);
  // Deliver usage under older matching rule R1 while k2 is provisional!
  const c2MidEdit = claudeConv(38, { editAt: r2a.prefixLen + 3, editText: 'mid edit' });
  h2Boot.t.onUsage(k2, { input_tokens: 3000 }, c2MidEdit, 3000, ruleIdOf(r2a), { start: false });
  assert.equal(h2Boot.t.st(k2).applied, null, 'R9-H2: provisional onUsage(R1) did NOT install R1 over unknown authoritative stack');
  assert.equal(await h2Boot.t.run(k2, c2MidEdit, 5e5, true), null, 'R9-H2: provisional compaction refused before calibration repair');
  // Repair calibration entry to R2!
  fs.writeFileSync(calib2Path, JSON.stringify({ [k2]: { applied: ruleIdOf(r2b), scale: 1, at: Date.now() } }));
  assert.equal(h2Boot.t.st(k2).applied, ruleIdOf(r2b), 'R9-H2: live st(k2) rehydrated repaired R2');
  // Subsequent unrelated write keeps R2 on disk, 1st-miss guard holds against R2, and restart loads R2!
  h2Boot.t.saveCalibration(`${SID}-eeeeeeeeee`, { scale: 1, applied: sha('other') });
  const calib2After = JSON.parse(fs.readFileSync(calib2Path, 'utf8'));
  assert.equal(calib2After[k2]?.applied, ruleIdOf(r2b), 'R9-H2: repaired R2 persisted on disk');
  assert.equal(await h2Boot.t.ensureUnder(k2, c2MidEdit), null, 'R9-H2: 1st-miss stack guard holds against R2');
  assert.equal(h2Boot.t.st(k2).refMisses, 1);
  const h2Restart = makeHarness(dir2, { hardCap: 15000 });
  assert.equal(h2Restart.t.st(k2).applied, ruleIdOf(r2b), 'R9-H2: restart preserves repaired R2');

  // R9-M2: Anonymous candidate rollback by exact canonical path preserves a differently named pre-existing rule with the SAME rule ID!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await hM2.t.run(aKey, a1, 5e5, true);
  hM2.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'anon alt-name' }).messages };
  // Run recovery once on a scratch copy to know the exact candidate JSON, then plant it under an ALTERNATIVE filename in dirM2!
  const dirProbe = tmp();
  const hProbe = makeHarness(dirProbe, { hardCap: 9000 });
  const rp1 = await hProbe.t.run(aKey, a1, 5e5, true);
  hProbe.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rp1));
  await hProbe.t.ensureUnder(aKey, a2);
  const rp2 = await hProbe.t.ensureUnder(aKey, a2);
  const altPreExisting = path.join(dirM2, 'store', aKey, 'imported-legacy-copy.json');
  const altObj = JSON.parse(fs.readFileSync(rp2._file, 'utf8'));
  altObj.summary = `${altObj.header || ''}IMPORTED-ALT-COPY`;
  fs.writeFileSync(altPreExisting, JSON.stringify(altObj));
  hM2.store.cache.delete(aKey);
  // Make recovery attempt fail calibration so rollbackActivation runs for the newly created canonical file ONLY!
  // Force miss on ra1 (altPreExisting matches a2 only? Wait: to trigger recovery, plant altPreExisting right BEFORE publish via preflight hook, simulating an unrelated same-ID copy in the shared anon dir).
  fs.rmSync(altPreExisting);
  hM2.store.cache.delete(aKey);
  assert.equal(await hM2.t.ensureUnder(aKey, a2), null);
  const origEnsureM2 = hM2.store.ensureRealDir.bind(hM2.store);
  hM2.store.ensureRealDir = (...args) => {
    const out = origEnsureM2(...args);
    if (!fs.existsSync(altPreExisting)) {
      fs.writeFileSync(altPreExisting, JSON.stringify(altObj));
      hM2.store.cache.delete(aKey);
    }
    return out;
  };
  const origWriteM2 = hM2.t.writeCalibration.bind(hM2.t);
  hM2.t.writeCalibration = () => { hM2.t.calibFailed = true; };
  assert.equal(await hM2.t.ensureUnder(aKey, a2), null);
  hM2.t.writeCalibration = origWriteM2;
  hM2.store.ensureRealDir = origEnsureM2;
  assert.ok(fs.existsSync(altPreExisting), 'R9-M2: pre-existing differently named rule with same ID preserved untouched');
  assert.ok(!fs.existsSync(path.join(dirM2, 'store', aKey, path.basename(rp2._file))), 'R9-M2: newly created canonical candidate moved to superseded/');

  // R9-M3: Calibration refresh read failure holds unrelated B's write instead of clobbering disk with cached malformed A!
  const dirM3 = tmp();
  const calibM3Path = path.join(dirM3, 'store', CALIBRATION_FILE);
  fs.mkdirSync(path.join(dirM3, 'store'), { recursive: true });
  const kAM3 = `${SID}-1111111111`;
  const kBM3 = `${SID}-2222222222`;
  fs.writeFileSync(calibM3Path, JSON.stringify({ [kAM3]: { applied: 'malformed-m3', scale: 1, at: Date.now() } }));
  const hM3c = makeHarness(dirM3, { hardCap: 9000 });
  hM3c.t.calibration();
  assert.equal(hM3c.t.preservedRawCalib.has(kAM3), true);
  // Repair A on disk, then simulate a transient read error on calibration.json during B's save!
  const repairedJson = JSON.stringify({ [kAM3]: { applied: sha('repaired-a'), scale: 1, at: Date.now() } });
  fs.writeFileSync(calibM3Path, repairedJson);
  const origReadFile = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === calibM3Path) throw Object.assign(new Error('transient read EIO'), { code: 'EIO' });
    return origReadFile.call(fs, p, ...rest);
  };
  try {
    hM3c.t.saveCalibration(kBM3, { scale: 1, applied: sha('b-rule') });
  } finally {
    fs.readFileSync = origReadFile;
  }
  assert.equal(hM3c.t.calibFailed, true, 'R9-M3: failed refresh held calibration write');
  assert.equal(hM3c.t.calibDirty, true, 'R9-M3: unrelated dirty update retained for retry');
  assert.equal(fs.readFileSync(calibM3Path, 'utf8'), repairedJson, 'R9-M3: repaired calibration on disk was NOT overwritten with stale malformed entry');
  // Once transient read fault clears, flush() persists BOTH repaired A and retained dirty B!
  hM3c.t.flush();
  const afterFlushM3 = JSON.parse(fs.readFileSync(calibM3Path, 'utf8'));
  assert.equal(afterFlushM3[kAM3]?.applied, sha('repaired-a'), 'R9-M3: repaired A preserved after retry flush');
  assert.equal(afterFlushM3[kBM3]?.applied, sha('b-rule'), 'R9-M3: retained dirty B persisted after retry flush');

  // R9-M4: Failed hard-link cleanup after unlinkSync(src) failure propagates rollbackFailed > 0 and invalidates cache!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = () => { throw Object.assign(new Error('forced unlink failure'), { code: 'EPERM' }); };
  let supRes;
  try {
    supRes = hM4.store.supersedeRules(new Map([[kM4, new Set([ruleIdOf(rM4)])]]));
  } finally {
    fs.unlinkSync = origUnlink;
  }
  assert.equal(supRes.failed, 1);
  assert.ok(supRes.rollbackFailed >= 1, 'R9-M4: failed hard-link cleanup propagated rollbackFailed > 0');
  assert.equal(hM4.store.cache.has(kM4), false, 'R9-M4: cache invalidated on hard-link cleanup failure');
});

test('R10-H1/H2 & R10-M1/M2: transient calibration read EIO preserves R2 on trusted hub save; non-ENOENT pending stat preserves dormant entry; cache miss during publish keeps live WAL; conflicting same-ID alt file rejects activation without touching alt file', async () => {
  // R10-H1: One-shot EIO on initial calibration.json read during 1st trusted-hook request followed by successful saveCalibration read MUST preserve R2!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 15000 });
  const trustedHookOpener = '<system-reminder>\nSessionStart:startup hook success: [agent-hub] This session is already on the hub as "hub-r10"\n</system-reminder>\nTask.';
  const c1a = claudeConv(15, { firstText: trustedHookOpener });
  const k1 = sessionKey(c1a);
  const r1a = await h1.t.run(k1, c1a, 5e5, true);
  h1.t.onUsage(k1, { input_tokens: 2000 }, c1a, 2000, ruleIdOf(r1a));
  const c1b = claudeConv(32, { firstText: trustedHookOpener });
  const r1b = await h1.t.run(k1, c1b, 5e5, true);
  h1.t.onUsage(k1, { input_tokens: 4000 }, c1b, 3000, ruleIdOf(r1b));
  const calib1Path = path.join(dir1, 'store', CALIBRATION_FILE);
  assert.equal(JSON.parse(fs.readFileSync(calib1Path, 'utf8'))[k1]?.applied, ruleIdOf(r1b));
  const h1Boot = makeHarness(dir1, { hardCap: 15000 });
  const origRead1 = fs.readFileSync;
  let failCalibOnce = true;
  fs.readFileSync = (p, ...rest) => {
    if (failCalibOnce && p === calib1Path) {
      failCalibOnce = false;
      throw Object.assign(new Error('one-shot calibration EIO'), { code: 'EIO' });
    }
    return origRead1.call(fs, p, ...rest);
  };
  const c1MidEdit = claudeConv(38, { firstText: trustedHookOpener, editAt: r1a.prefixLen + 3, editText: 'r10h1 mid edit' });
  try {
    h1Boot.t.onRequest(k1, c1MidEdit, false);
  } finally {
    fs.readFileSync = origRead1;
  }
  assert.equal(h1Boot.t.st(k1).applied, ruleIdOf(r1b), 'R10-H1: live state rehydrated authoritative R2');
  assert.equal(h1Boot.t.calibration().get(k1)?.applied, ruleIdOf(r1b), 'R10-H1: in-memory map kept R2');
  const calib1After = JSON.parse(fs.readFileSync(calib1Path, 'utf8'));
  assert.equal(calib1After[k1]?.applied, ruleIdOf(r1b), 'R10-H1: on-disk calibration preserved R2 (NOT overwritten with null)');
  assert.equal(calib1After[k1]?.hubName, 'hub-r10', 'R10-H1: trusted hubName merged alongside preserved R2');
  assert.equal(await h1Boot.t.ensureUnder(k1, c1MidEdit), null, 'R10-H1: 1st-miss stack guard holds against R2');
  assert.equal(h1Boot.t.st(k1).refMisses, 1);
  const h1Restart = makeHarness(dir1, { hardCap: 15000 });
  assert.equal(h1Restart.t.st(k1).applied, ruleIdOf(r1b), 'R10-H1: fresh restart preserves R2');

  // R10-H2: Non-ENOENT metadata failure on dormant 35-day-old pending journal preserves calibration entry so replay keeps committed candidate!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const c2 = claudeConv(20);
  const k2 = sessionKey(c2);
  const r2a = await h2.t.run(k2, c2, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a));
  const c2Mut = claudeConv(35, { editAt: r2a.keepHead + 3, editText: 'r10h2 edit' });
  await h2.t.ensureUnder(k2, c2Mut);
  // Leave PENDING_RECOVERY on disk after committed calibration, then age calibration entry 35 days!
  const origClear2 = h2.store.clearPendingRecovery.bind(h2.store);
  h2.store.clearPendingRecovery = () => false;
  const r2b = await h2.t.ensureUnder(k2, c2Mut);
  h2.store.clearPendingRecovery = origClear2;
  assert.ok(r2b);
  const calib2Path = path.join(dir2, 'store', CALIBRATION_FILE);
  const calib2Obj = JSON.parse(fs.readFileSync(calib2Path, 'utf8'));
  calib2Obj[k2].at = Date.now() - 35 * 86400e3;
  fs.writeFileSync(calib2Path, JSON.stringify(calib2Obj));
  const pending2Path = h2.store.pendingRecoveryFile(k2);
  assert.ok(fs.existsSync(pending2Path));
  // Fresh Trigger handles unrelated session B while lstatSync on k2's PENDING_RECOVERY throws EACCES!
  const h2Boot = makeHarness(dir2, { hardCap: 9000 });
  const origLstat2 = fs.lstatSync;
  let dormantStatErrHits = 0;
  fs.lstatSync = (p, ...rest) => {
    if (p === pending2Path) {
      dormantStatErrHits++;
      throw Object.assign(new Error('transient EACCES'), { code: 'EACCES' });
    }
    return origLstat2.call(fs, p, ...rest);
  };
  try {
    h2Boot.t.saveCalibration(`${SID}-9999999999`, { scale: 1, applied: sha('other-b') });
  } finally {
    fs.lstatSync = origLstat2;
  }
  assert.ok(dormantStatErrHits >= 1, 'R11-L1: dormant pruning actually invoked lstatSync and hit EACCES');
  assert.ok(h2Boot.logs.some((l) => l.includes('cannot stat pending recovery journal for dormant session')), 'R11-L1: logged preservation alarm on metadata error');
  const calib2After = JSON.parse(fs.readFileSync(calib2Path, 'utf8'));
  assert.equal(calib2After[k2]?.applied, ruleIdOf(r2b), 'R10-H2: dormant committed pending entry NOT pruned on EACCES');
  // Once fault clears, replay recognizes committed candidate r2b and keeps it active!
  assert.equal(h2Boot.store.reconcilePendingRecovery(k2), true);
  assert.equal(h2Boot.store.rules(k2).some((r) => ruleIdOf(r) === ruleIdOf(r2b)), true, 'R10-H2: committed candidate retained after replay');

  // R10-M1: Cache miss between PENDING_RECOVERY write and publish MUST NOT trigger self-reconciliation; WAL stays present through failed rollback & reload!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await hM1.t.run(aKey, a1, 5e5, true);
  hM1.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'r10m1 cache miss' }).messages };
  assert.equal(await hM1.t.ensureUnder(aKey, a2), null);
  const origWritePendingM1 = hM1.store.writePendingRecovery.bind(hM1.store);
  const origPubM1 = hM1.store.publish.bind(hM1.store);
  const origSupM1 = hM1.store.supersedeRules.bind(hM1.store);
  let walExistedAfterPublish = false;
  hM1.store.writePendingRecovery = (s, tx) => {
    origWritePendingM1(s, tx);
    // Evict cache immediately after writing PENDING_RECOVERY, right before publish!
    hM1.store.cache.delete(aKey);
  };
  hM1.store.publish = (s, rule, opts) => {
    const out = origPubM1(s, rule, opts);
    walExistedAfterPublish = fs.existsSync(hM1.store.pendingRecoveryFile(aKey));
    return out;
  };
  // Force calibration write failure AND candidate retirement failure so WAL must remain durable across restart!
  const origWriteCalibM1 = hM1.t.writeCalibration.bind(hM1.t);
  hM1.t.writeCalibration = () => { hM1.t.calibFailed = true; };
  hM1.store.supersedeRules = () => ({ retired: 0, failed: 1, rollbackFailed: 0, movedRecords: [] });
  assert.equal(await hM1.t.ensureUnder(aKey, a2), null);
  hM1.store.writePendingRecovery = origWritePendingM1;
  hM1.store.publish = origPubM1;
  hM1.store.supersedeRules = origSupM1;
  hM1.t.writeCalibration = origWriteCalibM1;
  assert.equal(walExistedAfterPublish, true, 'R10-M1: PENDING_RECOVERY stayed present immediately after publish despite cache miss');
  assert.ok(fs.existsSync(hM1.store.pendingRecoveryFile(aKey)), 'R10-M1: PENDING_RECOVERY preserved on failed rollback');
  // Fresh process reloads and reconciles cleanly, rolling back uncommitted candidate and keeping ra1!
  const sM1Reload = new RuleStore(path.join(dirM1, 'store'), () => {});
  assert.equal(sM1Reload.reconcilePendingRecovery(aKey), true);
  assert.equal(sM1Reload.rules(aKey).length, 1);
  assert.equal(ruleIdOf(sM1Reload.rules(aKey)[0]), ruleIdOf(ra1));

  // R10-M2: Conflicting differently named same-ID rule in anon dir with SUCCEEDING calibration MUST NOT activate or commit!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const ra2 = await hM2.t.run(aKey, a1, 5e5, true);
  hM2.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra2));
  const dirProbe2 = tmp();
  const hProbe2 = makeHarness(dirProbe2, { hardCap: 9000 });
  const rp2a = await hProbe2.t.run(aKey, a1, 5e5, true);
  hProbe2.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rp2a));
  await hProbe2.t.ensureUnder(aKey, a2);
  const rp2b = await hProbe2.t.ensureUnder(aKey, a2);
  const altPath2 = path.join(dirM2, 'store', aKey, '000999-imported-alt.json');
  const altObj2 = JSON.parse(fs.readFileSync(rp2b._file, 'utf8'));
  altObj2.summary = `${altObj2.header || ''}CONFLICTING-IMPORTED-GENERATION`;
  assert.equal(await hM2.t.ensureUnder(aKey, a2), null);
  const origEnsureM2 = hM2.store.ensureRealDir.bind(hM2.store);
  hM2.store.ensureRealDir = (...args) => {
    const out = origEnsureM2(...args);
    if (!fs.existsSync(altPath2)) {
      fs.writeFileSync(altPath2, JSON.stringify(altObj2));
      hM2.store.cache.delete(aKey);
    }
    return out;
  };
  // Calibration is healthy — activation itself MUST reject because altPath2 conflicts on ruleId!
  const resM2 = await hM2.t.ensureUnder(aKey, a2);
  hM2.store.ensureRealDir = origEnsureM2;
  assert.equal(resM2, null, 'R10-M2: conflicting same-ID alternative generation rejected activation');
  assert.ok(fs.existsSync(altPath2), 'R10-M2: pre-existing alternative file preserved untouched');
  assert.ok(!fs.existsSync(path.join(dirM2, 'store', aKey, path.basename(rp2b._file))), 'R10-M2: newly created canonical candidate rolled back to superseded/');
  const calibM2After = JSON.parse(fs.readFileSync(path.join(dirM2, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(calibM2After[aKey]?.applied, ruleIdOf(ra2), 'R10-M2: calibration kept prior applied rule');
  const sM2Reload = new RuleStore(path.join(dirM2, 'store'), () => {});
  const mM2Reload = sM2Reload.matchAnyDetailed(a2.messages, aKey);
  assert.equal(mM2Reload.hit?.rule?._file, altPath2, 'R10-M2: fresh process match is deterministic on surviving altPath2');
  assert.equal(mM2Reload.hit?.rule?.summary, altObj2.summary);
});

test('R11-H1/H2 & R11-M1: warm-cache alt same-ID file & replaced cached canonical bytes rejected on disk; strict retirement catches missing or EIO-unreadable planned victim without quarantining .sigs; post-publish cache eviction does not self-reconcile live WAL', async () => {
  // R11-H1 (part 1): Alternative same-ID file planted on disk WITHOUT invalidating cache is STILL caught by disk-verified activation!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const ra1 = await h1.t.run(aKey, a1, 5e5, true);
  h1.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(ra1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: ra1.keepHead + 3, editText: 'r11h1 warm cache' }).messages };
  const dirProbe = tmp();
  const hProbe = makeHarness(dirProbe, { hardCap: 9000 });
  const rp1 = await hProbe.t.run(aKey, a1, 5e5, true);
  hProbe.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rp1));
  await hProbe.t.ensureUnder(aKey, a2);
  const rp2 = await hProbe.t.ensureUnder(aKey, a2);
  const altPath1 = path.join(dir1, 'store', aKey, '000999-warm-cache-alt.json');
  const altObj1 = JSON.parse(fs.readFileSync(rp2._file, 'utf8'));
  altObj1.summary = `${altObj1.header || ''}WARM-CACHE-CONFLICT`;
  assert.equal(await h1.t.ensureUnder(aKey, a2), null);
  // Plant altPath1 right BEFORE publish while LEAVING h1.store.cache WARM!
  const origEnsure1 = h1.store.ensureRealDir.bind(h1.store);
  h1.store.ensureRealDir = (...args) => {
    const out = origEnsure1(...args);
    if (!fs.existsSync(altPath1)) fs.writeFileSync(altPath1, JSON.stringify(altObj1));
    return out;
  };
  const res1 = await h1.t.ensureUnder(aKey, a2);
  h1.store.ensureRealDir = origEnsure1;
  assert.equal(res1, null, 'R11-H1: warm-cache activation rejected conflicting alt file on disk');
  assert.ok(fs.existsSync(altPath1), 'R11-H1: pre-existing alt file untouched');
  assert.ok(!fs.existsSync(path.join(dir1, 'store', aKey, path.basename(rp2._file))), 'R11-H1: newly created canonical candidate rolled back');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir1, 'store', CALIBRATION_FILE), 'utf8'))[aKey]?.applied, ruleIdOf(ra1));

  // R11-H1 (part 2) + R12-L1: Genuine candidateExisted=true with persisted V2 digest on disk + stale cached V1 summary -> rejected specifically by in-memory generation mismatch!
  const dir1b = tmp();
  const h1b = makeHarness(dir1b, { hardCap: 500 });
  const rb1 = await h1b.t.run(aKey, a1, 5e5, true);
  h1b.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rb1));
  const reusedCanon = path.join(dir1b, 'store', aKey, path.basename(rp2._file));
  const reusedObj = JSON.parse(fs.readFileSync(rp2._file, 'utf8'));
  reusedObj.made = { ...(reusedObj.made || {}), from: null, recoveredFrom: ruleIdOf(rb1) };
  reusedObj.summary = `${reusedObj.header || ''}CACHED-GEN-V1 ${'z'.repeat(6000)}`;
  fs.writeFileSync(reusedCanon, JSON.stringify(reusedObj));
  h1b.store.cache.delete(aKey);
  h1b.store.rules(aKey); // warm cache with V1!
  // Replace canonical file on disk with V2 (different summary, same ruleId & recoveredFrom) BEFORE candidate planning, WITHOUT invalidating cache!
  const replacedObj = { ...reusedObj, summary: `${reusedObj.header || ''}REPLACED-DISK-GEN-V2 ${'z'.repeat(6000)}` };
  const v2Bytes = JSON.stringify(replacedObj);
  fs.writeFileSync(reusedCanon, v2Bytes);
  const v2Sha = createHash('sha256').update(v2Bytes).digest('hex');
  assert.equal(await h1b.t.ensureUnder(aKey, a2), null);
  let capturedTx1b = null;
  const origWritePending1b = h1b.store.writePendingRecovery.bind(h1b.store);
  h1b.store.writePendingRecovery = (s, tx) => {
    capturedTx1b = tx;
    return origWritePending1b(s, tx);
  };
  h1b.logs.length = 0;
  const res1b = await h1b.t.ensureUnder(aKey, a2);
  h1b.store.writePendingRecovery = origWritePending1b;
  assert.equal(res1b, null, 'R11-H1/R12-L1: stale cached V1 rejected even when candidateExisted=true & disk SHA matches V2');
  assert.equal(capturedTx1b?.candidateExisted, true, 'R12-L1: manifest captured candidateExisted=true');
  assert.equal(capturedTx1b?.candidateSha256, v2Sha, 'R12-L1: manifest captured persisted V2 digest');
  assert.ok(h1b.logs.some((l) => l.includes('differs from in-memory generation')), 'R12-L1: rejected specifically by in-memory generation mismatch');
  assert.ok(!h1b.store.rules(aKey).some((r) => r.summary.includes('CACHED-GEN-V1')), 'R11-H1: stale cached V1 generation evicted');
  assert.ok(h1b.store.rules(aKey).some((r) => r.summary.includes('REPLACED-DISK-GEN-V2')), 'R11-H1: cache refreshed to persisted V2 generation');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir1b, 'store', CALIBRATION_FILE), 'utf8'))[aKey]?.applied, ruleIdOf(rb1));

  // R11-H2 (part 1 & part 2): Named-session cache eviction + (a) missing planned victim JSON, and (b) one-shot EIO on planned victim JSON!
  for (const mode of ['missing', 'eio']) {
    const dir2 = tmp();
    const h2 = makeHarness(dir2, { hardCap: 9000 });
    const c2 = claudeConv(20);
    const k2 = sessionKey(c2);
    const r2a = await h2.t.run(k2, c2, 5e5, true);
    h2.store.addSig(r2a, `${'f'.repeat(32)}:${'6'.repeat(16)}`);
    const origSigPath = r2a._sigFile;
    assert.ok(fs.existsSync(origSigPath));
    h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a));
    const c2Mut = claudeConv(35, { editAt: r2a.keepHead + 3, editText: `r11h2 ${mode}` });
    assert.equal(await h2.t.ensureUnder(k2, c2Mut), null);
    const origWritePending2 = h2.store.writePendingRecovery.bind(h2.store);
    const origReadFile2 = fs.readFileSync;
    let savedVictimBytes = null;
    let failReadOnce = false;
    h2.store.writePendingRecovery = (s, tx) => {
      origWritePending2(s, tx);
      // Evict cache after journal creation!
      h2.store.cache.delete(k2);
      if (mode === 'missing') {
        savedVictimBytes = fs.readFileSync(r2a._file);
        fs.rmSync(r2a._file);
      } else {
        failReadOnce = true;
      }
    };
    fs.readFileSync = (p, ...rest) => {
      if (failReadOnce && p === r2a._file) {
        failReadOnce = false;
        throw Object.assign(new Error('one-shot victim EIO'), { code: 'EIO' });
      }
      return origReadFile2.call(fs, p, ...rest);
    };
    let res2;
    try {
      res2 = await h2.t.ensureUnder(k2, c2Mut);
    } finally {
      fs.readFileSync = origReadFile2;
      h2.store.writePendingRecovery = origWritePending2;
    }
    assert.equal(res2, null, `R11-H2 (${mode}): strict retirement refused activation when planned victim was not retired`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'store', CALIBRATION_FILE), 'utf8'))[k2]?.applied, ruleIdOf(r2a), `R11-H2 (${mode}): calibration retained A`);
    if (mode === 'eio') {
      assert.ok(fs.existsSync(r2a._file), 'R11-H2 (eio): victim JSON was NOT quarantined on transient read error');
      assert.ok(fs.existsSync(origSigPath), 'R11-H2 (eio): victim .sigs journal was NOT quarantined on transient read error');
      const keys = h2.store.summaryThinkingKeys(k2);
      assert.ok(keys && keys.has('f'.repeat(32)), 'R11-H2 (eio): victim signatures remain recoverable');
    } else {
      // R12-H2: Before manual repair of missing victim JSON, PENDING_RECOVERY MUST stay on disk & fail closed across match, publish, blocking run, and summaryThinkingKeys!
      assert.ok(fs.existsSync(h2.store.pendingRecoveryFile(k2)), 'R12-H2: PENDING_RECOVERY retained while planned victim is missing');
      assert.equal(h2.store.unresolvedPending.has(k2), true, 'R12-H2: session held unresolved');
      const blockedM = h2.store.matchAnyDetailed(c2.messages, k2);
      assert.equal(blockedM.ambiguous, true, 'R12-H2: matching fails closed before repair');
      assert.equal(blockedM.hit, null);
      assert.equal(h2.store.publish(k2, { ...r2a, prefixLen: r2a.prefixLen + 2, prefixHash: sha('r12h2-pub') }), null, 'R12-H2: ordinary publish refused before repair');
      assert.equal(await h2.t.ensureUnder(k2, c2Mut), null, 'R12-H2: blocking recovery refused before repair');
      assert.equal(h2.store.summaryThinkingKeys(k2), null, 'R12-H2: summaryThinkingKeys reports incomplete state before repair');
      // Restore original JSON -> SAME running store heals automatically without manual cache invalidation, and fresh store matches too!
      fs.writeFileSync(r2a._file, savedVictimBytes);
      assert.ok(fs.existsSync(origSigPath), 'R11-H2 (missing): victim .sigs journal preserved');
      const healedM = h2.store.matchAnyDetailed(c2.messages, k2);
      assert.equal(healedM.ambiguous, false, 'R12-H2: same running store healed automatically after restoring original JSON');
      assert.equal(ruleIdOf(healedM.hit?.rule), ruleIdOf(r2a));
      assert.ok(!fs.existsSync(h2.store.pendingRecoveryFile(k2)), 'R12-H2: PENDING_RECOVERY cleared once restored');
      const freshS = new RuleStore(path.join(dir2, 'store'), () => {});
      assert.equal(ruleIdOf(freshS.matchAnyDetailed(c2.messages, k2).hit?.rule), ruleIdOf(r2a), 'R12-H2: fresh store matches restored victim cleanly');
    }
  }

  // R11-M1: Cache eviction AFTER publish and BEFORE post-publication matchAnyDetailed MUST NOT self-reconcile live WAL!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const r3a = await h3.t.run(aKey, a1, 5e5, true);
  h3.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(r3a));
  const a3 = { tools: [{}], messages: claudeConv(35, { editAt: r3a.keepHead + 3, editText: 'r11m1 post-publish evict' }).messages };
  assert.equal(await h3.t.ensureUnder(aKey, a3), null);
  const origMatch3 = h3.store.matchAnyDetailed.bind(h3.store);
  let evictedBeforePostMatch = false;
  let walPresentDuringPostMatch = false;
  h3.store.matchAnyDetailed = (msgs, sess) => {
    const isPostPublish = !evictedBeforePostMatch && fs.existsSync(h3.store.pendingRecoveryFile(aKey));
    if (isPostPublish) {
      h3.store.cache.delete(aKey);
      evictedBeforePostMatch = true;
    }
    const res = origMatch3(msgs, sess);
    if (isPostPublish) {
      walPresentDuringPostMatch = fs.existsSync(h3.store.pendingRecoveryFile(aKey));
    }
    return res;
  };
  const r3b = await h3.t.ensureUnder(aKey, a3);
  h3.store.matchAnyDetailed = origMatch3;
  assert.equal(evictedBeforePostMatch, true, 'R11-M1: cache actually evicted immediately before post-publish match');
  assert.equal(walPresentDuringPostMatch, true, 'R11-M1: post-publish matchAnyDetailed did NOT self-reconcile or clear live PENDING_RECOVERY');
  assert.ok(r3b, 'R11-M1: recovery completed cleanly after post-publish cache eviction');
  assert.equal(h3.store.activePendingTx.size, 0, 'R11-M1: activePendingTx cleaned up in finally');
});

test('R12-H1 & R12-M1/M2: named Gemini competing-fork transactional EIO refuses activation without hiding fork; late addSig after cache eviction redirects to superseded/.sigs; live rollback preserves replaced candidate bytes and holds unresolved', async () => {
  // R12-H1 + R13-L1: Named production-shaped Gemini competing fork B hits one-shot EIO during transactional reload after cache eviction!
  const dir1 = tmp();
  const h1 = makeHarness(dir1, { hardCap: 9000 });
  const cid1 = 'r12h1-named-cascade';
  const gA = geminiBody(geminiRaw(16, { cascadeId: cid1 }));
  // Fork B shares the exact same named conversation key & opener, with different inline image bytes!
  const rawB = geminiRaw(16, { cascadeId: cid1 });
  for (const c of rawB.request.contents) {
    for (const p of c.parts) {
      if (p.functionResponse?.parts?.[0]?.inlineData) {
        p.functionResponse.parts[0].inlineData.data = Buffer.from(`different-fork-B-png-${'B'.repeat(200)}`).toString('base64');
      }
    }
  }
  const gB = geminiBody(rawB);
  assert.equal(gA.key, gB.key, 'R13-L1: competing forks share same named Gemini session key');
  assert.ok(!gA.key.includes('anon_'), 'R13-L1: non-anonymous named Gemini session key');
  assert.equal(gA.body._geminiRaw.requestType, 'agent', 'R13-L1: main-thread CCPA requestType=agent');
  const rA = await h1.t.run(gA.key, gA.body, 5e5, true);
  const rB = await h1.t.run(gB.key, gB.body, 5e5, true);
  // Strip mediaOmit from both rA and rB (simulating legacy unbackfilled Gemini forks) and mark rA applied.
  for (const r of [rA, rB]) {
    const o = JSON.parse(fs.readFileSync(r._file, 'utf8'));
    delete o.mediaOmit;
    fs.writeFileSync(r._file, JSON.stringify(o));
  }
  h1.store.cache.delete(gA.key);
  h1.t.onUsage(gA.key, { input_tokens: 4000 }, gA.body, 4000, ruleIdOf(rA));
  const gAEvict = geminiBody(geminiRaw(24, { cascadeId: cid1, evicted: new Set([1, 2, 3, 4]) }));
  assert.equal(await h1.t.ensureUnder(gA.key, gAEvict.body), null);
  const origWritePending1 = h1.store.writePendingRecovery.bind(h1.store);
  const origReadFile1 = fs.readFileSync;
  let failForkBOnce = false;
  let forkBEioHits = 0;
  h1.store.writePendingRecovery = (s, tx) => {
    origWritePending1(s, tx);
    h1.store.cache.delete(gA.key);
    failForkBOnce = true;
  };
  fs.readFileSync = (p, ...rest) => {
    if (failForkBOnce && p === rB._file) {
      failForkBOnce = false;
      forkBEioHits++;
      throw Object.assign(new Error('one-shot fork-B EIO'), { code: 'EIO' });
    }
    return origReadFile1.call(fs, p, ...rest);
  };
  h1.logs.length = 0;
  let res1;
  try {
    res1 = await h1.t.ensureUnder(gA.key, gAEvict.body);
  } finally {
    fs.readFileSync = origReadFile1;
    h1.store.writePendingRecovery = origWritePending1;
  }
  assert.equal(forkBEioHits, 1, 'R13-L1: fork-B EIO fault actually fired');
  assert.equal(res1, null, 'R12-H1: incomplete transactional read on competing fork B refused publication/activation');
  assert.ok(h1.logs.some((l) => l.includes('refusing publication after incomplete transactional read')), 'R13-L1: logged incomplete-transaction refusal');
  assert.ok(fs.existsSync(rA._file) && fs.existsSync(rB._file), 'R12-H1: both rA and competing fork rB preserved intact on disk');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir1, 'store', CALIBRATION_FILE), 'utf8'))[gA.key]?.applied, ruleIdOf(rA), 'R12-H1: calibration retained rA');
  const fresh1 = new RuleStore(path.join(dir1, 'store'), () => {});
  assert.equal(h1.store.rules(gA.key).length, 2, 'R13-L1: running store sees exact same 2 rules');
  assert.equal(fresh1.rules(gA.key).length, 2, 'R12-H1: fresh store sees exact same 2 intact rules with zero hidden candidate');
  const liveForkM1 = h1.store.matchAnyDetailed(gAEvict.body.messages, gA.key);
  const freshForkM1 = fresh1.matchAnyDetailed(gAEvict.body.messages, gA.key);
  assert.equal(liveForkM1.ambiguous, freshForkM1.ambiguous, 'R13-L1/R14-L1: immediate and fresh-process ambiguity agree');
  assert.equal(liveForkM1.hit?.session ?? null, freshForkM1.hit?.session ?? null, 'R14-L1: selected session agrees');
  assert.equal(ruleIdOf(liveForkM1.hit?.rule) ?? null, ruleIdOf(freshForkM1.hit?.rule) ?? null, 'R14-L1: winning ruleId agrees');
  assert.equal(liveForkM1.hit?.rule?._file ?? null, freshForkM1.hit?.rule?._file ?? null, 'R14-L1: winning file agrees');

  // R12-M1: Late addSig on an OLD stale rule object A1 after cache eviction & retirement redirects into superseded/.sigs!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rA1 = await hM1.t.run(kM1, cM1, 5e5, true);
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rA1));
  const origActiveSigPath = rA1._sigFile;
  const cM1Mut = claudeConv(35, { editAt: rA1.keepHead + 3, editText: 'r12m1 late sig' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  // Evict cache before retirement so supersedeRules operates on a newly reconstructed object A2 while we still hold A1!
  const origWritePendingM1 = hM1.store.writePendingRecovery.bind(hM1.store);
  hM1.store.writePendingRecovery = (s, tx) => {
    origWritePendingM1(s, tx);
    hM1.store.cache.delete(kM1);
  };
  const rNewM1 = await hM1.t.ensureUnder(kM1, cM1Mut);
  hM1.store.writePendingRecovery = origWritePendingM1;
  assert.ok(rNewM1, 'R12-M1: recovery succeeded after cache eviction');
  // Now deliver a late signature using the OLD pre-eviction rule reference rA1!
  const lateSigKey = `${'a'.repeat(32)}:${'9'.repeat(16)}`;
  assert.equal(hM1.store.addSig(rA1, lateSigKey), true, 'R12-M1: late addSig on old object A1 succeeded');
  assert.ok(!fs.existsSync(origActiveSigPath), 'R12-M1: did NOT recreate orphan .sigs in active dir');
  const freshM1 = new RuleStore(path.join(dirM1, 'store'), () => {});
  const keysM1 = freshM1.summaryThinkingKeys(kM1);
  assert.ok(keysM1 && keysM1.has('a'.repeat(32)), 'R12-M1: fresh summaryThinkingKeys discovers late signature in superseded/.sigs');

  // R12-M2: Newly published candidate replaced on disk before failed activation -> live rollback MUST preserve replaced bytes in place & hold unresolved!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2 = claudeConv(20);
  const kM2 = sessionKey(cM2);
  const rM2a = await hM2.t.run(kM2, cM2, 5e5, true);
  hM2.t.onUsage(kM2, { input_tokens: 4000 }, cM2, 4000, ruleIdOf(rM2a));
  const cM2Mut = claudeConv(35, { editAt: rM2a.keepHead + 3, editText: 'r12m2 replaced cand' });
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  const origPubM2 = hM2.store.publish.bind(hM2.store);
  let replacedCandPath = null;
  let replacedCandBytes = null;
  hM2.store.publish = (s, rule, opts) => {
    const p = origPubM2(s, rule, opts);
    if (p) {
      replacedCandPath = p._file;
      const o = JSON.parse(fs.readFileSync(p._file, 'utf8'));
      o.summary = `${o.header || ''}EXTERNAL-REPLACEMENT-GEN`;
      replacedCandBytes = JSON.stringify(o);
      fs.writeFileSync(p._file, replacedCandBytes);
    }
    return p;
  };
  const resM2 = await hM2.t.ensureUnder(kM2, cM2Mut);
  hM2.store.publish = origPubM2;
  assert.equal(resM2, null, 'R12-M2: disk mismatch rejected activation');
  assert.ok(fs.existsSync(replacedCandPath), 'R12-M2: replaced candidate bytes preserved in place (NOT moved to superseded/)');
  assert.equal(fs.readFileSync(replacedCandPath, 'utf8'), replacedCandBytes, 'R12-M2: replaced candidate content untouched');
  assert.ok(fs.existsSync(hM2.store.pendingRecoveryFile(kM2)), 'R12-M2: PENDING_RECOVERY retained while candidate ownership is unresolved');
  assert.equal(hM2.store.unresolvedPending.has(kM2), true, 'R12-M2: session held unresolved fail-closed');
  assert.equal(hM2.store.matchAnyDetailed(cM2Mut.messages, kM2).ambiguous, true, 'R12-M2: immediate rematch fails closed');
});

test('R13-H1/H2/H3 & R13-M1/M2: thrown/unrelated publish verifies originals before clearing WAL; incomplete legacy retirement does not poison legacy cache; non-overwriting restore preserves conflicting generation; same-process replay clears sigRedirects; competitor sidecar drift caught on disk', async () => {
  // R13-H1 (part 1 & part 2): Missing planned victim + (a) pre-install publish throw, and (b) unrelated existing rule rejection -> BOTH retain PENDING_RECOVERY, fail closed, and auto-heal once restored!
  for (const mode of ['throw', 'unrelated']) {
    const dir1 = tmp();
    const h1 = makeHarness(dir1, { hardCap: 9000 });
    const c1 = claudeConv(20);
    const k1 = sessionKey(c1);
    const r1 = await h1.t.run(k1, c1, 5e5, true);
    h1.t.onUsage(k1, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r1));
    const c1Mut = claudeConv(35, { editAt: r1.keepHead + 3, editText: `r13h1 ${mode}` });
    assert.equal(await h1.t.ensureUnder(k1, c1Mut), null);
    let savedBytes = null;
    const origWritePending = h1.store.writePendingRecovery.bind(h1.store);
    const origPub = h1.store.publish.bind(h1.store);
    h1.store.writePendingRecovery = (s, tx) => {
      origWritePending(s, tx);
      savedBytes = fs.readFileSync(r1._file);
      fs.rmSync(r1._file);
    };
    h1.store.publish = (s, rule, opts) => {
      if (mode === 'throw') throw new Error('pre-install publish fault');
      // Return an unrelated pre-existing rule (recoveredFrom mismatch)
      return { ...rule, made: { ...(rule.made || {}), recoveredFrom: sha('other-unrelated-ref') }, _file: path.join(dir1, 'store', k1, `000030-${ruleIdOf(rule).slice(0, 16)}.json`) };
    };
    try {
      if (mode === 'throw') await assert.rejects(() => h1.t.ensureUnder(k1, c1Mut), /pre-install publish fault/);
      else assert.equal(await h1.t.ensureUnder(k1, c1Mut), null);
    } finally {
      h1.store.writePendingRecovery = origWritePending;
      h1.store.publish = origPub;
    }
    assert.ok(fs.existsSync(h1.store.pendingRecoveryFile(k1)), `R13-H1 (${mode}): PENDING_RECOVERY retained when planned victim missing`);
    assert.equal(h1.store.unresolvedPending.has(k1), true, `R13-H1 (${mode}): session held unresolved`);
    assert.equal(h1.store.matchAnyDetailed(c1.messages, k1).ambiguous, true, `R13-H1 (${mode}): matching blocked before restore`);
    // Restore original victim -> heals automatically!
    fs.writeFileSync(r1._file, savedBytes);
    const healed = h1.store.matchAnyDetailed(c1.messages, k1);
    assert.equal(healed.ambiguous, false, `R13-H1 (${mode}): healed automatically after victim restored`);
    assert.equal(ruleIdOf(healed.hit?.rule), ruleIdOf(r1));
  }

  // R13-H2: Named CCPA conversation with distinct legacy Gemini key containing BOTH planned victim AND unrelated competitor -> EIO on competitor during retirement MUST NOT poison legacy cache!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const cid2 = 'r13h2-legacy-cascade';
  const mkLegacyDivergent = (turns, evicted = new Set(), imgTag = null) => {
    const raw = geminiRaw(turns, { cascadeId: cid2, evicted });
    // Intro prose before <USER_REQUEST> makes legacyGeminiMessages(canon.messages)[0] differ from canon.messages[0],
    // giving a genuine distinct legacyKey !== session!
    raw.request.contents[0].parts[0].text = 'Intro prose <USER_REQUEST>\ncontext: synthetic gemini session\n</USER_REQUEST>';
    if (imgTag) {
      for (const c of raw.request.contents) {
        for (const p of c.parts) {
          if (p.functionResponse?.parts?.[0]?.inlineData) p.functionResponse.parts[0].inlineData.data = Buffer.from(`${imgTag}-${'Z'.repeat(200)}`).toString('base64');
        }
      }
    }
    return raw;
  };
  const raw2Leg = mkLegacyDivergent(16);
  const g2Named = geminiBody(raw2Leg);
  const legMsgs2 = legacyGeminiMessages(g2Named.body.messages);
  assert.ok(legMsgs2 && JSON.stringify(legMsgs2[0]) !== JSON.stringify(g2Named.body.messages[0]), 'R13-H2: legacy unwrapping genuinely changes messages[0]');
  const legacyKey2 = geminiSessionKey(raw2Leg, { messages: legMsgs2 }, 'cred-synthetic');
  assert.notEqual(legacyKey2, g2Named.key, 'R13-H2: distinct legacyKey !== session');
  // Compact planned victim A under legacyKey2 (with legacy messages) and unrelated competitor B under legacyKey2!
  const legBodyA = { tools: g2Named.body.tools, messages: legMsgs2 };
  const r2LegVic = await h2.t.run(legacyKey2, legBodyA, 5e5, true);
  const g2Comp = geminiBody(mkLegacyDivergent(16, new Set(), 'r13h2-leg-comp'));
  const legBodyComp = { tools: g2Comp.body.tools, messages: legacyGeminiMessages(g2Comp.body.messages) };
  const r2LegComp = await h2.t.run(legacyKey2, legBodyComp, 5e5, true);
  // Mark r2LegVic as applied on g2Named.key, then evict images so r2LegVic misses and recovery plans retirement of r2LegVic in legacyKey2!
  h2.t.onUsage(g2Named.key, { input_tokens: 4000 }, g2Named.body, 4000, ruleIdOf(r2LegVic));
  const g2Evict = geminiBody(mkLegacyDivergent(24, new Set([1, 2])));
  assert.equal(await h2.t.ensureUnder(g2Named.key, g2Evict.body), null);
  const origWritePending2 = h2.store.writePendingRecovery.bind(h2.store);
  const origReadFile2 = fs.readFileSync;
  let failLegCompOnce = false;
  let legCompEioHits = 0;
  h2.store.writePendingRecovery = (s, tx) => {
    origWritePending2(s, tx);
    // Evict legacy cache after manifest creation so supersedeRules must reload legacyKey2!
    h2.store.cache.delete(legacyKey2);
    failLegCompOnce = true;
  };
  fs.readFileSync = (p, ...rest) => {
    if (failLegCompOnce && p === r2LegComp._file) {
      failLegCompOnce = false;
      legCompEioHits++;
      throw Object.assign(new Error('one-shot legacy competitor EIO'), { code: 'EIO' });
    }
    return origReadFile2.call(fs, p, ...rest);
  };
  let res2;
  try {
    res2 = await h2.t.ensureUnder(g2Named.key, g2Evict.body);
  } finally {
    fs.readFileSync = origReadFile2;
    h2.store.writePendingRecovery = origWritePending2;
  }
  assert.equal(legCompEioHits, 1, 'R13-H2: legacy competitor EIO actually fired during retirement');
  assert.equal(res2, null, 'R13-H2: incomplete legacy retirement refused activation');
  const fresh2 = new RuleStore(path.join(dir2, 'store'), () => {});
  assert.equal(h2.store.rules(legacyKey2).length, 2, 'R13-H2: running store legacy cache NOT poisoned (still has both rules)');
  assert.equal(fresh2.rules(legacyKey2).length, 2, 'R13-H2: fresh store has exact same 2 legacy rules');
  const liveM2 = h2.store.matchAnyDetailed(g2Comp.body.messages, g2Named.key);
  const freshM2 = fresh2.matchAnyDetailed(g2Comp.body.messages, g2Named.key);
  assert.equal(liveM2.ambiguous, freshM2.ambiguous, 'R14-L1: legacy match ambiguity agrees');
  assert.equal(liveM2.hit?.session, freshM2.hit?.session, 'R14-L1: legacy match session agrees');
  assert.equal(ruleIdOf(liveM2.hit?.rule), ruleIdOf(r2LegComp), 'R13-H2: running store matches legacy competitor cleanly');
  assert.equal(ruleIdOf(freshM2.hit?.rule), ruleIdOf(r2LegComp), 'R14-L1: fresh store matches exact same legacy competitor');
  assert.equal(liveM2.hit?.rule?._file, freshM2.hit?.rule?._file, 'R14-L1: selected file agrees');

  // R13-H3: Newly arrived generation occupying original victim path before rollback MUST NOT be overwritten!
  const dir3 = tmp();
  const h3 = makeHarness(dir3, { hardCap: 9000 });
  const c3 = claudeConv(20);
  const k3 = sessionKey(c3);
  const r3a = await h3.t.run(k3, c3, 5e5, true);
  h3.t.onUsage(k3, { input_tokens: 4000 }, c3, 4000, ruleIdOf(r3a));
  const c3Mut = claudeConv(35, { editAt: r3a.keepHead + 3, editText: 'r13h3 conflict restore' });
  assert.equal(await h3.t.ensureUnder(k3, c3Mut), null);
  const arrivedObj = JSON.parse(fs.readFileSync(r3a._file, 'utf8'));
  arrivedObj.summary = `${arrivedObj.header || ''}NEWLY-ARRIVED-GENERATION`;
  const arrivedBytes = JSON.stringify(arrivedObj);
  const origWriteCalib3 = h3.t.writeCalibration.bind(h3.t);
  h3.t.writeCalibration = () => {
    // At calibration time, r3a._file has been moved to superseded/; plant newly arrived generation at original path!
    fs.writeFileSync(r3a._file, arrivedBytes);
    h3.t.calibFailed = true;
  };
  const res3 = await h3.t.ensureUnder(k3, c3Mut);
  h3.t.writeCalibration = origWriteCalib3;
  assert.equal(res3, null);
  assert.equal(fs.readFileSync(r3a._file, 'utf8'), arrivedBytes, 'R13-H3: newly arrived generation at original path NOT overwritten');
  const supDir3 = path.join(dir3, 'store', k3, 'superseded');
  assert.ok(fs.readdirSync(supDir3).some((x) => x === path.basename(r3a._file)), 'R13-H3: retired original preserved in superseded/');
  assert.ok(fs.existsSync(h3.store.pendingRecoveryFile(k3)), 'R13-H3: PENDING_RECOVERY retained on restore conflict');
  assert.equal(h3.store.reconcilePendingRecovery(k3), false, 'R13-H3: reconciliation stays blocked until conflict resolved');

  // R13-M1: Failed live restore followed by same-process reconcilePendingRecovery MUST clear sigRedirects so later addSig writes to active .sigs!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1a = await hM1.t.run(kM1, cM1, 5e5, true);
  hM1.store.addSig(rM1a, `${'1'.repeat(32)}:${'2'.repeat(16)}`);
  const activeSigM1 = rM1a._sigFile;
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1a));
  const cM1Mut = claudeConv(35, { editAt: rM1a.keepHead + 3, editText: 'r13m1 redirect cleanup' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  const origWriteCalibM1 = hM1.t.writeCalibration.bind(hM1.t);
  const origRestoreM1 = hM1.store.restoreSuperseded.bind(hM1.store);
  hM1.t.writeCalibration = () => { hM1.t.calibFailed = true; };
  hM1.store.restoreSuperseded = () => ({ restored: 0, failed: 1 });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  hM1.t.writeCalibration = origWriteCalibM1;
  hM1.store.restoreSuperseded = origRestoreM1;
  assert.ok(hM1.store.sigRedirects.has(activeSigM1), 'R13-M1: redirect still present after failed live restore');
  // Same-process replay restores A cleanly AND clears sigRedirects!
  assert.equal(hM1.store.reconcilePendingRecovery(kM1), true, 'R13-M1: same-process replay succeeded');
  assert.equal(hM1.store.sigRedirects.has(activeSigM1), false, 'R13-M1: stale sigRedirect cleared by rollback replay');
  const reloadedM1 = hM1.store.rules(kM1).find((r) => ruleIdOf(r) === ruleIdOf(rM1a));
  const postReplaySig = `${'7'.repeat(32)}:${'8'.repeat(16)}`;
  assert.equal(hM1.store.addSig(reloadedM1, postReplaySig), true);
  assert.ok(fs.readFileSync(activeSigM1, 'utf8').includes(postReplaySig), 'R13-M1: new signature appended directly into active .sigs');
  const freshM1 = new RuleStore(path.join(dirM1, 'store'), () => {});
  assert.ok(freshM1.rules(kM1).find((r) => ruleIdOf(r) === ruleIdOf(rM1a))?._sigs.has(postReplaySig), 'R13-M1: active rule keeps signature across restart');

  // R13-M2: Competitor .media-omit sidecar removed/drifted on disk without invalidating cache -> disk verifier rejects activation!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cidM2 = 'r13m2-sidecar-drift';
  const gM2A = geminiBody(geminiRaw(16, { cascadeId: cidM2 }));
  const rawM2B = geminiRaw(16, { cascadeId: cidM2 });
  for (const c of rawM2B.request.contents) {
    for (const p of c.parts) {
      if (p.functionResponse?.parts?.[0]?.inlineData) p.functionResponse.parts[0].inlineData.data = Buffer.from(`r13m2-comp-${'M'.repeat(200)}`).toString('base64');
    }
  }
  const gM2B = geminiBody(rawM2B);
  const rM2A = await hM2.t.run(gM2A.key, gM2A.body, 5e5, true);
  const rM2B = await hM2.t.run(gM2B.key, gM2B.body, 5e5, true);
  // Strip inline mediaOmit from rM2A (so eviction misses rM2A) and record rM2B's valid .media-omit sidecar!
  const oM2A = JSON.parse(fs.readFileSync(rM2A._file, 'utf8'));
  delete oM2A.mediaOmit;
  fs.writeFileSync(rM2A._file, JSON.stringify(oM2A));
  const oM2B = JSON.parse(fs.readFileSync(rM2B._file, 'utf8'));
  delete oM2B.mediaOmit;
  fs.writeFileSync(rM2B._file, JSON.stringify(oM2B));
  hM2.store.cache.delete(gM2A.key);
  const reloadedM2B = hM2.store.rules(gM2A.key).find((r) => r._file === rM2B._file);
  assert.equal(hM2.store.recordMediaOmit(reloadedM2B, gM2B.body.messages, true, gM2A.key), true);
  const bSidecarPath = `${rM2B._file}.media-omit`;
  assert.ok(fs.existsSync(bSidecarPath), 'R13-M2: valid .media-omit sidecar written');
  hM2.store.cache.delete(gM2A.key);
  assert.ok(hM2.store.rules(gM2A.key).find((r) => r._file === rM2B._file)?.mediaOmit, 'R13-M2: warm cache loaded rM2B.mediaOmit from sidecar');
  hM2.t.onUsage(gM2A.key, { input_tokens: 4000 }, gM2A.body, 4000, ruleIdOf(rM2A));
  const gM2Evict = geminiBody(geminiRaw(24, { cascadeId: cidM2, evicted: new Set([1, 2, 3, 4]) }));
  assert.equal(await hM2.t.ensureUnder(gM2A.key, gM2Evict.body), null);
  // Remove rM2B's .media-omit sidecar on disk right before publish WITHOUT invalidating cache!
  const origWritePendingM2 = hM2.store.writePendingRecovery.bind(hM2.store);
  hM2.store.writePendingRecovery = (s, tx) => {
    fs.rmSync(bSidecarPath);
    return origWritePendingM2(s, tx);
  };
  hM2.logs.length = 0;
  const resM2 = await hM2.t.ensureUnder(gM2A.key, gM2Evict.body);
  hM2.store.writePendingRecovery = origWritePendingM2;
  assert.equal(resM2, null, 'R13-M2: competitor sidecar drift on disk rejected activation despite warm cache');
  assert.ok(hM2.logs.some((l) => l.includes('absent from or differs from post-match cache')), 'R13-M2: logged competitor metadata mismatch');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirM2, 'store', CALIBRATION_FILE), 'utf8'))[gM2A.key]?.applied, ruleIdOf(rM2A));
});

test('R14-H1/H2 & R14-M1/M2: competitor JSON field drift (prefixDigests, made.from, dehydrated attachments, compactedAt) rejected despite identical ruleId & sidecars; unsupported hard-link FS fails closed cleanly; generation-scoped redirect cleanup preserves earlier same-basename redirects & repairs outstanding handles; inaccessible legacy dir fails closed', async () => {
  // R14-H1 + R15-L1: Competitor keeps identical ruleId & sidecars, testing independent drift in prefixDigests, made.from, and dehydrated attachment count + positive control!
  for (const driftMode of ['positive', 'prefixDigests', 'madeFrom', 'attCount']) {
    const dir1 = tmp();
    const h1 = makeHarness(dir1, { hardCap: 9000 });
    if (driftMode === 'attCount') {
      h1.store.keepHydrated = 1;
      h1.store.dehydrateBytes = 0;
    }
    const cid1 = `r14h1-${driftMode}`;
    const g1A = geminiBody(geminiRaw(16, { cascadeId: cid1 }));
    const raw1B = geminiRaw(16, { cascadeId: cid1 });
    for (const c of raw1B.request.contents) {
      for (const p of c.parts) {
        if (p.functionResponse?.parts?.[0]?.inlineData) p.functionResponse.parts[0].inlineData.data = Buffer.from(`r14h1-comp-${driftMode}-${'Q'.repeat(200)}`).toString('base64');
      }
    }
    const g1B = geminiBody(raw1B);
    const r1A = await h1.t.run(g1A.key, g1A.body, 5e5, true);
    const r1B = await h1.t.run(g1B.key, g1B.body, 5e5, true);
    const o1A = JSON.parse(fs.readFileSync(r1A._file, 'utf8'));
    delete o1A.mediaOmit;
    fs.writeFileSync(r1A._file, JSON.stringify(o1A));
    h1.store.cache.delete(g1A.key);
    h1.store.rules(g1A.key); // warm cache!
    h1.t.onUsage(g1A.key, { input_tokens: 4000 }, g1A.body, 4000, ruleIdOf(r1A));
    const g1Evict = geminiBody(geminiRaw(24, { cascadeId: cid1, evicted: new Set([1, 2, 3, 4]) }));
    assert.equal(await h1.t.ensureUnder(g1A.key, g1Evict.body), null);
    const origWritePending1 = h1.store.writePendingRecovery.bind(h1.store);
    h1.store.writePendingRecovery = (s, tx) => {
      if (driftMode !== 'positive') {
        const o1B = JSON.parse(fs.readFileSync(r1B._file, 'utf8'));
        if (driftMode === 'prefixDigests') delete o1B.prefixDigests;
        else if (driftMode === 'madeFrom') o1B.made = { ...(o1B.made || {}), from: sha('drifted-ancestor') };
        else if (driftMode === 'attCount') o1B.attachments = [...(o1B.attachments || []), { label: 'extra', type: 'image', media_type: 'image/png', data: 'AA==' }];
        fs.writeFileSync(r1B._file, JSON.stringify(o1B));
      }
      return origWritePending1(s, tx);
    };
    h1.logs.length = 0;
    const res1 = await h1.t.ensureUnder(g1A.key, g1Evict.body);
    h1.store.writePendingRecovery = origWritePending1;
    if (driftMode === 'positive') {
      assert.ok(res1, 'R15-L1: positive control activates cleanly when competitor metadata is unchanged');
    } else {
      assert.equal(res1, null, `R14-H1 (${driftMode}): competitor drift rejected activation despite identical ruleId & sidecars`);
      assert.ok(h1.logs.some((l) => l.includes('absent from or differs from post-match cache')), `R15-L1 (${driftMode}): logged specific competitor metadata mismatch`);
      const fresh1 = new RuleStore(path.join(dir1, 'store'), () => {});
      const liveR14M1 = h1.store.matchAnyDetailed(g1Evict.body.messages, g1A.key);
      const freshR14M1 = fresh1.matchAnyDetailed(g1Evict.body.messages, g1A.key);
      assert.equal(liveR14M1.ambiguous, freshR14M1.ambiguous);
      assert.equal(ruleIdOf(liveR14M1.hit?.rule) ?? null, ruleIdOf(freshR14M1.hit?.rule) ?? null);
      assert.equal(liveR14M1.hit?.rule?._file ?? null, freshR14M1.hit?.rule?._file ?? null);
    }
  }

  // R14-H2 + R15-H1/H2 + R16-H1: Persistent unsupported hard links (linkSync throws EPERM throughout matching, publish,
  // and fresh reload) refuses recovery in preflight BEFORE writing PENDING_RECOVERY or publishing B, keeping A usable!
  const dir2 = tmp();
  const h2 = makeHarness(dir2, { hardCap: 9000 });
  const c2 = claudeConv(20);
  const k2 = sessionKey(c2);
  const r2a = await h2.t.run(k2, c2, 5e5, true);
  h2.t.onUsage(k2, { input_tokens: 4000 }, c2, 4000, ruleIdOf(r2a));
  const c2Mut = claudeConv(35, { editAt: r2a.keepHead + 3, editText: 'r14h2 fail-closed link' });
  assert.equal(await h2.t.ensureUnder(k2, c2Mut), null);
  const origR2aBytes = fs.readFileSync(r2a._file, 'utf8');
  const origLink2 = fs.linkSync;
  let storeLinkEpermHits = 0;
  fs.linkSync = (src, dst) => {
    if (String(src).startsWith(path.join(dir2, 'store'))) storeLinkEpermHits++;
    throw Object.assign(new Error('no hard links'), { code: 'EPERM' });
  };
  let res2;
  try {
    res2 = await h2.t.ensureUnder(k2, c2Mut);
    // Keep unsupported-link fault active through repeated matching, ordinary publication, and fresh-store reload!
    assert.equal(res2, null, 'R16-H1: unsupported hard-link FS refused recovery cleanly before publication');
    assert.ok(storeLinkEpermHits >= 1, 'R16-H1: store hard-link preflight probe hit EPERM');
    assert.ok(!fs.existsSync(h2.store.pendingRecoveryFile(k2)), 'R16-H1: no unresolved PENDING_RECOVERY left on disk');
    assert.equal(h2.store.unresolvedPending.has(k2), false, 'R16-H1: session not wedged in unresolvedPending');
    assert.equal(h2.store.rules(k2).length, 1, 'R16-H1: candidate B was never published');
    assert.equal(fs.readFileSync(r2a._file, 'utf8'), origR2aBytes, 'R16-H1: original victim A completely untouched');
    const matchA = h2.store.matchAnyDetailed(c2.messages, k2);
    assert.equal(matchA.ambiguous, false, 'R16-H1: A remains cleanly usable for its original history');
    assert.equal(ruleIdOf(matchA.hit?.rule), ruleIdOf(r2a));
    // Attempted ordinary compaction/publication on the SAME conversation (matching A) still succeeds under persistent EPERM!
    const c2Grow = claudeConv(35);
    const r2Grow = await h2.t.run(k2, c2Grow, 5e5, true);
    assert.ok(r2Grow, 'R16-H1: ordinary publication on the same conversation unaffected by persistent linkSync EPERM');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'store', CALIBRATION_FILE), 'utf8'))[k2]?.applied, ruleIdOf(r2a));
    const fresh2 = new RuleStore(path.join(dir2, 'store'), () => {});
    assert.equal(ruleIdOf(fresh2.matchAnyDetailed(c2.messages, k2).hit?.rule), ruleIdOf(r2a), 'R16-H1: fresh store still matches A under persistent EPERM');
    assert.equal(ruleIdOf(fresh2.matchAnyDetailed(c2Grow.messages, k2).hit?.rule), ruleIdOf(r2Grow), 'R16-H1: fresh store matches newly published ordinary rule under persistent EPERM');
  } finally {
    fs.linkSync = origLink2;
  }
  // R15-H2: Uncommitted replay with intact active source AND an unexpected different-inode destination file holds fail-closed!
  const dir2b = tmp();
  const h2b = makeHarness(dir2b, { hardCap: 9000 });
  const r2b = await h2b.t.run(k2, c2, 5e5, true);
  h2b.store.addSig(r2b, `${'c'.repeat(32)}:${'3'.repeat(16)}`);
  const sigName2b = path.basename(r2b._sigFile);
  const plan2b = h2b.store.planSupersedeManifest(
    k2, new Map([[k2, new Set([ruleIdOf(r2b)])]]),
    `000030-${sha('r15h2-cand').slice(0, 16)}.json`, sha('r15h2-cand'), sha('r15h2-bytes'), false, ruleIdOf(r2b), new Set([k2]),
  );
  h2b.store.writePendingRecovery(k2, plan2b.tx);
  const supDir2b = path.join(dir2b, 'store', k2, 'superseded');
  fs.mkdirSync(supDir2b, { recursive: true });
  // Plant a truncated different-inode .sigs file at the planned destination while active source remains intact!
  fs.writeFileSync(path.join(supDir2b, sigName2b), 'truncated-corrupt-sig-record');
  const s2bReload = new RuleStore(path.join(dir2b, 'store'), () => {});
  assert.equal(s2bReload.reconcilePendingRecovery(k2), false, 'R15-H2: unexpected different-inode destination held PENDING_RECOVERY fail-closed');
  assert.ok(fs.existsSync(s2bReload.pendingRecoveryFile(k2)), 'R15-H2: WAL NOT cleared while truncated destination exists');

  // R14-M1: Committed retirement A->B keeps A's redirect alive even when a LATER failed recovery B->C rolls back via same-process replay, AND outstanding handle B resolves back to active .sigs after replay!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1a = claudeConv(20);
  const kM1 = sessionKey(cM1a);
  const rA = await hM1.t.run(kM1, cM1a, 5e5, true);
  const origSigA = rA._sigFile;
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1a, 4000, ruleIdOf(rA));
  // 1st recovery: A -> B commits cleanly!
  const cM1b = claudeConv(35, { editAt: rA.keepHead + 3, editText: 'r14m1 first rec' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1b), null);
  const rB = await hM1.t.ensureUnder(kM1, cM1b);
  assert.ok(rB, 'R14-M1: first recovery A->B committed');
  const origSigB = rB._sigFile;
  assert.ok(hM1.store.sigRedirects.has(origSigA), 'R14-M1: redirect for committed retired A exists');
  // 2nd recovery: B -> C fails calibration AND fails live restore, then rolls back via same-process reconcilePendingRecovery!
  const cM1c = claudeConv(50, { editAt: rB.keepHead + 3, editText: 'r14m1 second fail' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1c), null);
  const origWriteCalibM1 = hM1.t.writeCalibration.bind(hM1.t);
  const origRestoreM1 = hM1.store.restoreSuperseded.bind(hM1.store);
  hM1.t.writeCalibration = () => { hM1.t.calibFailed = true; };
  hM1.store.restoreSuperseded = () => ({ restored: 0, failed: 1 });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1c), null);
  hM1.t.writeCalibration = origWriteCalibM1;
  hM1.store.restoreSuperseded = origRestoreM1;
  assert.equal(hM1.store.reconcilePendingRecovery(kM1), true, 'R14-M1: same-process replay rolled back failed 2nd recovery');
  // Redirect for earlier committed A MUST still be intact; redirect for restored B MUST be cleared!
  assert.equal(hM1.store.sigRedirects.has(origSigA), true, 'R14-M1: earlier committed retirement redirect for A preserved');
  assert.equal(hM1.store.sigRedirects.has(origSigB), false, 'R14-M1: restored victim B redirect cleared');
  // Deliver late signature on stale handle rA -> lands in superseded/ (NOT active dir)!
  const lateA = `${'a'.repeat(32)}:${'1'.repeat(16)}`;
  assert.equal(hM1.store.addSig(rA, lateA), true);
  assert.ok(!fs.existsSync(origSigA), 'R14-M1: late sig on rA did NOT recreate orphan active .sigs');
  // Deliver signature on ORIGINAL outstanding handle rB (NOT reloaded!) -> lands in active origSigB!
  const activeB = `${'b'.repeat(32)}:${'2'.repeat(16)}`;
  assert.equal(hM1.store.addSig(rB, activeB), true);
  assert.ok(fs.readFileSync(origSigB, 'utf8').includes(activeB), 'R14-M1: original outstanding handle rB wrote directly to active .sigs');
  const freshM1 = new RuleStore(path.join(dirM1, 'store'), () => {});
  const keysM1 = freshM1.summaryThinkingKeys(kM1);
  assert.ok(keysM1 && keysM1.has('a'.repeat(32)) && keysM1.has('b'.repeat(32)), 'R14-M1: both signatures recoverable after restart');

  // R14-M2: Non-ENOENT readdirSync error on legacy directory during verifyActiveCanonicalCandidate fails closed!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cidM2 = 'r14m2-legacy-eacces';
  const mkLegM2 = (turns, evicted = new Set()) => {
    const raw = geminiRaw(turns, { cascadeId: cidM2, evicted });
    raw.request.contents[0].parts[0].text = 'Intro prose <USER_REQUEST>\ncontext: synthetic gemini session\n</USER_REQUEST>';
    return raw;
  };
  const gM2 = geminiBody(mkLegM2(16));
  const legMsgsM2 = legacyGeminiMessages(gM2.body.messages);
  const legKeyM2 = geminiSessionKey(mkLegM2(16), { messages: legMsgsM2 }, 'cred-synthetic');
  const rM2a = await hM2.t.run(gM2.key, gM2.body, 5e5, true);
  const oM2a = JSON.parse(fs.readFileSync(rM2a._file, 'utf8'));
  delete oM2a.mediaOmit;
  fs.writeFileSync(rM2a._file, JSON.stringify(oM2a));
  hM2.store.cache.delete(gM2.key);
  hM2.t.onUsage(gM2.key, { input_tokens: 4000 }, gM2.body, 4000, ruleIdOf(rM2a));
  const gM2Evict = geminiBody(mkLegM2(24, new Set([1, 2, 3, 4])));
  assert.equal(await hM2.t.ensureUnder(gM2.key, gM2Evict.body), null);
  const legDirM2 = path.join(dirM2, 'store', legKeyM2);
  const origReaddirM2 = fs.readdirSync;
  let failLegDirVerify = false;
  let legDirEaccesHits = 0;
  const origPubM2 = hM2.store.publish.bind(hM2.store);
  hM2.store.publish = (s, rule, opts) => {
    const out = origPubM2(s, rule, opts);
    failLegDirVerify = true;
    return out;
  };
  fs.readdirSync = (p, ...rest) => {
    if (failLegDirVerify && p === legDirM2) {
      legDirEaccesHits++;
      throw Object.assign(new Error('legacy dir EACCES'), { code: 'EACCES' });
    }
    return origReaddirM2.call(fs, p, ...rest);
  };
  let resM2;
  try {
    resM2 = await hM2.t.ensureUnder(gM2.key, gM2Evict.body);
  } finally {
    fs.readdirSync = origReaddirM2;
    hM2.store.publish = origPubM2;
  }
  assert.ok(legDirEaccesHits >= 1, 'R14-M2: legacy directory EACCES actually hit during activation verification');
  assert.equal(resM2, null, 'R14-M2: inaccessible legacy directory rejected activation fail-closed');

  // R15-M1 + R16-L1: Same canonical JSON basename regenerated generations (A1 committed retirement -> genuine rewind
  // shorter than B's cut -> A2 applied & retired -> fails & replays) keeps A1's redirect intact while clearing ONLY A2's!
  const dir15m1 = tmp();
  const h15m1 = makeHarness(dir15m1, { hardCap: 9000 });
  const c15a = claudeConv(20);
  const k15 = sessionKey(c15a);
  const rA1 = await h15m1.t.run(k15, c15a, 5e5, true);
  const origJsonPath15 = rA1._file;
  const origSigA1 = rA1._sigFile;
  h15m1.t.onUsage(k15, { input_tokens: 4000 }, c15a, 4000, ruleIdOf(rA1));
  const c15b = claudeConv(35, { editAt: rA1.keepHead + 3, editText: 'r15m1 retire A1' });
  assert.equal(await h15m1.t.ensureUnder(k15, c15b), null);
  const rB15 = await h15m1.t.ensureUnder(k15, c15b);
  assert.ok(rB15);
  assert.ok(h15m1.store.sigRedirects.has(origSigA1), 'R15-M1: A1 redirect installed');
  // Rewind strictly shorter than B's cut (`rB15.prefixLen`), regenerate A2 at the EXACT SAME canonical JSON filename (`origJsonPath15`)!
  const a2Obj = JSON.parse(fs.readFileSync(path.join(dir15m1, 'store', k15, 'superseded', path.basename(origJsonPath15)), 'utf8'));
  a2Obj.summary = `${a2Obj.header || ''}REGENERATED-A2-DISTINCT-SIG-DIGEST`;
  fs.writeFileSync(origJsonPath15, JSON.stringify(a2Obj));
  h15m1.store.cache.delete(k15);
  const rA2 = h15m1.store.rules(k15).find((r) => r._file === origJsonPath15);
  const origSigA2 = rA2._sigFile;
  assert.notEqual(origSigA2, origSigA1, 'R15-M1: regenerated A2 shares canonical JSON basename but has distinct _sigFile digest');
  const rewindConv = { ...c15a, messages: c15a.messages.slice(0, rA2.prefixLen + 1) };
  assert.ok(rewindConv.messages.length > rA2.prefixLen && rewindConv.messages.length < rB15.prefixLen, 'R16-L1: genuine rewind matching A2 and strictly shorter than B cut');
  h15m1.t.onUsage(k15, { input_tokens: 2000 }, rewindConv, 2000, ruleIdOf(rA2), { start: false });
  assert.equal(h15m1.t.st(k15).applied, ruleIdOf(rA2), 'R16-L1: applied stack genuinely rewound to A2');
  const c15c = claudeConv(36, { editAt: rA2.keepHead + 3, editText: 'r15m1 fail A2' });
  assert.equal(await h15m1.t.ensureUnder(k15, c15c), null);
  let capturedTx15 = null;
  const origWritePend15 = h15m1.store.writePendingRecovery.bind(h15m1.store);
  const origWriteCalib15 = h15m1.t.writeCalibration.bind(h15m1.t);
  const origRestore15 = h15m1.store.restoreSuperseded.bind(h15m1.store);
  h15m1.store.writePendingRecovery = (s, tx) => { capturedTx15 = tx; return origWritePend15(s, tx); };
  h15m1.t.writeCalibration = () => { h15m1.t.calibFailed = true; };
  h15m1.store.restoreSuperseded = () => ({ restored: 0, failed: 1 });
  assert.equal(await h15m1.t.ensureUnder(k15, c15c), null);
  h15m1.store.writePendingRecovery = origWritePend15;
  h15m1.t.writeCalibration = origWriteCalib15;
  h15m1.store.restoreSuperseded = origRestore15;
  assert.ok(capturedTx15?.moves?.some((m) => m.kind === 'json' && m.srcName === path.basename(origJsonPath15) && m.origSigName === path.basename(origSigA2)), 'R16-L1: manifest captured A2 JSON and exact origSigName');
  assert.equal(h15m1.store.sigRedirects.has(origSigA2), true, 'R16-L1: A2 redirect actually installed before replay');
  assert.equal(h15m1.store.reconcilePendingRecovery(k15), true, 'R15-M1: same-process replay restored A2');
  assert.equal(h15m1.store.sigRedirects.has(origSigA1), true, 'R15-M1: earlier committed A1 redirect preserved despite identical JSON basename');
  assert.equal(h15m1.store.sigRedirects.has(origSigA2), false, 'R15-M1: restored A2 redirect cleared');
  // Late sig on A1 still routes to superseded/ without recreating active file!
  assert.equal(h15m1.store.addSig(rA1, `${'d'.repeat(32)}:${'4'.repeat(16)}`), true);
  assert.ok(!fs.existsSync(origSigA1), 'R15-M1: late A1 sig did not create orphan active file');

  // R15-M2 + R16-M3: Longer Claude competitor with unchanged ruleId & made.from whose compactedAt (non-empty, empty [], and absent) / made.at lineage drifts on disk -> rejected!
  for (const linMode of ['nonEmpty', 'emptyArray', 'absentArray']) {
    const dir15m2 = tmp();
    const h15m2 = makeHarness(dir15m2, { hardCap: 9000 });
    const c15m2a = claudeConv(20);
    const k15m2 = sessionKey(c15m2a);
    const rBase = await h15m2.t.run(k15m2, c15m2a, 5e5, true);
    const c15m2Long = claudeConv(36, { editAt: rBase.keepHead + 1, editText: `unrelated branch ${linMode}` });
    const rCompLong = await h15m2.t.run(k15m2, c15m2Long, 5e5, true);
    assert.equal(rCompLong.made?.from ?? null, null, 'R15-M2: competitor is an unrelated branch, not a planned victim');
    if (linMode === 'emptyArray' || linMode === 'absentArray') {
      const oInit = JSON.parse(fs.readFileSync(rCompLong._file, 'utf8'));
      if (linMode === 'emptyArray') oInit.compactedAt = [];
      else delete oInit.compactedAt;
      fs.writeFileSync(rCompLong._file, JSON.stringify(oInit));
      h15m2.store.cache.delete(k15m2);
      h15m2.store.rules(k15m2); // warm cache!
    }
    h15m2.t.onUsage(k15m2, { input_tokens: 4000 }, c15m2a, 4000, ruleIdOf(rBase));
    const c15m2Mut = claudeConv(35, { editAt: rBase.keepHead + 3, editText: `r15m2 mut ${linMode}` });
    assert.equal(await h15m2.t.ensureUnder(k15m2, c15m2Mut), null);
    const origWritePending15m2 = h15m2.store.writePendingRecovery.bind(h15m2.store);
    h15m2.store.writePendingRecovery = (s, tx) => {
      const oLong = JSON.parse(fs.readFileSync(rCompLong._file, 'utf8'));
      if (linMode === 'nonEmpty') oLong.compactedAt = ['2026-01-01T00:00:00.000Z', ...(oLong.compactedAt || [])];
      else oLong.made = { ...(oLong.made || {}), at: '2025-01-01T00:00:00.000Z' };
      fs.writeFileSync(rCompLong._file, JSON.stringify(oLong));
      return origWritePending15m2(s, tx);
    };
    h15m2.logs.length = 0;
    const res15m2 = await h15m2.t.ensureUnder(k15m2, c15m2Mut);
    h15m2.store.writePendingRecovery = origWritePending15m2;
    assert.equal(res15m2, null, `R15-M2/R16-M3 (${linMode}): competitor lineage drift rejected activation`);
    assert.ok(h15m2.logs.some((l) => l.includes('absent from or differs from post-match cache')), `R16-M3 (${linMode}): logged competitor lineage mismatch`);
  }
});

test('R16-H2/H3 & R16-M1/M2/M4: reused candidate prefixLen mismatch rejected; victim replaced before manifest planning refused & cache invalidated; committed & candidate replay require matching inode; inconsistent origSigName rejected & omitted origSigName derived; addSig synchronizes reloaded active cache handles', async () => {
  // R16-H2 + R17-L1 + R17-M1: (a) Independent prefixLen-only drift (no prefixDigests), (b) changedFiles drift with calibration & fresh-store assertions, (c) toolRefs undefined vs [] distinction, and (d) cachedPub !== published replacement-field check!
  const dirH2 = tmp();
  const hH2 = makeHarness(dirH2, { hardCap: 500 });
  const a1 = { tools: [{}], messages: claudeConv(20).messages };
  const aKey = sessionKey(a1);
  const rb1 = await hH2.t.run(aKey, a1, 5e5, true);
  hH2.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rb1));
  const a2 = { tools: [{}], messages: claudeConv(35, { editAt: rb1.keepHead + 3, editText: 'r16h2 cut drift' }).messages };
  const dirProbe = tmp();
  const hProbe = makeHarness(dirProbe, { hardCap: 9000 });
  const rp1 = await hProbe.t.run(aKey, a1, 5e5, true);
  hProbe.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rp1));
  await hProbe.t.ensureUnder(aKey, a2);
  const rp2 = await hProbe.t.ensureUnder(aKey, a2);
  const reusedPath = path.join(dirH2, 'store', aKey, path.basename(rp2._file));
  const v1Obj = JSON.parse(fs.readFileSync(rp2._file, 'utf8'));
  delete v1Obj.prefixDigests; // omit prefixDigests so prefixLen-only drift is tested independently!
  v1Obj.made = { ...(v1Obj.made || {}), from: null, recoveredFrom: ruleIdOf(rb1) };
  v1Obj.summary = `${v1Obj.header || ''}SAME-SUMMARY-CUT-TEST ${'z'.repeat(6000)}`;
  fs.writeFileSync(reusedPath, JSON.stringify(v1Obj));
  hH2.store.cache.delete(aKey);
  hH2.store.rules(aKey); // warm cache with V1 (original prefixLen, no prefixDigests)
  // On disk, replace with V2 changing ONLY prefixLen (identical summary, ruleId, recoveredFrom, no prefixDigests)!
  const v2Obj = { ...v1Obj, prefixLen: v1Obj.prefixLen + 1 };
  fs.writeFileSync(reusedPath, JSON.stringify(v2Obj));
  assert.equal(await hH2.t.ensureUnder(aKey, a2), null);
  hH2.logs.length = 0;
  assert.equal(await hH2.t.ensureUnder(aKey, a2), null, 'R16-H2/R17-L1: independent prefixLen-only reused candidate rejected');
  assert.ok(hH2.logs.some((l) => l.includes('differs from in-memory generation')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirH2, 'store', CALIBRATION_FILE), 'utf8'))[aKey]?.applied, ruleIdOf(rb1));
  const freshH2 = new RuleStore(path.join(dirH2, 'store'), () => {});
  assert.equal(freshH2.rules(aKey).find((r) => r._file === reusedPath)?.prefixLen, v2Obj.prefixLen);
  // (b) Replacement-bound field drift (same summary & prefixLen, changed changedFiles) with calibration & fresh-store assertions!
  const dirH2b = tmp();
  const hH2b = makeHarness(dirH2b, { hardCap: 500 });
  const rb1b = await hH2b.t.run(aKey, a1, 5e5, true);
  hH2b.t.onUsage(aKey, { input_tokens: 4000 }, a1, 4000, ruleIdOf(rb1b));
  const reusedPathB = path.join(dirH2b, 'store', aKey, path.basename(rp2._file));
  fs.writeFileSync(reusedPathB, JSON.stringify(v1Obj));
  hH2b.store.cache.delete(aKey);
  hH2b.store.rules(aKey); // warm cache with V1
  const v2AttObj = { ...v1Obj, changedFiles: ['/tmp/synthetic-changed-file.txt'] };
  fs.writeFileSync(reusedPathB, JSON.stringify(v2AttObj));
  assert.equal(await hH2b.t.ensureUnder(aKey, a2), null);
  hH2b.logs.length = 0;
  assert.equal(await hH2b.t.ensureUnder(aKey, a2), null, 'R16-H2: same-summary same-prefixLen changed-replacement-digest reused candidate rejected');
  assert.ok(hH2b.logs.some((l) => l.includes('differs from in-memory generation')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirH2b, 'store', CALIBRATION_FILE), 'utf8'))[aKey]?.applied, ruleIdOf(rb1b), 'R17-L1: calibration preserved after changedFiles drift rejection');
  const freshH2b = new RuleStore(path.join(dirH2b, 'store'), () => {});
  assert.deepEqual(freshH2b.rules(aKey).find((r) => r._file === reusedPathB)?.changedFiles, ['/tmp/synthetic-changed-file.txt'], 'R17-L1: fresh store observes disk changedFiles');
  // (c) R17-M1: toolRefs omission (undefined) vs explicit empty array ([]) AND cachedPub !== published replacement-field check!
  const dirM1Cand = tmp();
  const sM1Cand = new RuleStore(path.join(dirM1Cand, 'store'), () => {});
  fs.mkdirSync(path.join(dirM1Cand, 'store', aKey), { recursive: true });
  const vOmit = { ...v1Obj };
  delete vOmit.toolRefs;
  const vEmpty = { ...vOmit, toolRefs: [] };
  const candPathM1c = path.join(dirM1Cand, 'store', aKey, path.basename(rp2._file));
  fs.writeFileSync(candPathM1c, JSON.stringify(vEmpty));
  const candShaEmpty = createHash('sha256').update(JSON.stringify(vEmpty)).digest('hex');
  const pubOmit = { ...vOmit, _file: candPathM1c, _sigs: new Set(), _journalBroken: false };
  const pubEmpty = { ...vEmpty, _file: candPathM1c, _sigs: new Set(), _journalBroken: false };
  sM1Cand.cache.set(aKey, [pubEmpty]);
  assert.equal(sM1Cand.verifyActiveCanonicalCandidate(aKey, pubOmit, candShaEmpty).ok, false, 'R17-M1: omitted toolRefs vs explicit [] rejected on published');
  // Now published matches disk (vEmpty), while SEPARATE cachedPub has mutated changedFiles/summary -> rejected too!
  const staleCached = { ...pubEmpty, changedFiles: ['/tmp/stale-cache-only.txt'] };
  sM1Cand.cache.set(aKey, [staleCached]);
  assert.equal(sM1Cand.verifyActiveCanonicalCandidate(aKey, pubEmpty, candShaEmpty).ok, false, 'R17-M1: replacement-bound drift on separate cachedPub rejected');
  sM1Cand.cache.set(aKey, [pubEmpty]);
  assert.equal(sM1Cand.verifyActiveCanonicalCandidate(aKey, pubEmpty, candShaEmpty).ok, true, 'R17-M1: exact match on both published and cachedPub accepted');

  // R16-H3: Victim JSON replaced on disk with a different valid generation BEFORE manifest planning -> planSupersedeManifest rejects, invalidates cache, and preserves replacement untouched!
  const dirH3 = tmp();
  const hH3 = makeHarness(dirH3, { hardCap: 9000 });
  const cH3 = claudeConv(20);
  const kH3 = sessionKey(cH3);
  const rH3a = await hH3.t.run(kH3, cH3, 5e5, true);
  hH3.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3a));
  const cH3Mut = claudeConv(35, { editAt: rH3a.keepHead + 3, editText: 'r16h3 victim changed' });
  assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null);
  const replacedVictimObj = JSON.parse(fs.readFileSync(rH3a._file, 'utf8'));
  replacedVictimObj.summary = `${replacedVictimObj.header || ''}REPLACED-VICTIM-BEFORE-PLAN`;
  const replacedVictimBytes = JSON.stringify(replacedVictimObj);
  const origPlanH3 = hH3.store.planSupersedeManifest.bind(hH3.store);
  hH3.store.planSupersedeManifest = (...args) => {
    fs.writeFileSync(rH3a._file, replacedVictimBytes);
    return origPlanH3(...args);
  };
  assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null, 'R16-H3: victim changed before manifest planning rejected recovery');
  hH3.store.planSupersedeManifest = origPlanH3;
  assert.equal(fs.readFileSync(rH3a._file, 'utf8'), replacedVictimBytes, 'R16-H3: replacement bytes preserved in place (NOT retired)');
  assert.ok(!fs.existsSync(hH3.store.pendingRecoveryFile(kH3)), 'R16-H3: no WAL written after rejected planning');
  assert.ok(hH3.store.rules(kH3).some((r) => r.summary.includes('REPLACED-VICTIM-BEFORE-PLAN')), 'R16-H3: cache invalidated & reloaded replacement');

  // R16-M1: Committed retirement & uncommitted candidate cleanup both reject byte-identical files on DIFFERENT inodes!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1a = await hM1.t.run(kM1, cM1, 5e5, true);
  const candObjM1 = {
    ...rM1a,
    prefixHash: sha('r16m1-ph'),
    summary: `${rM1a.header || ''}R16M1-CAND`,
    made: { ...(rM1a.made || {}), from: undefined, recoveredFrom: ruleIdOf(rM1a) },
  };
  delete candObjM1._file; delete candObjM1._sigs; delete candObjM1._journalBroken; delete candObjM1.made.from;
  const candIdM1 = ruleIdOf(candObjM1);
  const candFileM1 = `${String(candObjM1.prefixLen).padStart(6, '0')}-${candIdM1.slice(0, 16)}.json`;
  const candPathM1 = path.join(dirM1, 'store', kM1, candFileM1);
  const candBytesM1 = JSON.stringify(candObjM1);
  fs.writeFileSync(candPathM1, candBytesM1);
  const candShaM1 = createHash('sha256').update(candBytesM1).digest('hex');
  const planM1 = hM1.store.planSupersedeManifest(
    kM1, new Map([[kM1, new Set([ruleIdOf(rM1a)])]]),
    candFileM1, candIdM1, candShaM1, false, ruleIdOf(rM1a), new Set([kM1]),
  );
  const supDirM1 = path.join(dirM1, 'store', kM1, 'superseded');
  fs.mkdirSync(supDirM1, { recursive: true });
  // (a) Committed retirement: place byte-identical copy on a DIFFERENT inode at supDirM1/<rM1a>
  fs.writeFileSync(path.join(supDirM1, path.basename(rM1a._file)), fs.readFileSync(rM1a._file));
  fs.writeFileSync(path.join(dirM1, 'store', CALIBRATION_FILE), JSON.stringify({ [kM1]: { applied: candIdM1, scale: 1, at: Date.now() } }));
  hM1.store.writePendingRecovery(kM1, planM1.tx);
  const logsM1a = [];
  const sM1Committed = new RuleStore(path.join(dirM1, 'store'), (m) => logsM1a.push(m));
  assert.equal(sM1Committed.reconcilePendingRecovery(kM1), false, 'R16-M1: committed replay rejected byte-identical different-inode destination');
  assert.ok(logsM1a.some((l) => l.includes('different inode')), 'R16-M1: committed replay hit inode check specifically');
  assert.ok(fs.existsSync(rM1a._file) && fs.existsSync(path.join(supDirM1, path.basename(rM1a._file))), 'R16-M1: both committed copies preserved');
  // (b) Uncommitted candidate cleanup (JSON and sidecar): place byte-identical copies on DIFFERENT inodes in supDirM1
  fs.rmSync(path.join(supDirM1, path.basename(rM1a._file)));
  fs.writeFileSync(path.join(supDirM1, candFileM1), candBytesM1);
  fs.writeFileSync(path.join(dirM1, 'store', kM1, `${candFileM1}.resume`), JSON.stringify({ hash: sha('sc'), media: [] }));
  fs.writeFileSync(path.join(supDirM1, `${candFileM1}.resume`), JSON.stringify({ hash: sha('sc'), media: [] }));
  fs.writeFileSync(path.join(dirM1, 'store', CALIBRATION_FILE), JSON.stringify({ [kM1]: { applied: ruleIdOf(rM1a), scale: 1, at: Date.now() } }));
  const logsM1b = [];
  const sM1Uncomm = new RuleStore(path.join(dirM1, 'store'), (m) => logsM1b.push(m));
  assert.equal(sM1Uncomm.reconcilePendingRecovery(kM1), false, 'R16-M1: uncommitted candidate replay rejected byte-identical different-inode destination');
  assert.ok(logsM1b.filter((l) => l.includes('different inode')).length >= 2, 'R16-M1: both candidate sidecar and JSON hit inode check');
  assert.ok(fs.existsSync(candPathM1) && fs.existsSync(path.join(supDirM1, candFileM1)), 'R16-M1: both candidate JSON copies preserved');
  assert.ok(fs.existsSync(path.join(dirM1, 'store', kM1, `${candFileM1}.resume`)) && fs.existsSync(path.join(supDirM1, `${candFileM1}.resume`)), 'R16-M1: both candidate sidecar copies preserved');

  // R16-M2: Wrong-generation origSigName rejected fail-closed; omitted origSigName derived from digest-verified JSON!
  fs.rmSync(path.join(supDirM1, candFileM1));
  fs.rmSync(path.join(supDirM1, `${candFileM1}.resume`));
  fs.rmSync(path.join(dirM1, 'store', kM1, `${candFileM1}.resume`));
  fs.rmSync(candPathM1);
  const wrongTx = structuredClone(planM1.tx);
  const wrongMove = wrongTx.moves.find((m) => m.kind === 'json');
  wrongMove.origSigName = `${path.basename(rM1a._file)}.0000000000000000.sigs`;
  delete wrongMove.reservedSigDstName;
  hM1.store.writePendingRecovery(kM1, wrongTx);
  const logsM2Wrong = [];
  const sM2Wrong = new RuleStore(path.join(dirM1, 'store'), (m) => logsM2Wrong.push(m));
  assert.equal(sM2Wrong.reconcilePendingRecovery(kM1), false, 'R16-M2: wrong-generation origSigName rejected fail-closed');
  assert.ok(logsM2Wrong.some((l) => l.includes('origSigName mismatch')), 'R16-M2: rejected specifically on origSigName mismatch');
  const omittedTx = structuredClone(planM1.tx);
  const omittedMove = omittedTx.moves.find((m) => m.kind === 'json');
  delete omittedMove.origSigName;
  delete omittedMove.reservedSigDstName;
  hM1.store.writePendingRecovery(kM1, omittedTx);
  hM1.store.sigRedirects.set(rM1a._sigFile, path.join(supDirM1, path.basename(rM1a._sigFile)));
  assert.equal(hM1.store.reconcilePendingRecovery(kM1), true, 'R16-M2: omitted origSigName derived from digest-verified JSON');
  assert.equal(hM1.store.sigRedirects.has(rM1a._sigFile), false, 'R16-M2: derived redirect cleared cleanly');

  // R16-M4: Late addSig through pre-replay outstanding handle synchronizes _sigs AND _journalBroken across reloaded active cached handle!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const oldHandle = await hM4.t.run(kM4, cM4, 5e5, true);
  hM4.store.cache.delete(kM4);
  const reloadedHandle = hM4.store.rules(kM4).find((r) => r._file === oldHandle._file);
  assert.notEqual(reloadedHandle, oldHandle);
  const lateKeyM4 = `${'e'.repeat(32)}:${'7'.repeat(16)}`;
  assert.equal(hM4.store.addSig(oldHandle, lateKeyM4), true);
  assert.equal(reloadedHandle._sigs.has(lateKeyM4), true, 'R16-M4: reloaded cached handle synchronized with late addSig');
  assert.equal(hM4.store.summaryThinkingKeys(kM4)?.has('e'.repeat(32)), true, 'R16-M4: warm running store summaryThinkingKeys sees late signature');
  const freshM4 = new RuleStore(path.join(dirM4, 'store'), () => {});
  assert.equal(freshM4.summaryThinkingKeys(kM4)?.has('e'.repeat(32)), true, 'R16-M4: fresh store agrees with warm running store');
  // Also prove journal freeze propagates across handles when append fails!
  const origOpenM4 = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (String(p).endsWith('.sigs')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return origOpenM4.call(fs, p, ...rest);
  };
  try {
    assert.equal(hM4.store.addSig(oldHandle, `${'f'.repeat(32)}:${'8'.repeat(16)}`), false);
  } finally {
    fs.openSync = origOpenM4;
  }
  assert.equal(oldHandle._journalBroken, true);
  assert.equal(reloadedHandle._journalBroken, true, 'R16-M4: journal freeze propagated to reloaded cached handle');
  assert.equal(hM4.store.summaryThinkingKeys(kM4), null, 'R16-M4: warm summaryThinkingKeys fails closed after propagated freeze');
  // Even after cache invalidation, the frozen generation stays frozen in the running store!
  hM4.store.cache.delete(kM4);
  assert.equal(hM4.store.summaryThinkingKeys(kM4), null, 'R16-M4: journal freeze survives cache invalidation in running store');
});

test('R17-H1/H2/H3 & R17-M2/M3/M4: planning-time EIO never quarantines A or .sigs; partial live rollback + late addSig heals cleanly on replay; on-disk graft drift (hasGraftedHistory, made.graft, grafted blocks) rejected; probeHardLink tracks ownership & reports cleanup errors; BigInt >2^53 inode collision rejected; retired frozen sig journal freezes summaryThinkingKeys & duplicate shortcut respects freeze', async () => {
  // R17-H1: Persistent EIO on A JSON during manifest planning AND immediate subsequent reload NEVER quarantines A, .sigs, or sidecars!
  const dirH1 = tmp();
  const hH1 = makeHarness(dirH1, { hardCap: 9000 });
  const cH1 = claudeConv(20);
  const kH1 = sessionKey(cH1);
  const rH1 = await hH1.t.run(kH1, cH1, 5e5, true);
  hH1.store.addSig(rH1, `${'1'.repeat(32)}:${'a'.repeat(16)}`);
  const origJsonH1 = fs.readFileSync(rH1._file, 'utf8');
  const origSigH1 = fs.readFileSync(rH1._sigFile, 'utf8');
  hH1.t.onUsage(kH1, { input_tokens: 4000 }, cH1, 4000, ruleIdOf(rH1));
  const cH1Mut = claudeConv(35, { editAt: rH1.keepHead + 3, editText: 'r17h1 plan EIO' });
  assert.equal(await hH1.t.ensureUnder(kH1, cH1Mut), null);
  const origReadFileH1 = fs.readFileSync;
  let injectEioH1 = false;
  let eioHitsH1 = 0;
  const origPlanH1 = hH1.store.planSupersedeManifest.bind(hH1.store);
  hH1.store.planSupersedeManifest = (...args) => {
    injectEioH1 = true;
    return origPlanH1(...args);
  };
  fs.readFileSync = (p, ...rest) => {
    if (injectEioH1 && p === rH1._file) {
      eioHitsH1++;
      throw Object.assign(new Error('disk I/O error'), { code: 'EIO' });
    }
    return origReadFileH1.call(fs, p, ...rest);
  };
  try {
    assert.equal(await hH1.t.ensureUnder(kH1, cH1Mut), null, 'R17-H1: planning EIO aborted recovery cleanly');
    // Immediately attempt a reload while EIO is STILL active -> MUST NOT quarantine A or .sigs!
    assert.equal(hH1.store.rules(kH1).length, 0);
  } finally {
    fs.readFileSync = origReadFileH1;
    hH1.store.planSupersedeManifest = origPlanH1;
  }
  assert.ok(eioHitsH1 >= 2, 'R17-H1: EIO hit both manifest planning and immediate reload');
  const filesH1 = fs.readdirSync(path.join(dirH1, 'store', kH1));
  assert.equal(filesH1.filter((f) => f.includes('.corrupt-')).length, 0, 'R17-H1: ZERO .corrupt-* quarantine files created');
  assert.equal(fs.readFileSync(rH1._file, 'utf8'), origJsonH1, 'R17-H1: original JSON preserved intact');
  assert.equal(fs.readFileSync(rH1._sigFile, 'utf8'), origSigH1, 'R17-H1: original .sigs preserved intact');
  assert.equal(ruleIdOf(hH1.store.matchAnyDetailed(cH1.messages, kH1).hit?.rule), ruleIdOf(rH1), 'R17-H1: A usable again immediately after EIO clears');

  // R17-H2: Actual partial live rollback (.sigs restored to active while .json fails) + late addSig through old handle A -> replay succeeds cleanly with full provenance!
  const dirH2 = tmp();
  const hH2 = makeHarness(dirH2, { hardCap: 9000 });
  const cH2 = claudeConv(20);
  const kH2 = sessionKey(cH2);
  const rH2 = await hH2.t.run(kH2, cH2, 5e5, true);
  const sigInitH2 = `${'2'.repeat(32)}:${'b'.repeat(16)}`;
  assert.equal(hH2.store.addSig(rH2, sigInitH2), true);
  hH2.t.onUsage(kH2, { input_tokens: 4000 }, cH2, 4000, ruleIdOf(rH2));
  const cH2Mut = claudeConv(35, { editAt: rH2.keepHead + 3, editText: 'r17h2 partial rollback' });
  assert.equal(await hH2.t.ensureUnder(kH2, cH2Mut), null);
  const origWriteCalibH2 = hH2.t.writeCalibration.bind(hH2.t);
  const origMoveExH2 = hH2.store.moveExclusive.bind(hH2.store);
  let failJsonRestoreH2 = false;
  let jsonRestoreBlockedH2 = 0;
  hH2.t.writeCalibration = () => {
    failJsonRestoreH2 = true;
    hH2.t.calibFailed = true;
  };
  hH2.store.moveExclusive = (src, dstDir, dstName) => {
    // Allow .sigs to restore back to active dir, while blocking ONLY A's .json restoration!
    if (failJsonRestoreH2 && dstName === path.basename(rH2._file) && dstDir === path.join(dirH2, 'store', kH2)) {
      jsonRestoreBlockedH2++;
      throw Object.assign(new Error('transient json restore failure'), { code: 'EIO' });
    }
    return origMoveExH2(src, dstDir, dstName);
  };
  try {
    assert.equal(await hH2.t.ensureUnder(kH2, cH2Mut), null);
  } finally {
    hH2.t.writeCalibration = origWriteCalibH2;
    hH2.store.moveExclusive = origMoveExH2;
  }
  assert.equal(jsonRestoreBlockedH2, 1, 'R17-H2: blocked ONLY JSON restore while .sigs moved back to active');
  assert.ok(fs.existsSync(rH2._sigFile), 'R17-H2: active .sigs was restored');
  assert.ok(!fs.existsSync(rH2._file), 'R17-H2: A JSON still sits in superseded/ pending replay');
  assert.equal(hH2.store.sigRedirects.has(rH2._sigFile), false, 'R17-H2: redirect cleared immediately upon .sigs restoration');
  // Late signature arrives via OLD handle rH2 while transaction is still unresolved!
  const sigLateH2 = `${'3'.repeat(32)}:${'c'.repeat(16)}`;
  assert.equal(hH2.store.addSig(rH2, sigLateH2), true, 'R17-H2: late addSig appended directly to restored active .sigs');
  const supSigsH2 = fs.readdirSync(path.join(dirH2, 'store', kH2, 'superseded')).filter((x) => x.endsWith('.sigs'));
  assert.equal(supSigsH2.length, 0, 'R17-H2: late addSig did NOT recreate colliding journal in superseded/');
  // Now retry replay after JSON fault cleared -> MUST succeed cleanly!
  assert.equal(hH2.store.reconcilePendingRecovery(kH2), true, 'R17-H2: replay succeeded cleanly after partial rollback + late sig');
  assert.ok(fs.existsSync(rH2._file), 'R17-H2: A JSON restored');
  const warmKeysH2 = hH2.store.summaryThinkingKeys(kH2);
  const freshKeysH2 = new RuleStore(path.join(dirH2, 'store'), () => {}).summaryThinkingKeys(kH2);
  assert.ok(warmKeysH2?.has('2'.repeat(32)) && warmKeysH2?.has('3'.repeat(32)), 'R17-H2: warm store has both initial and late signatures');
  assert.ok(freshKeysH2?.has('2'.repeat(32)) && freshKeysH2?.has('3'.repeat(32)), 'R17-H2: fresh store has both initial and late signatures');

  // R17-H3: Three independent on-disk graft mutations (hasGraftedHistory, made.graft, grafted block attr) while warm cache is non-grafted -> refused before PENDING_RECOVERY & cache invalidated!
  for (const graftMode of ['hasGraftedHistory', 'madeGraft', 'blockAttr']) {
    const dirH3 = tmp();
    const hH3 = makeHarness(dirH3, { hardCap: 9000 });
    const cH3 = claudeConv(20);
    const kH3 = sessionKey(cH3);
    const rH3 = await hH3.t.run(kH3, cH3, 5e5, true);
    hH3.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3));
    const cH3Mut = claudeConv(35, { editAt: rH3.keepHead + 3, editText: `r17h3 ${graftMode}` });
    assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null);
    const graftedObj = JSON.parse(fs.readFileSync(rH3._file, 'utf8'));
    if (graftMode === 'hasGraftedHistory') graftedObj.hasGraftedHistory = true;
    else if (graftMode === 'madeGraft') graftedObj.made = { ...(graftedObj.made || {}), graft: { from: '/tmp/synthetic-graft.json', parts: [1] } };
    else graftedObj.blocks = [{ attrs: { grafted: '1' }, items: [{ kind: 'work-summary', text: 'grafted block' }] }];
    const graftedBytes = JSON.stringify(graftedObj);
    const origPlanH3 = hH3.store.planSupersedeManifest.bind(hH3.store);
    hH3.store.planSupersedeManifest = (...args) => {
      // Persist grafted metadata on disk preserving identical summary, ruleId, cut, timestamps & replacementDigest!
      fs.writeFileSync(rH3._file, graftedBytes);
      return origPlanH3(...args);
    };
    assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null, `R17-H3 (${graftMode}): newly persisted graft metadata refused before WAL`);
    hH3.store.planSupersedeManifest = origPlanH3;
    assert.ok(!fs.existsSync(hH3.store.pendingRecoveryFile(kH3)), `R17-H3 (${graftMode}): no PENDING_RECOVERY written`);
    assert.equal(fs.readFileSync(rH3._file, 'utf8'), graftedBytes, `R17-H3 (${graftMode}): grafted victim untouched in active dir`);
    assert.equal(hH3.store.cache.has(kH3), false, `R17-H3 (${graftMode}): cache invalidated after graft mismatch`);
  }

  // R17-M2: probeHardLink never deletes pre-existing files on EEXIST and fails preflight on unlink cleanup error!
  const dirM2 = tmp();
  const sM2 = new RuleStore(path.join(dirM2, 'store'), () => {});
  const srcDirM2 = path.join(dirM2, 'store', 'probe-sess');
  const dstDirM2 = path.join(srcDirM2, 'superseded');
  fs.mkdirSync(dstDirM2, { recursive: true });
  const preExistingDst = path.join(dstDirM2, 'preexisting-marker');
  fs.writeFileSync(preExistingDst, 'untouched');
  const origOpenM2a = fs.openSync;
  const origLinkM2 = fs.linkSync;
  const origUnlinkM2 = fs.unlinkSync;
  // (a) EEXIST on src must NOT delete pre-existing file
  let unlinkedOnSrcEexist = 0;
  fs.openSync = (p, ...rest) => {
    if (String(p).includes('.hl-probe-')) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    return origOpenM2a.call(fs, p, ...rest);
  };
  fs.unlinkSync = (p) => {
    if (String(p).includes('.hl-probe-')) unlinkedOnSrcEexist++;
    return origUnlinkM2.call(fs, p);
  };
  try {
    assert.equal(sM2.probeHardLink(srcDirM2, dstDirM2).ok, false);
    assert.equal(unlinkedOnSrcEexist, 0, 'R17-M2: probeHardLink did not unlink unowned src on EEXIST');
  } finally {
    fs.openSync = origOpenM2a;
    fs.unlinkSync = origUnlinkM2;
  }
  // (b) EEXIST on linkSync(dst) must unlink ONLY owned src, NEVER unowned dst
  const unlinkedPathsB = [];
  fs.linkSync = (s, d) => {
    if (String(d).includes('.hl-probe-')) throw Object.assign(new Error('dst exists'), { code: 'EEXIST' });
    return origLinkM2.call(fs, s, d);
  };
  fs.unlinkSync = (p) => {
    unlinkedPathsB.push(String(p));
    return origUnlinkM2.call(fs, p);
  };
  try {
    assert.equal(sM2.probeHardLink(srcDirM2, dstDirM2).ok, false);
    assert.equal(unlinkedPathsB.filter((p) => p.startsWith(`${dstDirM2}${path.sep}`)).length, 0, 'R17-M2: probeHardLink did not unlink unowned dst on EEXIST');
    assert.equal(unlinkedPathsB.length, 1, 'R17-M2: probeHardLink cleaned up only its owned src');
  } finally {
    fs.linkSync = origLinkM2;
    fs.unlinkSync = origUnlinkM2;
  }
  // (c) Unlink cleanup failure after linkSync succeeds MUST fail preflight!
  const leftoversM2 = [];
  fs.unlinkSync = (p) => {
    if (String(p).startsWith(`${dstDirM2}${path.sep}.hl-probe-`)) {
      leftoversM2.push(String(p));
      throw Object.assign(new Error('unlink EPERM'), { code: 'EPERM' });
    }
    return origUnlinkM2.call(fs, p);
  };
  try {
    const resClean = sM2.probeHardLink(srcDirM2, dstDirM2);
    assert.equal(resClean.ok, false, 'R17-M2: cleanup unlink failure fails preflight explicitly');
    assert.ok(resClean.error.includes('cleanup failed'));
  } finally {
    fs.unlinkSync = origUnlinkM2;
    for (const f of leftoversM2) { try { fs.unlinkSync(f); } catch {} }
  }

  // R17-M3: BigInt >2^53 distinct inodes (9007199254740992n vs 9007199254740993n, identical as Number!) rejected in replay!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const cM3 = claudeConv(20);
  const kM3 = sessionKey(cM3);
  const rM3 = await hM3.t.run(kM3, cM3, 5e5, true);
  const supDirM3 = path.join(dirM3, 'store', kM3, 'superseded');
  fs.mkdirSync(supDirM3, { recursive: true });
  const candIdM3 = sha('r17m3-cand');
  const planM3 = hM3.store.planSupersedeManifest(
    kM3, new Map([[kM3, new Set([ruleIdOf(rM3)])]]),
    `000030-${candIdM3.slice(0, 16)}.json`, candIdM3, sha('r17m3-bytes'), false, ruleIdOf(rM3), new Set([kM3]),
  );
  const dstJsonM3 = path.join(supDirM3, planM3.tx.moves.find((m) => m.kind === 'json').dstName);
  fs.writeFileSync(dstJsonM3, fs.readFileSync(rM3._file)); // separate inode, identical bytes at exact planned dstName
  hM3.store.writePendingRecovery(kM3, planM3.tx);
  const origLstatM3 = fs.lstatSync;
  let bigintStatHitsM3 = 0;
  fs.lstatSync = (p, opts) => {
    const st = origLstatM3.call(fs, p, opts);
    if (opts?.bigint && (p === rM3._file || p === dstJsonM3)) {
      bigintStatHitsM3++;
      const fakeIno = p === rM3._file ? 9007199254740992n : 9007199254740993n;
      return { isFile: () => true, isDirectory: () => false, dev: 1n, ino: fakeIno };
    }
    return st;
  };
  const logsM3 = [];
  try {
    const sM3 = new RuleStore(path.join(dirM3, 'store'), (m) => logsM3.push(m));
    assert.equal(sM3.reconcilePendingRecovery(kM3), false, 'R17-M3: distinct BigInt >2^53 inodes rejected as different inodes');
    assert.ok(bigintStatHitsM3 >= 2, 'R17-M3: replay used lstatSync({ bigint: true }) on both src and dst');
    assert.ok(logsM3.some((l) => l.includes('different inode')));
  } finally {
    fs.lstatSync = origLstatM3;
  }

  // R17-M4: Failed late addSig on a RETIRED handle freezes strict & partial summaryThinkingKeys, and duplicate-key shortcut does not leak into a frozen peer!
  const dirM4r = tmp();
  const hM4r = makeHarness(dirM4r, { hardCap: 9000 });
  const cM4a = claudeConv(20);
  const kM4r = sessionKey(cM4a);
  const rOld = await hM4r.t.run(kM4r, cM4a, 5e5, true);
  hM4r.t.onUsage(kM4r, { input_tokens: 4000 }, cM4a, 4000, ruleIdOf(rOld));
  const cM4b = claudeConv(35, { editAt: rOld.keepHead + 3, editText: 'r17m4 retire rOld' });
  assert.equal(await hM4r.t.ensureUnder(kM4r, cM4b), null);
  const rNew = await hM4r.t.ensureUnder(kM4r, cM4b);
  assert.ok(rNew, 'R17-M4: rOld retired cleanly');
  const origOpenM4r = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (String(p).includes(`${path.sep}superseded${path.sep}`) && String(p).endsWith('.sigs')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    return origOpenM4r.call(fs, p, ...rest);
  };
  try {
    assert.equal(hM4r.store.addSig(rOld, `${'9'.repeat(32)}:${'1'.repeat(16)}`), false, 'R17-M4: retired handle addSig failed on ENOSPC');
  } finally {
    fs.openSync = origOpenM4r;
  }
  assert.equal(hM4r.store.summaryThinkingKeys(kM4r), null, 'R17-M4: strict summaryThinkingKeys fails closed after retired handle freeze');
  const partialM4r = hM4r.store.summaryThinkingKeys(kM4r, { partial: true });
  assert.equal(partialM4r?.frozen, true, 'R17-M4: partial summaryThinkingKeys marks frozen after retired handle freeze');
  // Duplicate-key shortcut must NOT inject an unverified key into a frozen peer!
  const dirM4dup = tmp();
  const hM4dup = makeHarness(dirM4dup, { hardCap: 9000 });
  const rDup1 = await hM4dup.t.run(kM4r, cM4a, 5e5, true);
  const unverifiedKey = `${'8'.repeat(32)}:${'2'.repeat(16)}`;
  rDup1._sigs.add(unverifiedKey); // stale handle holds key in memory
  hM4dup.store.cache.delete(kM4r);
  const rDupPeer = hM4dup.store.rules(kM4r).find((r) => r._file === rDup1._file);
  rDupPeer._journalBroken = true; // peer is frozen
  assert.equal(hM4dup.store.addSig(rDup1, unverifiedKey), true);
  assert.equal(rDupPeer._sigs.has(unverifiedKey), false, 'R17-M4: duplicate shortcut did not inject key into frozen peer');
  assert.equal(rDup1._journalBroken, true, 'R17-M4: freeze propagated back to stale handle');
});

test('R18-H1/H2 & R18-M1/M2/M3/M4 & R18-L1: persistent EIO fails closed across matching/compaction/onUsage/publish/summaryThinkingKeys without caching partial list; failed per-victim sig rollback freezes generation across evicted handles and avoids replay collision; late first sig on sig-free victim reconciles back to active _sigs; probeHardLink fstatSync failure preserves replacement; replay validates appended sig from single buffer; concurrent canonical arrival never overwritten; forbidGraft independently enforced', async () => {
  // R18-H1: Keep EIO active after cache invalidation through matchAnyDetailed, ensureUnder, background run, onUsage, ordinary publish, and both summaryThinkingKeys modes!
  const dirH1 = tmp();
  const hH1 = makeHarness(dirH1, { hardCap: 9000 });
  const cH1 = claudeConv(20);
  const kH1 = sessionKey(cH1);
  const rH1 = await hH1.t.run(kH1, cH1, 5e5, true);
  hH1.store.addSig(rH1, `${'a'.repeat(32)}:${'1'.repeat(16)}`);
  hH1.t.onUsage(kH1, { input_tokens: 4000 }, cH1, 4000, ruleIdOf(rH1));
  const cH1Grow = claudeConv(35);
  hH1.store.cache.delete(kH1);
  const origReadH1 = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === rH1._file) throw Object.assign(new Error('persistent EIO'), { code: 'EIO' });
    return origReadH1.call(fs, p, ...rest);
  };
  try {
    const mDet = hH1.store.matchAnyDetailed(cH1Grow.messages, kH1);
    assert.equal(mDet.hit, null, 'R18-H1: matchAnyDetailed fails closed on incomplete read');
    assert.equal(mDet.ambiguous, true, 'R18-H1: matchAnyDetailed signals ambiguous on incomplete read');
    assert.equal(await hH1.t.ensureUnder(kH1, cH1Grow), null, 'R18-H1: ensureUnder refuses compaction on incomplete read');
    assert.equal(await hH1.t.run(kH1, cH1Grow, 5e5, false), null, 'R18-H1: background compaction refuses on incomplete read');
    // onUsage with a different appliedHash MUST NOT replace s.applied when old is hidden by EIO!
    hH1.t.onUsage(kH1, { input_tokens: 4500 }, cH1Grow, 4500, sha('fake-other-rule'), { start: false });
    assert.equal(hH1.t.st(kH1).applied, ruleIdOf(rH1), 'R18-H1: onUsage preserved s.applied while old read was incomplete');
    // Ordinary publish MUST refuse and NEVER cache a partial rule list!
    const fakeRule = { ...rH1, prefixLen: rH1.prefixLen + 2, prefixHash: sha('r18h1-new'), summary: `${rH1.header || ''}R18H1-NEW` };
    delete fakeRule._file; delete fakeRule._sigs; delete fakeRule._journalBroken;
    assert.equal(hH1.store.publish(kH1, fakeRule), null, 'R18-H1: ordinary publish refused during incomplete read');
    assert.equal(hH1.store.cache.has(kH1), false, 'R18-H1: partial rule list NOT cached');
    // Both strict and partial summaryThinkingKeys fail closed / mark frozen!
    assert.equal(hH1.store.summaryThinkingKeys(kH1), null, 'R18-H1: strict summaryThinkingKeys fails closed');
    assert.equal(hH1.store.summaryThinkingKeys(kH1, { partial: true })?.frozen, true, 'R18-H1: partial summaryThinkingKeys marks frozen');
  } finally {
    fs.readFileSync = origReadH1;
  }
  // Once EIO clears, A reloads cleanly and matches identically to a fresh store!
  const recovMatch = hH1.store.matchAnyDetailed(cH1.messages, kH1);
  assert.equal(recovMatch.ambiguous, false);
  assert.equal(ruleIdOf(recovMatch.hit?.rule), ruleIdOf(rH1), 'R18-H1: A immediately usable again after EIO clears');
  assert.equal(hH1.store.summaryThinkingKeys(kH1)?.has('a'.repeat(32)), true);

  // R18-H2: Cache eviction -> A.sigs moves to superseded/ -> A.json move fails -> A.sigs rollback ALSO fails -> late addSig via stale handle A1 is blocked (frozen), ZERO duplicate active journal, and replay succeeds cleanly once fault clears!
  const dirH2 = tmp();
  const hH2 = makeHarness(dirH2, { hardCap: 9000 });
  const cH2 = claudeConv(20);
  const kH2 = sessionKey(cH2);
  const rA1 = await hH2.t.run(kH2, cH2, 5e5, true);
  assert.equal(hH2.store.addSig(rA1, `${'b'.repeat(32)}:${'2'.repeat(16)}`), true);
  hH2.t.onUsage(kH2, { input_tokens: 4000 }, cH2, 4000, ruleIdOf(rA1));
  // Evict cache and reload so A2 sits in cache while A1 remains an outstanding handle!
  hH2.store.cache.delete(kH2);
  const rA2 = hH2.store.rules(kH2).find((r) => r._file === rA1._file);
  assert.notEqual(rA2, rA1);
  const cH2Mut = claudeConv(35, { editAt: rA1.keepHead + 3, editText: 'r18h2 per-victim rollback' });
  assert.equal(await hH2.t.ensureUnder(kH2, cH2Mut), null);
  const origMoveH2 = hH2.store.moveExclusive.bind(hH2.store);
  let jsonMoveFailed = 0, sigRbFailed = 0;
  hH2.store.moveExclusive = (src, dstDir, dstName) => {
    // Allow A.sigs forward move into superseded/, fail A.json forward move, AND fail A.sigs reverse rollback!
    if (src === rA1._file && dstDir === path.join(dirH2, 'store', kH2, 'superseded')) {
      jsonMoveFailed++;
      throw Object.assign(new Error('json move EIO'), { code: 'EIO' });
    }
    if (dstName === path.basename(rA1._sigFile) && dstDir === path.join(dirH2, 'store', kH2)) {
      sigRbFailed++;
      throw Object.assign(new Error('sig rollback EIO'), { code: 'EIO' });
    }
    return origMoveH2(src, dstDir, dstName);
  };
  try {
    assert.equal(await hH2.t.ensureUnder(kH2, cH2Mut), null);
  } finally {
    hH2.store.moveExclusive = origMoveH2;
  }
  assert.equal(jsonMoveFailed, 1, 'R18-H2: A.json forward move failed');
  assert.equal(sigRbFailed, 1, 'R18-H2: A.sigs reverse rollback failed');
  assert.ok(!fs.existsSync(rA1._sigFile), 'R18-H2: A.sigs still in superseded/');
  // Late signature through ORIGINAL outstanding handle A1 MUST refuse (frozen generation) and NEVER create colliding active .sigs!
  assert.equal(hH2.store.addSig(rA1, `${'c'.repeat(32)}:${'3'.repeat(16)}`), false, 'R18-H2: stale handle A1 frozen across generation');
  assert.ok(!fs.existsSync(rA1._sigFile), 'R18-H2: NO colliding active .sigs created by stale handle A1');
  // Now replay succeeds cleanly after fault clears!
  assert.equal(hH2.store.reconcilePendingRecovery(kH2), true, 'R18-H2: replay restored A.sigs cleanly with zero collision');
  assert.ok(fs.existsSync(rA1._sigFile), 'R18-H2: A.sigs restored to active dir');
  assert.equal(new RuleStore(path.join(dirH2, 'store'), () => {}).summaryThinkingKeys(kH2)?.has('b'.repeat(32)), true);

  // R18-M1: Sig-free victim A retired -> calibration & JSON restore fail -> FIRST late signature arrives in superseded/ at reservedSigDstName -> replay restores BOTH JSON and late-created .sigs so active rule loads _sigs in warm AND fresh stores!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rSigFree = await hM1.t.run(kM1, cM1, 5e5, true);
  assert.ok(!fs.existsSync(rSigFree._sigFile), 'R18-M1: victim starts with zero .sigs file');
  hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rSigFree));
  const cM1Mut = claudeConv(35, { editAt: rSigFree.keepHead + 3, editText: 'r18m1 first late sig' });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  const origWriteCalibM1 = hM1.t.writeCalibration.bind(hM1.t);
  const origRestoreM1 = hM1.store.restoreSuperseded.bind(hM1.store);
  hM1.t.writeCalibration = () => { hM1.t.calibFailed = true; };
  hM1.store.restoreSuperseded = () => ({ restored: 0, failed: 1 });
  assert.equal(await hM1.t.ensureUnder(kM1, cM1Mut), null);
  hM1.t.writeCalibration = origWriteCalibM1;
  hM1.store.restoreSuperseded = origRestoreM1;
  // First signature arrives while A is retired and rollback is unresolved -> lands at reservedSigDstName in superseded/!
  const firstLateSig = `${'d'.repeat(32)}:${'4'.repeat(16)}`;
  assert.equal(hM1.store.addSig(rSigFree, firstLateSig), true);
  assert.ok(!fs.existsSync(rSigFree._sigFile), 'R18-M1: first late sig landed in superseded/, not active dir');
  // Now replay restores A AND moves the late-created reserved journal back to active origSigFile!
  assert.equal(hM1.store.reconcilePendingRecovery(kM1), true, 'R18-M1: replay restored sig-free victim and its late-created journal');
  assert.ok(fs.existsSync(rSigFree._sigFile), 'R18-M1: late-created journal moved to active _sigFile');
  assert.equal(hM1.store.sigRedirects.has(rSigFree._sigFile), false, 'R18-M1: redirect cleared after late sig reconciliation');
  const warmRestored = hM1.store.rules(kM1).find((r) => r._file === rSigFree._file);
  const freshRestored = new RuleStore(path.join(dirM1, 'store'), () => {}).rules(kM1).find((r) => r._file === rSigFree._file);
  assert.equal(warmRestored?._sigs.has(firstLateSig), true, 'R18-M1: warm active rule loaded late first signature into _sigs');
  assert.equal(freshRestored?._sigs.has(firstLateSig), true, 'R18-M1: fresh active rule loaded late first signature into _sigs');

  // R18-M2: probeHardLink fstatSync failure refuses to unlink replacement entry when ownership identity was never established!
  const dirM2 = tmp();
  const sM2 = new RuleStore(path.join(dirM2, 'store'), () => {});
  const srcM2 = path.join(dirM2, 'store', 'p-sess');
  const dstM2 = path.join(srcM2, 'superseded');
  fs.mkdirSync(dstM2, { recursive: true });
  const origOpenM2 = fs.openSync;
  const origFstatM2 = fs.fstatSync;
  const origCloseM2 = fs.closeSync;
  let capturedProbePath = null;
  let probeFd = null;
  let replaceOnClose = false;
  fs.openSync = (p, ...rest) => {
    const fd = origOpenM2.call(fs, p, ...rest);
    if (String(p).includes('.hl-probe-')) { capturedProbePath = String(p); probeFd = fd; }
    return fd;
  };
  fs.fstatSync = (fd, opts) => {
    if (fd === probeFd) {
      replaceOnClose = true;
      throw Object.assign(new Error('fstat EIO'), { code: 'EIO' });
    }
    return origFstatM2.call(fs, fd, opts);
  };
  fs.closeSync = (fd) => {
    origCloseM2.call(fs, fd);
    // Replace after closing fd (Windows-safe) right before probeHardLink runs its cleanup block!
    if (replaceOnClose && fd === probeFd) {
      replaceOnClose = false;
      fs.writeFileSync(`${capturedProbePath}.repl`, 'foreign-replacement');
      fs.renameSync(`${capturedProbePath}.repl`, capturedProbePath);
    }
  };
  try {
    assert.equal(sM2.probeHardLink(srcM2, dstM2).ok, false, 'R18-M2: fstatSync failure fails probe');
    assert.equal(replaceOnClose, false, 'R18-M2: replacement installed before cleanup ran');
    assert.equal(fs.readFileSync(capturedProbePath, 'utf8'), 'foreign-replacement', 'R18-M2: replacement entry preserved untouched when ownership identity was not established');
  } finally {
    fs.openSync = origOpenM2;
    fs.fstatSync = origFstatM2;
    fs.closeSync = origCloseM2;
  }

  // R18-M3: Replay validates appended .sigs records from the single already-read buffer (ZERO second read of the .sigs file)!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const cM3 = claudeConv(20);
  const kM3 = sessionKey(cM3);
  const rM3 = await hM3.t.run(kM3, cM3, 5e5, true);
  assert.equal(hM3.store.addSig(rM3, `${'e'.repeat(32)}:${'5'.repeat(16)}`), true);
  const planM3 = hM3.store.planSupersedeManifest(
    kM3, new Map([[kM3, new Set([ruleIdOf(rM3)])]]),
    `000030-${sha('r18m3').slice(0, 16)}.json`, sha('r18m3'), sha('r18m3-b'), false, ruleIdOf(rM3), new Set([kM3]),
  );
  // Append a valid extra line AFTER planning so st.size > m.size triggers appended-journal validation!
  assert.equal(hM3.store.addSig(rM3, `${'f'.repeat(32)}:${'6'.repeat(16)}`), true);
  hM3.store.writePendingRecovery(kM3, planM3.tx);
  const origReadM3 = fs.readFileSync;
  let sigReadsM3 = 0;
  fs.readFileSync = (p, ...rest) => {
    if (p === rM3._sigFile) {
      sigReadsM3++;
      if (sigReadsM3 >= 2) throw Object.assign(new Error('second read must not happen'), { code: 'EIO' });
    }
    return origReadM3.call(fs, p, ...rest);
  };
  try {
    const sM3 = new RuleStore(path.join(dirM3, 'store'), () => {});
    assert.equal(sM3.reconcilePendingRecovery(kM3), true, 'R18-M3: appended sig validated from single read buffer');
    assert.equal(sigReadsM3, 1, 'R18-M3: exactly one read of .sigs file during replay');
  } finally {
    fs.readFileSync = origReadM3;
  }

  // R18-M4: Concurrent writer installs canonical file AFTER lstatSync(ENOENT) and immediately BEFORE createPrivate -> createPrivate NEVER overwrites it!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4a = await hM4.t.run(kM4, cM4, 5e5, true);
  hM4.t.onUsage(kM4, { input_tokens: 4000 }, cM4, 4000, ruleIdOf(rM4a));
  const cM4Mut = claudeConv(35, { editAt: rM4a.keepHead + 3, editText: 'r18m4 concurrent arrival' });
  assert.equal(await hM4.t.ensureUnder(kM4, cM4Mut), null);
  const concurrentBytes = JSON.stringify({ ...rM4a, prefixHash: sha('concurrent-unrelated'), summary: `${rM4a.header || ''}CONCURRENT-ARRIVAL-PRESERVED` });
  let racedPath = null;
  const origWritePendM4 = hM4.store.writePendingRecovery.bind(hM4.store);
  const origWriteFileM4 = fs.writeFileSync;
  let plantOnSubstituted = false;
  hM4.store.writePendingRecovery = (s, tx) => {
    racedPath = path.join(dirM4, 'store', s, tx.candidateFile);
    plantOnSubstituted = true;
    return origWritePendM4(s, tx);
  };
  fs.writeFileSync = (p, ...rest) => {
    const out = origWriteFileM4.call(fs, p, ...rest);
    // Inside publish(), SUBSTITUTED is written AFTER lstatSync(ENOENT) and IMMEDIATELY BEFORE createPrivate(file, payload)!
    if (plantOnSubstituted && path.basename(String(p)) === 'SUBSTITUTED' && racedPath) {
      plantOnSubstituted = false;
      origWriteFileM4.call(fs, racedPath, concurrentBytes);
    }
    return out;
  };
  try {
    assert.equal(await hM4.t.ensureUnder(kM4, cM4Mut), null, 'R18-M4: createPrivate refused to overwrite concurrently arrived canonical file');
  } finally {
    fs.writeFileSync = origWriteFileM4;
    hM4.store.writePendingRecovery = origWritePendM4;
  }
  assert.equal(plantOnSubstituted, false, 'R18-M4: race window fired right before createPrivate');
  assert.equal(fs.readFileSync(racedPath, 'utf8'), concurrentBytes, 'R18-M4: concurrently arrived canonical file preserved byte-for-byte');
  assert.ok(fs.existsSync(rM4a._file), 'R18-M4: original victim A preserved active');

  // R18-L1: Direct independent forbidGraft test where cache AND disk AGREE on grafted history!
  const dirL1 = tmp();
  const hL1 = makeHarness(dirL1, { hardCap: 9000 });
  const cL1 = claudeConv(20);
  const kL1 = sessionKey(cL1);
  const rL1 = await hL1.t.run(kL1, cL1, 5e5, true);
  const gObj = JSON.parse(fs.readFileSync(rL1._file, 'utf8'));
  gObj.hasGraftedHistory = true;
  fs.writeFileSync(rL1._file, JSON.stringify(gObj));
  hL1.store.cache.delete(kL1);
  const rL1Grafted = hL1.store.rules(kL1).find((r) => r._file === rL1._file);
  assert.equal(rL1Grafted.hasGraftedHistory, true, 'R18-L1: cache and disk agree on grafted history');
  assert.throws(
    () => hL1.store.planSupersedeManifest(
      kL1, new Map([[kL1, new Set([ruleIdOf(rL1Grafted)])]]),
      `000030-${sha('r18l1').slice(0, 16)}.json`, sha('r18l1'), sha('r18l1-b'), false, ruleIdOf(rL1Grafted), new Set([kL1]), { forbidGraft: true },
    ),
    /carries grafted history; refusing retirement/,
    'R18-L1: forbidGraft:true independently rejects even when cache and disk agree',
  );
  // Permitted case when predecessor carries graft (forbidGraft: false):
  const allowedPlan = hL1.store.planSupersedeManifest(
    kL1, new Map([[kL1, new Set([ruleIdOf(rL1Grafted)])]]),
    `000030-${sha('r18l1').slice(0, 16)}.json`, sha('r18l1'), sha('r18l1-b'), false, ruleIdOf(rL1Grafted), new Set([kL1]), { forbidGraft: false },
  );
  assert.equal(allowedPlan.tx.moves.some((m) => m.kind === 'json' && m.srcName === path.basename(rL1._file)), true, 'R18-L1: forbidGraft:false permits retirement when predecessor carries graft');
});

test('R19-H1/H2/H3 & R19-M1/M2/M3/M4 & R19-L1: sidecar OS I/O errors (.resume/.resume2/.media-omit) never cache partial rules; unreadable superseded borrower ref blocks compaction; strictHardLink createPrivate never falls back to direct write; onUsage checks full completeness without caching held; conflicting active .sigs freezes generation preserving both files; reservedSigDstName collisions & malformed/non-regular late journals rejected; null-publish EIO retains WAL; root/dir readdir errors fail closed', async () => {
  // R19-H1: Independent .resume, .resume2, and .media-omit OS I/O errors mark incompleteReads, suppress caching, and heal cleanly on next request!
  // (a) .media-omit on evicted Gemini conversation
  const dirH1g = tmp();
  const hH1g = makeHarness(dirH1g, { hardCap: 9000 });
  const cidH1 = 'r19h1-media-omit-eio';
  const gH1 = geminiBody(geminiRaw(16, { cascadeId: cidH1 }));
  const rH1g = await hH1g.t.run(gH1.key, gH1.body, 5e5, true);
  // Force sidecar-backed mediaOmit (strip inline mediaOmit, then match intact once to write .media-omit sidecar)
  const gObjH1 = JSON.parse(fs.readFileSync(rH1g._file, 'utf8'));
  delete gObjH1.mediaOmit;
  fs.writeFileSync(rH1g._file, JSON.stringify(gObjH1));
  hH1g.store.cache.delete(gH1.key);
  assert.ok(hH1g.store.matchAny(gH1.body.messages, gH1.key), 'R19-H1: intact match backfilled .media-omit sidecar');
  const moPath = `${rH1g._file}.media-omit`;
  assert.ok(fs.existsSync(moPath), 'R19-H1: .media-omit sidecar created on disk');
  const gH1Evict = geminiBody(geminiRaw(20, { cascadeId: cidH1, evicted: new Set([1, 2]) }));
  hH1g.store.cache.delete(gH1.key);
  const origReadH1g = fs.readFileSync;
  let moEioFired = 0;
  fs.readFileSync = (p, ...rest) => {
    if (p === moPath) { moEioFired++; throw Object.assign(new Error('media-omit EIO'), { code: 'EIO' }); }
    return origReadH1g.call(fs, p, ...rest);
  };
  try {
    const mEio = hH1g.store.matchAnyDetailed(gH1Evict.body.messages, gH1.key);
    assert.equal(mEio.hit, null, 'R19-H1 (.media-omit): fails closed during sidecar EIO');
    assert.equal(mEio.ambiguous, true, 'R19-H1 (.media-omit): signals ambiguous during sidecar EIO');
    assert.equal(hH1g.store.cache.has(gH1.key), false, 'R19-H1 (.media-omit): incomplete rule NOT cached without sidecar');
  } finally {
    fs.readFileSync = origReadH1g;
  }
  assert.ok(moEioFired >= 1);
  // Immediately after EIO clears, evicted Gemini request matches cleanly through the intact sidecar!
  const mHealed = hH1g.store.matchAnyDetailed(gH1Evict.body.messages, gH1.key);
  assert.equal(mHealed.ambiguous, false);
  assert.equal(ruleIdOf(mHealed.hit?.rule), ruleIdOf(rH1g), 'R19-H1 (.media-omit): evicted Gemini request matches cleanly right after EIO clears');

  // (b) Independent .resume and .resume2 OS I/O errors suppress caching, mark incompleteReads, and reload real sidecar metadata cleanly after EIO clears
  for (const ext of ['.resume', '.resume2']) {
    const dirSc = tmp();
    const hSc = makeHarness(dirSc, { hardCap: 9000 });
    const cSc = claudeConv(20);
    const kSc = sessionKey(cSc);
    const rSc = await hSc.t.run(kSc, cSc, 5e5, true);
    const scObj = JSON.parse(fs.readFileSync(rSc._file, 'utf8'));
    delete scObj.prefixCanon; delete scObj.media; // pre-canon rule so loader reads both .resume and .resume2 sidecars
    scObj.prefixHash = sha(`exact-only-${ext}`); // force match exclusively through the real .resume / .resume2 sidecar!
    fs.writeFileSync(rSc._file, JSON.stringify(scObj));
    const scPath = `${rSc._file}${ext}`;
    const scPayload = ext === '.resume2'
      ? { v: 2, hash: resume2PrefixHash(cSc.messages, rSc.prefixLen, rSc.keepHead), media: resumeMediaDigests(cSc.messages, rSc.keepHead, rSc.prefixLen), digests: prefixDigestsOf(cSc.messages, rSc.prefixLen, rSc.keepHead) }
      : { hash: resumePrefixHash(cSc.messages, rSc.prefixLen, rSc.keepHead), media: resumeMediaDigests(cSc.messages, rSc.keepHead, rSc.prefixLen) };
    fs.writeFileSync(scPath, JSON.stringify(scPayload));
    hSc.store.cache.delete(kSc);
    const origReadSc = fs.readFileSync;
    let scEio = 0;
    fs.readFileSync = (p, ...rest) => {
      if (p === scPath) { scEio++; throw Object.assign(new Error(`${ext} EIO`), { code: 'EIO' }); }
      return origReadSc.call(fs, p, ...rest);
    };
    try {
      const mSc = hSc.store.matchAnyDetailed(cSc.messages, kSc);
      assert.equal(mSc.hit, null, `R19-H1 (${ext}): fails closed on sidecar EIO`);
      assert.equal(mSc.ambiguous, true, `R19-H1 (${ext}): ambiguous on sidecar EIO`);
      assert.equal(hSc.store.cache.has(kSc), false, `R19-H1 (${ext}): NOT cached without sidecar`);
    } finally {
      fs.readFileSync = origReadSc;
    }
    assert.ok(scEio >= 1);
    const mHealedSc = hSc.store.matchAnyDetailed(cSc.messages, kSc);
    assert.equal(mHealedSc.ambiguous, false, `R19-H1 (${ext}): reloads cleanly after EIO clears`);
    assert.equal(mHealedSc.hit?.rule?.prefixHash, scObj.prefixHash, `R19-H1/R20-L1 (${ext}): exact winning rule matches via sidecar after repair`);
    const scField = ext === '.resume2' ? 'resume2' : 'resume';
    assert.equal(mHealedSc.hit?.rule?.[scField]?.hash, scPayload.hash, `R19-H1/R20-L1 (${ext}): sidecar metadata loaded cleanly after repair`);
  }

  // R19-H2: Borrower B references parent A's superseded R1 -> EIO on superseded/<R1>.json blocks background/idle/hard-cap compaction & onUsage transitions until I/O clears!
  const dirH2 = tmp();
  const hH2 = makeHarness(dirH2, { hardCap: 9000, idleMinTokens: 1000, idleSecs: 60 });
  const cParent = claudeConv(20);
  const kParent = sessionKey(cParent);
  const rParent1 = await hH2.t.run(kParent, cParent, 5e5, true);
  hH2.t.onUsage(kParent, { input_tokens: 4000 }, cParent, 4000, ruleIdOf(rParent1));
  // Borrower B shares parent's rule R1
  const kBorrower = 'borrower-r19h2-bbbbbbbbbb';
  hH2.t.onUsage(kBorrower, { input_tokens: 4000 }, cParent, 4000, ruleIdOf(rParent1));
  // Parent recovers and retires R1 into superseded/
  const cParentMut = claudeConv(35, { editAt: rParent1.keepHead + 3, editText: 'parent retire r1' });
  assert.equal(await hH2.t.ensureUnder(kParent, cParentMut), null);
  assert.ok(await hH2.t.ensureUnder(kParent, cParentMut), 'R19-H2: parent retired R1 into superseded/');
  const supR1Path = path.join(dirH2, 'store', kParent, 'superseded', path.basename(rParent1._file));
  assert.ok(fs.existsSync(supR1Path), 'R19-H2: R1 sits in parent superseded/');
  const cBorrowerEdit = claudeConv(35, { editAt: rParent1.keepHead + 3, editText: 'borrower edited span' });
  const origReadH2 = fs.readFileSync;
  let supEioHits = 0;
  fs.readFileSync = (p, ...rest) => {
    if (p === supR1Path) { supEioHits++; throw Object.assign(new Error('superseded EIO'), { code: 'EIO' }); }
    return origReadH2.call(fs, p, ...rest);
  };
  try {
    hH2.logs.length = 0;
    assert.equal(await hH2.t.run(kBorrower, cBorrowerEdit, 5e5, false), null, 'R19-H2: background compaction refused while superseded borrower ref is unreadable');
    assert.ok(hH2.logs.some((l) => l.includes('could not be verified due to store I/O error')));
    const idleResH2 = await hH2.t.idleWake(kBorrower, cBorrowerEdit, { idleMs: 120_000, context: () => ({ tokens: 5000, source: 'test' }) });
    assert.equal(idleResH2?.outcome, 'failed', 'R19-H2/R20-L1: idleWake refused while superseded borrower ref is unreadable');
    assert.equal(await hH2.t.ensureUnder(kBorrower, cBorrowerEdit), null, 'R19-H2: ensureUnder refused while superseded borrower ref is unreadable');
    hH2.t.onUsage(kBorrower, { input_tokens: 4500 }, cBorrowerEdit, 4500, sha('unrelated-rule'), { start: false });
    assert.equal(hH2.t.st(kBorrower).applied, ruleIdOf(rParent1), 'R19-H2: onUsage preserved borrower applied ref during superseded EIO');
    assert.equal(hH2.t.st(kBorrower).held, null, 'R19-H1/M1: onUsage did not cache held decision during indeterminate lookup');
  } finally {
    fs.readFileSync = origReadH2;
  }
  assert.ok(supEioHits >= 3, 'R19-H2: superseded EIO actually hit across background, idleWake, ensureUnder, and onUsage');
  assert.equal(hH2.store.rules(kBorrower).length, 0, 'R19-H2: zero unauthorized replacement rule published for borrower');
  // Post-repair: borrower still cannot drop stack on background compaction, then recovers cleanly after 2 verified hard-cap misses!
  hH2.t.st(kBorrower).nextTryAt = 0;
  assert.equal(await hH2.t.run(kBorrower, cBorrowerEdit, 5e5, false), null, 'R20-L1: post-repair background compaction still enforces stack-drop guard');
  assert.equal(await hH2.t.ensureUnder(kBorrower, cBorrowerEdit), null, 'R20-L1: post-repair 1st hard-cap miss records 1/2');
  const rBorrowerRec = await hH2.t.ensureUnder(kBorrower, cBorrowerEdit);
  assert.ok(rBorrowerRec && rBorrowerRec.made?.recoveredFrom === ruleIdOf(rParent1), 'R20-L1: post-repair 2nd hard-cap miss recovers borrower cleanly');

  // R19-H3: Preflight link probe succeeds, PENDING_RECOVERY is written, then candidate createPrivate(..., { strictHardLink: true }) linkSync fails with EPERM -> throws without writing final pathname, clears WAL cleanly, A stays usable!
  const dirH3 = tmp();
  const hH3 = makeHarness(dirH3, { hardCap: 9000 });
  const cH3 = claudeConv(20);
  const kH3 = sessionKey(cH3);
  const rH3 = await hH3.t.run(kH3, cH3, 5e5, true);
  hH3.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3));
  const cH3Mut = claudeConv(35, { editAt: rH3.keepHead + 3, editText: 'r19h3 strictHardLink' });
  assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null);
  const origLinkH3 = fs.linkSync;
  let failCandLink = false;
  let candLinkEperm = 0;
  let plannedCandPathH3 = null;
  const origWritePendH3 = hH3.store.writePendingRecovery.bind(hH3.store);
  hH3.store.writePendingRecovery = (s, tx) => {
    plannedCandPathH3 = path.join(dirH3, 'store', s, tx.candidateFile);
    failCandLink = true;
    return origWritePendH3(s, tx);
  };
  fs.linkSync = (src, dst) => {
    if (failCandLink && dst === plannedCandPathH3) {
      candLinkEperm++;
      throw Object.assign(new Error('late EPERM on candidate link'), { code: 'EPERM' });
    }
    return origLinkH3.call(fs, src, dst);
  };
  let caughtH3 = null;
  try {
    await hH3.t.ensureUnder(kH3, cH3Mut);
  } catch (e) {
    caughtH3 = e;
  } finally {
    fs.linkSync = origLinkH3;
    hH3.store.writePendingRecovery = origWritePendH3;
  }
  assert.equal(candLinkEperm, 1, 'R19-H3: candidate strictHardLink hit EPERM');
  assert.ok(caughtH3 === null || caughtH3.code === 'EPERM');
  assert.ok(!fs.existsSync(plannedCandPathH3), 'R19-H3: strictHardLink NEVER fell back to direct writeFileSync at final candidate pathname');
  assert.ok(!fs.existsSync(hH3.store.pendingRecoveryFile(kH3)), 'R19-H3: WAL cleared cleanly after confirmed ENOENT');
  assert.equal(hH3.store.unresolvedPending.has(kH3), false);
  assert.equal(ruleIdOf(hH3.store.matchAnyDetailed(cH3.messages, kH3).hit?.rule), ruleIdOf(rH3), 'R19-H3: original stack A remains cleanly usable');

  // R19-M1: onUsage with s.applied === null during incomplete read does NOT advance s.applied or cache held!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cM1 = claudeConv(20);
  const kM1 = sessionKey(cM1);
  const rM1 = await hM1.t.run(kM1, cM1, 5e5, true);
  assert.equal(hM1.t.st(kM1).applied, null);
  hM1.store.cache.delete(kM1);
  const origReadM1 = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === rM1._file) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return origReadM1.call(fs, p, ...rest);
  };
  try {
    hM1.t.onUsage(kM1, { input_tokens: 4000 }, cM1, 4000, ruleIdOf(rM1), { start: false });
    assert.equal(hM1.t.st(kM1).applied, null, 'R19-M1: s.applied === null NOT advanced during incomplete read');
    assert.equal(hM1.t.st(kM1).held ?? null, null, 'R19-M1: held NOT cached during incomplete read');
  } finally {
    fs.readFileSync = origReadM1;
  }

  // R19-M2: Conflicting independent file at active origSigFile during full restoreSuperseded -> freezes generation & preserves BOTH independent active file AND superseded journal!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cM2 = claudeConv(20);
  const kM2 = sessionKey(cM2);
  const rM2 = await hM2.t.run(kM2, cM2, 5e5, true);
  assert.equal(hM2.store.addSig(rM2, `${'1'.repeat(32)}:${'1'.repeat(16)}`), true);
  const origSupSigBytes = fs.readFileSync(rM2._sigFile, 'utf8');
  hM2.t.onUsage(kM2, { input_tokens: 4000 }, cM2, 4000, ruleIdOf(rM2));
  const cM2Mut = claudeConv(35, { editAt: rM2.keepHead + 3, editText: 'r19m2 conflicting sig' });
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  const independentActiveSig = 'independent-unverified-active-occupant\n';
  const origWriteCalibM2 = hM2.t.writeCalibration.bind(hM2.t);
  hM2.t.writeCalibration = () => {
    // At calibration time, rM2._sigFile has been retired to superseded/; plant an independent file at active origSigFile!
    fs.writeFileSync(rM2._sigFile, independentActiveSig);
    hM2.t.calibFailed = true;
  };
  assert.equal(await hM2.t.ensureUnder(kM2, cM2Mut), null);
  hM2.t.writeCalibration = origWriteCalibM2;
  // Stale handle rM2 MUST be frozen and MUST NOT modify the independent active file OR the superseded journal!
  assert.equal(hM2.store.addSig(rM2, `${'2'.repeat(32)}:${'2'.repeat(16)}`), false, 'R19-M2: failed restoreSuperseded froze generation across all handles');
  assert.equal(fs.readFileSync(rM2._sigFile, 'utf8'), independentActiveSig, 'R19-M2: independent active file untouched byte-for-byte');
  const supSigsM2 = fs.readdirSync(path.join(dirM2, 'store', kM2, 'superseded')).filter((x) => x.endsWith('.sigs'));
  assert.equal(supSigsM2.length, 1);
  assert.equal(fs.readFileSync(path.join(dirM2, 'store', kM2, 'superseded', supSigsM2[0]), 'utf8'), origSupSigBytes, 'R19-M2: superseded journal preserved byte-for-byte');

  // R19-M3: Reserved late-sig validation: duplicate destination & mutual-exclusivity rejected in manifest; malformed late journal rejected in replay; non-regular late journal rejected in live restore!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const cM3 = claudeConv(20);
  const kM3 = sessionKey(cM3);
  const rM3 = await hM3.t.run(kM3, cM3, 5e5, true);
  const planM3 = hM3.store.planSupersedeManifest(
    kM3, new Map([[kM3, new Set([ruleIdOf(rM3)])]]),
    `000030-${sha('r19m3').slice(0, 16)}.json`, sha('r19m3'), sha('r19m3-b'), false, ruleIdOf(rM3), new Set([kM3]),
  );
  const jMoveM3 = planM3.tx.moves.find((m) => m.kind === 'json');
  assert.ok(jMoveM3.reservedSigDstName, 'R19-M3: sig-free victim has reservedSigDstName');
  // (a1) Mutual exclusivity ONLY (distinct dstName): declaring BOTH reservedSigDstName AND an explicit kind:'sig' move for same generation -> rejected with exact diagnostic!
  const mutExLogs = [];
  const mutExTx = structuredClone(planM3.tx);
  mutExTx.moves.push({ key: kM3, kind: 'sig', srcName: jMoveM3.origSigName, dstName: `distinct-${jMoveM3.reservedSigDstName}`, sha256: sha('x'), size: 0 });
  hM3.store.writePendingRecovery(kM3, mutExTx);
  assert.equal(new RuleStore(path.join(dirM3, 'store'), (m) => mutExLogs.push(m)).reconcilePendingRecovery(kM3), false, 'R19-M3/R20-L1: mutually exclusive reservedSigDstName + explicit sig move rejected');
  assert.ok(mutExLogs.some((l) => l.includes('mutually exclusive reservedSigDstName and explicit sig move')), 'R20-L1: exact mutual-exclusivity diagnostic emitted');
  // (a2) Duplicate destination ONLY (different srcName): explicit sig move reusing another json move's reservedSigDstName -> rejected with exact diagnostic!
  const dupDstLogs = [];
  const dupDstTx = structuredClone(planM3.tx);
  dupDstTx.moves.push({ key: kM3, kind: 'sig', srcName: '000010-other0000000000.json.111111111111.sigs', dstName: jMoveM3.reservedSigDstName, sha256: sha('y'), size: 0 });
  hM3.store.writePendingRecovery(kM3, dupDstTx);
  assert.equal(new RuleStore(path.join(dirM3, 'store'), (m) => dupDstLogs.push(m)).reconcilePendingRecovery(kM3), false, 'R19-M3/R20-L1: duplicate reservedSigDstName destination rejected');
  assert.ok(dupDstLogs.some((l) => l.includes(`duplicate destination ${jMoveM3.reservedSigDstName}`)), 'R20-L1: exact duplicate-destination diagnostic emitted');
  // (b) Malformed late-created reserved journal -> replay rejects & freezes!
  const supDirM3 = path.join(dirM3, 'store', kM3, 'superseded');
  fs.mkdirSync(supDirM3, { recursive: true });
  const lateMalformed = path.join(supDirM3, jMoveM3.reservedSigDstName);
  fs.writeFileSync(lateMalformed, 'malformed-no-newline');
  hM3.store.writePendingRecovery(kM3, planM3.tx);
  const sM3Replay = new RuleStore(path.join(dirM3, 'store'), () => {});
  assert.equal(sM3Replay.reconcilePendingRecovery(kM3), false, 'R19-M3: malformed late reserved journal rejected in replay');
  assert.equal(sM3Replay.summaryThinkingKeys(kM3), null, 'R19-M3: malformed late journal froze provenance');
  // (c) Non-regular (directory) nextSigFile in live restoreSuperseded -> fails & freezes instead of clearing redirect!
  fs.rmSync(lateMalformed);
  const dirAsSig = path.join(supDirM3, 'not-a-regular-file.sigs');
  fs.mkdirSync(dirAsSig);
  const sM3Live = new RuleStore(path.join(dirM3, 'store'), () => {});
  sM3Live.sigRedirects.set(rM3._sigFile, dirAsSig);
  const rbResM3 = sM3Live.restoreSuperseded([{ key: kM3, rule: rM3, origSigFile: rM3._sigFile, nextSigFile: dirAsSig, fileMoves: [] }]);
  assert.equal(rbResM3.failed, 1, 'R19-M3: non-regular late reserved sig failed live restore');
  assert.equal(sM3Live.sigRedirects.has(rM3._sigFile), true, 'R19-M3: redirect NOT cleared on non-regular late sig');
  assert.equal(sM3Live.brokenSigJournals.has(rM3._sigFile), true, 'R19-M3: non-regular late sig froze generation');

  // R19-M4: Null publication + EIO while checking candidate state retains PENDING_RECOVERY fail-closed!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  hM4.t.onUsage(kM4, { input_tokens: 4000 }, cM4, 4000, ruleIdOf(rM4));
  const cM4Mut = claudeConv(35, { editAt: rM4.keepHead + 3, editText: 'r19m4 null publish eio' });
  assert.equal(await hM4.t.ensureUnder(kM4, cM4Mut), null);
  const origPubM4 = hM4.store.publish.bind(hM4.store);
  const origLstatM4 = fs.lstatSync;
  let candFileM4 = null;
  let failCandStat = false;
  hM4.store.publish = (s, rule, opts) => {
    if (opts?.allowActivePending) {
      candFileM4 = path.join(dirM4, 'store', s, `${String(rule.prefixLen).padStart(6, '0')}-${ruleIdOf(rule).slice(0, 16)}.json`);
      failCandStat = true;
      return null;
    }
    return origPubM4(s, rule, opts);
  };
  fs.lstatSync = (p, ...rest) => {
    if (failCandStat && p === candFileM4) throw Object.assign(new Error('cand stat EIO'), { code: 'EIO' });
    return origLstatM4.call(fs, p, ...rest);
  };
  try {
    assert.equal(await hM4.t.ensureUnder(kM4, cM4Mut), null);
  } finally {
    fs.lstatSync = origLstatM4;
    hM4.store.publish = origPubM4;
  }
  assert.ok(fs.existsSync(hM4.store.pendingRecoveryFile(kM4)), 'R19-M4: unknown EIO candidate state on null publish retained WAL');
  assert.equal(hM4.store.unresolvedPending.has(kM4), true, 'R19-M4: session held unresolved fail-closed');

  // R19-L1: Failing readdirSync on session dir (no SUBSTITUTED) AND on store root fails closed cleanly without throwing!
  const dirL1 = tmp();
  const storeRootL1 = path.join(dirL1, 'store');
  const sessDirL1 = path.join(storeRootL1, 'r19l1-sess-1234567890');
  fs.mkdirSync(sessDirL1, { recursive: true });
  const sL1 = new RuleStore(storeRootL1, () => {});
  const origReaddirL1 = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => {
    if (p === sessDirL1 || p === storeRootL1) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return origReaddirL1.call(fs, p, ...rest);
  };
  try {
    assert.deepEqual(sL1.rules('r19l1-sess-1234567890'), [], 'R19-L1: rules() did not throw on session dir EACCES without SUBSTITUTED');
    assert.equal(sL1.incompleteReads.has('r19l1-sess-1234567890'), true);
    const mRoot = sL1.matchAnyDetailed(claudeConv(4).messages, 'r19l1-sess-1234567890');
    assert.equal(mRoot.hit, null);
    assert.equal(mRoot.ambiguous, true, 'R19-L1: matchAnyDetailed fails closed on root EACCES without throwing');
    assert.equal(sL1.summaryThinkingKeys('r19l1-sess-1234567890'), null, 'R19-L1: strict summaryThinkingKeys returns null on root EACCES');
    assert.equal(sL1.summaryThinkingKeys('r19l1-sess-1234567890', { partial: true })?.frozen, true, 'R19-L1: partial summaryThinkingKeys marks frozen on root EACCES');
  } finally {
    fs.readdirSync = origReaddirL1;
  }
});

test('R20-H1/H2/H3 & R20-M1/M2/M3/M4 & R20-L1: unresolved parent blocks borrower stack bypass; failed legacy SUBSTITUTED backfill strips thinking in real proxy e2e & retries; sig-free unexpected active occupant preserved/frozen in live+replay with inode-verified interrupted restoration; detailed lookup preserves earlier incompleteness + cold unresolved onUsage; indeterminate observeMatch breaks miss streak; indeterminate graft ancestry/graft-done refuses recovery; replay early sig stat/read error freezes generation; corrupt-rule quarantine reuses dir listing', async (t) => {
  // R20-H1: Unresolved parent A PENDING_RECOVERY (with R1 still active) blocks borrower B from bypassing stack-drop guard, then heals after reconciliation!
  const dirH1 = tmp();
  const hH1 = makeHarness(dirH1, { hardCap: 9000 });
  const cA = claudeConv(20);
  const kA = sessionKey(cA);
  const rA1 = await hH1.t.run(kA, cA, 5e5, true);
  hH1.t.onUsage(kA, { input_tokens: 4000 }, cA, 4000, ruleIdOf(rA1));
  const kB = 'borrower-r20h1-bbbbbbbbbb';
  hH1.t.onUsage(kB, { input_tokens: 4000 }, cA, 4000, ruleIdOf(rA1));
  // Plant a malformed/unreadable PENDING_RECOVERY in parent A while R1 stays in active dir!
  const pendA = hH1.store.pendingRecoveryFile(kA);
  fs.writeFileSync(pendA, '{malformed-parent-wal');
  hH1.store.cache.delete(kA);
  const cBEdit = claudeConv(35, { editAt: rA1.keepHead + 3, editText: 'r20h1 borrower edit' });
  const mH1 = hH1.store.matchAnyDetailed(cBEdit.messages, kB);
  assert.equal(mH1.hit, null, 'R20-H1: matchAnyDetailed fails closed when parent A has unresolved PENDING_RECOVERY');
  assert.equal(mH1.ambiguous, true, 'R20-H1: matchAnyDetailed signals ambiguous for borrower while parent A is unresolved');
  const lookupH1 = hH1.t.ruleByIdDetailed(kB, ruleIdOf(rA1), { hydrate: false, includeSuperseded: true });
  assert.equal(lookupH1.incomplete, true, 'R20-H1: ruleByIdDetailed propagates parent unresolvedPending as incomplete');
  assert.equal(await hH1.t.run(kB, cBEdit, 5e5, false), null, 'R20-H1: background compaction refused for borrower while parent A is unresolved');
  assert.equal(await hH1.t.ensureUnder(kB, cBEdit), null, 'R20-H1: hard-cap recovery refused for borrower while parent A is unresolved');
  hH1.t.onUsage(kB, { input_tokens: 4500 }, cBEdit, 4500, sha('unrelated-b'), { start: false });
  assert.equal(hH1.t.st(kB).applied, ruleIdOf(rA1), 'R20-H1: onUsage preserves borrower applied ref while parent A is unresolved');
  assert.equal(hH1.store.rules(kB).length, 0, 'R20-H1: zero unauthorized rule published for borrower');
  // Repair parent A WAL -> reconciliation clears unresolved state -> borrower observes 2 clean misses & recovers!
  fs.rmSync(pendA);
  assert.equal(hH1.store.reconcilePendingRecovery(kA), true, 'R20-H1: parent A reconciles cleanly after WAL repair');
  hH1.t.st(kB).nextTryAt = 0;
  assert.equal(await hH1.t.ensureUnder(kB, cBEdit), null, 'R20-H1: post-repair 1st miss');
  const rBRec = await hH1.t.ensureUnder(kB, cBEdit);
  assert.ok(rBRec && rBRec.made?.recoveredFrom === ruleIdOf(rA1), 'R20-H1: post-repair borrower recovers cleanly after 2 misses');

  // R20-H2: Proxy e2e — legacy store (quarantined rule, no SUBSTITUTED) + failing SUBSTITUTED write (EACCES) strips thinking on unmatched request, keeps dir uncached, and writes SUBSTITUTED once fault clears!
  const dirH2 = tmp();
  const storeH2 = path.join(dirH2, 'store');
  const bH2 = claudeConv(6);
  // Inject a thinking block signed under a previous summary in an assistant turn
  bH2.messages[1].content = [
    { type: 'thinking', thinking: 'secret summary-bound thought', signature: 'sig-legacy-123' },
    { type: 'text', text: 'assistant reply' },
  ];
  const kH2 = sessionKey(bH2);
  const sessDirH2 = path.join(storeH2, kH2);
  fs.mkdirSync(sessDirH2, { recursive: true });
  fs.writeFileSync(path.join(sessDirH2, '000004-aaaa111122223333.json.corrupt-1'), '{');
  const subMarkerH2 = path.join(sessDirH2, 'SUBSTITUTED');
  const faultFlagH2 = path.join(dirH2, 'fail-sub-write.flag');
  fs.writeFileSync(faultFlagH2, '1');
  const preloadH2 = path.join(dirH2, 'fault-preload.mjs');
  fs.writeFileSync(preloadH2, [
    'import fs from "node:fs";',
    `const target = ${JSON.stringify(subMarkerH2)};`,
    `const flag = ${JSON.stringify(faultFlagH2)};`,
    'const origWrite = fs.writeFileSync;',
    'fs.writeFileSync = function patchedWrite(p, ...rest) {',
    '  if (p === target && fs.existsSync(flag)) {',
    '    throw Object.assign(new Error("EACCES legacy SUBSTITUTED"), { code: "EACCES" });',
    '  }',
    '  return origWrite.call(fs, p, ...rest);',
    '};',
  ].join('\n'));
  const seenH2 = [];
  const upH2 = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seenH2.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100 } }));
    });
  });
  const upPortH2 = await listen(upH2);
  const probeH2 = http.createServer();
  const portH2 = await listen(probeH2);
  probeH2.close();
  const procH2 = spawn(process.execPath, ['--import', pathToFileURL(preloadH2).href, path.join(here, '..', 'src', 'proxy.mjs')], {
    env: {
      ...process.env,
      PORT: String(portH2),
      UPSTREAM: `http://127.0.0.1:${upPortH2}`,
      STORE_DIR: storeH2,
      COMPACT_TRIGGER: '1000000000',
      COMPACT_HARD_CAP: '1000000000',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let logH2 = '';
  procH2.stderr.on('data', (c) => (logH2 += c));
  t.after(() => { procH2.kill(); upH2.close(); upH2.closeAllConnections?.(); });
  await until(() => logH2.includes('proxy on'));
  const postH2 = (bodyObj) => new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: portH2, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    req.end(JSON.stringify({ ...bodyObj, model: 'm', stream: false }));
  });
  // Request 1 under EACCES: thinking MUST be stripped even though SUBSTITUTED marker failed to write!
  assert.equal((await postH2(bH2)).status, 200);
  await until(() => seenH2.length >= 1);
  assert.equal(seenH2[0].messages[1].content.some((blk) => blk.type === 'thinking'), false, 'R20-H2: unmatched request stripped thinking despite EACCES on legacy SUBSTITUTED write');
  assert.equal(fs.existsSync(subMarkerH2), false, 'R20-H2: SUBSTITUTED not written while EACCES active');
  assert.match(logH2, /failed to write legacy SUBSTITUTED marker/, 'R20-H2: marker write failure logged as ALARM');
  // Clear EACCES fault -> Request 2 retries load (not cached!) and persists SUBSTITUTED on disk!
  fs.rmSync(faultFlagH2);
  assert.equal((await postH2(bH2)).status, 200);
  await until(() => seenH2.length >= 2);
  assert.equal(seenH2[1].messages[1].content.some((blk) => blk.type === 'thinking'), false, 'R20-H2: thinking remains stripped after marker recovery');
  assert.equal(fs.existsSync(subMarkerH2), true, 'R20-H2: legacy SUBSTITUTED marker retried and written once fault cleared');
  // Also verify everSubstituted fails closed conservatively to true on store-root enumeration error!
  const sH2Root = new RuleStore(storeH2, () => {});
  const origReaddirH2 = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => {
    if (p === storeH2) throw Object.assign(new Error('root EACCES'), { code: 'EACCES' });
    return origReaddirH2.call(fs, p, ...rest);
  };
  try {
    assert.equal(sH2Root.everSubstituted('other-sess-1234567890'), true, 'R20-H2: everSubstituted fails closed conservatively on store root EACCES');
  } finally {
    fs.readdirSync = origReaddirH2;
  }

  // R20-H3: Signature-free victim + independent file planted at active origSigFile (reservedSigDstName absent) in BOTH live rollback AND replay -> preserves active occupant byte-for-byte, refuses stale handle addSig, keeps warm/fresh provenance consistent; AND interrupted late-sig restoration succeeds on retry via hard-link inode proof!
  // (a) Live rollback with zero initial signatures + independent active occupant
  const dirH3Live = tmp();
  const hH3Live = makeHarness(dirH3Live, { hardCap: 9000 });
  const cH3 = claudeConv(20);
  const kH3 = sessionKey(cH3);
  const rH3 = await hH3Live.t.run(kH3, cH3, 5e5, true);
  assert.equal(fs.existsSync(rH3._sigFile), false, 'R20-H3 (live): victim starts with zero initial signatures');
  hH3Live.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rH3));
  const cH3Mut = claudeConv(35, { editAt: rH3.keepHead + 3, editText: 'r20h3 sig-free live' });
  assert.equal(await hH3Live.t.ensureUnder(kH3, cH3Mut), null);
  const indepActiveH3 = 'independent-active-sig-free-occupant\n';
  const origWriteCalibH3 = hH3Live.t.writeCalibration.bind(hH3Live.t);
  hH3Live.t.writeCalibration = () => {
    // Plant an independent file at active origSigFile while reservedSigDstName in superseded/ is still absent!
    fs.writeFileSync(rH3._sigFile, indepActiveH3);
    hH3Live.t.calibFailed = true;
  };
  assert.equal(await hH3Live.t.ensureUnder(kH3, cH3Mut), null);
  hH3Live.t.writeCalibration = origWriteCalibH3;
  assert.equal(hH3Live.store.addSig(rH3, `${'a'.repeat(32)}:${'a'.repeat(16)}`), false, 'R20-H3 (live): stale handle addSig refused after unexpected active occupant');
  assert.equal(fs.readFileSync(rH3._sigFile, 'utf8'), indepActiveH3, 'R20-H3 (live): independent active occupant preserved byte-for-byte');
  assert.equal(hH3Live.store.unresolvedPending.has(kH3), true, 'R20-H3 (live): session held unresolved fail-closed');
  assert.equal(hH3Live.store.summaryThinkingKeys(kH3), null, 'R20-H3 (live): warm provenance frozen');
  // Fresh process replay also rejects the unverified active occupant and keeps provenance frozen!
  const freshH3 = new RuleStore(path.join(dirH3Live, 'store'), () => {});
  assert.equal(freshH3.reconcilePendingRecovery(kH3), false, 'R20-H3 (replay): fresh replay also rejects unexpected active occupant when reservedSigDstName is absent');
  assert.equal(fs.readFileSync(rH3._sigFile, 'utf8'), indepActiveH3, 'R20-H3 (replay): independent active occupant still untouched byte-for-byte');
  assert.equal(freshH3.summaryThinkingKeys(kH3), null, 'R20-H3 (replay): fresh provenance consistent (frozen)');

  // (b) Interrupted late-sig restoration on sig-free victim (clearPendingRecovery fails once) -> retry recognizes our hard-linked inode proof and finishes cleanly!
  const dirH3Int = tmp();
  const hH3Int = makeHarness(dirH3Int, { hardCap: 9000 });
  const cH3i = claudeConv(20);
  const kH3i = sessionKey(cH3i);
  const rH3i = await hH3Int.t.run(kH3i, cH3i, 5e5, true);
  assert.equal(fs.existsSync(rH3i._sigFile), false);
  const planH3i = hH3Int.store.planSupersedeManifest(
    kH3i, new Map([[kH3i, new Set([ruleIdOf(rH3i)])]]),
    `000030-${sha('h3i').slice(0, 16)}.json`, sha('h3i'), sha('h3i-b'), false, ruleIdOf(rH3i), new Set([kH3i]),
  );
  const jMoveH3i = planH3i.tx.moves.find((m) => m.kind === 'json');
  const supDirH3i = path.join(dirH3Int, 'store', kH3i, 'superseded');
  fs.mkdirSync(supDirH3i, { recursive: true });
  const lateSigPathH3i = path.join(supDirH3i, jMoveH3i.reservedSigDstName);
  const validLateSigLine = `${'b'.repeat(32)}:${'b'.repeat(16)}\n`;
  fs.writeFileSync(lateSigPathH3i, validLateSigLine);
  hH3Int.store.writePendingRecovery(kH3i, planH3i.tx);
  const sH3Retry = new RuleStore(path.join(dirH3Int, 'store'), () => {});
  const origClearH3 = sH3Retry.clearPendingRecovery.bind(sH3Retry);
  sH3Retry.clearPendingRecovery = () => false; // simulate crash/failure right after linking lateSig -> active!
  assert.equal(sH3Retry.reconcilePendingRecovery(kH3i), false, 'R20-H3 (interrupted): holds unresolved when WAL clear fails');
  assert.ok(fs.existsSync(rH3i._sigFile) && fs.existsSync(lateSigPathH3i), 'R20-H3 (interrupted): both active and reserved sig remain hard-linked as proof');
  sH3Retry.clearPendingRecovery = origClearH3;
  // Retry on fresh RuleStore recognizes same-inode proof, clears WAL, unlinks reserved copy, and preserves exact signature!
  const sH3Finish = new RuleStore(path.join(dirH3Int, 'store'), () => {});
  assert.equal(sH3Finish.reconcilePendingRecovery(kH3i), true, 'R20-H3 (interrupted): retry distinguishes own hard-linked restoration and succeeds');
  assert.equal(fs.existsSync(lateSigPathH3i), false, 'R20-H3 (interrupted): superseded copy unlinked after WAL clear');
  assert.equal(fs.readFileSync(rH3i._sigFile, 'utf8'), validLateSigLine, 'R20-H3 (interrupted): active journal retains exact late signature');

  // R20-M1: (a) Warm-cache local rule + root readdirSync failure on onUsage (s.applied === null) does NOT advance s.applied or cache held; (b) Cold PENDING_RECOVERY discovered during onUsage blocks advancement!
  const dirM1a = tmp();
  const hM1a = makeHarness(dirM1a, { hardCap: 9000 });
  const cM1a = claudeConv(20);
  const kM1a = sessionKey(cM1a);
  const rM1a = await hM1a.t.run(kM1a, cM1a, 5e5, true);
  assert.equal(hM1a.store.cache.has(kM1a), true, 'R20-M1a: local rule is warm-cached');
  const origReaddirM1a = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => {
    if (p === path.join(dirM1a, 'store')) throw Object.assign(new Error('root EIO'), { code: 'EIO' });
    return origReaddirM1a.call(fs, p, ...rest);
  };
  try {
    const detM1a = hM1a.t.ruleByIdDetailed(kM1a, ruleIdOf(rM1a), { hydrate: false, includeSuperseded: true });
    assert.equal(detM1a.incomplete, true, 'R20-M1a: ruleByIdDetailed preserves root readdirSync incompleteness even on warm-cache match');
    hM1a.t.onUsage(kM1a, { input_tokens: 4000 }, cM1a, 4000, ruleIdOf(rM1a), { start: false });
    assert.equal(hM1a.t.st(kM1a).applied, null, 'R20-M1a: onUsage does NOT advance s.applied under root readdirSync error');
    assert.equal(hM1a.t.st(kM1a).held ?? null, null, 'R20-M1a: onUsage does NOT cache held under root readdirSync error');
  } finally {
    fs.readdirSync = origReaddirM1a;
  }
  // (b) Cold unresolved PENDING_RECOVERY discovered during onUsage!
  const dirM1b = tmp();
  const hM1b = makeHarness(dirM1b, { hardCap: 9000 });
  const cM1b = claudeConv(20);
  const kM1b = sessionKey(cM1b);
  const rM1b = await hM1b.t.run(kM1b, cM1b, 5e5, true);
  fs.writeFileSync(hM1b.store.pendingRecoveryFile(kM1b), '{corrupt-cold-wal');
  const freshStoreM1b = new RuleStore(path.join(dirM1b, 'store'), () => {});
  const freshTrigM1b = new Trigger({ store: freshStoreM1b, compact: hM1b.t.compact, hardCap: 9000, trigger: 1e9, minSpan: 0, log: () => {} });
  assert.equal(freshStoreM1b.unresolvedPending.has(kM1b), false, 'R20-M1b: cold store has not yet discovered PENDING_RECOVERY');
  freshTrigM1b.onUsage(kM1b, { input_tokens: 4000 }, cM1b, 4000, ruleIdOf(rM1b), { start: false });
  assert.equal(freshStoreM1b.unresolvedPending.has(kM1b), true, 'R20-M1b: onUsage cold-loaded and discovered unresolved PENDING_RECOVERY');
  assert.equal(freshTrigM1b.st(kM1b).applied, null, 'R20-M1b: onUsage did NOT advance s.applied after cold unresolved discovery');

  // R20-M2: Indeterminate borrower observeMatch (rewind during superseded EIO) breaks old miss streak so 1 post-repair miss cannot trigger recovery!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cP2 = claudeConv(20);
  const kP2 = sessionKey(cP2);
  const rP2 = await hM2.t.run(kP2, cP2, 5e5, true);
  hM2.t.onUsage(kP2, { input_tokens: 4000 }, cP2, 4000, ruleIdOf(rP2));
  const kB2 = 'borrower-r20m2-bbbbbbbbbb';
  hM2.t.onUsage(kB2, { input_tokens: 4000 }, cP2, 4000, ruleIdOf(rP2));
  // Parent retires rP2 into superseded/
  const cP2Mut = claudeConv(35, { editAt: rP2.keepHead + 3, editText: 'r20m2 parent retire' });
  assert.equal(await hM2.t.ensureUnder(kP2, cP2Mut), null);
  assert.ok(await hM2.t.ensureUnder(kP2, cP2Mut));
  const supP2 = path.join(dirM2, 'store', kP2, 'superseded', path.basename(rP2._file));
  // Borrower records 1 verified miss (below hard cap or via observeMatch)
  const cB2Edit = claudeConv(35, { editAt: rP2.keepHead + 3, editText: 'r20m2 borrower miss' });
  assert.equal(await hM2.t.ensureUnder(kB2, cB2Edit), null);
  assert.equal(hM2.t.st(kB2).refMisses, 1, 'R20-M2: 1st verified miss recorded');
  const genBeforeM2 = hM2.t.st(kB2).refGen;
  // Genuine short rewind arrives while superseded rP2 returns EIO
  const cB2Rewind = claudeConv(4);
  const origReadM2 = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === supP2) throw Object.assign(new Error('sup EIO'), { code: 'EIO' });
    return origReadM2.call(fs, p, ...rest);
  };
  try {
    assert.equal(await hM2.t.ensureUnder(kB2, cB2Rewind), null);
    assert.equal(hM2.t.st(kB2).refMisses, 0, 'R20-M2: indeterminate lookup reset refMisses to 0');
    assert.ok(hM2.t.st(kB2).refGen > genBeforeM2, 'R20-M2: indeterminate lookup bumped refGen');
  } finally {
    fs.readFileSync = origReadM2;
  }
  // Once I/O recovers, 1 new miss must NOT trigger recovery (must take 2 fresh misses)!
  assert.equal(await hM2.t.ensureUnder(kB2, cB2Edit), null, 'R20-M2: single post-outage miss cannot reach threshold');
  assert.equal(hM2.t.st(kB2).refMisses, 1);
  assert.ok(await hM2.t.ensureUnder(kB2, cB2Edit), 'R20-M2: 2nd fresh post-outage miss recovers cleanly');

  // R20-M3: Indeterminate graft ancestry (ancestral made.from EIO) AND unreadable graft-done.json refuse hard-cap recovery until verifiable!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const cM3a = claudeConv(20);
  const kM3 = sessionKey(cM3a);
  const rM3Anc = await hM3.t.run(kM3, cM3a, 5e5, true);
  // Make rM3Anc a legacy grafted rule in superseded/ referenced by rM3Cur.made.from (while rM3Cur itself has NO direct graft flag)
  const ancObj = JSON.parse(fs.readFileSync(rM3Anc._file, 'utf8'));
  ancObj.made.graft = { from: '/tmp/old.json', parts: 1 };
  fs.writeFileSync(rM3Anc._file, JSON.stringify(ancObj));
  hM3.store.cache.delete(kM3);
  const cM3b = claudeConv(35);
  const rM3Cur = await hM3.t.run(kM3, cM3b, 5e5, true);
  // Strip direct graft flags on rM3Cur to simulate a legacy merged rule whose only graft proof is in ancestor rM3Anc
  const curObj = JSON.parse(fs.readFileSync(rM3Cur._file, 'utf8'));
  delete curObj.hasGraftedHistory;
  curObj.made.from = ruleIdOf(rM3Anc);
  fs.writeFileSync(rM3Cur._file, JSON.stringify(curObj));
  // Move rM3Anc into superseded/ so only superseded lookup can find it
  const supDirM3 = path.join(dirM3, 'store', kM3, 'superseded');
  fs.mkdirSync(supDirM3, { recursive: true });
  const supAncM3 = path.join(supDirM3, path.basename(rM3Anc._file));
  fs.renameSync(rM3Anc._file, supAncM3);
  hM3.store.cache.delete(kM3);
  hM3.t.onUsage(kM3, { input_tokens: 4000 }, cM3b, 4000, ruleIdOf(rM3Cur));
  const cM3Mut = claudeConv(45, { editAt: rM3Cur.keepHead + 3, editText: 'r20m3 graft mut' });
  assert.equal(await hM3.t.ensureUnder(kM3, cM3Mut), null);
  assert.equal(hM3.t.st(kM3).refMisses, 1);
  // (a) EIO on superseded ancestor -> graftedProvenanceState returns 'unknown' and recovery is REFUSED!
  const origReadM3 = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (p === supAncM3) throw Object.assign(new Error('ancestor EIO'), { code: 'EIO' });
    return origReadM3.call(fs, p, ...rest);
  };
  try {
    hM3.logs.length = 0;
    assert.equal(await hM3.t.ensureUnder(kM3, cM3Mut), null, 'R20-M3a: hard-cap recovery refused when ancestral graft lookup hits EIO');
    assert.ok(hM3.logs.some((l) => l.includes('grafted-history provenance could not be verified')));
  } finally {
    fs.readFileSync = origReadM3;
  }
  // (b) Unreadable graft-done.json on a non-grafted rule -> graftedProvenanceState returns 'unknown' and recovery is REFUSED!
  const dirM3b = tmp();
  const hM3b = makeHarness(dirM3b, { hardCap: 9000 });
  const cM3b0 = claudeConv(20);
  const kM3b = sessionKey(cM3b0);
  const rM3b = await hM3b.t.run(kM3b, cM3b0, 5e5, true);
  hM3b.t.onUsage(kM3b, { input_tokens: 4000 }, cM3b0, 4000, ruleIdOf(rM3b));
  const cM3bMut = claudeConv(35, { editAt: rM3b.keepHead + 3, editText: 'r20m3b graft-done eio' });
  assert.equal(await hM3b.t.ensureUnder(kM3b, cM3bMut), null);
  fs.writeFileSync(hM3b.t.graftDoneFile(), '{corrupt-graft-done');
  hM3b.logs.length = 0;
  assert.equal(await hM3b.t.ensureUnder(kM3b, cM3bMut), null, 'R20-M3b: hard-cap recovery refused when graft-done.json is unreadable');
  assert.ok(hM3b.logs.some((l) => l.includes('grafted-history provenance could not be verified')));
  // Repair graft-done.json -> recovery succeeds cleanly!
  fs.writeFileSync(hM3b.t.graftDoneFile(), '{}');
  hM3b.t.st(kM3b).nextTryAt = 0;
  assert.ok(await hM3b.t.ensureUnder(kM3b, cM3bMut), 'R20-M3b: recovery proceeds once graft-done.json is valid');

  // R20-M4: Early replay sSt.error and dSt.error on m.kind === 'sig' freeze the generation so an outstanding handle cannot create or modify any signature file!
  for (const failSide of ['src', 'dst']) {
    const dirM4 = tmp();
    const hM4 = makeHarness(dirM4, { hardCap: 9000 });
    const cM4 = claudeConv(20);
    const kM4 = sessionKey(cM4);
    const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
    assert.equal(hM4.store.addSig(rM4, `${'c'.repeat(32)}:${'c'.repeat(16)}`), true);
    const origBytesM4 = fs.readFileSync(rM4._sigFile, 'utf8');
    const planM4 = hM4.store.planSupersedeManifest(
      kM4, new Map([[kM4, new Set([ruleIdOf(rM4)])]]),
      `000030-${sha(`m4-${failSide}`).slice(0, 16)}.json`, sha(`m4-${failSide}`), sha(`m4-b-${failSide}`), false, ruleIdOf(rM4), new Set([kM4]),
    );
    const sigMoveM4 = planM4.tx.moves.find((m) => m.kind === 'sig');
    assert.ok(sigMoveM4, 'R20-M4: explicit sig move planned');
    const srcSigM4 = path.join(dirM4, 'store', kM4, sigMoveM4.srcName);
    const dstSigM4 = path.join(dirM4, 'store', kM4, 'superseded', sigMoveM4.dstName);
    hM4.store.writePendingRecovery(kM4, planM4.tx);
    const origLstatM4 = fs.lstatSync;
    const failTarget = failSide === 'src' ? srcSigM4 : dstSigM4;
    fs.lstatSync = (p, ...rest) => {
      if (p === failTarget) throw Object.assign(new Error(`${failSide} sig EIO`), { code: 'EIO' });
      return origLstatM4.call(fs, p, ...rest);
    };
    try {
      assert.equal(hM4.store.reconcilePendingRecovery(kM4), false, `R20-M4 (${failSide}): replay fails closed on sig ${failSide} stat error`);
    } finally {
      fs.lstatSync = origLstatM4;
    }
    assert.equal(hM4.store.brokenSigJournals.has(srcSigM4), true, `R20-M4 (${failSide}): sig generation frozen immediately`);
    assert.equal(hM4.store.addSig(rM4, `${'d'.repeat(32)}:${'d'.repeat(16)}`), false, `R20-M4 (${failSide}): outstanding handle refused after early replay error`);
    assert.equal(fs.readFileSync(srcSigM4, 'utf8'), origBytesM4, `R20-M4 (${failSide}): active sig file unmodified`);
    assert.equal(fs.existsSync(dstSigM4), false, `R20-M4 (${failSide}): superseded sig file not created`);
  }

  // R20-L1: Corrupt-rule quarantine in RuleStore.rules() reuses initial dir listing without a second readdirSync call!
  const dirL1q = tmp();
  const storeL1q = path.join(dirL1q, 'store');
  const kL1q = 'r20l1-quarantine-1234567890';
  const dL1q = path.join(storeL1q, kL1q);
  fs.mkdirSync(dL1q, { recursive: true });
  fs.writeFileSync(path.join(dL1q, '000010-bad0000000000000.json'), '{not-valid-json');
  const sL1q = new RuleStore(storeL1q, () => {});
  const origReaddirL1q = fs.readdirSync;
  let dirReadCount = 0;
  fs.readdirSync = (p, ...rest) => {
    if (p === dL1q) {
      dirReadCount++;
      if (dirReadCount > 1) throw Object.assign(new Error('unexpected second readdirSync'), { code: 'EIO' });
    }
    return origReaddirL1q.call(fs, p, ...rest);
  };
  try {
    assert.deepEqual(sL1q.rules(kL1q), [], 'R20-L1: corrupt rule quarantined cleanly using single readdirSync');
  } finally {
    fs.readdirSync = origReaddirL1q;
  }
  assert.equal(dirReadCount, 1, 'R20-L1: exactly 1 readdirSync call on session dir during corrupt-rule quarantine');
  assert.ok(fs.readdirSync(dL1q).some((x) => x.includes('.corrupt-')), 'R20-L1: corrupt file quarantined on disk');
});

test('R21-H1: older rewind response cannot erase newer verified misses or regress applied stack (sequence & timestamp fallback), while out-of-order descendant still advances', async () => {
  // (a) Sequence-based ordering
  const dirA = tmp();
  const hA = makeHarness(dirA, { hardCap: 9000 });
  const c1 = claudeConv(20);
  const kA = sessionKey(c1);
  const r1 = await hA.t.run(kA, c1, 5e5, true);
  hA.t.onUsage(kA, { input_tokens: 4000 }, c1, 4000, ruleIdOf(r1), { requestSeq: 1, requestAt: 1000, start: false });
  const c2 = claudeConv(30);
  const r2 = await hA.t.run(kA, c2, 5e5, true);
  hA.t.onUsage(kA, { input_tokens: 4500 }, c2, 4500, ruleIdOf(r2), { requestSeq: 2, requestAt: 2000, start: false });
  // Seq 3 is an older short rewind strictly between r1.prefixLen and r2.prefixLen matching r1 (response delayed).
  const cRewind = { ...c1, messages: c1.messages.slice(0, r1.prefixLen + 2) };
  assert.equal(ruleIdOf(hA.store.matchAny(cRewind.messages, kA)?.rule), ruleIdOf(r1));
  // Seq 4 arrives later with full edited history (matches no rule) -> records verified miss #1 against r2 and answers with appliedHash=null.
  const cEdit = claudeConv(35, { editAt: r2.keepHead + 3, editText: 'r21h1 edited span' });
  assert.equal(hA.t.observeMatch(kA, cEdit.messages, hA.store.matchAnyDetailed(cEdit.messages, kA), { requestSeq: 4, requestAt: 4000 }), 1);
  hA.t.onUsage(kA, { input_tokens: 5000 }, cEdit, 5000, null, { requestSeq: 4, requestAt: 4000, start: false });
  // Delayed Seq 3 rewind response arrives under r1 -> MUST be treated as late! Must NOT replace r2 or erase refMisses!
  hA.t.onUsage(kA, { input_tokens: 4100 }, cRewind, 4100, ruleIdOf(r1), { requestSeq: 3, requestAt: 3000, start: false });
  assert.equal(hA.t.st(kA).applied, ruleIdOf(r2), 'R21-H1 (seq): older rewind response did not regress applied stack from r2 to r1');
  assert.equal(hA.t.st(kA).refMisses, 1, 'R21-H1 (seq): older rewind response did not erase newer verified miss');

  // (b) Timestamp-fallback ordering (requestSeq omitted) + out-of-order descendant exception preserved
  const dirB = tmp();
  const hB = makeHarness(dirB, { hardCap: 9000 });
  const b1 = claudeConv(20);
  const kB = sessionKey(b1);
  const rb1 = await hB.t.run(kB, b1, 5e5, true);
  hB.t.onUsage(kB, { input_tokens: 4000 }, b1, 4000, ruleIdOf(rb1), { requestAt: 10_000, start: false });
  const b2 = claudeConv(30);
  const rb2 = await hB.t.run(kB, b2, 5e5, true);
  hB.t.onUsage(kB, { input_tokens: 4500 }, b2, 4500, ruleIdOf(rb2), { requestAt: 20_000, start: false });
  const bEdit = claudeConv(35, { editAt: rb2.keepHead + 3, editText: 'r21h1 ts edit' });
  assert.equal(hB.t.observeMatch(kB, bEdit.messages, hB.store.matchAnyDetailed(bEdit.messages, kB), { requestAt: 40_000 }), 1);
  hB.t.onUsage(kB, { input_tokens: 5000 }, bEdit, 5000, null, { requestAt: 40_000, start: false });
  // Older rewind at t=30_000 (< miss at 40_000) arrives late without requestSeq -> rejected!
  const bRewind = { ...b1, messages: b1.messages.slice(0, rb1.prefixLen + 2) };
  hB.t.onUsage(kB, { input_tokens: 4100 }, bRewind, 4100, ruleIdOf(rb1), { requestAt: 30_000, start: false });
  assert.equal(hB.t.st(kB).applied, ruleIdOf(rb2), 'R21-H1 (ts): older rewind response did not regress applied stack');
  assert.equal(hB.t.st(kB).refMisses, 1, 'R21-H1 (ts): older rewind response did not erase newer verified miss');
  // Out-of-order descendant rb3 (carries rb2) still advances even with an earlier timestamp!
  const b3 = claudeConv(40);
  const rb3 = await hB.t.run(kB, b3, 5e5, true);
  hB.t.onUsage(kB, { input_tokens: 4800 }, b3, 4800, ruleIdOf(rb3), { requestAt: 15_000, start: false });
  assert.equal(hB.t.st(kB).applied, ruleIdOf(rb3), 'R21-H1: out-of-order carrying descendant still advances applied stack');
});

test('R21-H2: legacy store with earlier rule JSON EIO (no SUBSTITUTED marker) still strips thinking in real proxy e2e and backfills SUBSTITUTED on recovery', async (t) => {
  const dir = tmp();
  const storeDir = path.join(dir, 'store');
  const hSetup = makeHarness(dir, { hardCap: 9000 });
  const bBase = claudeConv(20);
  const k = sessionKey(bBase);
  const r1 = await hSetup.t.run(k, bBase, 5e5, true);
  // Turn into a legacy directory by removing SUBSTITUTED marker while keeping rule JSON on disk
  const subMarker = path.join(storeDir, k, 'SUBSTITUTED');
  if (fs.existsSync(subMarker)) fs.rmSync(subMarker);
  assert.equal(fs.existsSync(subMarker), false);
  const faultFlag = path.join(dir, 'fail-rule-read.flag');
  fs.writeFileSync(faultFlag, '1');
  const preload = path.join(dir, 'rule-eio-preload.mjs');
  fs.writeFileSync(preload, [
    'import fs from "node:fs";',
    `const target = ${JSON.stringify(r1._file)};`,
    `const flag = ${JSON.stringify(faultFlag)};`,
    'const origRead = fs.readFileSync;',
    'fs.readFileSync = function patchedRead(p, ...rest) {',
    '  if (p === target && fs.existsSync(flag)) {',
    '    throw Object.assign(new Error("EIO legacy rule read"), { code: "EIO" });',
    '  }',
    '  return origRead.call(fs, p, ...rest);',
    '};',
  ].join('\n'));
  const seen = [];
  const up = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100 } }));
    });
  });
  const upPort = await listen(up);
  const probe = http.createServer();
  const port = await listen(probe);
  probe.close();
  const proc = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: storeDir, COMPACT_TRIGGER: '1000000000', COMPACT_HARD_CAP: '1000000000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); up.close(); up.closeAllConnections?.(); });
  await until(() => log.includes('proxy on'));
  const post = (bodyObj) => new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    req.end(JSON.stringify({ ...bodyObj, model: 'm', stream: false }));
  });
  // Unmatched request carrying summary-bound thinking while rule JSON read throws EIO:
  const bUnmatched = claudeConv(6);
  bUnmatched.messages[1].content = [
    { type: 'thinking', thinking: 'summary-signed thinking', signature: 'sig-r21h2' },
    { type: 'text', text: 'reply' },
  ];
  assert.equal((await post(bUnmatched)).status, 200);
  await until(() => seen.length >= 1);
  assert.equal(seen[0].messages[1].content.some((blk) => blk.type === 'thinking'), false, 'R21-H2: thinking stripped despite earlier rule JSON EIO in legacy store');
  assert.equal(fs.existsSync(subMarker), false, 'R21-H2: SUBSTITUTED not written while rule read incomplete');
  // Clear EIO -> next request completes load and backfills SUBSTITUTED on disk!
  fs.rmSync(faultFlag);
  assert.equal((await post(bUnmatched)).status, 200);
  await until(() => seen.length >= 2);
  assert.equal(seen[1].messages[1].content.some((blk) => blk.type === 'thinking'), false);
  assert.equal(fs.existsSync(subMarker), true, 'R21-H2: legacy SUBSTITUTED marker backfilled once rule EIO cleared');
});

test('R21-H3 & R21-H5: mixed-generation shared JSON basename preserves sig-free active occupant; early failure before retirement routes legitimate late first sig to reserved destination so replay recovers cleanly', async () => {
  // R21-H3: A1's old .sigs file shares canonical JSON basename with regenerated sig-free A2 -> independent active file at A2._sigFile must still be preserved & frozen!
  const dirH3 = tmp();
  const hH3 = makeHarness(dirH3, { hardCap: 9000 });
  const cH3 = claudeConv(20);
  const kH3 = sessionKey(cH3);
  const rA2 = await hH3.t.run(kH3, cH3, 5e5, true);
  assert.equal(fs.existsSync(rA2._sigFile), false, 'R21-H3: A2 starts signature-free');
  // Plant an older generation A1's .sigs file sharing A2's JSON basename but with a different replacement digest
  const oldGenSig = path.join(path.dirname(rA2._file), `${path.basename(rA2._file)}.deadbeef0000.sigs`);
  const oldGenBytes = `${'9'.repeat(32)}:${'9'.repeat(16)}\n`;
  fs.writeFileSync(oldGenSig, oldGenBytes);
  hH3.t.onUsage(kH3, { input_tokens: 4000 }, cH3, 4000, ruleIdOf(rA2));
  const cH3Mut = claudeConv(35, { editAt: rA2.keepHead + 3, editText: 'r21h3 mixed gen' });
  assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null);
  const indepA2 = 'independent-a2-active-file\n';
  const origWriteCalibH3 = hH3.t.writeCalibration.bind(hH3.t);
  hH3.t.writeCalibration = () => {
    // At calibration time, A1's sig moved to superseded/ while A2 was sig-free; plant independent file at A2._sigFile!
    fs.writeFileSync(rA2._sigFile, indepA2);
    hH3.t.calibFailed = true;
  };
  assert.equal(await hH3.t.ensureUnder(kH3, cH3Mut), null);
  hH3.t.writeCalibration = origWriteCalibH3;
  assert.equal(hH3.store.addSig(rA2, `${'8'.repeat(32)}:${'8'.repeat(16)}`), false, 'R21-H3: stale A2 handle refused despite A1 sig moving');
  assert.equal(fs.readFileSync(rA2._sigFile, 'utf8'), indepA2, 'R21-H3: independent active file at A2._sigFile preserved byte-for-byte');
  assert.equal(fs.readFileSync(oldGenSig, 'utf8'), oldGenBytes, 'R21-H3: A1 sig restored cleanly');
  assert.equal(hH3.store.unresolvedPending.has(kH3), true, 'R21-H3: session held unresolved fail-closed');

  // R21-H5: Publication fails BEFORE supersedeRules() AND clearPendingRecovery fails -> legitimate late first addSig(A) routes to reservedSigDstName -> after repair, replay reconciles cleanly!
  const dirH5 = tmp();
  const hH5 = makeHarness(dirH5, { hardCap: 9000 });
  const cH5 = claudeConv(20);
  const kH5 = sessionKey(cH5);
  const rH5 = await hH5.t.run(kH5, cH5, 5e5, true);
  assert.equal(fs.existsSync(rH5._sigFile), false, 'R21-H5: victim starts signature-free');
  hH5.t.onUsage(kH5, { input_tokens: 4000 }, cH5, 4000, ruleIdOf(rH5));
  const cH5Mut = claudeConv(35, { editAt: rH5.keepHead + 3, editText: 'r21h5 early fail' });
  assert.equal(await hH5.t.ensureUnder(kH5, cH5Mut), null);
  const origPubH5 = hH5.store.publish.bind(hH5.store);
  const origClearH5 = hH5.store.clearPendingRecovery.bind(hH5.store);
  hH5.store.publish = (s, rule, opts) => {
    if (opts?.allowActivePending) throw Object.assign(new Error('early publish failure'), { code: 'EIO' });
    return origPubH5(s, rule, opts);
  };
  hH5.store.clearPendingRecovery = () => false;
  await assert.rejects(() => hH5.t.ensureUnder(kH5, cH5Mut), /early publish failure/);
  hH5.store.publish = origPubH5;
  hH5.store.clearPendingRecovery = origClearH5;
  assert.ok(fs.existsSync(hH5.store.pendingRecoveryFile(kH5)), 'R21-H5: PENDING_RECOVERY left on disk after early failure');
  // Outstanding response under rH5 delivers its legitimate first signature!
  const lateKeyH5 = `${'e'.repeat(32)}:${'e'.repeat(16)}`;
  assert.equal(hH5.store.addSig(rH5, lateKeyH5), true, 'R21-H5: legitimate late first signature accepted');
  assert.equal(fs.existsSync(rH5._sigFile), false, 'R21-H5: late first sig routed to superseded reservedSigDstName, not active');
  // Transient fault clears -> fresh replay reconciles cleanly and restores the late first signature to active!
  const sH5Clean = new RuleStore(path.join(dirH5, 'store'), () => {});
  assert.equal(sH5Clean.reconcilePendingRecovery(kH5), true, 'R21-H5: replay succeeds cleanly after legitimate late first signature');
  assert.equal(fs.existsSync(hH5.store.pendingRecoveryFile(kH5)), false, 'R21-H5: PENDING_RECOVERY cleared');
  assert.equal(fs.readFileSync(rH5._sigFile, 'utf8'), `${lateKeyH5}\n`, 'R21-H5: late first signature restored cleanly to active journal');
});

test('R21-H4, R21-H7 & R21-M2: malformed/non-regular superseded refs and missing made.from ancestors stay indeterminate; graft-incompatible candidate reuse refused; anonymous post-summarizer and unknown-prev graft checks enforced', async () => {
  // R21-H4 (a): Malformed JSON, schema-invalid JSON, and non-regular .json in superseded/ keep borrower lookup incomplete!
  for (const mode of ['malformed', 'schema-invalid', 'non-regular']) {
    const dir = tmp();
    const h = makeHarness(dir, { hardCap: 9000, idleMinTokens: 1000, idleSecs: 60 });
    const cP = claudeConv(20);
    const kP = sessionKey(cP);
    const rP = await h.t.run(kP, cP, 5e5, true);
    h.t.onUsage(kP, { input_tokens: 4000 }, cP, 4000, ruleIdOf(rP));
    const kB = `borrower-r21h4-${mode}-bbbbbbbbbb`;
    h.t.onUsage(kB, { input_tokens: 4000 }, cP, 4000, ruleIdOf(rP));
    const cPMut = claudeConv(35, { editAt: rP.keepHead + 3, editText: `r21h4 retire ${mode}` });
    assert.equal(await h.t.ensureUnder(kP, cPMut), null);
    assert.ok(await h.t.ensureUnder(kP, cPMut));
    const supPath = path.join(dir, 'store', kP, 'superseded', path.basename(rP._file));
    if (mode === 'malformed') fs.writeFileSync(supPath, '{corrupt-superseded-json');
    else if (mode === 'schema-invalid') fs.writeFileSync(supPath, JSON.stringify({ notARule: true }));
    else { fs.rmSync(supPath); fs.mkdirSync(supPath); }
    const cBEdit = claudeConv(35, { editAt: rP.keepHead + 3, editText: 'r21h4 borrower edit' });
    const det = h.t.ruleByIdDetailed(kB, ruleIdOf(rP), { hydrate: false, includeSuperseded: true });
    assert.equal(det.incomplete, true, `R21-H4 (${mode}): superseded lookup reports incomplete: true`);
    assert.equal(await h.t.run(kB, cBEdit, 5e5, false), null, `R21-H4 (${mode}): background compaction refused`);
    assert.equal((await h.t.idleWake(kB, cBEdit, { idleMs: 120_000, context: () => ({ tokens: 5000, source: 'test' }) }))?.outcome, 'failed', `R21-H4 (${mode}): idleWake refused`);
    assert.equal(await h.t.ensureUnder(kB, cBEdit), null, `R21-H4 (${mode}): hard-cap recovery refused`);
  }

  // R21-H4 (b): Missing linked made.from ancestor returns 'unknown' in ruleGraftAncestryState and refuses hard-cap recovery!
  const dirMiss = tmp();
  const hMiss = makeHarness(dirMiss, { hardCap: 9000 });
  const cM = claudeConv(20);
  const kM = sessionKey(cM);
  const rM = await hMiss.t.run(kM, cM, 5e5, true);
  const objM = JSON.parse(fs.readFileSync(rM._file, 'utf8'));
  objM.made.from = sha('missing-ancestor-rule');
  fs.writeFileSync(rM._file, JSON.stringify(objM));
  hMiss.store.cache.delete(kM);
  const rMLoaded = hMiss.store.rules(kM)[0];
  assert.equal(hMiss.t.ruleGraftAncestryState(kM, rMLoaded), 'unknown', 'R21-H4: broken made.from link returns unknown');
  hMiss.t.onUsage(kM, { input_tokens: 4000 }, cM, 4000, ruleIdOf(rMLoaded));
  const cMMut = claudeConv(35, { editAt: rMLoaded.keepHead + 3, editText: 'r21h4 missing anc' });
  assert.equal(await hMiss.t.ensureUnder(kM, cMMut), null);
  assert.equal(await hMiss.t.ensureUnder(kM, cMMut), null, 'R21-H4: hard-cap recovery refused when linked made.from ancestor is missing');

  // R21-H7: Pre-existing candidate with matching candidateId & recoveredFrom but lacking the required grafted predecessor is refused!
  const dirH7 = tmp();
  const hH7 = makeHarness(dirH7, { hardCap: 9000 });
  const cG1 = claudeConv(16);
  const kG = sessionKey(cG1);
  const rG1 = await hH7.t.run(kG, cG1, 5e5, true);
  // Mark rG1 as grafted ancestor
  const g1Obj = JSON.parse(fs.readFileSync(rG1._file, 'utf8'));
  g1Obj.hasGraftedHistory = true;
  g1Obj.made.graft = { from: '/tmp/old-graft.json', parts: 1 };
  fs.writeFileSync(rG1._file, JSON.stringify(g1Obj));
  hH7.store.cache.delete(kG);
  const cG2 = claudeConv(28);
  const rG2 = await hH7.t.run(kG, cG2, 5e5, true);
  hH7.t.onUsage(kG, { input_tokens: 4500 }, cG2, 4500, ruleIdOf(rG2));
  // Edit turn AFTER rG1.prefixLen so recovery selects grafted ancestor rG1 as prev!
  const editIdx = Math.min(cG2.messages.length - 4, rG1.prefixLen + 3);
  const cGMut = claudeConv(40, { editAt: editIdx, editText: 'r21h7 grafted reuse edit' });
  assert.equal(await hH7.t.ensureUnder(kG, cGMut), null);
  // Deterministic 2-step setup: let recovery succeed in a sibling dir to capture exact candidateFile + ruleId, then plant the stripped copy in dirH7!
  const dirH7Probe = tmp();
  const hH7Probe = makeHarness(dirH7Probe, { hardCap: 9000 });
  const rP1 = await hH7Probe.t.run(kG, cG1, 5e5, true);
  const p1Obj = JSON.parse(fs.readFileSync(rP1._file, 'utf8'));
  p1Obj.hasGraftedHistory = true; p1Obj.made.graft = { from: '/tmp/old-graft.json', parts: 1 };
  fs.writeFileSync(rP1._file, JSON.stringify(p1Obj));
  hH7Probe.store.cache.delete(kG);
  const rP2 = await hH7Probe.t.run(kG, cG2, 5e5, true);
  hH7Probe.t.onUsage(kG, { input_tokens: 4500 }, cG2, 4500, ruleIdOf(rP2));
  await hH7Probe.t.ensureUnder(kG, cGMut);
  const rPRec = await hH7Probe.t.ensureUnder(kG, cGMut);
  assert.ok(rPRec && rPRec.made?.from === ruleIdOf(rP1), 'R21-H7: probe recovery carries grafted ancestor');
  // Now plant a stripped (no made.from, no hasGraftedHistory) file with matching candidateId & recoveredFrom into dirH7!
  const strippedCand = JSON.parse(fs.readFileSync(rPRec._file, 'utf8'));
  delete strippedCand.hasGraftedHistory;
  delete strippedCand.made.from;
  strippedCand.made.recoveredFrom = ruleIdOf(rG2);
  const badPath = path.join(dirH7, 'store', kG, path.basename(rPRec._file));
  fs.writeFileSync(badPath, JSON.stringify(strippedCand));
  hH7.store.cache.delete(kG);
  assert.equal(await hH7.t.ensureUnder(kG, cGMut), null, 'R21-H7: graft-incompatible pre-existing candidate refused');
  assert.equal(hH7.t.st(kG).applied, ruleIdOf(rG2), 'R21-H7: prior applied stack preserved');
  assert.ok(fs.existsSync(rG2._file), 'R21-H7: original grafted stack rG2 NOT retired');

  // R21-M2: Anonymous recovery borrowing a named rule whose graft-done.json becomes corrupt during summarization refuses publication!
  const dirM2 = tmp();
  const hM2 = makeHarness(dirM2, { hardCap: 9000 });
  const cNamed = claudeConv(20);
  const kNamed = sessionKey(cNamed);
  const rNamed = await hM2.t.run(kNamed, cNamed, 5e5, true);
  const kAnon = 'default-r21m200001';
  hM2.t.onUsage(kAnon, { input_tokens: 4000 }, cNamed, 4000, ruleIdOf(rNamed));
  const cAnonMut = claudeConv(35, { editAt: rNamed.keepHead + 3, editText: 'r21m2 anon graft mut' });
  assert.equal(await hM2.t.ensureUnder(kAnon, cAnonMut), null);
  const origCompactM2 = hM2.t.compact;
  hM2.t.compact = async (opts) => {
    const out = await origCompactM2(opts);
    // Corrupt graft-done.json DURING summarization so pre-check passed but post-check must catch it for isAnon!
    fs.writeFileSync(hM2.t.graftDoneFile(), '{corrupt-during-anon-compact');
    return out;
  };
  assert.equal(await hM2.t.ensureUnder(kAnon, cAnonMut), null, 'R21-M2: anonymous recovery refused when graft-done.json became corrupt during summarization');
  assert.equal(hM2.store.rules(kAnon).length, 0, 'R21-M2: zero candidate published for anonymous session');
});

test('R21-H6, R21-M3 & R21-M4: uncommitted replay refuses replaced candidate between verify and move; null publish re-verifies reused candidate; committed replay freezes sig on digest mismatch', async () => {
  // R21-H6: Candidate replaced between verifyCandidateFile() and moveCandFile() during uncommitted replay -> replacement preserved, WAL retained!
  const dirH6 = tmp();
  const hH6 = makeHarness(dirH6, { hardCap: 9000 });
  const cH6 = claudeConv(20);
  const kH6 = sessionKey(cH6);
  const rH6 = await hH6.t.run(kH6, cH6, 5e5, true);
  const candObjH6 = { ...rH6, prefixLen: 30, prefixHash: sha('r21h6-cand'), made: { ...rH6.made, recoveredFrom: ruleIdOf(rH6) } };
  delete candObjH6._file; delete candObjH6._sigs; delete candObjH6._journalBroken;
  const candFileH6 = `000030-${ruleIdOf(candObjH6).slice(0, 16)}.json`;
  const candPathH6 = path.join(dirH6, 'store', kH6, candFileH6);
  const candTextH6 = JSON.stringify(candObjH6);
  fs.writeFileSync(candPathH6, candTextH6);
  const candShaH6 = hH6.store.fileSha256(candPathH6);
  const planH6 = hH6.store.planSupersedeManifest(
    kH6, new Map([[kH6, new Set([ruleIdOf(rH6)])]]),
    candFileH6, ruleIdOf(candObjH6), candShaH6, false, ruleIdOf(rH6), new Set([kH6]),
  );
  hH6.store.writePendingRecovery(kH6, planH6.tx);
  const replacementTextH6 = JSON.stringify({ ...candObjH6, summary: 'BRAND NEW CONCURRENT REPLACEMENT' });
  const sH6 = new RuleStore(path.join(dirH6, 'store'), () => {});
  const origReaddirH6 = fs.readdirSync;
  let replacedH6 = false;
  fs.readdirSync = (p, ...rest) => {
    const out = origReaddirH6.call(fs, p, ...rest);
    if (!replacedH6 && p === path.join(dirH6, 'store', kH6)) {
      // Replace candidate AFTER verifyCandidateFile() succeeded and BEFORE moveCandFile() runs!
      replacedH6 = true;
      const tmpRep = `${candPathH6}.rep`;
      fs.writeFileSync(tmpRep, replacementTextH6);
      fs.renameSync(tmpRep, candPathH6);
    }
    return out;
  };
  try {
    assert.equal(sH6.reconcilePendingRecovery(kH6), false, 'R21-H6: uncommitted replay refused to move replaced candidate');
  } finally {
    fs.readdirSync = origReaddirH6;
  }
  assert.equal(replacedH6, true);
  assert.equal(fs.readFileSync(candPathH6, 'utf8'), replacementTextH6, 'R21-H6: concurrent replacement file preserved untouched at active path');
  assert.ok(fs.existsSync(sH6.pendingRecoveryFile(kH6)), 'R21-H6: PENDING_RECOVERY retained fail-closed');

  // R21-M3: Null publication with candidateExisted: true when reused candidate becomes unreadable retains WAL!
  const dirM3 = tmp();
  const hM3 = makeHarness(dirM3, { hardCap: 9000 });
  const cM3 = claudeConv(20);
  const kM3 = sessionKey(cM3);
  const rM3 = await hM3.t.run(kM3, cM3, 5e5, true);
  hM3.t.onUsage(kM3, { input_tokens: 4000 }, cM3, 4000, ruleIdOf(rM3));
  const cM3Mut = claudeConv(35, { editAt: rM3.keepHead + 3, editText: 'r21m3 reused null eio' });
  // Capture exact candidate in sibling probe dir so we can pre-plant a valid reused candidate
  const dirM3Probe = tmp();
  const hM3Probe = makeHarness(dirM3Probe, { hardCap: 9000 });
  const rM3p = await hM3Probe.t.run(kM3, cM3, 5e5, true);
  hM3Probe.t.onUsage(kM3, { input_tokens: 4000 }, cM3, 4000, ruleIdOf(rM3p));
  await hM3Probe.t.ensureUnder(kM3, cM3Mut);
  const rM3Rec = await hM3Probe.t.ensureUnder(kM3, cM3Mut);
  const reusedCandPath = path.join(dirM3, 'store', kM3, path.basename(rM3Rec._file));
  const reusedObj = JSON.parse(fs.readFileSync(rM3Rec._file, 'utf8'));
  reusedObj.made.recoveredFrom = ruleIdOf(rM3);
  assert.equal(await hM3.t.ensureUnder(kM3, cM3Mut), null);
  const origCompactM3 = hM3.t.compact;
  hM3.t.compact = async (opts) => {
    const out = await origCompactM3(opts);
    // Plant verified same-provenance candidate right before candidateExisted check & WAL planning!
    fs.writeFileSync(reusedCandPath, JSON.stringify(reusedObj));
    return out;
  };
  const origPubM3 = hM3.store.publish.bind(hM3.store);
  const origLstatM3 = fs.lstatSync;
  let failReusedStat = false;
  hM3.store.publish = (s, rule, opts) => {
    if (opts?.allowActivePending) { failReusedStat = true; return null; }
    return origPubM3(s, rule, opts);
  };
  fs.lstatSync = (p, ...rest) => {
    if (failReusedStat && p === reusedCandPath) throw Object.assign(new Error('reused cand EIO'), { code: 'EIO' });
    return origLstatM3.call(fs, p, ...rest);
  };
  try {
    assert.equal(await hM3.t.ensureUnder(kM3, cM3Mut), null);
  } finally {
    fs.lstatSync = origLstatM3;
    hM3.store.publish = origPubM3;
    hM3.t.compact = origCompactM3;
  }
  assert.ok(fs.existsSync(hM3.store.pendingRecoveryFile(kM3)), 'R21-M3: unreadable reused candidate on null publish retains WAL');
  assert.equal(hM3.store.unresolvedPending.has(kM3), true, 'R21-M3: session held unresolved fail-closed');

  // R21-M4: Committed replay with replaced retired signature journal freezes generation so stale handle cannot append!
  const dirM4 = tmp();
  const hM4 = makeHarness(dirM4, { hardCap: 9000 });
  const cM4 = claudeConv(20);
  const kM4 = sessionKey(cM4);
  const rM4 = await hM4.t.run(kM4, cM4, 5e5, true);
  assert.equal(hM4.store.addSig(rM4, `${'1'.repeat(32)}:${'1'.repeat(16)}`), true);
  const candObjM4 = { ...rM4, prefixLen: 30, prefixHash: sha('r21m4-cand'), made: { ...rM4.made, recoveredFrom: ruleIdOf(rM4) } };
  delete candObjM4._file; delete candObjM4._sigs; delete candObjM4._journalBroken;
  const candFileM4 = `000030-${ruleIdOf(candObjM4).slice(0, 16)}.json`;
  const candPathM4 = path.join(dirM4, 'store', kM4, candFileM4);
  fs.writeFileSync(candPathM4, JSON.stringify(candObjM4));
  const planM4 = hM4.store.planSupersedeManifest(
    kM4, new Map([[kM4, new Set([ruleIdOf(rM4)])]]),
    candFileM4, ruleIdOf(candObjM4), hM4.store.fileSha256(candPathM4), false, ruleIdOf(rM4), new Set([kM4]),
  );
  hM4.store.writePendingRecovery(kM4, planM4.tx);
  // Commit candidateId in calibration.json so replay enters the `committed` branch!
  fs.writeFileSync(path.join(dirM4, 'store', CALIBRATION_FILE), JSON.stringify({ [kM4]: { scale: 1, applied: ruleIdOf(candObjM4), at: Date.now() } }));
  const sigMoveM4 = planM4.tx.moves.find((m) => m.kind === 'sig');
  const supSigM4 = path.join(dirM4, 'store', kM4, 'superseded', sigMoveM4.dstName);
  fs.mkdirSync(path.dirname(supSigM4), { recursive: true });
  const replacedSupBytes = `${'f'.repeat(32)}:${'f'.repeat(16)}\n`;
  // Remove active sig and place a mismatched/replaced journal at superseded dst, keeping redirect active
  fs.rmSync(rM4._sigFile);
  fs.writeFileSync(supSigM4, replacedSupBytes);
  hM4.store.sigRedirects.set(rM4._sigFile, supSigM4);
  assert.equal(hM4.store.reconcilePendingRecovery(kM4), false, 'R21-M4: committed replay fails on replaced retired sig journal');
  assert.equal(hM4.store.brokenSigJournals.has(rM4._sigFile), true, 'R21-M4: committed replay froze generation');
  assert.equal(hM4.store.addSig(rM4, `${'2'.repeat(32)}:${'2'.repeat(16)}`), false, 'R21-M4: stale handle refused after committed replay mismatch');
  assert.equal(fs.readFileSync(supSigM4, 'utf8'), replacedSupBytes, 'R21-M4: unverified destination file unmodified');
});

test('R21-M1, M5, M6, M7, M8 & M9: ordinary post-summarizer pending check; exact-cut continuity; partial malformed calibration refresh; legacy same-ID & invalid schema disk check; borrower pre-summarizer preflight; regular-file active sig journal check', async () => {
  // R21-M1: Ordinary compaction (borrower with s.applied === null) whose parent becomes unresolved during summarization refuses publication!
  const dirM1 = tmp();
  const hM1 = makeHarness(dirM1, { hardCap: 9000 });
  const cP1 = claudeConv(20);
  const kP1 = sessionKey(cP1);
  await hM1.t.run(kP1, cP1, 5e5, true);
  const kB1 = 'borrower-r21m1-bbbbbbbbbb';
  const origCompactM1 = hM1.t.compact;
  hM1.t.compact = async (opts) => {
    const out = await origCompactM1(opts);
    // Parent becomes unresolved DURING borrower's ordinary summarization!
    fs.writeFileSync(hM1.store.pendingRecoveryFile(kP1), '{corrupt-parent-during-ordinary-compact');
    hM1.store.cache.delete(kP1);
    return out;
  };
  assert.equal(await hM1.t.run(kB1, claudeConv(30), 5e5, false), null, 'R21-M1: ordinary publication refused when parent became unresolved during summarization');
  assert.equal(hM1.store.rules(kB1).length, 0, 'R21-M1: zero rule published for borrower');

  // R21-M5: messages.length === ref.prefixLen with edited final prefix turn still counts as holding history, while prefixLen - 1 is a true rewind!
  const dirM5 = tmp();
  const hM5 = makeHarness(dirM5, { hardCap: 9000 });
  const cM5 = claudeConv(20);
  const kM5 = sessionKey(cM5);
  const rM5 = await hM5.t.run(kM5, cM5, 5e5, true);
  hM5.t.onUsage(kM5, { input_tokens: 4000 }, cM5, 4000, ruleIdOf(rM5), { start: false });
  // Exact-cut request (length === ref.prefixLen) with final prefix message edited:
  const exactCutMsgs = cM5.messages.slice(0, rM5.prefixLen).map((m, i) => (i === rM5.prefixLen - 1 ? msg(m.role, [{ type: 'text', text: 'edited exact cut msg' }]) : m));
  const exactCutBody = { ...cM5, messages: exactCutMsgs };
  assert.equal(hM5.t.observeMatch(kM5, exactCutMsgs, hM5.store.matchAnyDetailed(exactCutMsgs, kM5)), 1, 'R21-M5: exact-cut (length === prefixLen) with edited final message counts as holding history (miss 1)');
  // Strictly shorter request (length === ref.prefixLen - 1) is a genuine rewind -> resets miss streak to 0!
  const rewindMsgs = cM5.messages.slice(0, rM5.prefixLen - 1);
  assert.equal(hM5.t.observeMatch(kM5, rewindMsgs, hM5.store.matchAnyDetailed(rewindMsgs, kM5)), 0, 'R21-M5: strictly shorter (prefixLen - 1) resets streak as genuine rewind');
  // And background compaction on exactCutBody is refused by stack-drop guard!
  assert.equal(await hM5.t.run(kM5, exactCutBody, 5e5, false), null, 'R21-M5: background compaction refuses to drop stack at messages.length === ref.prefixLen');

  // R21-M6: Partially edited (still malformed) calibration entry refreshes preservedRawCalib so an unrelated save preserves the newer disk text!
  const dirM6 = tmp();
  const hM6 = makeHarness(dirM6, { hardCap: 9000 });
  const calibFileM6 = hM6.t.calibrationFile();
  fs.mkdirSync(path.dirname(calibFileM6), { recursive: true });
  fs.writeFileSync(calibFileM6, JSON.stringify({ sessA: { applied: 'bad-v1', note: 'old' } }));
  hM6.t.calibration();
  // User edits sessA on disk to a newer partial repair (still malformed applied)
  fs.writeFileSync(calibFileM6, JSON.stringify({ sessA: { applied: 'bad-v2', note: 'newer-partial-repair' } }));
  // Unrelated sessB saves calibration -> MUST preserve sessA's newer disk value, NOT stale 'bad-v1'!
  hM6.t.saveCalibration('sessB', { scale: 1.2, applied: sha('r21m6-b') });
  const writtenM6 = JSON.parse(fs.readFileSync(calibFileM6, 'utf8'));
  assert.deepEqual(writtenM6.sessA, { applied: 'bad-v2', note: 'newer-partial-repair' }, 'R21-M6: unrelated save preserved newer partial malformed edit on disk');

  // R21-M7: verifyActiveCanonicalCandidate rejects (a) schema-invalid active JSON, (b) conflicting same-ID legacy JSON, and (c) schema-invalid legacy JSON!
  const dirM7 = tmp();
  const hM7 = makeHarness(dirM7, { hardCap: 9000 });
  const cM7 = claudeConv(20);
  const kM7 = sessionKey(cM7);
  const rM7 = await hM7.t.run(kM7, cM7, 5e5, true);
  const badActive = path.join(dirM7, 'store', kM7, '000001-invalid000000000.json');
  fs.writeFileSync(badActive, JSON.stringify({ schemaInvalid: true }));
  assert.equal(hM7.store.verifyActiveCanonicalCandidate(kM7, rM7).ok, false, 'R21-M7: schema-invalid active JSON rejected');
  fs.rmSync(badActive);
  const legDirNameM7 = 'legacy-sess-m7';
  const legDirM7 = path.join(dirM7, 'store', legDirNameM7);
  fs.mkdirSync(legDirM7, { recursive: true });
  const legSameId = path.join(legDirM7, '000002-sameid0000000000.json');
  fs.writeFileSync(legSameId, fs.readFileSync(rM7._file, 'utf8'));
  assert.equal(hM7.store.verifyActiveCanonicalCandidate(kM7, rM7, null, [legDirNameM7]).ok, false, 'R21-M7: conflicting same-ID legacy JSON rejected');
  fs.writeFileSync(legSameId, JSON.stringify({ schemaInvalidLegacy: true }));
  assert.equal(hM7.store.verifyActiveCanonicalCandidate(kM7, rM7, null, [legDirNameM7]).ok, false, 'R21-M7: schema-invalid legacy JSON rejected');

  // R21-M8: Named borrower with zero owned victims and a non-directory <session>/superseded path fails preflight BEFORE invoking summarizer!
  const dirM8 = tmp();
  const hM8 = makeHarness(dirM8, { hardCap: 9000 });
  const cP8 = claudeConv(20);
  const kP8 = sessionKey(cP8);
  const rP8 = await hM8.t.run(kP8, cP8, 5e5, true);
  const kB8 = 'borrower-r21m8-bbbbbbbbbb';
  hM8.t.onUsage(kB8, { input_tokens: 4000 }, cP8, 4000, ruleIdOf(rP8));
  fs.mkdirSync(path.join(dirM8, 'store', kB8), { recursive: true });
  fs.writeFileSync(path.join(dirM8, 'store', kB8, 'superseded'), 'blocker-file');
  const cB8Mut = claudeConv(35, { editAt: rP8.keepHead + 3, editText: 'r21m8 borrower preflight' });
  let compactCallsM8 = 0;
  const origCompactM8 = hM8.t.compact;
  hM8.t.compact = async (opts) => { compactCallsM8++; return origCompactM8(opts); };
  assert.equal(await hM8.t.ensureUnder(kB8, cB8Mut), null);
  assert.equal(await hM8.t.ensureUnder(kB8, cB8Mut), null, 'R21-M8: blocked borrower superseded path refused');
  assert.equal(compactCallsM8, 0, 'R21-M8: summarizer NEVER invoked when borrower superseded path is blocked');

  // R21-M9: Active signature loading enforces regular-file check (non-regular dir and symlinks/dangling symlinks freeze provenance)!
  const dirM9 = tmp();
  const hM9 = makeHarness(dirM9, { hardCap: 9000 });
  const cM9 = claudeConv(20);
  const kM9 = sessionKey(cM9);
  const rM9 = await hM9.t.run(kM9, cM9, 5e5, true);
  // (a) Directory at active .sigs path -> broken: true, summaryThinkingKeys returns null!
  fs.mkdirSync(rM9._sigFile);
  hM9.store.cache.delete(kM9);
  const loadedDirSig = hM9.store.rules(kM9)[0];
  assert.equal(loadedDirSig._journalBroken, true, 'R21-M9: non-regular directory at active .sigs marks journal broken');
  assert.equal(hM9.store.summaryThinkingKeys(kM9), null, 'R21-M9: non-regular active .sigs freezes summaryThinkingKeys');
  fs.rmSync(rM9._sigFile, { recursive: true, force: true });
  // (b) Symlink to readable journal AND dangling symlink -> both freeze provenance (skip symlink creation only if OS denies unprivileged symlinks on Windows)!
  const realTarget = path.join(dirM9, 'outside.sigs');
  fs.writeFileSync(realTarget, `${'a'.repeat(32)}:${'a'.repeat(16)}\n`);
  let symlinkSupported = true;
  try { fs.symlinkSync(realTarget, rM9._sigFile); } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') symlinkSupported = false; else throw e; }
  if (symlinkSupported) {
    const sSym = new RuleStore(path.join(dirM9, 'store'), () => {});
    assert.equal(sSym.rules(kM9)[0]._journalBroken, true, 'R21-M9: symlink to readable journal rejected and frozen');
    assert.equal(sSym.summaryThinkingKeys(kM9), null, 'R21-M9: symlinked active journal freezes summaryThinkingKeys');
    // Dangling symlink
    fs.rmSync(realTarget);
    const sDang = new RuleStore(path.join(dirM9, 'store'), () => {});
    assert.equal(sDang.rules(kM9)[0]._journalBroken, true, 'R21-M9: dangling symlink at active .sigs treated as broken, not absent');
    assert.equal(sDang.summaryThinkingKeys(kM9), null, 'R21-M9: dangling active .sigs symlink freezes summaryThinkingKeys');
  }
});
