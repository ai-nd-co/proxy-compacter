// A compaction carries the stack the conversation was forwarded under. Live 2026-12-07: a refusal fallback to another
// model dropped Claude Code's effort message (messages[1], a system message with no content), every later message
// moved up one, the conversation's rule stopped matching, and the next compaction started a new stack of 1 block in
// place of 19. Rules now match with their head lined up, and a compaction that would drop the applied stack is refused.
// All fixtures are invented.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compact, dropSuperseded, renderStack, validateBlocks, OPEN_HEADING } from '../src/compactor.mjs';
import { alignedEnv, alignedMatch, applyRule, headControlsOf, resumeMediaDigests, isControlMessage, matchRule, prefixDigestsOf, resume2PrefixHash, RESUME2_CANON, sha, canon } from '../src/substitute.mjs';
import { CALIBRATION_FILE, RuleStore, TOLERANT_MIN, TOLERANT_SHARE, TOLERANT_TAIL, Trigger, carriesStack, historyDiff, holdsHistoryOf, ruleIdOf, sessionKey } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const NOTES = `Task: fix the test.\n- ran npm test; it passed ${'and passed again '.repeat(50)}\n${OPEN_HEADING}\nClosed: none\n- none`;
const SID = '22222222-3333-4444-8555-666666666666';
const effort = (e = 'medium') => ({ role: 'system', content: [], output_config: { effort: e } });

function stubGlm() {
  return { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 2, retryBaseMs: 1, async fetch() {
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: NOTES }], stop_reason: 'end_turn', usage: {} }; } };
  } };
}
// The conversation as the model that takes the effort message gets it: [context, effort, answer, ...], every answer
// with its thinking. `fallback` is the same conversation as sent to the fallback model: no effort message, and the
// thinking of the other model's answers stripped.
function conversation(n, { head = [effort()] } = {}) {
  const m = [msg('user', [{ type: 'text', text: 'context: you run the support track' }]), ...head];
  m.push(msg('assistant', [{ type: 'thinking', thinking: 'plan', signature: 'sig-0' }, { type: 'tool_use', id: 'toolu_0', name: 'Bash', input: { command: 'npm test' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_0', content: `pass ${'ok '.repeat(400)}` }]));
  for (let i = 0; i < n; i++) {
    m.push(msg('assistant', [{ type: 'thinking', thinking: `t${i}`, signature: `sig-${i + 1}` }, { type: 'text', text: `step ${i} ${'z'.repeat(1500)}` }]),
      msg('user', [{ type: 'text', text: `next ${i}` }]));
  }
  return m;
}
const fallback = (m) => m.filter((x) => !isControlMessage(x)).map((x) => (x.role === 'assistant' ? { ...x, content: x.content.filter((b) => b.type !== 'thinking') } : x));
const body = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: SID }) }, tools: [{}], messages });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-chain-'));

// A proxy process over `dir`: real compactor (layout 3, stub GLM) and renderer. Compactions run only when asked
// (`compactNow`); `answered` is a main-thread answer under the rule the request matched (what the proxy reports).
function proxy(dir, logs = []) {
  const glm = stubGlm();
  const store = new RuleStore(path.join(dir, 'store'), (m) => logs.push(m));
  const t = new Trigger({ store, archiveDir: path.join(dir, 'archive'), trigger: 1e12, fraction: 0.5, hardCap: 1e12, retryMs: 0,
    log: (m) => logs.push(m), render: renderStack, dedupe: dropSuperseded, validate: validateBlocks, summaryBudget: 1e9,
    compact: (a) => compact({ ...a, glm, layout: 3, openMaxAge: 3 }) });
  const key = sessionKey(body(conversation(0)));
  const matched = (m) => store.matchAny(m, key)?.rule || null;
  const answered = (m, { fwdEst = 1000, total = 1500 } = {}) => t.onUsage(key, { input_tokens: total }, body(m), fwdEst, ruleIdOf(matched(m)));
  const compactNow = (m) => t.run(key, body(m), 5e5, true);
  return { t, store, key, logs, matched, answered, compactNow };
}

