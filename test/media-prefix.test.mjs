// Claude Code replaces the oldest images and documents of a long conversation with a text marker once a request
// carries too many; a rule whose compacted prefix held them must keep matching (task 2026-12-01 image-tolerant prefix).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, ruleIdOf } from '../src/trigger.mjs';
import { GEMINI_PROTOCOL } from '../src/gemini.mjs';
import { applyRule, matchRule, mediaDigests, mediaPrefixHash, latestMediaOf, matchesPrefixDigests, messageDigest, messageDigests, prefixDigestsOf, prefixHash, PREFIX_CANON, RESUME_CANON, RESUME2_CANON, resume2PrefixHash, resumeMediaDigests, resumePrefixHash, ruleId, thinkingKey } from '../src/substitute.mjs';

// The markers Claude Code writes, verbatim (2026-11 transcripts): the media request limit, and an image the API rejected.
const MARK = '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]';
const REJECTED = '(media removed — rejected by API)';
const img = (d) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: d } });
const pdf = (d) => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: d } });
const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const a = (t, id) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: `sig-${t}` }, { type: 'text', text: t }, { type: 'tool_use', id, name: 'Read', input: { file_path: `/x/${t}.png` } }] });
const shot = (id, block) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [block] }] });
// A conversation with screenshots in tool results, a pasted image and a document in user messages.
function conv(n) {
  const M = [u('ctx'), { role: 'system', content: 'md' }];
  for (let i = 0; i < n; i++) {
    M.push(a(`a${i}`, `toolu_${i}`), shot(`toolu_${i}`, i % 3 === 2 ? pdf(`P${i}`) : img(`I${i}`)));
    if (i === 1) M.push({ role: 'assistant', content: [{ type: 'text', text: 'look' }] }, { role: 'user', content: [{ type: 'text', text: 'see this' }, img('PASTED')] });
  }
  return M;
}
// What Claude Code sends after its media limit: the n oldest images/documents replaced by the marker, in place.
function stripOldest(M, n) {
  const out = structuredClone(M);
  for (const m of out) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    m.content = m.content.map((b) => {
      if (n > 0 && (b.type === 'image' || b.type === 'document')) { n--; return { type: 'text', text: MARK }; }
      if (b.type === 'tool_result' && Array.isArray(b.content)) b.content = b.content.map((x) => (n > 0 && (x.type === 'image' || x.type === 'document') ? (n--, { type: 'text', text: MARK }) : x));
      return b;
    });
  }
  return out;
}
const newRule = (M, prefixLen, keepHead = 2) => ({ keepHead, prefixLen, prefixHash: mediaPrefixHash(M, prefixLen, keepHead), prefixCanon: PREFIX_CANON, media: mediaDigests(M, keepHead, prefixLen), summary: 'S' });

test('media replaced by Claude Code\'s marker inside the compacted prefix: the rule still applies, the sent prefix and kept tail are unchanged', () => {
  const M = conv(8);
  const rule = newRule(M, 10);
  assert.equal(matchRule(M, [rule]), rule);
  const S = stripOldest(M, 4); // two tool-result screenshots, the pasted image and a document, all before the cut
  assert.notEqual(prefixHash(S, 10), prefixHash(M, 10), 'the exact prefix changed');
  assert.equal(matchRule(S, [rule]), rule);
  const valid = new Set([thinkingKey(M[12].content[0])]);
  const before = applyRule(M, rule, (k) => valid.has(k)), after = applyRule(S, rule, (k) => valid.has(k));
  assert.deepEqual(after, before, 'byte-identical request: summary prefix and kept tail');
  assert.ok(after.some((m) => m.content.some?.((b) => b.type === 'thinking')), 'recorded thinking in the tail is kept');
  const all = applyRule(S, rule, () => true);
  assert.deepEqual(all.slice(all.length - (S.length - 10)), S.slice(10), 'the kept tail is the client\'s, untouched');
  // the newest rule wins over an older one, as before the strip
  const older = newRule(M, 5);
  assert.equal(matchRule(S, [older, rule]), rule);
});

test('a media strip in the kept tail is sent as Claude Code sent it', () => {
  const M = conv(8);
  const rule = newRule(M, 6);
  const S = stripOldest(M, 6);
  assert.equal(matchRule(S, [rule]), rule);
  const out = applyRule(S, rule, () => true);
  assert.deepEqual(out.slice(out.length - (S.length - 6)), S.slice(6));
  assert.ok(out.some((m) => m.role === 'user' && m.content[0]?.content?.[0]?.text === MARK));
});

