// The owner's messages in folded blocks as one-line pointers (design decision).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ownerPointers, ownerPointersWithEnv, pointerFields, pointerSentence, pointerLine, foldBlock3, foldOldest, renderStack, validateBlocks,
  compact, POINTER_SENTENCE_CHARS, pointerInPart, mergeOldest,
} from '../src/compactor.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const OWNER = '\\[id 10000001\\]';
// as long as a live archive path (127 chars): what makes a short message cheaper word for word
const ARCH = (n) => `/home/u/.local/share/proxy-compacter/archive/5e0c1d2f-1111-4aaa-8bbb-0123456789ab-0a1b2c3d4e/${String(n).padStart(6, '0')}-000709-0f1e2d3c4b5a.md`;
// a relayed owner message in the shape the hub delivers it (all values made up)
const relay = (msg, body, { ts = '2026-11-23T18:11:33.145Z', chat = '-1000000000001', extra = '' } = {}) => `<channel source="watch" watch="hub" ts="${ts}">
[hub] 23:11:29+05 (+3.7s) chat-inbox → me [tg] ↩tg:inbox:${chat}:${msg}: Example Persona [id 10000001] (msg ${msg}, chat ${chat}${extra}): ${body}
</channel>`;
const LONG = `🎤 47s "Let's write a summary for him in the group about where we are and which process we are in. ${'Then the checkout for CJ and the rest of the plan, in detail. '.repeat(8)}"`;
const NOTE = `Task: ship it. This stretch: merged a PR.\n\n## Work\n${'- did a thing with words. and more words here, a longer point that the outline cuts away\n'.repeat(60)}`;

const block3 = (n, owner, { folded = true, archives = null } = {}) => {
  const b = { header: 'h', layout: 2, attrs: { archive: ARCH(n), turns: `T${n}-T${n + 9}` }, recompacted: 0,
    items: [...owner.map((it, i) => ({ ...it, n: i + 1 })), { kind: 'work-summary', first: 1, last: owner.length, text: NOTE }] };
  if (archives) b.archives = archives;
  return folded ? foldBlock3(b) : { ...b, header: 'an unfolded layout-3 header' };
};
const ch = (text) => ({ kind: 'channel', text });
const typed = (text) => ({ kind: 'user', text });
// archives keyed by path: each holds the texts given
const archiveOf = (files) => (p) => (p in files ? `# Compacted part\n\n## T1 · user\n\n${files[p].join('\n\n')}\n` : null);

test('pointer line: time in Tashkent from ts=, msg number, chat, first sentence, the block\'s archive and search term', () => {
  const msg = relay(5182, LONG);
  const b = block3(0, [ch(msg)]);
  const logs = [];
  const out = ownerPointers({ blocks: [b, block3(10, [ch(relay(1, LONG))]), block3(20, []), block3(30, [])], keepNewest: 3, ownerMatch: OWNER,
    readFile: archiveOf({ [ARCH(0)]: [msg] }), log: (m) => logs.push(m) });
  const it = out.blocks[0].items[0];
  assert.equal(it.pointer, true);
  assert.equal(it.n, 1);
  assert.equal(pointerLine(it), `- [#1] 2026-11-23 23:11+05 · msg 5182 (chat -1000000000001): 🎤 47s: Let's write a summary for him in the group about where we are and which process we are in. … — full text in this block's archive, search "msg 5182"`);
  assert.ok(renderStack([out.blocks[0]]).includes(`<preserved-messages>\n${pointerLine(it)}\n</preserved-messages>`));
  assert.ok(!renderStack([out.blocks[0]]).includes('Then the checkout for CJ'), 'the rest of the message is gone from the stack');
  assert.match(logs.at(-1), /^owner pointers: 1 message\(s\) in 1 folded block\(s\) -> one line each \(\d+ -> \d+ chars\)$/);
  assert.equal(out.stats.messages, 1);
});