test('a rule matches a request whose effort message went missing, through a view in the request\'s positions', () => {
  const m = conversation(20);
  const rule = { keepHead: 2, prefixLen: 20, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(m, 20, 2), media: [], summary: 'S',
    prefixDigests: prefixDigestsOf(m, 20, 2) };
  assert.equal(matchRule(m, [rule], { align: true }), rule, 'the request as the rule saw it');
  const fb = fallback(m);
  // negative control: without lining up, nothing matches (the live miss)
  assert.equal(matchRule(fb, [rule]), null);
  const v = matchRule(fb, [rule], { align: true });
  assert.ok(v && v !== rule);
  assert.deepEqual([v.keepHead, v.prefixLen, v.aligned], [1, 19, -1]);
  assert.equal(v.alignedFrom, rule);
  assert.equal(matchRule(fb, [rule], { align: true }), v, 'one view per rule and shift');
  assert.equal(ruleIdOf(v), ruleIdOf(rule), 'the same rule for retry and usage bookkeeping');
  // the substituted request keeps the request's own head (no effort message invented) and cuts where the rule did
  const out = applyRule(fb, v);
  assert.equal(out.length, 1 + (fb.length - 19));
  assert.ok(out[0].content.at(-1).text === 'S');
  assert.deepEqual(out.slice(1), fb.slice(19));
  // the stored digest decides which effort it was: a rule whose messages[1] was another effort does not match
  const other = conversation(20, { head: [effort('high')] });
  const r2 = { ...rule, prefixHash: resume2PrefixHash(other, 20, 2), prefixDigests: prefixDigestsOf(other, 20, 2) };
  assert.deepEqual(matchRule(fallback(other), [r2], { align: true })?.prefixLen, 19);
  const swapped = { ...r2, prefixDigests: rule.prefixDigests };
  assert.equal(matchRule(fallback(other), [swapped], { align: true }), null, 'a digest for another effort finds no candidate');
  // without digests an older rule is not guessed at
  assert.equal(matchRule(fb, [{ ...rule, prefixDigests: undefined }], { align: true }), null);
  // a non-effort system message in the head is never taken out or put back
  const sys = conversation(20, { head: [{ role: 'system', content: [{ type: 'text', text: 'a notice' }] }] });
  const r3 = { keepHead: 2, prefixLen: 20, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(sys, 20, 2), media: [], summary: 'S', prefixDigests: prefixDigestsOf(sys, 20, 2) };
  assert.equal(matchRule(sys.filter((_, i) => i !== 1), [r3], { align: true }), null);
  // an empty system message without an output_config is not an effort message
  assert.equal(isControlMessage({ role: 'system', content: [] }), false);
  const bare = conversation(20, { head: [{ role: 'system', content: [] }] });
  const r4 = { keepHead: 1, prefixLen: 19, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(bare.filter((_, i) => i !== 1), 19, 1), media: [], summary: 'S' };
  assert.equal(matchRule(bare, [r4], { align: true }), null);
  // not lined up unless asked (another conversation's rules)
  assert.equal(alignedMatch(fb, { ...rule, prefixCanon: 'resume' }), null, 'only rules in the current form');
});

test('a rule made without the effort message matches the request that has it again; one with stored controls the request without', () => {
  const m = conversation(20);
  const fb = fallback(m);
  const r1 = { keepHead: 1, prefixLen: 15, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(fb, 15, 1), media: [], summary: 'S1' };
  const v = matchRule(m, [r1], { align: true });
  assert.deepEqual([v?.keepHead, v?.prefixLen, v?.aligned], [2, 16, 1]);
  const out = applyRule(m, v);
  assert.deepEqual(out[1], m[1], 'the request\'s effort message stays in the retained head');
  assert.deepEqual(out.slice(2), fallback(m).slice(15), 'the tail from the rule\'s cut on (thinking without provenance stripped)');
  assert.equal(matchRule(m, [r1]), null, 'negative control');
  // a rule that stored its head controls is lined up from them, without digests
  const r2 = { keepHead: 2, prefixLen: 20, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(m, 20, 2), media: [], summary: 'S2', headControls: headControlsOf(m, 2) };
  assert.deepEqual(r2.headControls, [{ at: 1, message: effort() }]);
  assert.equal(matchRule(fb, [r2], { align: true })?.prefixLen, 19);
  // two controls in the request where the rule had none and only one is missing: not guessed
  const two = [m[0], effort(), effort('high'), ...m.slice(2)];
  const r3 = { ...r2, keepHead: 2, headControls: undefined, prefixDigests: undefined, prefixHash: resume2PrefixHash([m[0], effort('high'), ...m.slice(2)], 20, 2) };
  assert.equal(matchRule(two, [r3], { align: true }), null);
});

test('live shape: compactions before and after a fallback that dropped the effort message carry the whole stack', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  assert.ok(r1, p.logs.join('\n'));
  assert.equal(r1.keepHead, 2);
  assert.deepEqual(r1.headControls, [{ at: 1, message: effort() }], 'the rule stores its effort message');
  p.answered(m1);
  const m2 = conversation(40);
  const r2 = await p.compactNow(m2);
  assert.equal(r2.blocks.length, 2);
  p.answered(m2);
  // the refusal fallback: no effort message, the other model's thinking stripped, the conversation goes on
  const m3 = fallback(conversation(60));
  assert.equal(p.matched(m3)?.prefixLen, r2.prefixLen - 1, 'the stack still applies');
  p.answered(m3);
  const r3 = await p.compactNow(m3);
  assert.ok(r3, p.logs.join('\n'));
  assert.equal(r3.blocks.length, 3, 'both old blocks carried');
  const archives = (r) => r.blocks.map((b) => b.attrs.archive);
  assert.deepEqual(archives(r3).slice(0, 2), archives(r2));
  assert.equal(r3.keepHead, 1);
  assert.equal(r3.made.base, r2.prefixLen - 1, 'the cut after the old prefix, in the request\'s positions');
  assert.ok(carriesStack(r3, r2));
  assert.equal(r3.headControls, undefined);
  assert.ok(p.logs.some((l) => /matched with its head lined up \(the request has 1 effort message\(s\) fewer before the first answer\); applied at prefixLen=/.test(l)));
  assert.ok(!p.logs.some((l) => l.startsWith('ALARM')), p.logs.join('\n'));
  p.answered(m3);
  // back on the first model: the effort message returns, and the newest rule still applies and is carried
  const back = [m1[0], effort(), ...fallback(conversation(80)).slice(1)];
  const v4 = p.matched(back);
  assert.equal(v4?.prefixLen, r3.prefixLen + 1);
  assert.equal(v4.keepHead, 2);
  p.answered(back);
  const r4 = await p.compactNow(back);
  assert.ok(r4, p.logs.join('\n'));
  assert.equal(r4.blocks.length, 4);
  assert.deepEqual(archives(r4).slice(0, 3), archives(r3));
  assert.deepEqual(r4.headControls, [{ at: 1, message: effort() }]);
});