test('anything but media in the prefix still counts exactly: no match', () => {
  const M = conv(8);
  const rule = newRule(M, 10);
  const edits = {
    'user text': (X) => { X[0].content[0].text = 'other ctx'; },
    'text beside an image': (X) => { X[7].content[0].text = 'see that'; },
    'assistant text': (X) => { X[4].content[1].text = 'changed'; },
    'tool input': (X) => { X[2].content[2].input.file_path = '/y.png'; },
    'tool_result id': (X) => { X[3].content[0].tool_use_id = 'toolu_other'; },
    'tool_result error flag': (X) => { X[3].content[0].is_error = true; },
    'image replaced by other text': (X) => { X[3].content[0].content[0] = { type: 'text', text: 'a screenshot' }; },
    'image removed from its block list': (X) => { X[7].content.pop(); },
    'extra image': (X) => { X[7].content.push(img('MORE')); },
    'marker in an assistant message': (X) => { X[4].content[1] = { type: 'text', text: MARK }; },
    'a message removed': (X) => { X.splice(4, 2); },
    'a different image in the same slot': (X) => { X[3].content[0].content[0] = img('OTHER'); },
    'a different document in the same slot': (X) => { X[9].content[0].content[0] = pdf('OTHER'); },
    'image swapped for a document': (X) => { X[3].content[0].content[0] = pdf('I0'); },
    'image replaced by text that only looks like a marker': (X) => { X[7].content[1] = { type: 'text', text: '[media removed from report] Use production.' }; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const X = structuredClone(M); edit(X);
    assert.equal(matchRule(X, [rule]), null, name);
  }
  // a rule made after the strip: another marker text never matches; a marker matches the image that is back after a resume
  const S = stripOldest(M, 2);
  const after = newRule(S, 10);
  assert.equal(matchRule(S, [after]), after);
  assert.equal(matchRule(stripOldest(M, 3), [after]), after, 'a further strip is still accepted');
  assert.equal(matchRule(M, [after]), after, 'marker -> image, in the same conversation');
  assert.equal(matchRule(M, [after], { exactMedia: true }), null, 'marker -> image, another conversation');
  const O = structuredClone(M); O[5].content[0].content[0] = img('OTHER');
  assert.equal(matchRule(S, [after]), after);
  const kept = newRule(stripOldest(M, 1), 10);
  assert.equal(matchRule(O, [kept]), null, 'an image the rule stored is still never accepted as another one');
  const T = structuredClone(S); T[3].content[0].content[0].text = `${MARK} (edited)`;
  assert.equal(matchRule(T, [after]), null, 'a marker edited into other marker text');
});

test('the retained head is matched exactly: an image there turning into a marker is not accepted', () => {
  const M = conv(8);
  M[0] = { role: 'user', content: [{ type: 'text', text: 'ctx' }, img('HEAD')] };
  const rule = newRule(M, 10);
  assert.equal(matchRule(M, [rule]), rule);
  const S = structuredClone(M); S[0].content[1] = { type: 'text', text: MARK };
  assert.equal(matchRule(S, [rule]), null);
});

test('two histories differing only in an image share the tolerant hash, never the stored rule identity', () => {
  const M = conv(8), N = structuredClone(M); N[3].content[0].content[0] = img('OTHER');
  const r1 = newRule(M, 10), r2 = newRule(N, 10);
  assert.equal(r1.prefixHash, r2.prefixHash);
  assert.notEqual(ruleId(r1), ruleId(r2));
  assert.equal(matchRule(N, [r1]), null);
  assert.equal(matchRule(N, [r1, r2]), r2);
});

test('a rule stored before the change (exact hash, no prefixCanon) still matches; with no media both hashes agree', () => {
  const M = conv(8);
  const legacy = { keepHead: 2, prefixLen: 10, prefixHash: prefixHash(M, 10), summary: 'S' };
  assert.equal(matchRule(M, [legacy]), legacy);
  assert.equal(matchRule(stripOldest(M, 1), [legacy]), null, 'an exact rule cannot know what the stripped media was');
  const plain = [u('ctx'), { role: 'system', content: 'md' }, { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, u('y')];
  assert.equal(mediaPrefixHash(plain, 3, 1), prefixHash(plain, 3));
});

test('latest-prefix digests: only an image that became a marker after the head leaves the span current', () => {
  const M = conv(8);
  // the requests seen before the newest one, oldest first
  const at = (L, keepHead = 2, from = M, before = [from]) => {
    const d = L.map(messageDigests);
    const seen = before.reduce((map, r) => latestMediaOf(r.map(messageDigests), map), null);
    return matchesPrefixDigests(from, 10, d.map((x) => x.digest), latestMediaOf(d, seen), keepHead);
  };
  assert.ok(matchesPrefixDigests(M, 10, M.map(messageDigest)));
  assert.ok(at(M));
  assert.ok(at(stripOldest(M, 3)));
  assert.equal(matchesPrefixDigests(M, 10, stripOldest(M, 1).map(messageDigest)), false, 'without the media of the newest request it is exact');
  const first = stripOldest(M, 1).findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(M[i]));
  assert.ok(at(stripOldest(M, 1), first));
  assert.equal(at(stripOldest(M, 1), first + 1), false, 'in the retained head');
  const edit = (fn) => { const L = structuredClone(stripOldest(M, 1)); fn(L[first]); return L; };
  assert.equal(at(edit((m) => { m.content[0].content = [img('OTHER')]; })), false, 'another image');
  assert.equal(at(edit((m) => { m.content[0].content.push({ type: 'text', text: 'more' }); })), false, 'text added beside the marker');
  assert.equal(at(edit((m) => { m.content[0].content[0].text += ' more'; })), false, 'text that only starts as the marker');
  assert.equal(at(edit((m) => { m.content[0].content = []; })), false, 'the image dropped without a marker');
  assert.ok(at(stripOldest(M, 3), 2, M, [M, stripOldest(M, 1), stripOldest(M, 2)]), 'removed over several requests');
  const other = edit((m) => { m.content[0].content = [img('OTHER')]; });
  assert.equal(at(stripOldest(M, 1), 2, M, [M, other]), false, 'the marker stands for another image, put there in between');
  assert.equal(at(stripOldest(M, 1), 2, M, []), false, 'what the marker stands for was never seen');
  assert.equal(at(stripOldest(M, 1), 2, M, [M, M.slice(0, first)]), false, 'nor since the conversation went back before it');
  assert.equal(at(M, 2, stripOldest(M, 1)), false, 'an image in place of a marker: which one it was is not known');
  assert.equal(at(edit((m) => { m.content[0].content[0].text = REJECTED; }), 2, stripOldest(M, 1)), false, 'another marker text');
  assert.equal(at(stripOldest(M, 3).slice(0, 10)), false, 'no message after the span');
});

test('images removed while the summary is being written: it is saved, and the next request uses it; not after an edit, under the shared key or in a Gemini request', async () => {
  for (const kind of ['plain', 'edit', 'image replaced, then removed', 'shared key', 'gemini']) {
    const key = kind === 'shared key' ? 'default-0123456789' : 'abc-1', discarded = kind !== 'plain';
    const store = new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-')), () => {});
    const logs = [];
    const b = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages: conv(12) };
    const later = [...stripOldest(b.messages, 4), a('new', 'toolu_new'), shot('toolu_new', img('NEW'))];
    const replaced = structuredClone(b.messages);
    replaced[3].content[0].content = [img('OTHER')];
    if (kind === 'edit') later[3].content.push({ type: 'text', text: 'edited' });
    const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: (l) => logs.push(l), compact: async () => { if (kind.startsWith('image')) t.onRequest(key, { ...b, messages: replaced }, false); t.onRequest(key, { ...b, messages: later, ...(kind === 'gemini' ? { [GEMINI_PROTOCOL]: {} } : {}) }, false); return { summary: 'S1' }; } });
    t.onRequest(key, b);
    const r = await t.onUsage(key, { cache_read_input_tokens: 500000 });
    assert.equal(logs.some((l) => /prefix superseded during compaction/.test(l)), discarded, kind);
    if (discarded) assert.equal(r, null);
    else assert.equal(store.matchAny(later, 'abc-1')?.rule, r);
  }
});

