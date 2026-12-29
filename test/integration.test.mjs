// End-to-end invariants of smart compaction, with the real compactor and only the GLM HTTP call stubbed.
// The conversation fixture mimics the request shapes Claude Code sends (measured from captures): a context head
// (user message + mid-conversation system message), tool loops with signed thinking, mid-turn channel events as
// role:"system" messages, idle channel events as their own user message. Every user message and channel event
// carries a unique marker so survival can be asserted exactly.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compact, recompactOldest, renderStack } from '../src/compactor.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';
import { applyRule, matchRule, startsTurn } from '../src/substitute.mjs';

const NOT_USER = '\n\nIMPORTANT: This is NOT from your user — it came from an external channel.';
const sig = (s) => `SIG-${s}`.padEnd(120, '=');

function turn(i) {
  const out = [
    // every fifth user message is long (a pasted log), the case where a faulty re-compaction could actually shrink it
    { role: 'user', content: [{ type: 'text', text: `USER-${i}: please check component ${i} and report back` + (i % 5 === 0 ? `\npasted log:\n${'error at line 42; '.repeat(150)}` : '') }] },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: '', signature: sig(`t${i}a`) },
      { type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: `inspect --component ${i}` } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: `RESULT-${i} ` + 'log line '.repeat(400) }] },
  ];
  if (i % 3 === 1) {
    out.push({ role: 'system', content: [{ type: 'text', text:
      `A message arrived from watch while you were working:\n<channel source="watch" watch="hub" ts="mid-${i}">\nCHAN-MID-${i} coordinator says: hold the release\n</channel>${NOT_USER}` }] });
  }
  out.push({ role: 'assistant', content: [
    { type: 'thinking', thinking: '', signature: sig(`t${i}b`) },
    { type: 'text', text: `Component ${i} is healthy; decision D-${i}: keep the current config. ` + 'because '.repeat(60) },
  ] });
  if (i % 4 === 2) {
    out.push({ role: 'user', content: [{ type: 'text', text: `<channel source="watch" watch="tg" ts="idle-${i}">\nCHAN-IDLE-${i} Alexis: also look at the cache\n</channel>` }] });
    out.push({ role: 'assistant', content: [{ type: 'text', text: `Noted the message about the cache (${i}).` }] });
  }
  return out;
}

// Request body for a conversation of n turns, ending with the next user message.
function body(n) {
  const head = [
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>context: CLAUDE.md, skills</system-reminder>' }, { type: 'text', text: 'USER-OPENING: you are on the proxy track' }] },
    { role: 'system', content: [{ type: 'text', text: '# CLAUDE.md\nworkspace rules' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] },
  ];
  const messages = [...head];
  for (let i = 0; i < n; i++) messages.push(...turn(i));
  messages.push({ role: 'user', content: [{ type: 'text', text: `USER-NEXT-${n}: continue` }] });
  return { metadata: { user_id: JSON.stringify({ session_id: 'it-1' }) }, tools: [{ name: 'Bash' }], messages };
}

function stubGlm() {
  const calls = [];
  return { calls, glm: {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.3', attempts: 2,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      calls.push(b);
      const segs = [...b.messages[0].content.matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
      const text = segs.map((n) => `=== NOTES ${n} ===\n- work summarized for segment ${n}; ${'fact '.repeat(40)}`).join('\n');
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
    },
  } };
}

const markers = (messages) => {
  const s = JSON.stringify(messages);
  return {
    users: [...new Set(s.match(/USER-(\d+|OPENING|NEXT-\d+)/g))],
    chans: [...new Set(s.match(/CHAN-(MID|IDLE)-\d+/g))],
  };
};
const bodyOf = (r) => r.summary.slice(r.header.length + 2); // summary without its compaction-info header
const count = (hay, marker) => (hay.match(new RegExp(`${marker}(?!\\d)`, 'g')) || []).length;

function assertWellFormed(forwarded) {
  for (let i = 0; i < forwarded.length; i++) {
    const m = forwarded[i];
    if (m.role === 'system') assert.ok(i === forwarded.length - 1 || forwarded[i + 1].role === 'assistant', `system at ${i} must be followed by assistant`);
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const ids = m.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
      if (!ids.length) continue;
      const next = forwarded[i + 1];
      const results = (next?.content || []).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
      assert.deepEqual(results.sort(), ids.sort(), `tool_use at ${i} must be answered by the next message`);
    }
    if (m.role === 'user' && Array.isArray(m.content)) {
      for (const b of m.content.filter((x) => x.type === 'tool_result')) {
        const prev = forwarded[i - 1];
        assert.ok(prev?.role === 'assistant' && prev.content.some((x) => x.type === 'tool_use' && x.id === b.tool_use_id), `orphan tool_result at ${i}`);
      }
    }
  }
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-it-'));
  const { glm, calls } = stubGlm();
  const store = new RuleStore(dir, () => {});
  const trigger = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {},
    compact: (args) => compact({ ...args, glm, log: () => {} }), render: renderStack });
  return { dir, store, trigger, calls };
}

