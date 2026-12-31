// Codex conversations in the rule store and the trigger: which rules a request finds, and what a compaction makes of it.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyResponsesRule, responsesSessionKey, responsesToCanonical } from '../src/responses.mjs';
import { RuleStore, sessionKey, Trigger } from '../src/trigger.mjs';
import { matchRule, prefixDigestsOf, RESUME2_CANON, resume2PrefixHash } from '../src/substitute.mjs';
import { agentMessage, assistant, compaction, developer, exec, execOut, head, image, reasoning, request, user } from './fixtures/codex-items.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-codex-'));
const quiet = () => {};
const history = (rounds, from = 0) => [...head(), ...Array.from({ length: rounds }, (_, k) => k + from).flatMap((n) => [reasoning(n), exec(`c${n}`, `look ${n}`), execOut(`c${n}`, `pot ${n} ` + 'x'.repeat(300)), ...(n % 4 ? [] : [assistant(`step ${n}`), user(`typed ${n}`, image('QUFB'))])])];
const canonical = (items) => responsesToCanonical(request(items));
const keyOf = (body, thread = 't1') => responsesSessionKey(thread, body);
const summaries = () => { const f = async ({ messages, keepHead }) => { f.calls++; return { summary: `<compacted-history>notes ${f.calls}: ${messages.length - keepHead}</compacted-history>` }; }; f.calls = 0; return f; };
const triggerOn = (store, over = {}) => new Trigger({ store, compact: summaries(), trigger: 1000, hardCap: 1e9, log: quiet, ...over });
const rule = (M, prefixLen, extra = {}) => ({ keepHead: 2, prefixLen, prefixHash: resume2PrefixHash(M, prefixLen, 2), prefixCanon: RESUME2_CANON, media: [], prefixDigests: prefixDigestsOf(M, prefixLen, 2), summary: 'S', made: { at: '2026-12-31T00:00:00.000Z' }, ...extra });
async function compacted(store, items, thread = 't1', trigger = triggerOn(store)) {
  const body = canonical(items), session = keyOf(body, thread);
  trigger.onRequest(session, body);
  return { body, session, trigger, rule: await trigger.onUsage(session, { input_tokens: 5000 }, body) };
}

test('a rule made from a Codex request is found again after a restart, by every longer request and by one with other ids and no reasoning', async () => {
  const dir = tmp(), items = history(30), { rule: made, session } = await compacted(new RuleStore(dir, quiet), items);
  assert.ok(made.prefixLen > 10);
  assert.deepEqual(made.media, []);
  assert.equal(made.attachments.length, spanImages(items, made));
  assert.ok(!('mediaOmit' in made) && !('geminiCanon' in made) && !('ownOnly' in made));
  const store = new RuleStore(dir, quiet), all = canonical(items).messages;
  for (let n = made.prefixLen + 1; n <= all.length; n++) assert.equal(store.matchAny(all.slice(0, n), session)?.rule.prefixHash, made.prefixHash, `${n} messages`);
  assert.equal(store.matchAny(all.slice(0, made.prefixLen), session), null);
  const resent = canonical(items.filter((x) => x.type !== 'reasoning').map(({ id, status, ...x }) => ({ ...x, internal_chat_message_metadata_passthrough: { turn_id: 'later' } })));
  assert.equal(store.matchAny(resent.messages, session)?.rule.prefixHash, made.prefixHash);
});
const spanImages = (items, made) => canonical(items).messages.slice(made.keepHead, made.prefixLen).flatMap((m) => m.content).filter((b) => b.type === 'image').length;

test('one changed old message is another history: no rule, however long the rest that agrees', async () => {
  const store = new RuleStore(tmp(), quiet), items = history(120), { session } = await compacted(store, items);
  const at = items.findIndex((x) => x.call_id === 'c5' && x.output);
  const changed = items.with(at, execOut('c5', 'another pot'));
  assert.equal(store.matchAny(canonical(changed).messages, session), null);
  assert.ok(store.matchAny(canonical(items).messages, session));
  const picture = items.with(items.findIndex((x) => x.role === 'user' && x.content.length === 2), user('typed 0', image('QkJC')));
  assert.equal(store.matchAny(canonical(picture).messages, session), null);
});