// One more message than tolerantMatch takes, changed in place between the cuts of `a` and `b`.
function rewrite(m, a, b) {
  const n = Math.max(TOLERANT_MIN, Math.floor(b.prefixLen * TOLERANT_SHARE)) + 1;
  assert.ok(a.prefixLen + n <= b.prefixLen - TOLERANT_TAIL);
  for (let i = a.prefixLen; i < a.prefixLen + n; i++) m[i] = { ...m[i], content: [{ type: 'text', text: `edited after the first cut ${i}` }] };
}
test('a compaction that would drop the applied stack is refused with an ALARM, also after a restart; a rewind compacts', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  assert.ok(await p.compactNow(m1));
  p.answered(m1);
  await p.t.settled();
  const m2 = conversation(40);
  const r2 = await p.compactNow(m2);
  assert.equal(r2.blocks.length, 2);
  p.answered(m2);
  await p.t.settled();
  // messages[1] changed in a way no form tolerates (a notice in place of the effort message): no rule matches
  const changed = (n) => { const m = conversation(n); m[1] = { role: 'system', content: [{ type: 'text', text: 'another notice' }] }; return m; };
  const m3 = changed(60);
  assert.equal(p.matched(m3), null);
  const files = () => fs.readdirSync(path.join(dir, 'store', p.key)).filter((f) => f.endsWith('.json')).sort();
  const before = files();
  assert.equal(await p.compactNow(m3), null);
  assert.deepEqual(files(), before, 'no rule saved');
  const alarm = p.logs.find((l) => l.startsWith('ALARM [compact]'));
  assert.match(alarm, new RegExp(`not compacting: the stack this conversation was forwarded under \\(prefixLen=${r2.prefixLen} hash=[0-9a-f]{12}, 2 block\\(s\\)\\) matches no longer, and no rule matches, while the request still holds its history; a new rule would drop it`));
  // an answer forwarded under no rule does not clear what has to be carried, and a restart keeps it
  p.answered(m3);
  await p.t.settled();
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  p.logs.length = 0;
  assert.equal(await p.compactNow(m3), null);
  assert.ok(p.logs.some((l) => l.startsWith('ALARM [compact]')));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'store', CALIBRATION_FILE), 'utf8'));
  assert.equal(saved[p.key].applied, ruleIdOf(r2));
  const q = proxy(dir);
  assert.equal(await q.compactNow(m3), null);
  assert.ok(q.logs.some((l) => l.startsWith('ALARM [compact]')));
  // only an older rule of the stack matches: refused too (it would drop the newer blocks)
  const r1 = q.store.rules(q.key).find((r) => r.prefixLen < r2.prefixLen);
  const m5 = conversation(60);
  // more messages than tolerantMatch takes changed between the two cuts, before the newer rule's last messages
  rewrite(m5, r1, r2);
  assert.equal(q.matched(m5)?.prefixLen, r1.prefixLen);
  q.logs.length = 0;
  assert.equal(await q.compactNow(m5), null);
  assert.match(q.logs.find((l) => l.startsWith('ALARM')), /is not carried by the rule that matches now \(prefixLen=\d+/);
  // an answer under that older rule does not make it the stack to carry: refused again, also after a restart
  q.answered(m5);
  await q.t.settled();
  assert.equal(q.t.st(q.key).applied, ruleIdOf(r2));
  assert.ok(q.logs.some((l) => /answered under a rule \(hash=[0-9a-f]{12}\) that does not carry the stack it was forwarded under before/.test(l)));
  q.logs.length = 0;
  assert.equal(await q.compactNow(m5), null);
  assert.ok(q.logs.some((l) => l.startsWith('ALARM')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'store', CALIBRATION_FILE), 'utf8'))[q.key].applied, ruleIdOf(r2));
  // a late answer under that older rule, to a request sent before the one that set the stack, never replaces it
  q.t.st(q.key).appliedAt = Date.now();
  q.t.onUsage(q.key, { input_tokens: 1500 }, body(m1), 1000, ruleIdOf(r1), { requestAt: Date.now() - 60_000 });
  await q.t.settled();
  assert.equal(q.t.st(q.key).applied, ruleIdOf(r2), 'a shorter, earlier request is not a rewind');
  // a rewound request answered under the older rule within the minute is looked at again (another length): replaced
  const back = conversation(60).slice(0, r2.prefixLen - 6);
  assert.equal(q.matched(back)?.prefixLen, r1.prefixLen);
  q.t.onUsage(q.key, { input_tokens: 1500 }, body(back), 1000, ruleIdOf(r1), { requestAt: Date.now() + 1 });
  await q.t.settled();
  assert.equal(q.t.st(q.key).applied, ruleIdOf(r1));
  q.t.st(q.key).applied = ruleIdOf(r2);
  // a conversation rewound to before the applied rule's cut no longer holds that history: it compacts
  const rewound = changed(60).slice(0, r2.prefixLen - 6);
  assert.ok(!holdsHistoryOf(rewound, r2));
  assert.ok(holdsHistoryOf(m3, r2));
  q.logs.length = 0;
  const r6 = await q.compactNow(rewound);
  assert.ok(r6, q.logs.join('\n'));
  assert.ok(!q.logs.some((l) => l.startsWith('ALARM')));
  // and once answered under its new rule, that rule is the one to carry
  q.answered(rewound);
  await q.t.settled();
  assert.equal(q.t.st(q.key).applied, ruleIdOf(r6));
});