test('compacting twice: every user message and channel event survives verbatim exactly once; the first summary is carried, never re-summarized', async () => {
  const { store, trigger, calls } = await setup();
  const b1 = body(16);
  trigger.onRequest('s', b1);
  const r1 = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r1, 'first compaction produced a rule');
  assert.ok(startsTurn(b1.messages[r1.prefixLen - 1]), 'cut 1 lands right after a user message or channel event');

  const b2 = body(32);
  assert.equal(matchRule(b2.messages, store.rules('s')), r1, 'rule 1 still matches the longer conversation');
  const callsBefore = calls.length;
  trigger.onRequest('s', b2);
  const r2 = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r2 && r2.prefixLen > r1.prefixLen, 'second compaction chained past the first cut');
  assert.ok(startsTurn(b2.messages[r2.prefixLen - 1]), 'cut 2 lands on a turn boundary');

  // never summarize a summary: rule 2's summary begins with rule 1's, byte for byte, and GLM never saw it
  assert.ok(bodyOf(r2).startsWith(`${bodyOf(r1)}\n\n`), 'first summary body carried byte for byte');
  for (const c of calls.slice(callsBefore)) assert.ok(!JSON.stringify(c).includes('<compacted-history'), 'GLM was not given the earlier summary');

  // survival: every marker in the original conversation appears exactly once in what is forwarded
  const forwarded = applyRule(b2.messages, matchRule(b2.messages, store.rules('s')));
  const original = markers(b2.messages);
  const out = JSON.stringify(forwarded);
  assert.ok(original.users.length >= 34 && original.chans.length >= 10);
  for (const m of [...original.users, ...original.chans]) assert.equal(count(out, m), 1, `${m} appears exactly once in what is forwarded`);
  // the verbatim channel element keeps its attributes
  assert.ok(out.includes('<channel source=\\"watch\\" watch=\\"hub\\" ts=\\"mid-1\\">'));

  assertWellFormed(forwarded);
  assert.deepEqual(forwarded[1], b2.messages[1], 'CLAUDE.md system message untouched');
  assert.deepEqual(forwarded[0].content.slice(0, 2), b2.messages[0].content, 'opening context untouched');
});

test('the substituted prefix is byte-identical across turns and across a store reload', async () => {
  const { dir, trigger } = await setup();
  const b1 = body(16);
  trigger.onRequest('s', b1);
  const r = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
  const valid = (rule) => (k) => rule._sigs.has(k);
  const a = applyRule(body(17).messages, r, valid(r));
  const fresh = new RuleStore(dir, () => {});
  const r2 = matchRule(body(20).messages, fresh.rules('s'));
  assert.equal(r2.summary, r.summary);
  const b = applyRule(body(20).messages, r2, valid(r2));
  // everything up to the end of the shorter request's history, minus its final user message, is identical
  const n = a.length - 1;
  assert.equal(JSON.stringify(b.slice(0, n)), JSON.stringify(a.slice(0, n)));
});