test('compaction saves a media-tolerant rule that survives a reload and the strip; an unknown prefixCanon is quarantined', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const store = new RuleStore(dir, () => {});
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S1' }) });
  const b = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages: conv(12) };
  t.onRequest('abc-1', b);
  const r = await t.onUsage('abc-1', { cache_read_input_tokens: 500000 });
  // since 2026-12-06 new rules are resume-tolerant (media placeholders as before, thinking ignored)
  // since 2026-12-06 14:00: the second resume form
  assert.equal(r.prefixCanon, RESUME2_CANON);
  assert.equal(r.prefixHash, resume2PrefixHash(b.messages, r.prefixLen, r.keepHead));
  assert.deepEqual(r.media, resumeMediaDigests(b.messages, r.keepHead, r.prefixLen));
  assert.ok(r.media.length > 0 && path.basename(r._file).endsWith(`-${ruleId(r).slice(0, 16)}.json`));
  const reloaded = new RuleStore(dir, () => {});
  const S = stripOldest(b.messages, 6);
  assert.equal(reloaded.matchAny(S, 'abc-1')?.rule.prefixLen, r.prefixLen);
  // a rule naming a canonical form this version does not know is not trusted
  const bad = path.join(dir, 'abc-1', '000003-ffffffffffffffff.json');
  fs.writeFileSync(bad, JSON.stringify({ keepHead: 2, prefixLen: 3, prefixHash: 'f'.repeat(64), prefixCanon: 'other', media: [], summary: 'S' }));
  const noMedia = path.join(dir, 'abc-1', '000003-eeeeeeeeeeeeeeee.json');
  fs.writeFileSync(noMedia, JSON.stringify({ keepHead: 2, prefixLen: 3, prefixHash: 'e'.repeat(64), prefixCanon: PREFIX_CANON, summary: 'S' }));
  const third = new RuleStore(dir, () => {});
  assert.equal(third.rules('abc-1').length, 1);
});