test('a compaction does not publish when the stack to carry moved on while it ran', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  p.answered(m1);
  const r2 = await p.compactNow(conversation(40));
  // the conversation was answered under r1 only so far; a request matching only r1 starts a compaction from it
  const m5 = conversation(60);
  rewrite(m5, r1, r2);
  assert.equal(p.matched(m5)?.prefixLen, r1.prefixLen);
  let open;
  const gate = new Promise((r) => { open = r; });
  const inner = p.t.compact;
  p.t.compact = async (a) => { await gate; return inner(a); };
  const running = p.compactNow(m5);
  await new Promise((r) => setTimeout(r, 20));
  // meanwhile an earlier request's answer under r2 comes in: r2 is the stack to carry now
  p.t.onUsage(p.key, { input_tokens: 1500 }, body(conversation(40)), 1000, ruleIdOf(r2), { requestAt: Date.now() - 1000 });
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  open();
  assert.equal(await running, null);
  assert.match(p.logs.find((l) => l.startsWith('ALARM [compact]')), /not publishing: the stack this conversation was forwarded under moved on during the compaction/);
  assert.equal(p.store.rules(p.key).length, 2, 'nothing published');
});

test('answers arriving out of order: the newest answer under the stack sets its time; a late one is decided by time only', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  p.answered(m1);
  const m2 = conversation(40);
  const r2 = await p.compactNow(m2);
  const t0 = Date.now();
  const at = (dt, m, r) => p.t.onUsage(p.key, { input_tokens: 1500 }, body(m), 1000, ruleIdOf(r), { requestAt: t0 + dt });
  at(0, m2, r2);                       // sent at t1, sets r2
  at(30, conversation(41), r2);        // sent at t3, answered first: the stack's newest request
  at(20, m1, r1);                      // sent at t2, a short request under r1: late, not a rewind
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  // a newer request answered under r1 that still holds r2's history keeps r2 and counts as its newest answer
  const m5 = conversation(60);
  rewrite(m5, r1, r2);
  at(36, m5, r1);
  at(34, m1, r1);                      // sent before that one: late
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  at(38, m5, r1);                      // the same answer again, from the remembered decision: it moves the time too
  at(37, m1, r1);
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  // the same short body sent again later (a real rewind): decided again, not from a remembered late answer
  at(40, m1, r1);
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r1));
});