test('first sentence: cut at a space near the limit with " …"; a voice transcript unquoted; one line', () => {
  const long = pointerSentence(`${'word '.repeat(80)}end.`);
  assert.ok(long.length <= POINTER_SENTENCE_CHARS + 2, long.length);
  assert.ok(long.endsWith('word …'));
  assert.equal(pointerSentence('🎤 4s "Why are we pausing?"'), '🎤 4s: Why are we pausing?');
  assert.equal(pointerSentence('🎤 4s "Why are we pausing? Stop it."'), '🎤 4s: Why are we pausing? …');
  assert.equal(pointerSentence('first line\nsecond line'), 'first line …');
  assert.equal(pointerSentence('1. yes ⏎ 2. no'), '1. yes …');
  assert.equal(pointerSentence('Use a.b and 1.5 here. Then more'), 'Use a.b and 1.5 here. …');
  assert.equal(pointerSentence('see <preserved-messages> here'), 'see &lt;preserved-messages> here', 'our tags are defused');
  const f = pointerFields(ch(relay(5717, 'Do you see it? yes', { extra: ', reply to 5713' }).replace('): Do', ') [forwarded from X]: Do')));
  assert.deepEqual({ ...f }, { when: '2026-11-23 23:11+05', msg: '5717', chat: '-1000000000001', label: 'message', sentence: 'Do you see it? …' });
});

test('a typed message (no msg number): "typed:" and the block\'s archive, no search term; time from the [hub] clock when no ts', () => {
  const t = `Follow the queue: ${'the scoring Job PR, the merges and the alert test, '.repeat(20)}`;
  const out = ownerPointers({ blocks: [block3(0, [typed(t)]), block3(10, []), block3(20, []), block3(30, [])], ownerMatch: OWNER, readFile: archiveOf({ [ARCH(0)]: [t] }) });
  assert.equal(out.blocks[0].items[0].text.split(' — ')[0].slice(0, 30), 'typed: Follow the queue: the s');
  assert.ok(out.blocks[0].items[0].text.endsWith(" — full text in this block's archive"));
  const hubOnly = `[hub] 23:11:29+05 (+3.7s) chat-inbox → me [tg] x: Example Persona [id 10000001] (msg 7, chat -1): ${LONG}`;
  assert.equal(pointerFields(ch(hubOnly)).when, '23:11:29+05');
});

test('the newest keepNewest blocks, unfolded blocks and messages not the owner\'s are never touched', () => {
  const own = ch(relay(1, LONG)), other = ch(relay(2, LONG).replace('[id 10000001]', '[id 5]'));
  const all = [own.text, other.text];
  const blocks = [block3(0, [own, other]), block3(10, [own], { folded: false }), block3(20, [own]), block3(30, [own]), block3(40, [own])];
  const out = ownerPointers({ blocks, keepNewest: 3, ownerMatch: OWNER, readFile: (p) => `x\n${all.join('\n')}\n${p}` });
  assert.deepEqual(out.blocks[0].items.slice(0, 2).map((it) => !!it.pointer), [true, false]);
  assert.equal(out.blocks[0].items[1], blocks[0].items[1]);
  for (const i of [1, 2, 3, 4]) assert.equal(out.blocks[i], blocks[i], `block ${i} untouched`);
  // keepNewest 0 converts block 2..4 too (folded), still never the unfolded one
  const zero = ownerPointers({ blocks, keepNewest: 0, ownerMatch: OWNER, readFile: (p) => `x\n${all.join('\n')}` });
  assert.equal(zero.blocks[1], blocks[1]);
  assert.equal(zero.stats.blocks, 4);
  // no ownerMatch: channel messages are nobody's, so nothing changes
  assert.equal(ownerPointers({ blocks, ownerMatch: null, readFile: () => all.join('\n') }).blocks, blocks);
});

