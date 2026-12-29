// A resumed Claude Code session on another model re-sends its history without the thinking blocks of the other model
// (and without a "Tool loaded." text after a ToolSearch result); saved rules must keep matching it (live:
// whole 6M-token histories were forwarded after sessions were resumed on another model).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger } from '../src/trigger.mjs';
import { applyRule, matchRule, mediaDigests, mediaPrefixHash, prefixHash, PREFIX_CANON, RESUME_CANON, RESUME2_CANON, resume2PrefixHash, prefixDigestsOf, resumeMediaDigests, resumePrefixHash, ruleId, TOOL_LOADED_TEXT } from '../src/substitute.mjs';
import { compact, contextChunkTokens, glmChunkTokens } from '../src/compactor.mjs';
import { fitChunkTokens } from '../src/backends.mjs';

const MARK = '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]';
const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
// an assistant turn as the live model wrote it: signed (empty) thinking, then a Bash call with its keys in model order
const a = (i) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: `sig-${i}` },
  { type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: `ls /x/${i}`, description: `list ${i}`, timeout: 1000, run_in_background: false } }] });
const res = (i, extra = []) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: i === 1 ? [{ type: 'tool_reference', tool_name: 'Grep' }] : `out ${i}` }, ...extra] });
function conv(n) {
  const M = [u('ctx'), { role: 'system', content: 'md' }];
  for (let i = 0; i < n; i++) M.push(a(i), res(i, i === 1 ? [{ type: 'text', text: TOOL_LOADED_TEXT }] : i === 3 ? [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'IMG' } }] : []));
  return M;
}
// What Claude Code 2.1.322 sends after `--resume` on another model (measured 2026-12-06 from its own request records):
// every thinking block of the other model gone, the "Tool loaded." text gone, keys in another order; nothing else.
function resumed(M, { reorder = true } = {}) {
  return structuredClone(M).map((m) => {
    if (!Array.isArray(m.content)) return m;
    if (m.role === 'assistant') {
      m.content = m.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
        .map((b) => (reorder && b.type === 'tool_use' ? { type: b.type, id: b.id, name: b.name, input: Object.fromEntries(Object.entries(b.input).reverse()) } : b));
    }
    if (m.role === 'user') {
      m.content = m.content.filter((b) => !(b.type === 'text' && b.text === TOOL_LOADED_TEXT))
        .map((b) => (b.type === 'image' ? { source: { data: b.source.data, media_type: b.source.media_type, type: b.source.type }, type: 'image' } : b));
    }
    return m;
  });
}
const newRule = (M, prefixLen, keepHead = 2) => ({ keepHead, prefixLen, prefixHash: resumePrefixHash(M, prefixLen, keepHead), prefixCanon: RESUME_CANON, media: resumeMediaDigests(M, keepHead, prefixLen), summary: 'S' });
const mediaRule = (M, prefixLen, keepHead = 2) => ({ keepHead, prefixLen, prefixHash: mediaPrefixHash(M, prefixLen, keepHead), prefixCanon: PREFIX_CANON, media: mediaDigests(M, keepHead, prefixLen), summary: 'S' });
const exactRule = (M, prefixLen, keepHead = 2) => ({ keepHead, prefixLen, prefixHash: prefixHash(M, prefixLen), summary: 'S' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-resume-'));

test('a resumed, model-switched request matches its rule; the substituted request equals the one before the resume', () => {
  const M = conv(8), R = resumed(M);
  const rule = newRule(M, 10);
  assert.equal(matchRule(M, [rule]), rule);
  assert.notEqual(mediaPrefixHash(R, 10, 2), mediaPrefixHash(M, 10, 2), 'negative control: the media-tolerant hash sees the resume');
  assert.equal(matchRule(R, [rule]), rule);
  // the prefix is replaced by the summary; the kept tail is the client's (its thinking is stripped either way)
  assert.deepEqual(applyRule(R, rule).slice(0, 2), applyRule(M, rule).slice(0, 2));
  assert.deepEqual(applyRule(R, rule).slice(2), R.slice(10));
  // an image that became Claude Code's marker in the same request still matches under the conversation's own key
  const RM = structuredClone(R);
  RM[9].content[1] = { type: 'text', text: MARK };
  assert.equal(matchRule(RM, [rule]), rule);
  assert.equal(matchRule(RM, [rule], { exactMedia: true }), null, 'another conversation: a marker is not accepted');
});

test('genuinely different conversations still do not match', () => {
  const M = conv(8), rule = newRule(M, 10);
  const variants = {
    'tool input value': (X) => { X[4].content[1].input.command = 'rm /x'; },
    'tool result text': (X) => { X[5].content[0].content = 'other'; },
    'assistant text added': (X) => { X[4].content.push({ type: 'text', text: 'and' }); },
    'block order': (X) => { X[9].content.reverse(); },
    'message removed': (X) => { X.splice(6, 2); },
    'role swapped': (X) => { X[6].role = 'user'; },
    'retained head': (X) => { X[0].content[0].text = 'ctx2'; },
    'image replaced by another image': (X) => { X[9].content[1].source.data = 'OTHER'; },
    // "Tool loaded." is ignored only as a sibling of a tool_result in a user message
    'Tool loaded. as a user prompt': (X) => { X[6] = { role: 'assistant', content: [{ type: 'text', text: 'q' }] }; X[7] = u(TOOL_LOADED_TEXT); },
    'Tool loaded. said by the assistant': (X) => { X[4].content.push({ type: 'text', text: TOOL_LOADED_TEXT }); },
    'Tool loaded. after an ordinary tool result': (X) => { X[7].content.push({ type: 'text', text: TOOL_LOADED_TEXT }); },
  };
  for (const [name, change] of Object.entries(variants)) {
    const X = structuredClone(M); change(X);
    assert.equal(matchRule(X, [rule]), null, name);
    if (!name.startsWith('Tool loaded.')) assert.equal(matchRule(resumed(X), [rule]), null, `${name} (resumed)`);
  }
  // the unchanged history matches (positive control for the loop above)
  assert.equal(matchRule(resumed(structuredClone(M)), [rule]), rule);
});

test('older rules: unchanged by the new form; fingerprinted on an exact match, they survive the resume and a restart', () => {
  const M = conv(8), R = resumed(M);
  let dir;
  for (const [kind, make] of [['media', mediaRule], ['exact', exactRule]]) {
    dir = tmp();   // one store per kind: a fingerprinted rule of another conversation would match too (by design)
    const store = new RuleStore(dir, () => {});
    const s = `sess-${kind}-0123456789`;
    const rule = store.publish(s, make(M, 10));
    const id = ruleId(rule);
    // negative control: before any exact match there is no fingerprint, and the resumed request cannot be verified
    assert.equal(store.matchAny(R, s), null, `${kind}: the incident, reproduced`);
    assert.equal(rule.resume2, undefined);
    assert.equal(store.matchAny(M, s)?.rule, rule, `${kind}: matches by its own hash as before`);
    assert.ok(rule.resume2 && fs.existsSync(`${rule._file}.resume2`), `${kind}: fingerprint recorded on the exact match`);
    assert.equal(store.matchAny(R, s)?.rule, rule, `${kind}: the resumed request matches through the fingerprint`);
    assert.equal(ruleId(rule), id, 'identity unchanged');
    const reloaded = new RuleStore(dir, () => {});
    const again = reloaded.matchAny(R, s)?.rule;
    assert.equal(again?.prefixLen, 10, `${kind}: after a restart too`);
    assert.equal(again.prefixCanon, rule.prefixCanon);
    assert.equal(JSON.parse(fs.readFileSync(rule._file, 'utf8')).resume2, undefined, 'the rule file itself is never rewritten');
    // a different history does not match the fingerprint either
    const X = structuredClone(R); X[5].content[0].content = 'other';
    assert.equal(reloaded.matchAny(X, s), null);
  }
  // an unreadable fingerprint is ignored with an ALARM, and the rule still matches exactly (and is fingerprinted again)
  const logs = [];
  const f = fs.readdirSync(path.join(dir, 'sess-exact-0123456789')).find((x) => x.endsWith('.resume2'));
  fs.writeFileSync(path.join(dir, 'sess-exact-0123456789', f), '{broken');
  const s3 = new RuleStore(dir, (x) => logs.push(x));
  assert.equal(s3.matchAny(R, 'sess-exact-0123456789'), null);
  assert.ok(logs.some((x) => /ALARM rule store: unreadable resume fingerprint/.test(x)));
  assert.equal(s3.matchAny(M, 'sess-exact-0123456789')?.rule.prefixLen, 10);
  assert.equal(new RuleStore(dir, () => {}).matchAny(R, 'sess-exact-0123456789')?.rule.prefixLen, 10);
});

test('compaction writes resume-tolerant rules; the next compaction after a resume continues from them', async () => {
  const dir = tmp();
  const store = new RuleStore(dir, () => {});
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S1' }) });
  const meta = { user_id: JSON.stringify({ session_id: 'abc-2' }) };
  const b = { metadata: meta, tools: [{ name: 'Read' }], messages: conv(12) };
  t.onRequest('abc-2', b);
  const r = await t.onUsage('abc-2', { cache_read_input_tokens: 500000 });
  assert.equal(r.prefixCanon, RESUME2_CANON);
  const R = resumed(b.messages);
  assert.equal(new RuleStore(dir, () => {}).matchAny(R, 'abc-2')?.rule.prefixLen, r.prefixLen);
});

test('miss diagnostic: index, role, block types and thinking counts of the first difference; once; no content', () => {
  const dir = tmp(), logs = [];
  const store = new RuleStore(dir, () => {});
  const t = new Trigger({ store, trigger: 1e9, log: (x) => logs.push(x) });
  const s = 'diag-1-0123456789';
  const M = conv(8), R = resumed(M);
  store.publish(s, mediaRule(M, 10));
  t.onRequest(s, { messages: M });
  t.onRequest(s, { messages: R });
  const line = t.diagnoseMiss(s, R.messages ?? R);
  assert.match(line, /^no rule matches diag-1-0123456789 \(newest prefixLen=10 hash=[0-9a-f]{12} canon=media, request has 18 messages\): first difference from the previous request at message 2 \(assistant, blocks tool_use, \d+ chars, previous had 1 thinking block\(s\), now 0\); 6 of 10 prefix messages differ, in 4 of them the thinking count changed$/);
  assert.ok(!line.includes('ls /x') && !line.includes('out 1'), 'no content');
  assert.equal(t.diagnoseMiss(s, R), null, 'once per conversation and newest rule');
  // a new first message under a session id that has rules elsewhere
  const s2 = 'diag-1-abcdefabcd';
  const k = t.diagnoseMiss(s2, R);
  assert.match(k, /^no rule matches diag-1-abcdefabcd: a new conversation key \(first message changed\) for a session with rules under diag-1-0123456789; request has 18 messages$/);
  assert.equal(t.diagnoseMiss(s2, R), null);
  // after a restart there is nothing to compare with: said so
  const t2 = new Trigger({ store: new RuleStore(dir, () => {}), trigger: 1e9, log: () => {} });
  t2.onRequest(s, { messages: R });
  assert.match(t2.diagnoseMiss(s, R), /: no earlier request of this conversation in memory and no stored digests to compare with$/);
});

test('pins carry across a conversation-key change of the same session, never into an unrelated conversation', async () => {
  const dir = fs.realpathSync.native(tmp());
  fs.mkdirSync(path.join(dir, 'prompts', 'tracks'), { recursive: true });
  const role = path.join(dir, 'prompts', 'tracks', 'support-desk.md');
  fs.writeFileSync(role, '# role\nrules\n');
  const logs = [];
  const store = new RuleStore(path.join(dir, 'store'), () => {});
  const t = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), pin: /[\\/]prompts[\\/]tracks[\\/][^\\/]+\.md$/, compact: async () => ({ summary: 'S' }) });
  const big = (i) => [{ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i} ${'x'.repeat(4000)}` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `ok ${i} ${'y'.repeat(4000)}` }] }];
  const read = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: role } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'role text' }] }];
  const old = [u('You are the support-desk track'), ...read, ...Array.from({ length: 12 }, (_, i) => big(i)).flat()];
  const A = 'same-sid-1111111111', B = 'same-sid-2222222222', C = 'same-sid-3333333333';
  t.onRequest(A, { tools: [{ name: 'Read' }], messages: old });
  const ra = await t.onUsage(A, { cache_read_input_tokens: 500000 });
  assert.deepEqual(ra.pinned, [role]);
  // Claude Code trimmed the history after a refused request: a new first message, the newest messages kept
  const trimmed = [u('trimmed context'), ...old.slice(9)];
  t.onRequest(B, { tools: [{ name: 'Read' }], messages: trimmed });
  const rb = await t.onUsage(B, { cache_read_input_tokens: 500000 });
  assert.deepEqual(rb.pinned, [role], 'inherited from the session\'s other conversation');
  assert.ok(logs.some((x) => /pinned file\(s\) taken from the session's conversation same-sid-1111111111/.test(x)));
  // a subagent of the same session shares no messages with it: nothing inherited
  const sub = [u('subagent task'), ...Array.from({ length: 12 }, (_, i) => big(100 + i)).flat()];
  t.onRequest(C, { tools: [{ name: 'Read' }], messages: sub });
  const rc = await t.onUsage(C, { cache_read_input_tokens: 500000 });
  assert.equal(rc.pinned, undefined);
});

test('the blocking path never sends GLM more than its window: a part larger than it is split into several calls', async () => {
  const sizes = [];
  const glm = {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.3', attempts: 1, contextTokens: 84000, maxTokensCap: 16000,
    async fetch(url, init) {
      sizes.push(init.body.length);
      return { ok: true, status: 200, async json() {
        return { content: [{ type: 'text', text: `Task: read the server logs.\n- notes from the stub; ran cat on /srv files and read the logs ${'and the log said so '.repeat(30)}` }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
      } };
    },
  };
  const msg = (role, content) => ({ role, content });
  const round = (id) => [msg('assistant', [{ type: 'text', text: `step ${id}` }, { type: 'tool_use', id, name: 'Bash', input: { command: `cat /srv/${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `line ${'log '.repeat(1000)}` }])];
  const M = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'go' }]), ...Array.from({ length: 8 }, (_, i) => round(`toolu_${i}`)).flat()];
  const logs = [];
  const r = await compact({ messages: M, keepHead: 2, cut: M.length, glm, layout: 3, archive: { path: '/x/000002-000019.md', turns: 'T2-T18' }, log: (x) => logs.push(x) });
  assert.equal(contextChunkTokens(glm), fitChunkTokens(84000));
  assert.ok(sizes.length >= 2, `${sizes.length} GLM call(s)`);
  for (const n of sizes) assert.ok(n < fitChunkTokens(84000) * 3.5 + 16000, `one call's body ${n} chars`);
  assert.ok(logs.some((x) => /holds about 4000 tokens of material per call/.test(x)), logs.join('\n'));
  assert.ok(!r.blocks[0].items.some((it) => it.kind === 'work-detail'));
  // negative control: with the limit off the same part goes in one call, larger than the window
  sizes.length = 0;
  await compact({ messages: M, keepHead: 2, cut: M.length, glm: { ...glm, contextTokens: 0 }, layout: 3, archive: { path: '/x/000002-000019.md', turns: 'T2-T18' }, log: () => {} });
  assert.equal(sizes.length, 1);
  assert.ok(sizes[0] > fitChunkTokens(84000) * 3.5 + 16000);
});