test('a longer match of another conversation does not stop a compaction that this conversation\'s own rule can carry', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  await p.compactNow(m1);
  p.answered(m1);
  const r2 = await p.compactNow(conversation(40));
  p.answered(conversation(40));
  // an independently compacted fork (another session id) with a longer rule over the same messages
  const m = conversation(80);
  const L = r2.prefixLen + 10;
  const forkKey = '44444444-5555-4666-8777-888888888888-0123456789';
  const forkRule = { keepHead: 2, prefixLen: L, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(m, L, 2), media: resumeMediaDigests(m, 2, L),
    summary: 'an unrelated stack', prefixDigests: prefixDigestsOf(m, L, 2), compactedAt: ['2026-12-01T00:00:00Z'] };
  fs.mkdirSync(path.join(dir, 'store', forkKey), { recursive: true });
  fs.writeFileSync(path.join(dir, 'store', forkKey, `${String(L).padStart(6, '0')}-f.json`), JSON.stringify(forkRule));
  assert.equal(p.matched(m)?.prefixLen, L, 'the fork\'s rule is the longest match');
  const r3 = await p.compactNow(m);
  assert.ok(r3, p.logs.join('\n'));
  assert.ok(carriesStack(r3, r2));
  assert.equal(r3.blocks.length, 3);
  assert.ok(p.logs.some((l) => /compacting from this conversation's own rule prefixLen=\d+, which carries its stack/.test(l)));
});

test('holdsHistoryOf wants the last prefix messages in their order, at any position', () => {
  const m = conversation(20);
  const ref = { keepHead: 2, prefixLen: 20, prefixDigests: prefixDigestsOf(m, 20, 2) };
  assert.ok(holdsHistoryOf(m, ref));
  assert.ok(holdsHistoryOf(fallback(m), ref), 'moved up one, thinking stripped');
  assert.ok(!holdsHistoryOf(m.slice(0, 19), ref), 'rewound before the cut');
  // the same three messages, but not one after another
  const apart = [...m.slice(0, 17), msg('user', [{ type: 'text', text: 'x' }]), ...m.slice(17, 18), msg('user', [{ type: 'text', text: 'y' }]), ...m.slice(18)];
  assert.ok(!holdsHistoryOf(apart, ref));
  assert.ok(holdsHistoryOf(m, { keepHead: 2, prefixLen: 20 }), 'no digests: cannot tell, held');
});

test('historyDiff names the first differing message and the shift of the prefix end', () => {
  const m = conversation(20);
  const ref = { keepHead: 2, prefixLen: 20, prefixDigests: prefixDigestsOf(m, 20, 2) };
  assert.match(historyDiff(m, ref), /^every prefix message equals the stored digests; its last 3 message\(s\) found shifted by 0$/);
  // one message added at 10: messages 10.. move up one, the prefix end is found one later
  const added = [...m.slice(0, 10), msg('user', [{ type: 'text', text: 'inserted' }]), ...m.slice(10)];
  const d = historyDiff(added, ref);
  assert.match(d, /^first difference at message 10 \(user, blocks text, \d+ chars; stored [0-9a-f]{8}, now [0-9a-f]{8}\); \d+ of 20 differ; its last 3 message\(s\) found shifted by 1$/, d);
  assert.match(historyDiff(m.slice(0, 15), ref), /its last 3 message\(s\) not found$/);
  assert.equal(historyDiff(m, { keepHead: 2, prefixLen: 20 }), 'no stored digests to compare');
});

test('thinking is tagged by the retained head a lined-up rule was sent with', () => {
  const fb = fallback(conversation(20));
  const r1 = { keepHead: 1, prefixLen: 15, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(fb, 15, 1), media: [], summary: 'S1' };
  const withEffort = (e) => [fb[0], effort(e), ...fb.slice(1)];
  const vm = matchRule(withEffort('medium'), [r1], { align: true }), vh = matchRule(withEffort('high'), [r1], { align: true });
  assert.equal(vm, vh, 'the same view');
  const em = alignedEnv('env', vm, withEffort('medium')), eh = alignedEnv('env', vh, withEffort('high'));
  assert.notEqual(em, eh);
  assert.notEqual(em, 'env');
  assert.equal(alignedEnv('env', r1, fb), 'env', 'a rule matched as it is keeps its tag');
  assert.equal(alignedEnv('env', vm, withEffort('medium')), em);
});

test('a late answer under a newer rule of the stack still advances the stack to carry; a fork lines up a borrowed rule', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  p.answered(m1);
  const m2 = conversation(40);
  const r2 = await p.compactNow(m2);
  // an answer under r1 arrives first (a newer request), then the answer under r2 of an earlier request
  p.t.onUsage(p.key, { input_tokens: 1500 }, body(m1), 1000, ruleIdOf(r1), { requestAt: Date.now() });
  p.t.onUsage(p.key, { input_tokens: 1500 }, body(m2), 1000, ruleIdOf(r2), { requestAt: Date.now() - 60_000 });
  assert.equal(p.t.st(p.key).applied, ruleIdOf(r2));
  // a fork (another Claude session id, the same first message) borrows the rule and then loses its effort message
  const fork = (m) => ({ ...body(m), metadata: { user_id: JSON.stringify({ session_id: '33333333-4444-4555-8666-777777777777' }) } });
  const fkey = sessionKey(fork(m2));
  assert.notEqual(fkey, p.key);
  const v = p.store.matchAny(fallback(conversation(50)), fkey)?.rule;
  assert.equal(v?.prefixLen, r2.prefixLen - 1);
  assert.equal(v.alignedFrom, r2);
  // never under the shared key of requests without a session id
  assert.equal(p.store.matchAny(fallback(conversation(50)), 'default-0000000000'), null);
});

test('a direct match wins a tie with a lined-up one', () => {
  const m = conversation(20);
  const fb = fallback(m);
  const aligned = { keepHead: 2, prefixLen: 20, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(m, 20, 2), media: [], summary: 'A', prefixDigests: prefixDigestsOf(m, 20, 2) };
  const direct = { keepHead: 1, prefixLen: 19, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(fb, 19, 1), media: [], summary: 'D' };
  assert.equal(matchRule(fb, [aligned, direct], { align: true }), direct);
  assert.equal(matchRule(fb, [direct, aligned], { align: true }), direct);
  // an empty system message whose output_config holds no effort is not an effort message
  assert.equal(isControlMessage({ role: 'system', content: [], output_config: {} }), false);
});

test('carriesStack follows the compaction times of one stack', () => {
  const a = { prefixLen: 10, keepHead: 1, prefixHash: 'a'.repeat(64), media: [], prefixCanon: RESUME2_CANON, compactedAt: ['2026-12-01T00:00:00Z'] };
  const b = { ...a, prefixLen: 20, prefixHash: 'b'.repeat(64), compactedAt: ['2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'] };
  const fresh = { ...a, prefixLen: 15, prefixHash: 'c'.repeat(64), compactedAt: ['2026-12-03T00:00:00Z'] };
  assert.ok(carriesStack(a, a));
  assert.ok(carriesStack(b, a));
  assert.ok(!carriesStack(a, b), 'an older rule does not carry a newer one');
  assert.ok(!carriesStack(fresh, b), 'a new stack does not carry the old one');
  assert.ok(!carriesStack(null, a));
  // made from it (recorded by every new rule), with no times at all
  assert.ok(carriesStack({ ...a, prefixHash: 'd'.repeat(64), compactedAt: undefined, made: { from: ruleIdOf(a) } }, { ...a, compactedAt: undefined }));
  // several generations back, through the rules each was made from
  const legacy0 = { ...a, prefixHash: 'e'.repeat(64), compactedAt: undefined };
  const child = { ...a, prefixLen: 30, prefixHash: 'f'.repeat(64), compactedAt: ['2026-12-04T00:00:00Z'], made: { from: ruleIdOf(legacy0) } };
  const grand = { ...a, prefixLen: 40, prefixHash: '9'.repeat(64), compactedAt: ['2026-12-04T00:00:00Z', '2026-12-05T00:00:00Z'], made: { from: ruleIdOf(child) } };
  const byId = (id) => [legacy0, child, grand].find((r) => ruleIdOf(r) === id) || null;
  assert.ok(carriesStack(grand, legacy0, byId));
  assert.ok(!carriesStack(grand, legacy0), 'not without the lookup');
  // a rule from before the times were kept: its own time
  const legacy = { ...a, compactedAt: undefined, made: { at: '2026-12-01T00:00:00Z' } };
  assert.ok(carriesStack(b, legacy));
});