test('fail safe: a missing archive or text not found in it keeps the message word for word, logged', () => {
  const a = ch(relay(11, LONG)), b = ch(relay(12, `${LONG} two`));
  const blocks = [block3(0, [a, b]), block3(10, [a]), block3(20, []), block3(30, []), block3(40, [])];
  const logs = [];
  // block 0's archive holds only message 11; block 1 has no archive file at all
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: archiveOf({ [ARCH(0)]: [a.text] }), log: (m) => logs.push(m) });
  assert.deepEqual(out.blocks[0].items.slice(0, 2).map((it) => !!it.pointer), [true, false]);
  assert.equal(out.blocks[0].items[1], blocks[0].items[1]);
  assert.equal(out.blocks[1], blocks[1]);
  assert.ok(logs.some((l) => /block 0 .*keeps 1 message\(s\) word for word: text not found in the archive \(#2 msg 12\)/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /block 1 .*keeps 1 message\(s\) word for word: archive not readable \(#1 msg 11\)/.test(l)), logs.join('\n'));
  // negative control: a near-copy (one character off) is not a match
  const near = ownerPointers({ blocks, ownerMatch: OWNER, readFile: () => a.text.slice(0, -2) });
  assert.equal(near.blocks, blocks);
});

test('a short message stays word for word: its pointer would be longer', () => {
  // a relayed "A" carries its ~250-char relay header, so even it gets a pointer; a short typed message does not
  const blocks = [block3(0, [typed('Tool loaded.'), ch(relay(3511, LONG)), ch(relay(3510, 'A'))]), block3(10, []), block3(20, []), block3(30, [])];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: () => blocks[0].items.slice(0, 3).map((it) => it.text).join('\n') });
  assert.deepEqual(out.blocks[0].items.slice(0, 3).map((it) => !!it.pointer), [false, true, true]);
  assert.equal(out.blocks[0].items[0], blocks[0].items[0]);
});