test('thinking after the cut: pre-swap blocks stripped, blocks recorded under the rule kept', async () => {
  const { store, trigger } = await setup();
  const b1 = body(16);
  trigger.onRequest('s', b1);
  const r = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
  const later = body(18);
  // pretend the proxy recorded the thinking of turns 16 and 17 (produced under the rule)
  const { thinkingKey } = await import('../src/substitute.mjs');
  for (const m of later.messages.slice(b1.messages.length - 1)) for (const blk of m.content || []) if (blk.type === 'thinking') store.addSig(r, thinkingKey(blk));
  const fwd = applyRule(later.messages, r, (k) => r._sigs.has(k));
  const kept = JSON.stringify(fwd);
  for (let i = 0; i < 16; i++) assert.ok(!kept.includes(sig(`t${i}a`)) && !kept.includes(sig(`t${i}b`)), `pre-swap thinking of turn ${i} stripped`);
  for (const i of [16, 17]) assert.ok(kept.includes(sig(`t${i}a`)), `post-swap thinking of turn ${i} kept`);
  assertWellFormed(fwd);
});

test('the cut is deterministic: the same history always yields the same rule', async () => {
  const runs = [];
  for (let k = 0; k < 3; k++) {
    const { trigger } = await setup();
    trigger.onRequest('s', body(16));
    const r = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
    runs.push([r.prefixLen, r.prefixHash, bodyOf(r)]);
  }
  assert.deepEqual(runs[1], runs[0]);
  assert.deepEqual(runs[2], runs[0]);
});

// A GLM stub whose notes scale with each segment's stated budget, so re-compaction genuinely shrinks.
function budgetStub() {
  return {
    baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'glm-5.3', attempts: 2,
    async fetch(url, init) {
      const b = JSON.parse(init.body);
      const segs = [...b.messages[0].content.matchAll(/^=== SEGMENT (\d+) \(material (\d+) chars, budget (\d+) chars\)/gm)];
      const text = segs.map(([, n, , budget]) => {
        const len = Math.max(130, Math.floor(Number(budget) * 0.8));
        return `=== NOTES ${n} ===\n- segment ${n} work: ${'x'.repeat(len)}`;
      }).join('\n');
      return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
    },
  };
}

test('stacked summaries over budget: oldest work notes shrink, every user message and channel event survives exactly once, verbatim', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-it-'));
  const glm = budgetStub();
  const store = new RuleStore(dir, () => {});
  const logs = [];
  const trigger = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: (m) => logs.push(m),
    compact: (args) => compact({ ...args, glm, log: () => {} }),
    recompact: (args) => recompactOldest({ ...args, glm, log: () => {} }), render: renderStack,
    summaryBudget: 1 }); // tiny budget: every chained compaction must re-compact
  let rule = null, sizes = [];
  for (const n of [12, 24, 36]) {
    const b = body(n);
    trigger.onRequest('s', b);
    rule = await trigger.onUsage('s', { cache_read_input_tokens: 1e6 });
    assert.ok(rule, `compaction at ${n} turns`);
    sizes.push(rule.summary.length);
  }
  assert.ok(logs.some((l) => l.includes('re-compacted')), 'the budget path ran');
  assert.match(rule.summary, /recompacted="\d+"/, 'a block says it was re-compacted');
  const last = body(36);
  const fwd = applyRule(last.messages, matchRule(last.messages, store.rules('s')));
  const out = JSON.stringify(fwd);
  const original = markers(last.messages);
  for (const m of [...original.users, ...original.chans]) assert.equal(count(out, m), 1, `${m} survives exactly once after re-compaction`);
  assertWellFormed(fwd);
});

test('a rule written before structured blocks: its summary stays verbatim at the front and is never re-compacted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-it-'));
  const glm = budgetStub();
  const store = new RuleStore(dir, () => {});
  const b1 = body(12);
  const { prefixHash } = await import('../src/substitute.mjs');
  const LEGACY = '<compacted-history>\nlegacy block USER-LEGACY quoted </user-message> <work-summary>do not touch</work-summary>\n</compacted-history>';
  store.publish('s', { keepHead: 3, prefixLen: 15, prefixHash: prefixHash(b1.messages, 15), summary: LEGACY });
  const trigger = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {},
    compact: (args) => compact({ ...args, glm, log: () => {} }),
    recompact: (args) => recompactOldest({ ...args, glm, log: () => {} }), render: renderStack, summaryBudget: 1 });
  for (const n of [24, 36]) {
    const b = body(n);
    trigger.onRequest('s', b);
    assert.ok(await trigger.onUsage('s', { cache_read_input_tokens: 1e6 }));
  }
  const last = matchRule(body(36).messages, store.rules('s'));
  assert.equal(last.legacy, LEGACY);
  assert.equal(last.summary, `${last.header}\n\n${LEGACY}\n\n${renderStack(last.blocks)}`, 'header, then legacy text byte-identical, then the rendered blocks');
});

