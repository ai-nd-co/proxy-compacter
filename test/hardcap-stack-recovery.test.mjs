// Hard-cap stack-drop recovery: below hardCap (background trigger and idle-wake) and on transient single-request
// misses or ambiguous forks, the stack-drop guard refuses compaction as before. Only on the hard-cap blocking path
// (`ensureUnder`), after `STACK_RECOVERY_MISSES` consecutive unambiguous misses while the request still holds the full
// uncompacted history, the proxy recovers by re-compacting fresh from the longest verified matching ancestor (or turn
// 0), retiring only this conversation's own uncarried mismatched lineage into `superseded/` after atomic publication,
// preserving thinking-signature journals in `summaryThinkingKeys`, and advancing `calibration.json`.
// All fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compact, dropSuperseded, renderStack, validateBlocks, OPEN_HEADING } from '../src/compactor.mjs';
import { GEMINI_PROTOCOL, geminiSessionKey, geminiToCanonical } from '../src/gemini.mjs';
import { prefixDigestsOf, resume2PrefixHash, resumeMediaDigests, RESUME2_CANON, sha } from '../src/substitute.mjs';
import { CALIBRATION_FILE, RuleStore, STACK_RECOVERY_MISSES, Trigger, carriesStack, ruleIdOf, sessionKey } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const NOTES = `Task: verify hard-cap stack recovery.\n- checked build and tests ${'and passed again '.repeat(55)}\n${OPEN_HEADING}\nClosed: none\n- none`;
const SID = '77777777-1111-4222-8333-444444444444';
const FORK_SID = '88888888-1111-4222-8333-555555555555';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-hardcap-rec-'));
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

  // R2-H5: Merged grafted history (`hasGraftedHistory: true` even with NO `grafted="1"` block attrs) refuses recovery!
  const dir5 = tmp();
  const h5 = makeHarness(dir5, { hardCap: 9000 });
  const c5 = claudeConv(20);
  const k5 = sessionKey(c5);
  const r5 = await h5.t.run(k5, c5, 5e5, true);
  r5.hasGraftedHistory = true;
  h5.t.onUsage(k5, { input_tokens: 4000 }, c5, 4000, ruleIdOf(r5));
  const c5Mut = claudeConv(35, { editAt: r5.keepHead + 3, editText: 'merged graft edit' });
  assert.equal(await h5.t.ensureUnder(k5, c5Mut), null);
  h5.logs.length = 0;
  assert.equal(await h5.t.ensureUnder(k5, c5Mut), null);
  assert.ok(h5.logs.some((l) => l.includes('would drop grafted history')), 'merged grafted stack without grafted="1" attr still refused');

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

  // R2-M6: Interrupted recovery (both new rule with made.recoveredFrom and old ref active on disk) auto-reconciles on reload!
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
  // Simulate crash right after publish(rM6b) before supersedeRules(rM6a) by copying rM6a back into active dir!
  const supM6a = path.join(dirM6, 'store', gM6a.key, 'superseded', path.basename(rM6a._file));
  fs.renameSync(supM6a, rM6a._file);
  const reloadLogs = [];
  const reloaded = new RuleStore(path.join(dirM6, 'store'), (m) => reloadLogs.push(m));
  const postM6 = reloaded.matchAnyDetailed(gM6b.body.messages, gM6a.key);
  assert.equal(postM6.ambiguous, false, 'reconciled interrupted recovery leaves zero ambiguity');
  assert.equal(ruleIdOf(postM6.hit?.rule), ruleIdOf(rM6b));
  assert.ok(reloadLogs.some((l) => l.includes('finished interrupted hard-cap recovery retirement')));
  assert.ok(!fs.existsSync(rM6a._file) && fs.existsSync(supM6a), 'interrupted old rule moved to superseded/ on load');
});