test('three compactions in a row: each starts where the last ended and the request stays valid', async () => {
  const store = new RuleStore(tmp(), quiet), trigger = triggerOn(store);
  let last = null;
  for (const n of [20, 50, 90]) {
    const items = history(n), { rule: made, body } = await compacted(store, items, 't1', trigger);
    if (last) { assert.ok(made.prefixLen > last.prefixLen); assert.equal(made.made.base, last.prefixLen); }
    assert.equal(made.compactedAt.length, last ? last.compactedAt.length + 1 : 1);
    const sent = applyResponsesRule(body, made).input;
    assert.deepEqual([sent.slice(0, 5), sent.at(-1)], [items.slice(0, 5), items.at(-1)]);
    last = made;
  }
  for (const k of [1, 2, 3]) assert.ok(last.summary.includes(`notes ${k}:`));
});

test('a thread copied from another finds that one\'s rule at its first request; a third does not', async () => {
  const store = new RuleStore(tmp(), quiet), items = history(30), { rule: made, session } = await compacted(store, items);
  const child = canonical([...items, developer('You are now a child agent.'), agentMessage({ type: 'input_text', text: 'look at the moss' })]), key = keyOf(child, 'child');
  assert.equal(store.matchAny(child.messages, key), null, 'not told whose copy it is');
  store.parents.set(key, keyOf(child, 't1'));
  assert.equal(store.parents.get(key), session);
  assert.equal(store.matchAny(child.messages, key).rule.prefixHash, made.prefixHash);
  assert.equal(store.matchAny(child.messages, keyOf(child, 'other')), null);
  // its own compaction goes on from there and stays its own
  const more = [...items, developer('You are now a child agent.'), ...history(40, 100).slice(5)];
  const { rule: next } = await compacted(store, more, 'child');
  assert.equal(next.made.base, made.prefixLen);
  assert.deepEqual(store.rules(key).map((r) => r.prefixLen), [next.prefixLen]);
  assert.equal(store.matchAny(canonical(items).messages, session).rule.prefixHash, made.prefixHash);
});

test('Claude, Gemini and Codex conversations never see each other\'s rules', () => {
  const store = new RuleStore(tmp(), quiet), M = canonical(history(10)).messages;
  const keys = ['responses-t1-0123456789', 'gemini-ccpa-p-x-0123456789', 'claude-session-0123456789'];
  for (const k of keys) {
    const own = new RuleStore(tmp(), quiet);
    own.publish(k, rule(M, 12));
    for (const other of keys) assert.equal(Boolean(own.matchAny(M, other)), other === k, `${other} looking at ${k}`);
  }
  assert.equal(matchRule(M, [rule(M, 12)]).prefixLen, 12);
  const as = (id) => sessionKey({ metadata: { user_id: JSON.stringify({ session_id: id }) }, messages: [] });
  assert.match(as('responses-t1'), /^default-/);
  assert.match(as('Responses-t1'), /^default-/);
  assert.deepEqual(store.rules('responses-t1-0123456789'), []);
});

test('after Codex\'s own compaction: a new key, the loaded skills taken over, the old history let go', async () => {
  const store = new RuleStore(tmp(), quiet), trigger = triggerOn(store), before = canonical(history(20)), old = keyOf(before);
  store.publish(old, rule(before.messages, 12, { skills: [{ name: 'watering', text: 'Base directory for this skill: /srv/skills/watering\nWater slowly.' }] }));
  trigger.onRequest(old, before);
  const items = [...head(), compaction(1), ...history(30, 200).slice(4)], { rule: made, session } = await compacted(store, items, 't1', trigger);
  assert.notEqual(session, old);
  assert.equal(session.slice(0, -10), old.slice(0, -10));
  assert.deepEqual(made.skills?.map((k) => k.name), ['watering']);
  assert.deepEqual(trigger.st(old).latestPrefix, []);
  assert.deepEqual(applyResponsesRule(canonical(items), made).input[5], items[5], 'the opaque summary stays');
});

test('a request rewound while its summary was written: the rule is not saved', async () => {
  const store = new RuleStore(tmp(), quiet), items = history(30), body = canonical(items), session = keyOf(body);
  let go; const gate = new Promise((r) => { go = r; });
  const trigger = triggerOn(store, { compact: async () => { await gate; return { summary: 'notes' }; } });
  trigger.onRequest(session, body);
  const work = trigger.onUsage(session, { input_tokens: 5000 }, body);
  trigger.onRequest(session, canonical([...history(3), user('from here again')]));
  go();
  assert.equal(await work, null);
  assert.deepEqual(store.rules(session), []);
});