test('a rule of another conversation matches only with its media intact; this conversation\'s own rule accepts the marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const store = new RuleStore(dir, () => {});
  const M = conv(8);
  const rule = store.publish('fork-a', newRule(M, 10));
  const S = stripOldest(M, 1);
  assert.equal(store.matchAny(M, 'fork-b')?.rule.prefixLen, 10, 'intact media: another conversation\'s rule still applies');
  assert.equal(store.matchAny(S, 'fork-b'), null, 'a marker cannot tell which fork\'s attachment it replaced');
  assert.equal(store.matchAny(S, 'fork-a')?.rule, rule);
  // requests without a session id share one key: no identity, so no marker tolerance there either
  const d = store.publish('default-0123456789', newRule(M, 10));
  assert.equal(store.matchAny(M, 'default-0123456789')?.rule.prefixLen, 10);
  assert.equal(store.matchAny(S, 'default-0123456789'), null);
  assert.equal(d.prefixLen, 10);
});

test('a chained rule keeps the previous rule\'s digests for the span it replaced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const store = new RuleStore(dir, () => {});
  let n = 0;
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: `S${++n}` }) });
  const meta = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }] };
  const b1 = { ...meta, messages: conv(12) };
  t.onRequest('abc-1', b1);
  const r1 = await t.onUsage('abc-1', { cache_read_input_tokens: 500000 });
  // the client then strips every media of r1's span, and the conversation grows
  const grown = conv(30);
  const strip = r1.media.length;
  const b2 = { ...meta, messages: stripOldest(grown, strip) };
  assert.equal(store.matchAny(b2.messages, 'abc-1')?.rule, r1);
  t.onRequest('abc-1', b2);
  const r2 = await t.onUsage('abc-1', { cache_read_input_tokens: 500000 });
  assert.ok(r2.prefixLen > r1.prefixLen);
  assert.deepEqual(r2.media.slice(0, r1.media.length), r1.media, 'the original image digests, not the markers');
  assert.ok(r2.media.slice(0, r1.media.length).every((x) => x.startsWith('m:')));
  // the same history with the media still in place (another request of this conversation) keeps the newest rule
  assert.equal(store.matchAny(grown, 'abc-1')?.rule, r2);
  assert.equal(store.matchAny(b2.messages, 'abc-1')?.rule, r2);
});

test('retry and usage bookkeeping identify a media-tolerant rule by its digests too', () => {
  const M = conv(8), N = structuredClone(M); N[3].content[0].content[0] = img('OTHER');
  const r1 = newRule(M, 10), r2 = newRule(N, 10);
  assert.notEqual(ruleIdOf(r1), ruleIdOf(r2));
  assert.equal(ruleIdOf(null), null);
  const legacy = { keepHead: 2, prefixLen: 10, prefixHash: prefixHash(M, 10), summary: 'S' };
  assert.equal(ruleIdOf(legacy), legacy.prefixHash);
});