test('header: a converted folded block says its messages are one-line pointers; idempotent; consecutive pointers on adjacent lines', () => {
  const msgs = [ch(relay(1, LONG)), ch(relay(2, LONG)), typed('Tool loaded.'), ch(relay(4, LONG))];
  const blocks = [block3(0, msgs), block3(10, []), block3(20, []), block3(30, [])];
  const read = () => msgs.map((m) => m.text).join('\n');
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: read });
  const h = out.blocks[0].header;
  assert.ok(blocks[0].header.includes("user's own messages from it, word for word."));
  assert.ok(!h.includes("user's own messages from it, word for word."));
  assert.match(h, /Most are ONE-LINE POINTERS/);
  assert.match(h, /the full message, word for word, is in the Markdown file named by this block's archive=\nattribute/);
  for (const it of out.blocks[0].items.filter((x) => x.pointer)) assert.ok(!it.text.includes(ARCH(0)), 'the pointer does not repeat the path');
  assert.ok(h.endsWith(blocks[0].header.slice(blocks[0].header.indexOf(' The notes are only an OUTLINE'))), 'the rest of the folded header is kept');
  const r = renderStack([out.blocks[0]]);
  assert.match(r, /<preserved-messages>\n- \[#1\] [^\n]+\n- \[#2\] [^\n]+\n\n<user-message n=3>\nTool loaded\.\n<\/user-message>\n\n- \[#4\] [^\n]+\n<\/preserved-messages>/);
  validateBlocks(out.blocks);
  // a second pass changes nothing and returns the same array
  assert.equal(ownerPointers({ blocks: out.blocks, ownerMatch: OWNER, readFile: read }).blocks, out.blocks);
  // a header this code did not write is left alone
  const odd = { ...blocks[0], header: 'something else' };
  assert.equal(ownerPointers({ blocks: [odd, ...blocks.slice(1)], ownerMatch: OWNER, readFile: read }).stats.messages, 0);
});

test('validateBlocks: a pointer is one line on a numbered user or channel item', () => {
  const b = block3(0, [ch(relay(1, LONG))]);
  const bad = (it) => () => validateBlocks([{ ...b, items: [it] }]);
  assert.throws(bad({ kind: 'channel', n: 1, text: 'a\nb', pointer: true }), /pointer is one line/);
  assert.throws(bad({ kind: 'work-summary', text: 'a', pointer: true }), /pointer is one line/);
  assert.throws(bad({ kind: 'channel', n: 1, text: 'a', pointer: 'yes' }), /pointer is one line/);
  validateBlocks([{ ...b, items: [{ kind: 'channel', n: 1, text: 'a', pointer: true }] }]);
});

test('a folded merged block: each pointer names the part archive that holds the message', () => {
  const a = ch(relay(1, LONG)), b = ch(relay(2, `${LONG} other`));
  const archives = [{ turns: 'T0-T9', path: '/arch/p1.md' }, { turns: 'T10-T19', path: '/arch/p2.md' }];
  const blocks = [block3(0, [a, b], { archives }), block3(10, []), block3(20, []), block3(30, [])];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: archiveOf({ '/arch/p1.md': [a.text], '/arch/p2.md': [b.text] }) });
  assert.match(out.blocks[0].items[0].text, / — full text in this block's archive for T0-T9, search "msg 1"$/);
  assert.match(out.blocks[0].items[1].text, / — full text in this block's archive for T10-T19, search "msg 2"$/);
});

test('ownerPointersWithEnv: unset returns the same blocks; =1 reads COMPACT_OWNER_MATCH and COMPACT_FOLD_KEEP_NEWEST', () => {
  const saved = { ...process.env };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-'));
    const msg = relay(9, LONG);
    const f = path.join(dir, 'a.md');
    fs.writeFileSync(f, `x\n${msg}\n`);
    const b = foldBlock3({ header: 'h', layout: 2, attrs: { archive: f, turns: 'T0-T9' }, items: [{ kind: 'channel', n: 1, text: msg }, { kind: 'work-summary', first: 1, last: 1, text: NOTE }] });
    const blocks = [b, b];
    delete process.env.COMPACT_OWNER_POINTERS;
    process.env.COMPACT_OWNER_MATCH = OWNER;
    process.env.COMPACT_FOLD_KEEP_NEWEST = '1';
    assert.equal(ownerPointersWithEnv({ blocks }).blocks, blocks);
    process.env.COMPACT_OWNER_POINTERS = '0';
    assert.equal(ownerPointersWithEnv({ blocks }).blocks, blocks);
    process.env.COMPACT_OWNER_POINTERS = '1';
    const out = ownerPointersWithEnv({ blocks });
    assert.deepEqual(out.blocks.map((x) => !!x.items[0].pointer), [true, false]);
    process.env.COMPACT_FOLD_KEEP_NEWEST = 'x';
    assert.throws(() => ownerPointersWithEnv({ blocks }), /keepNewest must be a whole number/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// A real layout-3 chain through the Trigger: archives written by it, GLM stubbed.
async function chain({ dir, rounds, pointers = null, summaryBudget = 1, store = null, logs = [] }) {
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch() {
    const text = `Task: answer the questions.\n\n## Work\n${'- answered a question with detail. more words here\n'.repeat(40)}`;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  store ||= new RuleStore(path.join(dir, 'store'), () => {});
  const t = new Trigger({ store, archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0, log: (m) => logs.push(m),
    compact: (a) => compact({ ...a, glm, layout: 3, ownerMatch: OWNER, log: () => {} }),
    recompact: (a) => foldOldest({ ...a, keepNewest: 1 }), pointers, render: renderStack, summaryBudget });
  const u = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const a = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const body = (n) => { const m = [u('ctx'), a('md')]; for (let i = 0; i < n; i++) m.push(u(`QUESTION-${i} from the owner. ${'Some detail about what is wanted. '.repeat(12)}`), a(`answer ${i} ${'x'.repeat(2000)}`));
    return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m }; };
  let rule;
  for (const n of rounds) { rule = await t.onUsage('abc-1', { cache_read_input_tokens: 1e6 }, body(n)); assert.ok(rule, `compaction at ${n}`); }
  return { rule, store, logs };
}

test('trigger: blocks folded before pointers existed are converted at the next compaction, under budget too', async () => {
  const saved = { ...process.env };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-'));
    const first = await chain({ dir, rounds: [10, 20, 30, 40] });
    const old = first.rule.blocks;
    assert.ok(old.length >= 3 && old.slice(0, -1).every((b) => b.attrs.folded === '1'), 'folded blocks with word-for-word messages');
    assert.ok(old.slice(0, -1).every((b) => b.items.some((it) => it.kind === 'user' && !it.pointer)));
    process.env.COMPACT_OWNER_POINTERS = '1';
    process.env.COMPACT_FOLD_KEEP_NEWEST = '1';
    const logs = [];
    const { rule } = await chain({ dir, rounds: [50], store: first.store, pointers: ownerPointersWithEnv, summaryBudget: 1e9, logs });
    assert.ok(!logs.some((l) => /stacked summaries over budget/.test(l)), 'no fold ran: the stack was under budget');
    assert.ok(logs.some((l) => /owner pointers: \d+ message\(s\) in \d+ folded block\(s\) -> one line each/.test(l)), logs.join('\n'));
    const folded = rule.blocks.filter((b) => b.attrs.folded === '1');
    assert.ok(folded.length >= 3);
    for (const b of folded) {
      const users = b.items.filter((it) => it.kind === 'user');
      assert.ok(users.length && users.every((it) => it.pointer === true), 'every owner message in a folded block is a pointer');
      const file = fs.readFileSync(b.attrs.archive, 'utf8');
      for (const it of users) {
        const q = /typed: (QUESTION-\d+ from the owner\.)/.exec(it.text);
        assert.ok(q && file.includes(q[1]), it.text);
        assert.ok(it.text.endsWith(" — full text in this block's archive") && !it.text.includes(b.attrs.archive));
      }
    }
    // the newest block keeps its messages word for word
    assert.ok(rule.blocks.at(-1).items.filter((it) => it.kind === 'user').every((it) => !it.pointer));
    assert.equal(rule.summary.endsWith(renderStack(rule.blocks)), true);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('trigger: with COMPACT_OWNER_POINTERS unset the hook changes nothing (byte-identical blocks to no hook)', async () => {
  const saved = { ...process.env };
  try {
    delete process.env.COMPACT_OWNER_POINTERS;
    process.env.COMPACT_FOLD_KEEP_NEWEST = '1';
    const withHook = await chain({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-')), rounds: [10, 20, 30, 40], pointers: ownerPointersWithEnv });
    const without = await chain({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-')), rounds: [10, 20, 30, 40] });
    // archive paths carry the temp dir; compare with it masked
    const norm = (r) => JSON.stringify(r.blocks).replace(/pc-opob-[A-Za-z0-9]+/g, 'D');
    assert.equal(norm(withHook.rule), norm(without.rule));
    assert.ok(!withHook.logs.some((l) => /owner pointers/.test(l)));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('trigger: a pointer hook that throws is logged and the compaction goes on with the blocks as they were', async () => {
  const logs = [];
  const { rule } = await chain({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-')), rounds: [10, 20], logs, pointers: () => { throw new Error('boom'); } });
  assert.ok(rule.blocks.length >= 2);
  assert.ok(logs.some((l) => /ALARM .*owner pointers failed \(boom\); blocks kept as they were/.test(l)));
});

// Codex round 1 findings
test('r1 #5: a typed message that mentions "(msg 42, chat -99):" is still "typed", no search term; leading blank lines skipped', () => {
  const t = `About the earlier request (msg 42, chat -99): ${'please redo it with the new numbers and check again. '.repeat(6)}`;
  const f = pointerFields(typed(t));
  assert.equal(f.msg, null);
  assert.equal(f.label, 'typed');
  assert.ok(f.sentence.startsWith('About the earlier request (msg 42, chat -99): please redo it'));
  assert.equal(pointerFields(typed('\n\n  Hello there. More')).sentence, 'Hello there. …');
});

test('r1 #2: a long whitespace run or a long relay-like first line is handled in linear time', () => {
  const t0 = performance.now();
  pointerSentence(`a${' '.repeat(200_000)}b`);
  pointerFields(ch(`[hub] 23:11:29+05 x ${'(msg 1, chat 2 '.repeat(20_000)}`));
  pointerFields(ch(`<channel source="w" ts="2026-11-23T18:11:33Z">\n[hub] 23:11:29+05 → me: hi${' '.repeat(200_000)}x`));
  assert.ok(performance.now() - t0 < 1000, `${performance.now() - t0} ms`);
});

test('r1 #4: a block with only short messages reads no archive', () => {
  let reads = 0;
  const blocks = [block3(0, [typed('Tool loaded.'), typed('ok')]), block3(10, []), block3(20, []), block3(30, [])];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: () => { reads++; return 'Tool loaded.\nok'; } });
  assert.equal(reads, 0);
  assert.equal(out.blocks, blocks);
});

test('r1 #8: a part name with a line separator keeps the message word for word', () => {
  const msg = relay(5, LONG);
  const odd = block3(0, [ch(msg)], { archives: [{ turns: 'T0\u2028T9', path: '/a.md' }, { turns: 'T10-T19', path: '/b.md' }] });
  const out = ownerPointers({ blocks: [odd, block3(10, []), block3(20, []), block3(30, [])], ownerMatch: OWNER, readFile: () => msg });
  assert.equal(out.blocks[0], odd);
});

test('r1 #9: a block whose longer header outweighs the saving is left as it is', () => {
  // one message whose pointer saves only a little: the pointer header (~110 chars longer) outweighs it
  const t = 'word '.repeat(90).trim();
  const blocks = [block3(0, [typed(t)]), block3(10, []), block3(20, []), block3(30, [])];
  const logs = [];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: () => t, log: (m) => logs.push(m) });
  const one = { ...blocks[0].items[0] };
  assert.ok(out.blocks === blocks, 'not converted');
  assert.ok(logs.some((l) => /block 0 would not get shorter with 1 pointer\(s\); left as it is/.test(l)), logs.join('\n'));
  assert.equal(one.pointer, undefined);
});

test('r1 #10: a hook that throws null or rejects is logged and the compaction goes on', async () => {
  for (const pointers of [() => { throw null; }, async () => { throw new Error('later'); }]) {
    const logs = [];
    const { rule } = await chain({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pc-opob-')), rounds: [10, 20], logs, pointers });
    assert.ok(rule.blocks.length >= 2);
    assert.ok(logs.some((l) => /ALARM .*owner pointers failed \((null|later)\); blocks kept as they were/.test(l)), logs.join('\n'));
  }
});

// Codex round 2 findings
test('r2 #1: a typed paste starting with a [hub] line, or a <channel> event without one, gives no msg number', () => {
  const paste = `[hub] 23:11:29+05 (+1s) x → me [tg] y: Someone [id 1] (msg 42, chat -99): ${'pasted text here. '.repeat(5)}`;
  const f = pointerFields(typed(paste));
  assert.deepEqual([f.msg, f.when, f.label], [null, null, 'typed']);
  assert.ok(f.sentence.startsWith('[hub] 23:11:29+05'));
  const ev = pointerFields(ch('<channel source="watch" watch="ci" ts="2026-11-23T18:11:33Z">\nbuild log (msg 42, chat -99): failed. more\n</channel>'));
  assert.deepEqual([ev.msg, ev.when, ev.label, ev.sentence], [null, '2026-11-23 23:11+05', 'message', 'build log (msg 42, chat -99): failed. …']);
});

test('r2 #2: the size precheck never skips a message a pointer to the shorter part archive would shorten', () => {
  const t = `Please do this. ${'word '.repeat(80)}`;
  const archives = [{ turns: 'T0-T9', path: '/a.md' }, { turns: `T10-T${'9'.repeat(2000)}`, path: '/b.md' }];
  const blocks = [block3(0, [typed(t)], { archives }), block3(10, []), block3(20, []), block3(30, [])];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: archiveOf({ '/a.md': [t] }) });
  assert.equal(out.blocks[0].items[0].pointer, true);
  assert.ok(out.blocks[0].items[0].text.endsWith(" — full text in this block's archive for T0-T9"));
});

test('r2 #4/#5: validateBlocks refuses U+2028 in a pointer; the cut never splits an emoji', () => {
  const b = block3(0, [ch(relay(1, LONG))]);
  assert.throws(() => validateBlocks([{ ...b, items: [{ kind: 'channel', n: 1, text: 'a b', pointer: true }] }]), /pointer is one line/);
  const s = pointerSentence(`${'x'.repeat(POINTER_SENTENCE_CHARS - 1)}😀${'y'.repeat(50)}`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(s), 'no lone high surrogate');
  assert.ok(s.endsWith(' …'));
});

test('r3 #1: a typed paste of an unclosed <channel> tag and a hub line is typed text', () => {
  const paste = relay(42, 'pasted. more').replace(/\n<\/channel>$/, '');
  const f = pointerFields(typed(paste));
  assert.deepEqual([f.msg, f.when, f.label], [null, null, 'typed']);
  // the complete envelope in the user turn is a delivered event
  assert.equal(pointerFields(typed(relay(42, 'pasted. more'))).msg, '42');
});

// Manager decision on point 2: the block names its archive (archive=), so the pointer does not repeat the path
test('the tail names the block archive, not its path: a message between the short and the full-path pointer is converted', () => {
  // word for word it is longer than a pointer with the short tail, shorter than one that repeats the 127-char path
  const t = `Check the queue. ${'more words '.repeat(7)}`.trim();
  const it = { kind: 'user', text: t };
  const blocks = [block3(0, Array.from({ length: 6 }, () => it)), block3(10, []), block3(20, []), block3(30, [])];
  const verbatim = `<user-message n=1>\n${t}\n</user-message>`.length;
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: () => t });
  const p = out.blocks[0].items[0];
  assert.equal(p.pointer, true);
  assert.equal(p.text, "typed: Check the queue. … — full text in this block's archive");
  const withPath = pointerLine(p).replace(" — full text in this block's archive", ` — full text: ${ARCH(0)}`);
  assert.ok(pointerLine(p).length < verbatim && withPath.length > verbatim, `only the short tail makes it shorter (${pointerLine(p).length} < ${verbatim} < ${withPath.length})`);
});

// Codex round 5 findings
test('r5 #1: a merge carries a pointer from a single-archive block naming that part; the merged header says so', async () => {
  const msgs = [ch(relay(1, LONG)), ch(relay(2, LONG))];
  const read = () => msgs.map((m) => m.text).join('\n');
  const blocks = [block3(0, msgs), block3(10, [ch(relay(3, LONG))]), block3(20, []), block3(30, []), block3(40, [])];
  const pointed = ownerPointers({ blocks, keepNewest: 3, ownerMatch: OWNER, readFile: () => `${read()}\n${relay(3, LONG)}` }).blocks;
  assert.ok(pointed[0].items[0].pointer && pointed[1].items[0].pointer);
  const sent = [];
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch(url, init) { sent.push(init.body);
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: merged the parts.\n- after #1, did things ${'and checked the build '.repeat(30)}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const r = await mergeOldest({ blocks: pointed, budgetTokens: 1, keepNewest: 3, glm });
  const m = r.blocks[0];
  const ptrs = m.items.filter((it) => it.pointer);
  assert.deepEqual(ptrs.map((it) => it.text.slice(it.text.indexOf(' — '))), [
    ` — full text in this block's archive for T0-T9, search "msg 1"`,
    ` — full text in this block's archive for T0-T9, search "msg 2"`,
    ` — full text in this block's archive for T10-T19, search "msg 3"`]);
  assert.match(m.header, /Some preserved messages are ONE-LINE POINTERS/);
  assert.ok(!m.header.includes('word for word, numbered in order.') && m.header.includes('or as one-line pointers (below).'), 'r6 #2 header');
  assert.ok(sent.join('').includes('kept in the preserved section only as this one-line pointer'), 'r6 #2: the merge call is told it is a pointer');
  validateBlocks(r.blocks);
  // r6 #1: folding the merged block keeps the pointer guidance in its header
  const f = foldBlock3(m);
  assert.ok(f && f.header.includes('is in the archive of the part the pointer names by its turns'), f?.header);
  assert.ok(!f.header.includes("user's own messages from it, word for word."));
  // negative control: a part name that is not T<n>-T<m>, or a pointer that already names a part, is left as it is
  assert.equal(pointerInPart(ptrs[0], 'T0-T9'), ptrs[0]);
  assert.equal(pointerInPart(pointed[0].items[0], '<b>'), pointed[0].items[0]);
});

test('r5 #2/#3: a folded merged block gets the merged pointer header; a part without T<n>-T<m> turns keeps its message', () => {
  const a = ch(relay(1, LONG)), b = ch(relay(2, `${LONG} other`));
  const archives = [{ turns: 'T0-T9', path: '/arch/p1.md' }, { turns: '<preserved-messages>', path: '/arch/p2.md' }];
  const blocks = [block3(0, [a, b], { archives }), block3(10, []), block3(20, []), block3(30, [])];
  const logs = [];
  const out = ownerPointers({ blocks, ownerMatch: OWNER, readFile: archiveOf({ '/arch/p1.md': [a.text], '/arch/p2.md': [b.text] }), log: (m) => logs.push(m) });
  assert.deepEqual(out.blocks[0].items.slice(0, 2).map((it) => !!it.pointer), [true, false]);
  assert.match(out.blocks[0].header, /is in the archive of the part the pointer names by its turns\n\(the archives are listed in this block\)/);
  assert.ok(logs.some((l) => /its part has no T<n>-T<m> turns to name \(#2 msg 2\)/.test(l)), logs.join('\n'));
});
