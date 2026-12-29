// Folding old layout-3 blocks (design decision): no model call, the owner's messages exact.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { outlineNote, foldBlock3, foldOldest, recompactWithEnv, renderStack, FOLD_POINT_CHARS } from '../src/compactor.mjs';

const NOTE = `Task: Ship the release. This stretch: merged PR 34 and verified it live.

## Merged
- PR 34 merged at 1abc705d0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a03. Codex said "fine. really" on 5be3964.
  - a nested detail that goes
- Shipped beaconry-api.v2 to 2 nodes; 0 retries.
Some prose under the heading that goes.

## Open
* Wait for the Job PR.`;

const block3 = (n, note = NOTE, owner = [`Example Persona [id 10000001] message ${n}`]) => ({
  // a layout-3 header is ~1,400 chars
  header: 'h'.repeat(1400), layout: 2, attrs: { archive: `/arch/${n}.md`, turns: `T${n}-T${n + 9}` }, recompacted: 0,
  items: [...owner.map((t, i) => ({ kind: 'channel', n: i + 1, text: t })), { kind: 'work-summary', first: 1, last: owner.length, text: note }],
});

test('outlineNote: the lead paragraph, the headings and the first sentence of each top-level point', () => {
  assert.equal(outlineNote(NOTE), [
    'Task: Ship the release. This stretch: merged PR 34 and verified it live.',
    '', '## Merged',
    '- PR 34 merged at 1abc705d0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a03.',
    '- Shipped beaconry-api.v2 to 2 nodes;',
    '', '## Open',
    '- Wait for the Job PR.',
  ].join('\n'));
});

test('outlineNote: a long point is cut at a space, never inside a name or a hash', () => {
  const hash = 'f'.repeat(64);
  const long = `- ${'word '.repeat(37)}${hash} tail and more words`;
  const out = outlineNote(`lead\n\n${long}`).split('\n')[1];
  assert.ok(out.length <= FOLD_POINT_CHARS + 4, out);
  assert.ok(out.endsWith(' …'));
  for (const tok of out.slice(2).split(' ')) assert.ok(tok === '…' || tok === 'word' || tok === hash, `split token ${tok}`);
  // one token longer than the limit is kept whole
  const huge = 'x'.repeat(FOLD_POINT_CHARS + 50);
  assert.equal(outlineNote(`lead\n\n- ${huge} end`).split('\n')[1], `- ${huge} …`);
});

test('foldBlock3: owner messages carried by reference, notes outlined, marked folded; idempotent', () => {
  const b = block3(10);
  const f = foldBlock3(b);
  assert.ok(f);
  assert.equal(f.attrs.folded, '1');
  assert.equal(f.attrs.archive, '/arch/10.md');
  assert.equal(f.items[0], b.items[0]);
  assert.equal(f.items[1].text, outlineNote(NOTE));
  assert.ok(renderStack([f]).length < renderStack([b]).length);
  assert.equal(foldBlock3(f), null, 'a folded block is not folded again');
  assert.equal(b.attrs.folded, undefined, 'the input block is not changed');
});

test('foldBlock3: a block without an archive (layout 2, layout 1) is not folded', () => {
  const b = block3(10);
  assert.equal(foldBlock3({ ...b, attrs: {} }), null);
  assert.equal(foldBlock3({ ...b, layout: undefined }), null);
});

test('foldOldest: oldest first, stops once under budget, never the newest keepNewest', () => {
  const big = `${NOTE}\n${'- another point with words. and more\n'.repeat(80)}`;
  const blocks = [0, 1, 2, 3, 4, 5].map((n) => block3(n * 10, big));
  const all = foldOldest({ blocks, budgetTokens: 1, keepNewest: 2 });
  assert.equal(all.stats.foldedBlocks, 4);
  assert.deepEqual(all.blocks.map((b) => !!b.attrs.folded), [true, true, true, true, false, false]);
  assert.equal(all.blocks[5], blocks[5]);
  // a budget the stack meets after two folds folds exactly two
  const one = foldBlock3(blocks[0]);
  const target = Math.ceil(renderStack([one, foldBlock3(blocks[1]), ...blocks.slice(2)]).length / 3.5);
  const two = foldOldest({ blocks, budgetTokens: target, keepNewest: 2 });
  assert.deepEqual(two.blocks.map((b) => !!b.attrs.folded), [true, true, false, false, false, false]);
  // already under budget: the same array back
  assert.equal(foldOldest({ blocks, budgetTokens: 10_000_000 }).blocks, blocks);
});