test('calibration: the scale and the applied rule survive a restart; written at once on a new rule, else at most once a minute', async () => {
  const dir = tmp();
  const p = proxy(dir);
  const m1 = conversation(20);
  const file = path.join(dir, 'store', CALIBRATION_FILE);
  p.answered(m1, { fwdEst: 1000, total: 1500 });
  await p.t.settled();
  assert.ok(!fs.existsSync(file), 'nothing for a conversation never forwarded under a rule');
  const r1 = await p.compactNow(m1);
  p.answered(m1, { fwdEst: 1000, total: 2500 });
  await p.t.settled();
  let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved[p.key].scale, 2.5);
  assert.equal(saved[p.key].applied, ruleIdOf(r1));
  // the same rule again within the minute: kept in memory, not written
  p.answered(m1, { fwdEst: 1000, total: 3000 });
  await p.t.settled();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[p.key].scale, 2.5);
  assert.equal(p.t.st(p.key).scale, 3);
  // a restart starts from what was written
  const q = proxy(dir);
  assert.equal(q.t.st(q.key).scale, 2.5);
  assert.equal(q.t.st(q.key).applied, ruleIdOf(r1));
  assert.equal(proxy(dir).t.st('another-key').scale, 1);
  // a new applied rule is written at once
  const r2 = await q.compactNow(conversation(40));
  q.answered(conversation(40), { fwdEst: 1000, total: 1200 });
  await q.t.settled();
  saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved[q.key].applied, ruleIdOf(r2));
  assert.equal(saved[q.key].scale, 1.2);
  // a failed write is tried again on the next answer, within the minute
  const qlogs = [];
  q.t.log = (l) => qlogs.push(l);
  fs.rmSync(file);
  fs.mkdirSync(file);
  q.t.calibWrittenAt = 0;   // the minute has passed
  q.answered(conversation(40), { fwdEst: 1000, total: 1300 });
  await q.t.settled();
  q.answered(conversation(40), { fwdEst: 1000, total: 1300 });
  await q.t.settled();
  assert.equal(qlogs.filter((l) => /calibration: .* not written .*tried again on the next answer/.test(l)).length, 2);
  fs.rmdirSync(file);
  q.answered(conversation(40), { fwdEst: 1000, total: 1400 });
  await q.t.settled();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[q.key].scale, 1.4);
  // an unreadable file: logged, estimates unscaled
  fs.writeFileSync(file, '{not json');
  const logs = [];
  const z = proxy(dir, logs);
  assert.equal(z.t.st(z.key).scale, 1);
  assert.equal(z.t.st(z.key).applied, null);
  assert.ok(logs.some((l) => /^ALARM calibration: .* unreadable/.test(l)));
});

test('a stored rule with malformed head controls is quarantined', () => {
  const dir = tmp();
  const m = conversation(20);
  const d = path.join(dir, 'store', 'k-0000000000');
  fs.mkdirSync(d, { recursive: true });
  const rule = { keepHead: 2, prefixLen: 20, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(m, 20, 2), media: [], summary: 'S' };
  fs.writeFileSync(path.join(d, '000020-a.json'), JSON.stringify({ ...rule, headControls: [{ at: 1, message: effort() }] }));
  fs.writeFileSync(path.join(d, '000020-b.json'), JSON.stringify({ ...rule, headControls: [{ at: 1, message: { role: 'user', content: 'x' } }] }));
  fs.writeFileSync(path.join(d, '000020-c.json'), JSON.stringify({ ...rule, headControls: [{ at: 2, message: effort() }] }));
  const logs = [];
  const rules = new RuleStore(path.join(dir, 'store'), (l) => logs.push(l)).rules('k-0000000000');
  assert.equal(rules.length, 1);
  assert.equal(logs.filter((l) => /corrupt rule .*000020-[bc]\.json/.test(l)).length, 2);
  // the control message's line is what a legacy rule's digest holds
  assert.equal(sha(canon(effort())).slice(0, 8), prefixDigestsOf([m[0], effort()], 2, 2).slice(8, 16));
});

