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
  const firstHardCap = await t.ensureUnder(key, b2);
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
  h2.t.observeMatch(g2.key, g2.body.messages, h2.store.matchAnyDetailed(g2.body.messages, g2.key), { requestSeq: h2.t.st(g2.key).lastReqSeq });
  assert.equal(await h2.t.ensureUnder(g2.key, g2.body), null);
  assert.equal(h2.store.rules(g2.key).length, 1);

  // Miss 2 at hardCap: hard-cap recovery succeeds!
  h2.logs.length = 0;
  h2.t.onRequest(g2.key, g2.body, false);
  h2.t.observeMatch(g2.key, g2.body.messages, h2.store.matchAnyDetailed(g2.body.messages, g2.key), { requestSeq: h2.t.st(g2.key).lastReqSeq });
  const r2 = await h2.t.ensureUnder(g2.key, g2.body);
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
  const dir = tmp();
  const roleDir = path.join(dir, 'prompts', 'tracks');
  fs.mkdirSync(roleDir, { recursive: true });
  const roleFile = path.join(roleDir, 'demo-track.md');
  fs.writeFileSync(roleFile, '# Demo Track\nRules here.\n');

  const { store, t, logs } = makeHarness(dir, { hardCap: 9000, pin: /\/prompts\/tracks\/[^/]+\.md$/, roleDir, readRoots: [dir] });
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
  // Another request matches r1 cleanly while recovery is in flight -> resets refMisses to 0!
  t.onRequest(key, b1, false);
  t.observeMatch(key, b1.messages, store.matchAnyDetailed(b1.messages, key), { requestSeq: t.st(key).lastReqSeq });
  assert.equal(t.st(key).refMisses, 0);
  release();
  assert.equal(await pending, null);
  assert.ok(logs.some((l) => l.includes('not publishing hard-cap stack recovery: the previously mismatched stack matched again during compaction')));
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

  // Verify superseded/ on disk holds the retired R1 stack and active dir holds only the new recovered stack.
  const key = sessionKey(b1);
  assert.ok(fs.readdirSync(path.join(storeDir, key)).filter((f) => f.endsWith('.json')).length >= 1);
  assert.ok(fs.readdirSync(path.join(storeDir, key, 'superseded')).filter((f) => f.endsWith('.json')).length >= 1);
});

test('unrelated fork rules stay untouched, direct ensureUnder enforces miss threshold, and late onUsage cannot reset refMisses', async () => {
  const dir = tmp();
  const { store, t, logs } = makeHarness(dir, { hardCap: 9000 });
  const b1 = claudeConv(20);
  const key = sessionKey(b1);
  const r1 = await t.run(key, b1, 5e5, true);
  const tBefore = Date.now() - 10_000;
  t.onUsage(key, { input_tokens: 4000 }, b1, 4000, ruleIdOf(r1), { requestAt: tBefore });

  // Place an unrelated non-lineage rule (different compactedAt, no made.from pointing to/from r1) in the same session dir.
  const unrelated = {
    keepHead: r1.keepHead,
    prefixLen: r1.prefixLen - 2,
    prefixCanon: RESUME2_CANON,
    prefixHash: sha('unrelated-branch-prefix'),
    media: [],
    summary: 'unrelated branch summary',
    compactedAt: ['2026-10-01T00:00:00.000Z'],
    made: { at: '2026-10-01T00:00:00.000Z' },
  };
  const unrelatedFile = path.join(dir, 'store', key, `${String(unrelated.prefixLen).padStart(6, '0')}-${sha('unrelated').slice(0, 16)}.json`);
  fs.writeFileSync(unrelatedFile, JSON.stringify(unrelated));
  store.cache.delete(key);
  assert.equal(store.rules(key).length, 2);

  // Direct ensureUnder without calling onRequest/observeMatch: 1st call stays blocked, increments refMisses to 1.
  const b2 = claudeConv(35, { editAt: r1.keepHead + 3, editText: 'direct hard-cap edit' });
  assert.equal(await t.ensureUnder(key, b2), null);
  assert.equal(t.st(key).refMisses, 1);

  // A late onUsage under r1 from BEFORE the mismatch started MUST NOT reset refMisses back to 0!
  t.onUsage(key, { input_tokens: 4100 }, b1, 4100, ruleIdOf(r1), { requestAt: tBefore + 1000 });
  assert.equal(t.st(key).refMisses, 1, 'late response from before the miss must not clear refMisses');

  // 2nd direct ensureUnder call hits threshold and recovers, retiring r1 while leaving the unrelated rule untouched!
  const r2 = await t.ensureUnder(key, b2);
  assert.ok(r2, logs.join('\n'));
  assert.equal(r2.made.recoveredFrom, ruleIdOf(r1));
  assert.ok(fs.existsSync(unrelatedFile), 'unrelated non-lineage rule MUST NOT be moved to superseded/');
  assert.ok(fs.existsSync(path.join(dir, 'store', key, 'superseded', path.basename(r1._file))), 'r1 moved to superseded/');
});