test('only the complete marker texts Claude Code writes count as a marker: appended text or a prefix look-alike is changed text', () => {
  const M = conv(8);
  const rule = newRule(M, 10);
  const at = (text) => { const X = structuredClone(M); X[3].content[0].content[0] = { type: 'text', text }; return X; };
  assert.equal(matchRule(at(MARK), [rule]), rule, 'the request-limit marker');
  assert.equal(matchRule(at(REJECTED), [rule]), rule, 'the rejected-by-API marker');
  assert.equal(matchRule(at(`${MARK} Use production.`), [rule]), null, 'marker + appended text');
  assert.equal(matchRule(at(`${MARK}\n`), [rule]), null, 'marker + trailing newline');
  assert.equal(matchRule(at('[media removed: request limit.'), [rule]), null, 'prefix-only look-alike');
  assert.equal(matchRule(at('[media removed: request limit. Use production.]'), [rule]), null, 'prefix look-alike with other text');
});

test('two rules of one conversation whose histories differ only in a stripped image: no substitution, logged; surviving media still decides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const logs = [];
  const store = new RuleStore(dir, (l) => logs.push(l));
  const A = conv(8), B = structuredClone(A); B[3].content[0].content[0] = img('OTHER');
  const rA = store.publish('abc-1', newRule(A, 10)), rB = store.publish('abc-1', newRule(B, 10));
  // either image still present: its own rule, uniquely
  assert.equal(store.matchAny(A, 'abc-1')?.rule, rA);
  assert.equal(store.matchAny(B, 'abc-1')?.rule, rB);
  // that image stripped: both rules match tolerantly and nothing tells which history this is
  const S = stripOldest(A, 1);
  assert.equal(matchRule(S, [rA]), rA);
  assert.equal(matchRule(S, [rB]), rB);
  assert.equal(store.matchAny(S, 'abc-1'), null);
  assert.equal(matchRule(S, [rB, rA]), null);
  assert.ok(logs.some((l) => /ambiguous/.test(l)), 'the refusal is logged');
  // a longer rule of history B conflicts the same way
  const rB2 = store.publish('abc-1', newRule(B, 12));
  assert.equal(matchRule(S, [rA, rB2]), null);
  // a strip elsewhere (an image both histories share) leaves the differing image to decide
  const T = structuredClone(A); T[5].content[0].content[0] = { type: 'text', text: MARK };
  assert.equal(store.matchAny(T, 'abc-1')?.rule, rA);
  // the same history compacted twice (a chained rule after the strip) is no conflict
  const one = conv(8), rule1 = newRule(one, 6), rule2 = newRule(stripOldest(one, 1), 10);
  assert.equal(matchRule(stripOldest(one, 1), [rule1, rule2]), rule2);
});

test('a resumed client chooses again which images to remove: the newest rule still matches, and so does the next compaction\'s', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const store = new RuleStore(dir, () => {});
  let n = 0;
  const calls = [];
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async (o) => { calls.push(o); return { summary: `S${++n}` }; } });
  const meta = { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }] };
  const compactOn = async (messages) => { t.onRequest('abc-1', { ...meta, messages }); return t.onUsage('abc-1', { cache_read_input_tokens: 500000 }); };
  // the running client had removed two images at the first compaction, and later ones by the second
  const r1 = await compactOn(stripOldest(conv(12), 2));
  assert.equal(r1.prefixCanon, RESUME2_CANON);
  const all = conv(30), live = stripOldest(all, r1.media.length + 2);
  const r2 = await compactOn(live);
  const kinds = r2.media.map((x) => x[0]).join('');
  assert.match(kinds, /^x{2}m+x{2}m+$/, 'the shape of the live case');
  assert.equal(store.matchAny(live, 'abc-1')?.rule, r2);
  // the resumed client: any other number removed, none included
  const total = r2.media.length;
  for (let k = 0; k <= total; k++) {
    const back = stripOldest(all, k);
    assert.equal(store.matchAny(back, 'abc-1')?.rule, r2, `${k} removed after the resume`);
    assert.deepEqual(applyRule(back, r2, () => false).slice(0, 2), applyRule(live, r2, () => false).slice(0, 2), 'the same summary is sent');
  }
  // an image the rules know is still never accepted as another one
  const other = structuredClone(all), at = kinds.indexOf('m');
  let seen = 0;
  for (const m of other.slice(2)) {
    if (m.role !== 'user') continue;
    m.content = m.content.map((b) => (b.type === 'image' || b.type === 'document' ? (seen++ === at ? img('OTHER') : b)
      : b.type === 'tool_result' ? { ...b, content: b.content.map((x) => (seen++ === at ? img('OTHER') : x)) } : b));
  }
  assert.notEqual(store.matchAny(other, 'abc-1')?.rule, r2);
  // the next compaction, on the resumed client's request, carries the stack on and matches whatever is removed later
  const longer = conv(60);
  const r3 = await compactOn(stripOldest(longer, 1));
  assert.ok(r3.prefixLen > r2.prefixLen);
  assert.equal(calls.length, 3);
  assert.deepEqual(r3.media.slice(0, total), r2.media, 'the digests of the replaced span are carried');
  for (const k of [0, 1, total - 1, total + 2, r3.media.length]) assert.equal(store.matchAny(stripOldest(longer, k), 'abc-1')?.rule, r3, `${k} removed later`);
  // after a restart of the proxy too, never for another conversation
  const again = new RuleStore(dir, () => {});
  assert.equal(again.matchAny(longer, 'abc-1')?.rule.prefixLen, r3.prefixLen);
  assert.equal(again.matchAny(longer, 'other-2'), null);
});