// Through the proxy process: the request of the fallback model gets the stack the earlier request got, with its own
// head; nothing is compacted again.
const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting'); await sleep(25); } }
function post(port, text) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', () => resolve({ status: 'aborted' }));
    req.end(text);
  });
}
const FB_THINKING = { type: 'thinking', thinking: 'fallback plan', signature: 'sig-fallback' };
test('proxy: after a fallback drops the effort message, the request is forwarded under the same rule with its own head', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.round(req.headers['content-length'] / 4) })); return; } // the size question, not a forwarded request
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'application/json' });
      // the fallback model's answer carries a signed thinking block
      res.end(JSON.stringify({ content: [...seen.length === 2 ? [FB_THINKING] : [], { type: 'text', text: 'ok' }], usage: { input_tokens: 10 } }));
    });
  });
  const upPort = await listen(upstream);
  const probe = http.createServer(); const port = await listen(probe); probe.close();
  const store = tmp();
  const proc = spawn(process.execPath, [path.join(here, '..', 'src', 'proxy.mjs')], {
    env: { ...process.env, PORT: String(port), UPSTREAM: `http://127.0.0.1:${upPort}`, STORE_DIR: store, COMPACTOR: path.join(here, 'fixtures', 'slow-compactor.mjs'),
      COMPACT_TEST_DELAY_MS: '10', COMPACT_TRIGGER: '1000000000', COMPACT_MIN_SPAN: '0', COMPACT_HARD_CAP: '3000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  proc.stderr.on('data', (c) => (log += c));
  t.after(() => { proc.kill(); upstream.close(); upstream.closeAllConnections?.(); });
  await until(() => log.includes('proxy on'));
  const ask = (m) => post(port, JSON.stringify({ ...body(m), model: 'm', stream: false }));
  const m = conversation(30);
  assert.equal((await ask(m)).status, 200);
  const saved = [...log.matchAll(/rule saved prefixLen=(\d+) hash=([0-9a-f]{12})/g)].at(-1);
  const rounds = (log.match(/rule saved/g) || []).length;
  assert.ok(saved, log);
  const n = Number(saved[1]);
  assert.match(log, new RegExp(`#1 /v1/messages \\d+B session=\\S+ main=true applied=${saved[2]}`));
  assert.deepEqual(seen[0].messages[1], effort(), 'the effort message stays in the retained head');
  // the fallback model's request: no effort message, the other model's thinking stripped
  const fb = fallback(conversation(31));
  assert.equal((await ask(fb)).status, 200);
  await until(() => /#2 /.test(log));
  assert.match(log, new RegExp(`#2 /v1/messages \\d+B session=\\S+ main=true applied=${saved[2]}`), log);
  assert.match(log, /matched with its head lined up/);
  assert.equal((log.match(/rule saved/g) || []).length, rounds, 'not compacted again');
  assert.ok(!/ALARM/.test(log), log);
  const out = seen[1].messages;
  assert.ok(!out.some(isControlMessage), 'no effort message invented');
  assert.match(out[0].content.at(-1).text, /slow stub/);
  assert.deepEqual(out.slice(-(fb.length - (n - 1))), fb.slice(n - 1));
  assert.equal(out[1].role, 'assistant');
  // back on the first model: the same rule matches directly; thinking signed under the lined-up head is not taken as
  // signed under the rule's own head
  const back = [m[0], effort(), ...fb.slice(1), msg('assistant', [FB_THINKING, { type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go on' }])];
  assert.equal((await ask(back)).status, 200);
  await until(() => /#3 /.test(log));
  assert.match(log, new RegExp(`#3 /v1/messages \\d+B session=\\S+ main=true applied=${saved[2]}`), log);
  assert.deepEqual(seen[2].messages[1], effort());
  assert.ok(!JSON.stringify(seen[2].messages).includes('sig-fallback'), 'the fallback\'s thinking is stripped');
  // positive control: under the lined-up head again it is kept
  const again = [...fb, msg('assistant', [FB_THINKING, { type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go on' }])];
  assert.equal((await ask(again)).status, 200);
  await until(() => /#4 /.test(log));
  assert.ok(JSON.stringify(seen[3].messages).includes('sig-fallback'), 'kept where it was signed');
});

test('a message changed in place inside the newest rule\'s span: that rule still matches, the stack carries on', async () => {
  const dir = tmp();
  const logs = [];
  const p = proxy(dir, logs);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  assert.ok(r1, logs.join('\n'));
  p.answered(m1);
  const m2 = conversation(60);
  const r2 = await p.compactNow(m2);
  assert.ok(r2 && r2.prefixLen > r1.prefixLen, logs.join('\n'));
  p.answered(m2);
  assert.equal(p.matched(m2), r2);
  // as after a resume: one assistant message inside r2's span (after r1's cut) rewritten in place
  const at = r1.prefixLen + 4;
  assert.equal(m2[at].role, 'assistant');
  const changed = m2.map((x, i) => (i === at ? { ...x, content: x.content.map((b) => (b.type === 'text' ? { ...b, text: b.text.replace('step', 'stép') } : b)) } : x));
  const m3 = [...changed, msg('assistant', [{ type: 'text', text: 'more' }]), msg('user', [{ type: 'text', text: 'go on' }])];
  assert.equal(matchRule(m3, p.store.rules(p.key)), r1, 'negative control: only the older rule matches exactly');
  logs.length = 0;
  assert.equal(p.matched(m3), r2, logs.join('\n'));
  assert.ok(logs.some((l) => l.includes(`rule prefixLen=${r2.prefixLen}`) && l.includes(`1 message(s) changed in place inside the span it replaces (${at})`)), logs.join('\n'));
  // answered under it, and the next compaction carries the stack: no ALARM
  p.answered(m3);
  logs.length = 0;
  const r3 = await p.compactNow([...m3, ...conversation(90).slice(m2.length)]);
  assert.ok(r3, logs.join('\n'));
  assert.ok(!logs.some((l) => l.startsWith('ALARM')), logs.join('\n'));
  assert.ok(carriesStack(r3, r2, (id) => p.store.rules(p.key).find((r) => ruleIdOf(r) === id)));
  const edit = (idxs) => m2.map((x, i) => (idxs.includes(i) ? { ...x, content: [{ type: 'text', text: `edited ${i}` }] } : x)).concat([msg('assistant', [{ type: 'text', text: 'm' }]), msg('user', [{ type: 'text', text: 'g' }])]);
  const user = m2.findIndex((x, i) => i > r1.prefixLen && x.role === 'user');
  assert.equal(p.matched(edit([user])), r2, 'a user message too: the model sees the summary in its place');
  assert.equal(p.matched(edit([r1.prefixLen - 4])), r2, 'before the older cut, where no rule matches exactly');
  const most = Math.max(TOLERANT_MIN, Math.floor(r2.prefixLen * TOLERANT_SHARE));
  const run = (k) => Array.from({ length: k }, (_, i) => r1.prefixLen + i);
  assert.equal(p.matched(edit(run(most))), r2, 'the share allowed');
  // not taken: one more than the share, a change in the rule's last messages, one in the retained head, a message added
  assert.equal(p.matched(edit(run(most + 1))), r1, 'too many changed');
  for (const back of [1, 2, TOLERANT_TAIL]) assert.equal(p.matched(edit([r2.prefixLen - back])), r1, 'in the last messages');
  assert.equal(p.matched(edit([1])), null, 'the retained head');
  assert.equal(p.matched(edit([user]).map((x, i) => (i === user ? { ...x, role: 'system' } : x))), r1, 'a system message');
  assert.equal(p.matched([...m2.slice(0, r1.prefixLen + 2), msg('assistant', 'x'), msg('user', 'y'), ...m2.slice(r1.prefixLen + 2)]), r1, 'moved by two');
  // gone back to an earlier message and edited it: everything after it is new, so the older rule is the right one
  const rewound = [...m2.slice(0, user), msg('user', [{ type: 'text', text: 'do it another way' }]), ...conversation(90).slice(user + 1).map((x) => (x.role === 'assistant' ? msg('assistant', [{ type: 'text', text: `other ${'w'.repeat(50)}` }]) : x))];
  assert.equal(p.matched(rewound), r1, 'rewound');
  // never under the shared key of requests without a session id (two conversations can share it)
  const shared = 'default-' + p.key.split('-').at(-1);
  fs.cpSync(path.join(dir, 'store', p.key), path.join(dir, 'store', shared), { recursive: true });
  const st2 = new RuleStore(path.join(dir, 'store'), () => {});
  assert.equal(st2.matchAny(m3, shared)?.rule.prefixLen, r1.prefixLen, 'only the exact match under a default- key');
});

test('a changed old message after a model fallback: the newest rule is taken, though an older one matches lined up', async () => {
  const p = proxy(tmp(), []);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  p.answered(m1);
  // the fallback model takes no effort message: r1 matches lined up, r2 is made without that message
  const m2 = fallback(conversation(60));
  const r2 = await p.compactNow(m2);
  assert.ok(r2 && carriesStack(r2, r1), p.logs.join('\n'));
  p.answered(m2);
  const at = r1.prefixLen + 4;
  const m3 = [...m2.map((x, i) => (i === at ? { ...x, content: [{ type: 'text', text: 'a note' }] } : x)), ...fallback(conversation(90)).slice(m2.length)];
  assert.equal(matchRule(m3, p.store.rules(p.key), { align: true })?.alignedFrom, r1, 'the exact match is the older rule');
  assert.equal(p.matched(m3), r2);
  p.answered(m3);
  p.logs.length = 0;
  const r3 = await p.compactNow(m3);
  assert.ok(r3 && carriesStack(r3, r2) && !p.logs.some((l) => l.startsWith('ALARM')), p.logs.join('\n'));
});
test('another conversation\'s longer rule matches: a compaction still continues from this conversation\'s own changed rule', async () => {
  const p = proxy(tmp(), []);
  const m1 = conversation(20);
  const r1 = await p.compactNow(m1);
  p.answered(m1);
  const at = r1.prefixLen - TOLERANT_TAIL - 4;
  const m2 = conversation(60).map((x, i) => (i === at ? { ...x, content: [{ type: 'text', text: 'a note' }] } : x));
  const other = '33333333-3333-4444-8555-666666666666' + p.key.slice(36);
  p.store.publish(other, { ...r1, _file: undefined, prefixLen: r1.prefixLen + 20, prefixHash: resume2PrefixHash(m2, r1.prefixLen + 20, r1.keepHead),
    media: [], prefixDigests: prefixDigestsOf(m2, r1.prefixLen + 20, r1.keepHead), compactedAt: ['2026-01-01T00:00:00.000Z'], made: { at: '2026-01-01T00:00:00.000Z' } });
  assert.equal(p.matched(m2)?.prefixLen, r1.prefixLen + 20, 'the other conversation wins');
  const r2 = await p.compactNow(m2);
  assert.ok(r2 && carriesStack(r2, r1), p.logs.join('\n'));
  assert.ok(!p.logs.some((l) => l.startsWith('ALARM')), p.logs.join('\n'));
});