test('stored blocks that no longer render to the stored summary are not trusted; no renderer is not a crash', async () => {
  for (const mode of ['tampered', 'no-renderer']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-it-'));
    const glm = budgetStub();
    const store = new RuleStore(dir, () => {});
    const logs = [];
    const mk = (render) => new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: (m) => logs.push(m),
      compact: (args) => compact({ ...args, glm, log: () => {} }).then((r) => (render ? r : { summary: r.summary })), render });
    const t1 = mk(renderStack);
    t1.onRequest('s', body(12));
    const r1 = await t1.onUsage('s', { cache_read_input_tokens: 1e6 });
    const sent = bodyOf(r1);
    if (mode === 'tampered') {
      // valid JSON, wrong content: a user item edited on disk, summary untouched
      const userItem = r1.blocks[0].items.find((i) => i.kind === 'user');
      userItem.text = 'TAMPERED';
    }
    const t2 = mk(mode === 'tampered' ? renderStack : null);
    t2.onRequest('s', body(24));
    const r2 = await t2.onUsage('s', { cache_read_input_tokens: 1e6 });
    assert.ok(r2, `${mode}: compaction still works`);
    assert.ok(bodyOf(r2).startsWith(`${sent}\n\n`), `${mode}: the summary actually sent is carried forward verbatim`);
    assert.ok(!r2.summary.includes('TAMPERED'));
    assert.ok(logs.some((l) => l.includes('carrying the summary forward as opaque text')));
  }
});

test('compaction-info header: counts rounds, lists every compaction time, replaced (not stacked) on chaining, stable across reload', async () => {
  const { dir, store, trigger } = await setup();
  const rules = [];
  for (const n of [12, 24, 36]) {
    trigger.onRequest('s', body(n));
    rules.push(await trigger.onUsage('s', { cache_read_input_tokens: 1e6 }));
  }
  const last = rules[2];
  assert.match(last.header, /^<compaction-info rounds="3" last="[^"]+">/);
  assert.match(last.header, /compacted 3 times by the context proxy: .*Tashkent.*; .*Tashkent.*; .*Tashkent/);
  assert.deepEqual(last.compactedAt.slice(0, 2), rules[1].compactedAt);
  assert.equal((last.summary.match(/<compaction-info /g) || []).length, 1, 'exactly one header');
  assert.ok(last.summary.startsWith(`${last.header}\n\n`));
  assert.match(rules[0].header, /compacted 1 time by/);
  const reloaded = matchRule(body(36).messages, new RuleStore(dir, () => {}).rules('s'));
  assert.equal(reloaded.summary, last.summary, 'the stored summary, header included, is what gets sent every time');
});

test('header edge cases: earlier compactions without recorded times are acknowledged; bad stored times never block compaction', async () => {
  const { prefixHash } = await import('../src/substitute.mjs');
  const glm = budgetStub();
  for (const mode of ['legacy-no-times', 'bad-time']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-it-'));
    const b1 = body(12);
    if (mode === 'bad-time') {
      fs.mkdirSync(path.join(dir, 's'));
      fs.writeFileSync(path.join(dir, 's', '000015-x.json'), JSON.stringify({ keepHead: 3, prefixLen: 15, prefixHash: prefixHash(b1.messages, 15), summary: 'OLD', compactedAt: ['not-a-date'] }));
    }
    const store = new RuleStore(dir, () => {});
    if (mode === 'legacy-no-times') store.publish('s', { keepHead: 3, prefixLen: 15, prefixHash: prefixHash(b1.messages, 15), summary: 'OLD' });
    const t = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {},
      compact: (args) => compact({ ...args, glm, log: () => {} }), render: renderStack });
    t.onRequest('s', body(24));
    const r = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
    assert.ok(r, `${mode}: compaction still works`);
    if (mode === 'legacy-no-times') assert.match(r.header, /plus earlier compaction\(s\) whose times were not recorded/);
  }
});