test('a resume rule never shares an identity with an older rule of the same hash and media', () => {
  const M = conv(4), base = { keepHead: 2, prefixLen: 6, prefixHash: 'a'.repeat(64), media: [], summary: 'S' };
  assert.notEqual(ruleId({ ...base, prefixCanon: RESUME_CANON }), ruleId({ ...base, prefixCanon: PREFIX_CANON }));
  assert.ok(M.length);
});

test('pins: only paths the current pin pattern accepts; a native continuation inherits without shared messages', async () => {
  const dir = fs.realpathSync.native(tmp());
  fs.mkdirSync(path.join(dir, 'prompts', 'tracks'), { recursive: true });
  const role = path.join(dir, 'prompts', 'tracks', 'support-desk.md');
  fs.writeFileSync(role, '# role\nrules\n');
  const store = new RuleStore(path.join(dir, 'store'), () => {});
  const big = (i) => [{ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i} ${'x'.repeat(4000)}` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `ok ${i} ${'y'.repeat(4000)}` }] }];
  const A = 'nat-1111111111', B = 'nat-2222222222';
  // a rule of conversation A pinning the role file, written by an earlier process
  store.publish(A, { keepHead: 1, prefixLen: 3, prefixHash: 'b'.repeat(64), summary: 'S', pinned: [role], made: { at: new Date().toISOString() } });
  const mk = (pin) => new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {}, pin, compact: async () => ({ summary: 'S' }) });
  const cont = [u('This session is being continued from a previous conversation that ran out of context.'), ...Array.from({ length: 12 }, (_, i) => big(200 + i)).flat()];
  const t1 = mk(/[\\/]prompts[\\/]tracks[\\/][^\\/]+\.md$/);
  t1.onRequest(B, { tools: [{ name: 'Read' }], messages: cont });
  assert.deepEqual((await t1.onUsage(B, { cache_read_input_tokens: 500000 })).pinned, [role], 'native continuation: inherited');
  // the same, with a pin pattern that no longer accepts that path
  const store2 = path.join(dir, 'store2');
  const s2 = new RuleStore(store2, () => {});
  s2.publish(A, { keepHead: 1, prefixLen: 3, prefixHash: 'b'.repeat(64), summary: 'S', pinned: [role], made: { at: new Date().toISOString() } });
  const t2 = new Trigger({ store: new RuleStore(store2, () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {}, pin: /\/other\/[^/]+\.md$/, compact: async () => ({ summary: 'S' }) });
  t2.onRequest(B, { tools: [{ name: 'Read' }], messages: cont });
  assert.equal((await t2.onUsage(B, { cache_read_input_tokens: 500000 })).pinned, undefined);
});

test('the GLM window reserves the max_tokens every call asks for', () => {
  assert.equal(glmChunkTokens({ model: 'glm-5.4' }), Math.floor((400000 - 16000 - 131072) * 0.85));
  assert.equal(glmChunkTokens({ model: 'glm-5.4', contextTokens: 0 }), Number.POSITIVE_INFINITY);
});

test('a marker sent as a whole string message has its digest: another conversation needs it exactly, this one accepts either side as removed', () => {
  const M = [u('ctx'), { role: 'system', content: 'md' },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }] }, { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'I' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'b' }] }, { role: 'user', content: MARK },
    { role: 'assistant', content: [{ type: 'text', text: 'c' }] }, u('tail'), { role: 'assistant', content: [{ type: 'text', text: 'd' }] }];
  const rule = newRule(M, 7);
  assert.deepEqual(resumeMediaDigests(M, 2, 7).map((x) => x[0]), ['m', 'x']);
  assert.equal(matchRule(M, [rule], { exactMedia: true }), rule);
  const W = structuredClone(M); W[3] = { role: 'user', content: MARK }; W[5] = { role: 'user', content: [M[3].content[0]] };
  assert.equal(matchRule(W, [rule], { exactMedia: true }), null);
  assert.equal(matchRule(W, [rule]), rule);
});


test('an older media rule whose image is already a marker is not fingerprinted; it keeps matching by its own hash', () => {
  const dir = tmp(), M = conv(8), logs = [];
  const store = new RuleStore(dir, (x) => logs.push(x));
  const s = 'mark-1-0123456789';
  const rule = store.publish(s, mediaRule(M, 10));
  const marked = structuredClone(M); marked[9].content[1] = { type: 'text', text: MARK };
  assert.equal(store.matchAny(marked, s)?.rule, rule, 'own key: marker accepted by the media rule, as before');
  assert.equal(rule.resume2, undefined, 'no fingerprint from a request missing one of its images');
  assert.ok(logs.some((x) => /not fingerprinted while images of its prefix are markers/.test(x)));
  assert.equal(store.matchAny(marked, s)?.rule, rule);
  assert.equal(logs.filter((x) => /not fingerprinted/.test(x)).length, 1, 'noted once');
  // the residual: a resume on another model after that is not recognised (as on main)
  assert.equal(store.matchAny(resumed(marked), s), null);
});

test('marker conflicts: two older rules disagreeing on an image are found through a string-form marker before it', () => {
  // slot 0: a marker sent as a whole string message (no entry in the older digest list), slot 1: image A, slot 2: C or D
  const img = (d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: d } });
  const at = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const hist = (last) => [u('ctx'), { role: 'system', content: 'md' }, at('a'), { role: 'user', content: MARK }, at('b'), { role: 'user', content: [img('A')] },
    at('c'), { role: 'user', content: [img(last)] }, at('d'), u('e'), at('f'), u('g'), at('h')];
  const H1 = hist('C'), H2 = hist('D');
  const L1 = mediaRule(H1, 9), L2 = mediaRule(H2, 11);
  const req = structuredClone(H2); req[7].content[0] = { type: 'text', text: MARK };
  assert.equal(matchRule(req, [L1]), L1);
  assert.equal(matchRule(req, [L2]), L2);
  const seen = [];
  assert.equal(matchRule(req, [L1, L2], { onAmbiguous: (a, b) => seen.push([a.prefixLen, b.prefixLen]) }), null, 'two histories: neither applies');
  assert.deepEqual(seen, [[11, 9]]);
  // the same image in both: no conflict, the longer rule applies
  const L1same = mediaRule(H2, 9);
  assert.equal(matchRule(req, [L1same, L2]), L2);
  // an older rule and a resume rule of another branch, both storing an image there: two forms, a conflict
  const R1 = newRule(H1, 9);
  assert.equal(matchRule(req, [R1, L2]), null);
  // a successor made from the marked request stores the marker: no image there, no conflict
  const S = newRule(req, 11);
  assert.equal(matchRule(req, [L1, S]), S);
});

test('an image restored after its marker: the fingerprint taken with the image and a successor agree when it is a marker again', async () => {
  const dir = tmp(), M = conv(12);
  const store = new RuleStore(dir, () => {});
  const s = 'again-1-0123456789';
  const legacy = store.publish(s, mediaRule(M, 10));
  assert.equal(store.matchAny(M, s)?.rule, legacy);
  assert.ok(legacy.resume2 && legacy.resume2.media.every((x) => x.startsWith('m:')));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S3' }) });
  t.onRequest(s, { tools: [{ name: 'Read' }], messages: M });
  const succ = await t.onUsage(s, { cache_read_input_tokens: 500000 });
  assert.ok(succ.prefixLen > 10);
  const marked = structuredClone(M); marked[9].content[1] = { type: 'text', text: MARK };
  const logs = [];
  assert.equal(new RuleStore(dir, (x) => logs.push(x)).matchAny(structuredClone(marked), s)?.rule.prefixLen, succ.prefixLen);
  assert.equal(new RuleStore(dir, () => {}).matchAny(resumed(marked), s)?.rule.prefixLen, succ.prefixLen, 'and resumed on another model');
  assert.ok(!logs.some((x) => /ambiguous/.test(x)));
});

test('after an older rule whose image is a marker, the next rule stays media-tolerant and keeps that image\'s identity', async () => {
  const dir = tmp(), M = conv(12);
  const store = new RuleStore(dir, () => {});
  const s = 'chain-1-0123456789';
  const marked = structuredClone(M); marked[9].content[1] = { type: 'text', text: MARK };
  const legacy = store.publish(s, mediaRule(M, 10));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S4' }) });
  t.onRequest(s, { tools: [{ name: 'Read' }], messages: marked });
  const succ = await t.onUsage(s, { cache_read_input_tokens: 500000 });
  assert.equal(legacy.resume2, undefined);
  assert.equal(succ.prefixCanon, PREFIX_CANON, 'the chain stays in the media-tolerant form');
  assert.deepEqual(succ.media.slice(0, legacy.media.length), legacy.media, 'the image digest carried on');
  const fresh = new RuleStore(dir, () => {});
  assert.equal(fresh.matchAny(structuredClone(marked), s)?.rule.prefixLen, succ.prefixLen, 'own conversation: applies');
  assert.equal(fresh.matchAny(structuredClone(marked), 'chain-1-abcdefabcd'), null, 'another conversation with the same marker: no');
});

test('a media-tolerant chain: image back (both rules fingerprinted), then a marker again: no false conflict', async () => {
  const dir = tmp(), M = conv(12);
  const store = new RuleStore(dir, () => {});
  const s = 'chain-2-0123456789';
  const marked = structuredClone(M); marked[9].content[1] = { type: 'text', text: MARK };
  const legacy = store.publish(s, mediaRule(M, 10));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S5' }) });
  t.onRequest(s, { tools: [{ name: 'Read' }], messages: marked });
  const succ = await t.onUsage(s, { cache_read_input_tokens: 500000 });
  assert.equal(succ.prefixCanon, PREFIX_CANON);
  // the image is back: the longer rule matches and is fingerprinted, and the shorter one with it
  assert.equal(store.matchAny(M, s)?.rule, succ);
  assert.ok(succ.resume2 && legacy.resume2);
  const logs = [];
  assert.equal(new RuleStore(dir, (x) => logs.push(x)).matchAny(structuredClone(marked), s)?.rule.prefixLen, succ.prefixLen);
  assert.ok(!logs.some((x) => /ambiguous/.test(x)));
});

test('a chain with a shorter older rule: the image back fingerprints the whole chain; one more compaction, then a marker: no false conflict', async () => {
  const dir = tmp(), M = conv(16);
  const store = new RuleStore(dir, () => {});
  const s = 'chain-3-0123456789';
  const marked = structuredClone(M); marked[9].content[1] = { type: 'text', text: MARK };
  const grand = store.publish(s, mediaRule(M, 10));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S6' }) });
  t.onRequest(s, { tools: [{ name: 'Read' }], messages: marked });
  const parent = await t.onUsage(s, { cache_read_input_tokens: 500000 });
  assert.equal(parent.prefixCanon, PREFIX_CANON);
  assert.equal(store.matchAny(M, s)?.rule, parent);          // the image is back
  assert.ok(parent.resume2 && grand.resume2, 'both fingerprinted');
  t.onRequest(s, { tools: [{ name: 'Read' }], messages: M });
  const child = await t.onUsage(s, { cache_read_input_tokens: 500000 });
  assert.equal(child.prefixCanon, RESUME2_CANON);
  const logs = [];
  assert.equal(new RuleStore(dir, (x) => logs.push(x)).matchAny(structuredClone(marked), s)?.rule.prefixLen, child.prefixLen);
  assert.ok(!logs.some((x) => /ambiguous/.test(x)));
});

test('two fingerprinted older rules of different branches behind a string-form marker: a conflict', () => {
  const img = (d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: d } });
  const at = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const hist = (x) => [u('ctx'), { role: 'system', content: 'md' }, at('a'), { role: 'user', content: [img(x)] }, at('b'), u('c'), at('d'), u('e'), at('f')];
  const H1 = hist('P'), H2 = hist('Q');
  const L1 = { ...mediaRule(H1, 5), resume: { hash: resumePrefixHash(H1, 5, 2), media: resumeMediaDigests(H1, 2, 5) } };
  const L2 = { ...mediaRule(H2, 7), resume: { hash: resumePrefixHash(H2, 7, 2), media: resumeMediaDigests(H2, 2, 7) } };
  const req = structuredClone(H2); req[3] = { role: 'user', content: MARK };   // the image message became a whole-string marker
  assert.equal(matchRule(req, [L1]), L1);
  assert.equal(matchRule(req, [L2]), L2);
  assert.equal(matchRule(req, [L1, L2]), null);
  // the same image (keys in another order in one of them): no conflict
  const H3 = structuredClone(H2); H3[3].content[0] = { source: { data: 'Q', media_type: 'image/png', type: 'base64' }, type: 'image' };
  const L3 = { ...mediaRule(H3, 5), resume: { hash: resumePrefixHash(H3, 5, 2), media: resumeMediaDigests(H3, 2, 5) } };
  assert.equal(matchRule(req, [L3, L2]), L2);
});

test('a string marker earlier and a block marker later: the older form is not read out of line; a real conflict is found', () => {
  const img = (d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: d } });
  const at = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const hist = (x) => [u('ctx'), { role: 'system', content: 'md' }, at('a'), { role: 'user', content: [img('A')] }, at('b'), { role: 'user', content: [img(x)] },
    at('c'), u('d'), at('e'), u('f'), at('g')];
  const fp = (H, n) => ({ ...mediaRule(H, n), resume: { hash: resumePrefixHash(H, n, 2), media: resumeMediaDigests(H, 2, n) } });
  const H1 = hist('P'), H2 = hist('Q');
  const L1 = fp(H1, 7), L2 = fp(H2, 9);
  const req = structuredClone(H2);
  req[3] = { role: 'user', content: MARK };                       // A as a whole-string marker
  req[5].content[0] = { type: 'text', text: MARK };               // the later image as a block marker
  assert.equal(matchRule(req, [L1]), L1);
  assert.equal(matchRule(req, [L2]), L2);
  assert.equal(matchRule(req, [L1, L2]), null, 'two histories: neither applies');
});

test('a failed shorter fingerprint write is backfilled after a restart from a request holding the images', () => {
  const dir = tmp(), M = conv(8);
  const store = new RuleStore(dir, () => {});
  const s = 'fill-1-0123456789';
  const short = store.publish(s, mediaRule(M, 6)), long = store.publish(s, mediaRule(M, 10));
  // as if the shorter rule's sidecar had failed: only the longer one has a fingerprint on disk
  fs.writeFileSync(`${long._file}.resume2`, JSON.stringify({ v: 2, hash: resume2PrefixHash(M, 10, 2), media: resumeMediaDigests(M, 2, 10) }));
  assert.equal(short.resume2, undefined);
  const again = new RuleStore(dir, () => {});
  assert.equal(again.matchAny(M, s)?.rule.prefixLen, 10);
  assert.ok(fs.existsSync(`${short._file}.resume2`), 'the shorter rule fingerprinted after the restart');
});

test('equal older-list length is not alignment: a string marker moved and another re-encoded still shows the conflict', () => {
  const img = (d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: d } });
  const at = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const hist = (x) => [u('ctx'), { role: 'system', content: 'md' }, at('a'), { role: 'user', content: [img('A')] }, at('b'), { role: 'user', content: [img(x)] },
    at('c'), { role: 'user', content: [img('B')] }, at('d'), { role: 'user', content: MARK }, at('e'), u('f'), at('g'), u('h'), at('i')];
  const fp = (H, n) => ({ ...mediaRule(H, n), resume: { hash: resumePrefixHash(H, n, 2), media: resumeMediaDigests(H, 2, n) } });
  const H1 = hist('P'), H2 = hist('Q');
  const L1 = fp(H1, 11), L2 = fp(H2, 11 + 2);
  const req = structuredClone(H2);
  req[3] = { role: 'user', content: MARK };
  req[5].content[0] = { type: 'text', text: MARK };
  req[7].content[0] = { type: 'text', text: MARK };
  req[9] = { role: 'user', content: [{ type: 'text', text: MARK }] };
  assert.equal(matchRule(req, [L1]), L1);
  assert.equal(matchRule(req, [L2]), L2);
  assert.equal(matchRule(req, [L1, L2]), null);
});

test('a fingerprint-only hit of the longer rule does not use up the backfill', () => {
  const dir = tmp(), M = conv(8);
  const store = new RuleStore(dir, () => {});
  const s = 'fill-2-0123456789';
  const short = store.publish(s, mediaRule(M, 6)), long = store.publish(s, mediaRule(M, 10));
  fs.writeFileSync(`${long._file}.resume2`, JSON.stringify({ v: 2, hash: resume2PrefixHash(M, 10, 2), media: resumeMediaDigests(M, 2, 10) }));
  const again = new RuleStore(dir, () => {});
  assert.equal(again.matchAny(resumed(M), s)?.rule.prefixLen, 10, 'resumed: matched through the fingerprint');
  assert.ok(!fs.existsSync(`${short._file}.resume2`));
  assert.equal(again.matchAny(M, s)?.rule.prefixLen, 10);
  assert.ok(fs.existsSync(`${short._file}.resume2`), 'backfilled on the next request matched by its own hash');
});

// Live 2026-12-06 14:00 (a rule made on another model in the first resume form): relaunched on opus, Claude Code
// sent message 292 as [ToolSearch result, tool_result, tool_result, text "Tool loaded."]; on fable that text was absent (on
// opus every ToolSearch message ends with it, on fable none: three sessions' request records).
// Nothing else differed in the prefix (Claude Code's own request records, both requests fully rebuilt).
const ref = (id) => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'tool_reference', tool_name: 'Grep' }, { type: 'tool_reference', tool_name: 'Glob' }] });
const plain = (id, t) => ({ type: 'tool_result', tool_use_id: id, content: t });
function gridShape(withText) {
  const M = [u('ctx'), { role: 'system', content: 'md' }];
  for (let i = 0; i < 6; i++) {
    M.push({ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: `s${i}` },
      { type: 'tool_use', id: `ts${i}`, name: 'ToolSearch', input: { query: 'select:Grep' } }, { type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `ls ${i}` } },
      { type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: `pwd ${i}` } }] });
    // measured: on opus every ToolSearch message ends with the text, on fable none does
    M.push({ role: 'user', content: [ref(`ts${i}`), plain(`b${i}`, `out ${i}`), plain(`c${i}`, `dir ${i}`), ...(withText ? [{ type: 'text', text: TOOL_LOADED_TEXT }] : [])] });
  }
  M.push({ role: 'assistant', content: [{ type: 'text', text: 'done' }] }, u('next'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
  return M;
}
const strip = (M) => M.map((m) => (m.role === 'assistant' ? { ...m, content: m.content.filter((b) => b.type !== 'thinking') } : m));

test('first-form rule made on fable; the opus request adds "Tool loaded." after parallel results: it matches, and is fingerprinted', () => {
  const fable = strip(gridShape(false)), opus = gridShape(true);
  const v1 = newRule(fable, 12);
  assert.notEqual(resumePrefixHash(opus, 12, 2), v1.prefixHash, 'negative control: the first form sees the text (the live miss)');
  assert.equal(matchRule(opus, [v1]), v1);
  assert.equal(matchRule(strip(gridShape(false)), [v1]), v1);
  // and the other way: made on opus (text present), the fable request lacks it
  const v1o = newRule(opus, 12);
  assert.equal(matchRule(fable, [v1o]), v1o);
  // through the store: matched, then fingerprinted in the second form, which the next request matches directly
  const dir = tmp(), store = new RuleStore(dir, () => {});
  const r = store.publish('grd-1-0123456789', newRule(fable, 12));
  assert.equal(store.matchAny(opus, 'grd-1-0123456789')?.rule, r);
  assert.ok(r.resume2 && fs.existsSync(`${r._file}.resume2`));
  assert.equal(new RuleStore(dir, () => {}).matchAny(strip(gridShape(false)), 'grd-1-0123456789')?.rule.prefixLen, 12);
});

test('second form: a trailing "Tool loaded." after tool results of a ToolSearch message is ignored; any other text counts', () => {
  const fable = strip(gridShape(false)), opus = gridShape(true);
  const v2 = { keepHead: 2, prefixLen: 12, prefixHash: resume2PrefixHash(fable, 12, 2), prefixCanon: RESUME2_CANON, media: [], summary: 'S' };
  assert.equal(matchRule(opus, [v2]), v2);
  const variants = {
    'other text after the results': (X) => { X[9].content.push({ type: 'text', text: 'Tool loaded!' }); },
    'Tool loaded. between two results': (X) => { X[9].content.splice(2, 0, { type: 'text', text: TOOL_LOADED_TEXT }); },
    'Tool loaded. in a message without a ToolSearch result': (X) => { X[9].content = [plain('b3', 'out 3'), plain('c3', 'dir 3'), { type: 'text', text: TOOL_LOADED_TEXT }]; X[8].content = X[8].content.filter((b) => b.id !== 'ts3'); },
    'a result changed': (X) => { X[9].content[1] = plain('b3', 'other'); },
  };
  for (const [name, change] of Object.entries(variants)) {
    const X = structuredClone(fable); change(X);
    assert.equal(matchRule(X, [v2]), null, name);
  }
});

test('first-form fingerprint (<rule>.resume) of an older rule: matched with the toggles; a second-form one is recorded', () => {
  const dir = tmp(), fable = strip(gridShape(false)), opus = gridShape(true);
  const store = new RuleStore(dir, () => {});
  const s = 'fp1-1-0123456789';
  const legacy = store.publish(s, { keepHead: 2, prefixLen: 12, prefixHash: 'c'.repeat(64), prefixCanon: PREFIX_CANON, media: [], summary: 'S' });
  fs.writeFileSync(`${legacy._file}.resume`, JSON.stringify({ hash: resumePrefixHash(fable, 12, 2), media: [] }));
  const s2 = new RuleStore(dir, () => {});
  assert.equal(s2.matchAny(opus, s)?.rule.prefixLen, 12);
  assert.ok(fs.existsSync(`${legacy._file}.resume2`));
});

test('miss diagnostic after a restart: compared with the digests stored with the rule', () => {
  const dir = tmp(), M = strip(gridShape(false));
  const store = new RuleStore(dir, () => {});
  const s = 'diag-2-0123456789';
  store.publish(s, { keepHead: 2, prefixLen: 12, prefixHash: resume2PrefixHash(M, 12, 2), prefixCanon: RESUME2_CANON, media: [], summary: 'S', prefixDigests: prefixDigestsOf(M, 12, 2) });
  const X = structuredClone(M); X[7].content[1] = plain('b2', 'changed');
  const t = new Trigger({ store: new RuleStore(dir, () => {}), trigger: 1e9, log: () => {} });
  t.onRequest(s, { messages: X });
  const line = t.diagnoseMiss(s, X);
  assert.match(line, /^no rule matches diag-2-0123456789 \(newest prefixLen=12 hash=[0-9a-f]{12} canon=resume2, request has 17 messages\): first difference from the rule's stored digests \(tolerant form\) at message 7 \(user, blocks tool_result,tool_result,tool_result, \d+ chars\); 1 of 12 prefix messages differ$/);
  assert.ok(!line.includes('changed') && !line.includes('ls 2'), 'no content');
});

test('the toggles never drop an interleaved "Tool loaded."; the second form keeps the first form\'s adjacent case', () => {
  const fable = strip(gridShape(false));
  const v1 = newRule(fable, 12);
  const X = structuredClone(fable); X[9].content.splice(2, 0, { type: 'text', text: TOOL_LOADED_TEXT });   // between two results
  assert.equal(matchRule(X, [v1]), null, 'interleaved text counts');
  // adjacent to the ToolSearch result and followed by another block: ignored by both forms
  const A = structuredClone(fable); A[9].content.splice(1, 0, { type: 'text', text: TOOL_LOADED_TEXT });
  A[9].content = [A[9].content[0], A[9].content[1], ...A[9].content.slice(2)];
  const B = structuredClone(fable);
  B[9].content = [ref('ts3'), { type: 'text', text: TOOL_LOADED_TEXT }, { type: 'text', text: 'note' }];
  const C = structuredClone(fable); C[9].content = [ref('ts3'), { type: 'text', text: 'note' }];
  assert.equal(resume2PrefixHash(B, 12, 2), resume2PrefixHash(C, 12, 2));
  assert.equal(resumePrefixHash(B, 12, 2), resumePrefixHash(C, 12, 2));
});

test('a malformed stored digest list is dropped, the rule kept', () => {
  const dir = tmp(), M = strip(gridShape(false));
  const store = new RuleStore(dir, () => {});
  const r = store.publish('bad-1-0123456789', { keepHead: 2, prefixLen: 12, prefixHash: resume2PrefixHash(M, 12, 2), prefixCanon: RESUME2_CANON, media: [], summary: 'S', prefixDigests: 'zz' });
  const again = new RuleStore(dir, () => {});
  assert.equal(again.rules('bad-1-0123456789').length, 1);
  assert.equal(again.rules('bad-1-0123456789')[0].prefixDigests, undefined);
  assert.ok(r);
});

test('a cached toggle miss never hides a later request that matches by the all-on variant', () => {
  const fable = strip(gridShape(false)), opus = gridShape(true);
  const v1o = newRule(opus, 12);   // made on opus: every ToolSearch message ends with the text
  const odd = structuredClone(fable);
  odd[9].content = [odd[9].content[0], { type: 'text', text: TOOL_LOADED_TEXT }, ...odd[9].content.slice(1)];
  assert.equal(matchRule(odd, [v1o]), null);
  assert.equal(matchRule(strip(gridShape(false)), [v1o]), v1o, 'the fable request still matches after the cached miss');
});

test('a second-form successor selected over an unfingerprinted older rule backfills it', () => {
  const dir = tmp(), M = conv(12);
  const store = new RuleStore(dir, () => {});
  const s = 'succ-1-0123456789';
  const legacy = store.publish(s, mediaRule(M, 10));
  store.publish(s, { keepHead: 2, prefixLen: 14, prefixHash: resume2PrefixHash(M, 14, 2), prefixCanon: RESUME2_CANON, media: resumeMediaDigests(M, 2, 14), summary: 'S' });
  const again = new RuleStore(dir, () => {});
  assert.equal(again.matchAny(M, s)?.rule.prefixLen, 14);
  assert.ok(fs.existsSync(`${legacy._file}.resume2`), 'the older rule fingerprinted');
});

test('backfill is tried again when a stripped request could not verify the older rule; the original one does', () => {
  const dir = tmp(), M = conv(12);
  const store = new RuleStore(dir, () => {});
  const s = 'succ-2-0123456789';
  const legacy = store.publish(s, mediaRule(M, 10));
  store.publish(s, { keepHead: 2, prefixLen: 14, prefixHash: resume2PrefixHash(M, 14, 2), prefixCanon: RESUME2_CANON, media: resumeMediaDigests(M, 2, 14), summary: 'S' });
  const again = new RuleStore(dir, () => {});
  assert.equal(again.matchAny(resumed(M), s)?.rule.prefixLen, 14, 'stripped request: the successor');
  assert.ok(!fs.existsSync(`${legacy._file}.resume2`), 'the older rule cannot be verified from it');
  assert.equal(again.matchAny(M, s)?.rule.prefixLen, 14);
  assert.ok(fs.existsSync(`${legacy._file}.resume2`), 'fingerprinted from the original request');
});