test('foldOldest: every owner message is still in the rendered stack, byte for byte', () => {
  const owner = ['Example Persona [id 10000001]: keep "this" <exactly> & as typed ⏎ two', 'second\n  indented'];
  const blocks = [block3(0, NOTE, owner), block3(10), block3(20), block3(30)];
  const out = renderStack(foldOldest({ blocks, budgetTokens: 1, keepNewest: 1 }).blocks);
  for (const t of owner) assert.ok(out.includes(`\n${t}\n`), t);
});

test('recompactWithEnv: folds with no GLM key and no model call unless COMPACT_RECOMPACT_GLM=1', async () => {
  const saved = { ...process.env };
  try {
    delete process.env.GLM_API_KEY;
    delete process.env.COMPACT_RECOMPACT_GLM;
    process.env.COMPACT_FOLD_KEEP_NEWEST = '1';
    const blocks = [block3(0), block3(10), block3(20)];
    const out = await recompactWithEnv({ blocks, budgetTokens: 1 });
    assert.deepEqual(out.blocks.map((b) => !!b.attrs.folded), [true, true, false]);
    process.env.COMPACT_RECOMPACT_GLM = '1';
    await assert.rejects(recompactWithEnv({ blocks, budgetTokens: 1 }), /GLM_API_KEY not set/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('trigger, layout 3: chained compactions fold the old blocks; every message the user typed survives exactly once', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { compact } = await import('../src/compactor.mjs');
  const { RuleStore, Trigger } = await import('../src/trigger.mjs');
  const { applyRule, matchRule } = await import('../src/substitute.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-fold-'));
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch() {
    const text = `Task: answer the questions.\n\n## Work\n${'- answered a question with detail. more words here\n'.repeat(40)}`;
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const store = new RuleStore(path.join(dir, 'store'), () => {});
  const logs = [];
  const t = new Trigger({ store, archiveDir: path.join(dir, 'archive'), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0, log: (m) => logs.push(m),
    compact: (a) => compact({ ...a, glm, layout: 3, ownerMatch: '\\[id 10000001\\]', log: () => {} }),
    recompact: (a) => foldOldest({ ...a, keepNewest: 1 }), render: renderStack, summaryBudget: 1 });
  const u = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
  const a = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const body = (n) => { const m = [u('ctx'), a('md')]; for (let i = 0; i < n; i++) m.push(u(`QUESTION-${i} from the owner`), a(`answer ${i} ${'x'.repeat(2000)}`));
    return { metadata: { user_id: JSON.stringify({ session_id: 'abc-1' }) }, tools: [{}], messages: m }; };
  let rule;
  for (const n of [10, 20, 30, 40]) { rule = await t.onUsage('abc-1', { cache_read_input_tokens: 1e6 }, body(n)); assert.ok(rule, `compaction at ${n}`); }
  assert.ok(rule.blocks.length >= 3);
  assert.deepEqual(rule.blocks.map((b) => !!b.attrs.folded), rule.blocks.map((_, i) => i < rule.blocks.length - 1));
  assert.ok(logs.some((l) => /\(\d+ folded\)/.test(l)), 'the budget path ran');
  const last = body(40);
  const fwd = JSON.stringify(applyRule(last.messages, matchRule(last.messages, store.rules('abc-1'))));
  for (let i = 0; i < 40; i++) assert.equal(fwd.split(`QUESTION-${i} from the owner`).length - 1, 1, `QUESTION-${i} exactly once`);
});

// Codex round 50 findings
test('outlineNote: a dot or a space inside a quoted or `code` name is not a cut (r50 #2)', () => {
  assert.equal(outlineNote('lead\n\n- Updated `docs/01. Overview.md` and checked links. Then more.'),
    'lead\n- Updated `docs/01. Overview.md` and checked links.');
  assert.equal(outlineNote('lead\n\n- Codex said "It\'s clean. You\'re good to merge." on 5be3964. Then merged.'),
    'lead\n- Codex said "It\'s clean. You\'re good to merge." on 5be3964.');
  const name = `\`${'dir/'.repeat(10)}my file name.md\``;
  const out = outlineNote(`lead\n\n- ${'word '.repeat(30)}${name} ${'more '.repeat(20)}`).split('\n')[1];
  assert.ok(out.includes(name) || !out.includes('`'), `a quoted name is kept whole or left out: ${out}`);
});

test('outlineNote: a note without blank lines keeps every heading and point (r50 #3)', () => {
  assert.equal(outlineNote('Task: x. This stretch: y.\n## Work\n- one. a\n- two; b\n## Open\n- three'),
    'Task: x. This stretch: y.\n\n## Work\n- one.\n- two;\n\n## Open\n- three');
  assert.equal(outlineNote('## Only\n- a point'), '## Only\n- a point');
});

test('outlineNote: a space right before the limit is used, so a point never runs past it (r50 #4)', () => {
  const out = outlineNote(`lead\n\n- ${'a'.repeat(FOLD_POINT_CHARS - 1)} ${'b'.repeat(1000)}`).split('\n')[1];
  assert.equal(out, `- ${'a'.repeat(FOLD_POINT_CHARS - 1)} …`);
});

test('foldOldest / recompactWithEnv: a bad keepNewest is refused, never read as 0 or infinity (r50 #1)', async () => {
  const blocks = [block3(0), block3(10), block3(20)];
  for (const bad of [-1, -Infinity, Infinity, NaN, 1.5]) assert.throws(() => foldOldest({ blocks, budgetTokens: 1, keepNewest: bad }), /keepNewest/);
  const saved = process.env.COMPACT_FOLD_KEEP_NEWEST;
  try {
    for (const bad of ['-1', '-Infinity', 'x', '1.5']) {
      process.env.COMPACT_FOLD_KEEP_NEWEST = bad;
      await assert.rejects(recompactWithEnv({ blocks, budgetTokens: 1 }), /keepNewest/);
    }
    for (const unset of ['', ' ']) {
      process.env.COMPACT_FOLD_KEEP_NEWEST = unset;
      const out = await recompactWithEnv({ blocks: [...blocks, block3(30)], budgetTokens: 1 });
      assert.deepEqual(out.blocks.map((b) => !!b.attrs.folded), [true, false, false, false], 'empty means the default 3');
    }
  } finally { if (saved === undefined) delete process.env.COMPACT_FOLD_KEEP_NEWEST; else process.env.COMPACT_FOLD_KEEP_NEWEST = saved; }
});

test('outlineNote: double-backtick spans are guarded, and spaces inside the lead are kept (r51)', () => {
  assert.equal(outlineNote('lead\n\n- Updated ``docs/01. Overview.md`` and checked. More.'), 'lead\n- Updated ``docs/01. Overview.md`` and checked.');
  assert.equal(outlineNote('lead\n\n- Ran ``echo `x`. done`` then. More.'), 'lead\n- Ran ``echo `x`. done`` then.');
  assert.equal(outlineNote('Task: update `docs/My  Notes.md`.\n  second line\n\n- p'), 'Task: update `docs/My  Notes.md`. second line\n- p');
});

test('outlineNote: an escaped quote does not close a quoted span (r52)', () => {
  assert.equal(outlineNote('lead\n\n- Ran "cp \\"docs/01. Overview.md\\" docs/index.md" successfully. More.'),
    'lead\n- Ran "cp \\"docs/01. Overview.md\\" docs/index.md" successfully.');
});

test('GitHub Codex P2: a point whose first sentence wraps keeps its continuation; nested points stay out', () => {
  assert.equal(outlineNote('Task: t.\n- Deploy only after\n  the owner approves the production migration. Then more.\n  - nested detail\n- next'),
    'Task: t.\n- Deploy only after the owner approves the production migration.\n- next');
});