test('a marker is matched by the other marker text and by an image, never under the shared key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const M = conv(8), rejected = structuredClone(M);
  rejected[3].content[0].content[0] = { type: 'text', text: REJECTED };
  const rule = newRule(rejected, 10);
  assert.equal(matchRule(stripOldest(M, 1), [rule]), rule, 'removed for the request limit after it was rejected');
  assert.equal(matchRule(M, [rule]), rule);
  assert.equal(matchRule(stripOldest(M, 1), [rule], { exactMedia: true }), null);
  const store = new RuleStore(dir, () => {});
  store.publish('default-0123456789', newRule(rejected, 10));
  assert.equal(store.matchAny(rejected, 'default-0123456789')?.rule.prefixLen, 10);
  assert.equal(store.matchAny(M, 'default-0123456789'), null);
});

// Live 2026-12-26: an image in a message sent while the agent was working went out next to its text; when Claude Code
// removed it, its note came wrapped, which is ordinary text here. One old message of thousands differed, the newest rule
// stopped matching, and the request went out over the context limit.
const WRAPPED = `<system-reminder>\n${MARK}\n</system-reminder>`;
const queued = (data) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q', content: 'ok' }, { type: 'text', text: 'see this' }, img(data)] });
const wrapAt = (m, i) => m.map((x, k) => (k === i ? { ...x, content: x.content.map((b) => (b.type === 'image' ? { type: 'text', text: WRAPPED } : b)) } : x));
const markAt = (m, i) => m.map((x, k) => (k === i ? { ...x, content: x.content.map((b) => (b.type === 'tool_result' && Array.isArray(b.content) ? { ...b, content: [{ type: 'text', text: MARK }] } : b.type === 'image' ? { type: 'text', text: MARK } : b)) } : x));
function changedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const logs = [];
  const store = new RuleStore(dir, (l) => logs.push(l));
  const rule = (M, cut, prev = null) => ({ keepHead: 1, prefixLen: cut, prefixCanon: RESUME2_CANON, prefixHash: resume2PrefixHash(M, cut, 1), media: resumeMediaDigests(M, 1, cut),
    prefixDigests: prefixDigestsOf(M, cut, 1), summary: 'S', attachments: [], compactedAt: [...(prev?.compactedAt || []), `2026-01-0${(prev?.compactedAt?.length || 0) + 1}T00:00:00.000Z`] });
  return { dir, logs, store, rule };
}
test('an old image that became a wrapped note: the newest rule still matches in a conversation with images', () => {
  const { logs, store, rule } = changedStore();
  const M = conv(24);
  M[7] = queued('SEVEN');
  const only = store.publish('abc-1', rule(M, 40));
  const W = wrapAt(M, 7);
  assert.equal(matchRule(W, [only]), null, 'negative control: not an exact match');
  assert.equal(store.matchAny(W, 'abc-1')?.rule, only, 'with no older rule either');
  assert.ok(logs.some((l) => /1 message\(s\) changed in place .*\(7\); no rule of this conversation matched exactly/.test(l)), logs.join('\n'));
  // the images around it became notes too, before and after
  assert.equal(store.matchAny(markAt(markAt(W, 3), 11), 'abc-1')?.rule, only);
  // which old images the client still sends, and in what form, says nothing: only the messages around them count
  const other = structuredClone(W); other[3].content[0].content[0] = img('ENCODED AGAIN');
  assert.equal(store.matchAny(other, 'abc-1')?.rule, only);
  // but in the last messages the text around an image counts like any other
  const end = structuredClone(M); end[35] = queued('LATE');
  assert.equal(store.matchAny(end, 'abc-1'), null);
  // never for another conversation, nor under the shared key
  assert.equal(store.matchAny(W, 'abc-2'), null);
  store.publish('default-1', rule(M, 40));
  assert.equal(store.matchAny(W, 'default-1'), null);
});
test('two histories that differ only in the image that is gone: none is taken', () => {
  const { logs, store, rule } = changedStore();
  const A = conv(24), B = structuredClone(A);
  A[7] = queued('A'); B[7] = queued('B');
  store.publish('abc-1', rule(A, 40)); store.publish('abc-1', rule(B, 40));
  assert.equal(store.matchAny(wrapAt(A, 7), 'abc-1'), null);
  assert.ok(logs.some((l) => /ambiguous/.test(l)));
});
test('the next compaction after such a change: its rule matches the request it was made from, and only this conversation\'s', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const logs = [];
  const store = new RuleStore(dir, (l) => logs.push(l));
  let n = 0;
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: (l) => logs.push(l), compact: async () => ({ summary: `S${++n}` }) });
  const b = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages });
  const M = conv(24); M[5] = queued('FIVE'); M[9] = queued('NINE');
  const r1 = await t.run('abc-1', b(M), 5000, true);
  assert.ok(r1.prefixLen >= 20);
  // two queued images gone, and between them and before them images of tool results became plain notes
  const W = markAt(markAt(wrapAt(wrapAt(M, 5), 9), 7), 3);
  assert.equal(store.matchAny(W, 'abc-1')?.rule, r1);
  const longer = [...W, ...conv(40).slice(W.length)];
  const r2 = await t.run('abc-1', b(longer), 5000, true);
  assert.ok(r2.prefixLen > r1.prefixLen, logs.join('\n'));
  assert.equal(matchRule(longer, [r2]), r2, 'exactly, not through the net');
  assert.ok(!logs.some((l) => l.startsWith('ALARM')), logs.join('\n'));
  assert.deepEqual([r1.ownOnly, r2.ownOnly], [undefined, true]);
  // any of the images put back, alone or together
  const put = (is) => longer.map((m, k) => (is.includes(k) ? M[k] : m));
  for (const is of [[3], [5], [7], [5, 7], [3, 5, 7, 9]]) assert.equal(store.matchAny(put(is), 'abc-1')?.rule, r2, `put back: ${is}`);
  assert.equal(new RuleStore(dir, () => {}).matchAny(longer, 'abc-1')?.rule.prefixLen, r2.prefixLen, 'after a restart');
});
test('after an image became ordinary text, the next rules are for their own conversation only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const store = new RuleStore(dir, () => {});
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: () => {}, compact: async () => ({ summary: 'S' }) });
  const b = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages });
  // one pasted image, which the rule replays; no other image, so nothing in the list tells of it once it is gone
  const plain = (n) => conv(n).map((m) => (m.role !== 'user' || !Array.isArray(m.content) ? m : { ...m, content: m.content.map((x) => (x.type === 'tool_result' ? { ...x, content: 'text '.repeat(4000) } : x)) }));
  const M = plain(24); M[7] = queued('PRIVATE');
  const r1 = await t.run('abc-1', b(M), 5000, true);
  assert.equal(r1.attachments.length, 1);
  assert.equal(store.matchAny(M, 'abc-2')?.rule, r1, 'positive control: another conversation that holds the image itself');
  const W = wrapAt([...M, ...plain(40).slice(M.length)], 7);
  const r2 = await t.run('abc-1', b(W), 5000, true);
  assert.deepEqual([r2.attachments.length, r2.media.length, r2.ownOnly], [1, 0, true]);
  assert.equal(store.matchAny(W, 'abc-1')?.rule, r2);
  assert.equal(store.matchAny(W, 'abc-2'), null);
  const longer = [...W, ...plain(60).slice(W.length)];
  const r3 = await t.run('abc-1', b(longer), 5000, true);
  assert.equal(r3.ownOnly, true, 'and every later one');
  assert.equal(new RuleStore(dir, () => {}).matchAny(longer, 'abc-2'), null, 'after a restart too');
  // the client puts the image back (a resume chooses again): the newest rule, and a later rule too
  const restored = (m) => m.map((y, i) => (i === 7 ? queued('PRIVATE') : y));
  for (const st of [store, new RuleStore(dir, () => {})]) assert.equal(st.matchAny(restored(longer), 'abc-1')?.rule.prefixLen, r3.prefixLen);
  const more = restored([...longer, ...plain(80).slice(longer.length)]);
  const r4 = await t.run('abc-1', b(more), 5000, true);
  assert.ok(r4.prefixLen > r3.prefixLen);
  assert.equal(matchRule(more, [r4]), r4, 'made with the image back: matches as it is');
  assert.equal(store.matchAny(wrapAt(more, 7), 'abc-1')?.rule, r4, 'and gone once more');
  assert.equal(store.matchAny(more, 'abc-2')?.rule, r1, 'another conversation that holds the image: the rule made with it, no later one');
});
test('several images in one message, some removed and some put back: every generation keeps its newest rule', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const logs = [];
  const store = new RuleStore(dir, (l) => logs.push(l));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: (l) => logs.push(l), compact: async () => ({ summary: 'S' }) });
  const b = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages });
  const note = { type: 'text', text: WRAPPED }, mark = { type: 'text', text: MARK };
  const at7 = (n, x, y) => { const m = conv(n); m[7] = { role: 'user', content: [{ type: 'text', text: 'both' }, x, y] }; return m; };
  const [A, B] = [img('A'), img('B')];
  let prev = null, n = 24;
  // compacted with each form in turn; under each new rule, applied, every form of the message still matches it
  for (const [x, y] of [[A, B], [note, note], [note, B], [mark, note], [A, B], [note, mark]]) {
    const M = at7(n, x, y);
    if (prev) assert.equal(store.matchAny(M, 'abc-1')?.rule, prev, `before compaction at ${n}`);
    const r = await t.run('abc-1', b(M), 5000, true);
    assert.ok(r && (!prev || r.prefixLen > prev.prefixLen), logs.join('\n'));
    t.st('abc-1').applied = ruleIdOf(r);
    for (const [v, w] of [[A, B], [note, B], [A, note], [mark, B], [A, mark], [note, mark], [note, note], [mark, mark]]) {
      const now = at7(n, v, w);
      assert.equal(store.matchAny(now, 'abc-1')?.rule, r);
      assert.equal(new RuleStore(dir, () => {}).matchAny(now, 'abc-1')?.rule.prefixLen, r.prefixLen, 'after a restart');
      if (prev) assert.notEqual(store.matchAny(now, 'abc-2')?.rule, r, 'never another conversation');
    }
    prev = r; n += 16;
  }
  assert.ok(!logs.some((l) => l.startsWith('ALARM')), logs.join('\n'));
});
test('three rules pass and two of them hold different images: none is taken, though the longest holds only a note', () => {
  const { logs, store, rule } = changedStore();
  const A = conv(24), B = structuredClone(A);
  A[7] = queued('A'); B[7] = queued('B');
  const C = structuredClone(A); C[7].content[2] = { type: 'text', text: MARK };
  const late = (r) => ({ ...r, compactedAt: ['2026-02-01T00:00:00.000Z'] }), later = (r) => ({ ...r, compactedAt: ['2026-03-01T00:00:00.000Z'] });
  store.publish('abc-1', rule(A, 30)); store.publish('abc-1', late(rule(B, 32))); store.publish('abc-1', later(rule(C, 40)));
  assert.equal(store.matchAny(wrapAt(A, 7), 'abc-1'), null);
  assert.ok(logs.some((l) => /ambiguous/.test(l)));
});
test('compaction never chooses a history that matching found unclear', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-media-'));
  const logs = [];
  const store = new RuleStore(dir, (l) => logs.push(l));
  const t = new Trigger({ store, trigger: 1000, fraction: 0.5, log: (l) => logs.push(l), compact: async () => ({ summary: 'S' }) });
  const b = (messages) => ({ metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{ name: 'Read' }], messages });
  const { rule } = changedStore();
  const A = conv(30), B = structuredClone(A);
  B[3].content[0].content[0] = img('OTHER');
  const rA = store.publish('abc-1', rule(A, 12)); store.publish('abc-1', { ...rule(B, 12), compactedAt: ['2026-02-01T00:00:00.000Z'] });
  const rC = store.publish('abc-1', rule(A, 40, rA));
  // C was applied; then the image that tells A from B became a note, and one message between the cuts changed
  t.st('abc-1').applied = ruleIdOf(rC);
  const now = markAt(A, 3).map((x, i) => (i === 20 ? { ...x, content: [{ type: 'text', text: 'changed' }] } : x));
  assert.equal(store.matchAny(now, 'abc-1'), null);
  assert.equal(await t.run('abc-1', b(now), 5000, true), null);
  assert.equal(store.rules('abc-1').length, 3);
});
