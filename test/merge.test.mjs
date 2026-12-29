// The merge layer (design decision): past the summary budget, ONE GLM call merges
// every layout-3 block but the newest few into one block; owner messages, skills and archive paths are carried.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeOldest, recompactWithEnv, resetGlmFallback, renderStack, validateBlocks, foldBlock3, archivesOf, skillsOf, estTokens } from '../src/compactor.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const skill = (name, body) => `Base directory for this skill: /w/.claude/skills/${name}\n\n# ${name}\n\n${body}`;
const TG1 = skill('telegram', 'Telegram v1.'), TG2 = skill('telegram', 'Telegram v2.'), CS = skill('codex-subagent', 'Codex rules.');
const ARCH = (i) => `/home/u/.local/share/proxy-compacter/archive/s/00${i}00-00${i}99-abcdef${i}.md`;
// a layout-3 block as compact() stores it: owner messages, one work summary, maybe skills
function block3(i, { owner = [], skills = [], notes } = {}) {
  const items = owner.map((text, k) => ({ kind: k % 2 ? 'channel' : 'user', n: k + 1, text }));
  items.push({ kind: 'work-summary', text: notes ?? `Task: part ${i}.\n- worked on /srv/app/part${i}.js ${'and checked the build '.repeat(120)}`, ...(owner.length ? { first: 1, last: owner.length } : {}) });
  for (const s of skills) items.push({ kind: 'skill', text: s, name: s.split('\n')[0].split('/').pop() });
  return { header: 'H3', layout: 2, attrs: { archive: ARCH(i), turns: `T${i}00-T${i}99` }, recompacted: 0, items };
}
const stack = () => [
  block3(1, { owner: ['[id 10000001] first owner message, exact.', '[id 10000001] channel owner note'], skills: [TG1] }),
  block3(2, { owner: ['second owner message   with  spacing\nand a line'], skills: [CS] }),
  block3(3, { skills: [TG2] }),
  block3(4), block3(5), block3(6),
];
const okGlm = (calls = [], text = `Task: merged work on the app.\n- after #1, worked on /srv/app/part1.js and /srv/app/part2.js ${'then the build '.repeat(40)}`) => ({
  baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1,
  async fetch(url, init) { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } }; } }; },
});

test('mergeOldest: every block but the newest 3 becomes ONE block from ONE call; owner messages exact, skills and archives carried', async () => {
  const blocks = stack();
  const calls = [];
  const before = renderStack(blocks).length;
  const r = await mergeOldest({ blocks, budgetTokens: 1000, keepNewest: 3, glm: okGlm(calls) });
  assert.equal(calls.length, 1, 'one GLM call');
  assert.equal(r.blocks.length, 4, '3 merged into 1, newest 3 untouched');
  assert.deepEqual(r.blocks.slice(1), blocks.slice(3), 'the newest blocks are the same objects');
  const m = r.blocks[0];
  validateBlocks(r.blocks);
  const owner = m.items.filter((it) => it.kind === 'user' || it.kind === 'channel');
  assert.deepEqual(owner.map((it) => it.text), ['[id 10000001] first owner message, exact.', '[id 10000001] channel owner note', 'second owner message   with  spacing\nand a line']);
  assert.deepEqual(owner.map((it) => it.n), [1, 2, 3], 'renumbered in order');
  assert.ok(owner.every((it, k) => it === blocks[k < 2 ? 0 : 1].items[k < 2 ? k : 0] || it.text === blocks[k < 2 ? 0 : 1].items[k < 2 ? k : 0].text));
  assert.deepEqual(archivesOf(m), [1, 2, 3].map((i) => ({ turns: `T${i}00-T${i}99`, path: ARCH(i) })));
  const rendered = renderStack([m]);
  for (const i of [1, 2, 3]) assert.ok(rendered.includes(ARCH(i)), `archive ${i} reachable in the text`);
  assert.match(rendered, /MERGES 3 earlier summary blocks/);
  assert.equal(m.attrs.merged, '3');
  assert.equal(m.attrs.turns, 'T100-T399');
  assert.deepEqual(skillsOf([m]).map((k) => k.text), [CS, TG2], 'latest copy of each skill, older copy dropped');
  assert.ok(renderStack(r.blocks).length < before);
  assert.ok(r.stats.merged === 3 && r.stats.glmCalls === 1);
  assert.equal(r.stats.glmAttempts, calls.length, 'every attempt is counted');
  // the material the model got: every old note, in order, with the owner messages marked by their new numbers
  const sent = JSON.stringify(calls[0].messages);
  assert.ok(sent.indexOf('part 1.') < sent.indexOf('part 2.') && sent.indexOf('part 2.') < sent.indexOf('part 3.'));
  assert.ok(sent.includes('[#3:'), 'owner message 1 of block 2 is #3 now');
  assert.ok(!sent.includes('part 4.'), 'the kept newest blocks are not material');
});

test('mergeOldest: the budget is met on a stack whose notes dominate', async () => {
  const blocks = Array.from({ length: 8 }, (_, i) => block3(i + 1));
  const budget = 3000;
  assert.ok(estTokens(renderStack(blocks)) > budget);
  const r = await mergeOldest({ blocks, budgetTokens: budget, keepNewest: 3, glm: okGlm() });
  assert.ok(estTokens(renderStack(r.blocks)) <= budget, `${estTokens(renderStack(r.blocks))} > ${budget}`);
});

test('mergeOldest: recursive - a merged block is an ordinary old block the next time; its archives and owner messages carry on', async () => {
  const r1 = await mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm: okGlm() });
  const grown = [...r1.blocks, block3(7, { owner: ['third owner message'] }), block3(8), block3(9), block3(10)];
  const calls = [];
  const r2 = await mergeOldest({ blocks: grown, budgetTokens: 1000, keepNewest: 3, glm: okGlm(calls) });
  assert.equal(r2.blocks.length, 4);
  const m = r2.blocks[0];
  assert.deepEqual(archivesOf(m).map((a) => a.turns), ['T100-T199', 'T200-T299', 'T300-T399', 'T400-T499', 'T500-T599', 'T600-T699', 'T700-T799']);
  assert.equal(m.attrs.merged, '7');
  assert.deepEqual(m.items.filter((it) => it.kind === 'user' || it.kind === 'channel').map((it) => [it.n, it.text.slice(0, 20)]),
    [[1, '[id 10000001] first '], [2, '[id 10000001] channe'], [3, 'second owner message'], [4, 'third owner message']]);
  assert.equal(m.items.filter((it) => it.archiveList).length, 1, 'one archive list, not one per round');
  assert.ok(!JSON.stringify(calls[0].messages).includes('Archives of the'), 'the list is carried, not sent as notes');
  validateBlocks(r2.blocks);
});

test('mergeOldest: a folded merged block keeps every archive path', async () => {
  const r = await mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm: okGlm() });
  const f = foldBlock3(r.blocks[0]);
  const text = renderStack([f ?? r.blocks[0]]);
  for (const i of [1, 2, 3]) assert.ok(text.includes(ARCH(i)));
});

test('mergeOldest: any failure throws and leaves nothing behind (HTTP error, unusable answer, timeout)', async () => {
  const blocks = stack();
  const snapshot = JSON.stringify(blocks);
  const http500 = { ...okGlm(), async fetch() { return { ok: false, status: 500, async text() { return 'boom'; }, headers: new Map() }; } };
  await assert.rejects(mergeOldest({ blocks, budgetTokens: 1000, glm: http500 }), /GLM HTTP 500/);
  await assert.rejects(mergeOldest({ blocks, budgetTokens: 1000, glm: okGlm([], 'tiny') }), /starved|unusable/i);
  const hang = { ...okGlm(), async fetch(url, init) { return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))); } };
  await assert.rejects(mergeOldest({ blocks, budgetTokens: 1000, glm: hang, glmTimeoutMs: 50 }), /exceeded 50ms|failed after/);
  assert.equal(JSON.stringify(blocks), snapshot, 'input untouched');
});

test('mergeOldest: a name the notes spell differently is logged, never corrected or dropped: one call, the merge as written', async () => {
  const good = `Task: merged work on the app.\n- worked on /srv/app/part1.js ${'then the build '.repeat(40)}`;
  const calls = [];
  const logs = [];
  const r = await mergeOldest({ blocks: stack(), budgetTokens: 1000, keepNewest: 3, glm: { ...okGlm(calls, `${good}\n- also touched /srv/app/part9.js`), attempts: 2 }, log: (m) => logs.push(m) });
  assert.equal(calls.length, 1, 'no correction round');
  const note = r.blocks[0].items.find((it) => it.kind === 'work-summary').text;
  assert.ok(note.includes('- also touched /srv/app/part9.js') && note.includes('part1.js'), 'kept as written');
  assert.equal(r.stats.prunedLines, undefined);
  assert.ok(logs.some((l) => /checks \(log only, notes kept as written\): identifiers 1 \(1 path; would flag "\/srv\/app\/part9\.js", nearest "\/srv\/app\/part[1-3]\.js"\); attribution not checked/.test(l)), logs.join('\n'));
});

test('mergeOldest: under budget or fewer than 2 old layout-3 blocks: no call', async () => {
  const calls = [];
  const r = await mergeOldest({ blocks: stack(), budgetTokens: 1e9, glm: okGlm(calls) });
  assert.equal(calls.length, 0);
  assert.equal(r.stats.merged, 0);
  const legacy = { header: 'H2', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'old layout 2' }] };
  await assert.rejects(mergeOldest({ blocks: [legacy, block3(1), block3(2), block3(3), block3(4)], budgetTokens: 10, glm: okGlm(calls) }), /only 1 old layout-3 block\(s\) in a row/);
  assert.equal(calls.length, 0);
  // an older layout-2 block stays in front, untouched
  const r2 = await mergeOldest({ blocks: [legacy, ...stack()], budgetTokens: 10, glm: okGlm(calls) });
  assert.equal(r2.blocks[0], legacy);
  assert.equal(r2.blocks.length, 5);
});

test('mergeOldest: a mixed stack merges the newest run of 2+ archived blocks, everything else in order (Codex r7)', async () => {
  const legacy = { header: 'H2', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'old layout 2 '.repeat(50) }] };
  const [A, B, D, N] = [block3(1), block3(2), block3(4), block3(5)];
  const r = await mergeOldest({ blocks: [A, B, legacy, D, N], budgetTokens: 10, keepNewest: 1, glm: okGlm() });
  assert.equal(r.blocks.length, 4);
  assert.deepEqual(archivesOf(r.blocks[0]).map((a) => a.turns), ['T100-T199', 'T200-T299']);
  assert.deepEqual(r.blocks.slice(1), [legacy, D, N]);
});

test('mergeOldest: a merge that would not shrink the stack is refused (the caller folds) (Codex r7)', async () => {
  const tiny = (i) => block3(i, { notes: `Task: ${i}.` });
  await assert.rejects(mergeOldest({ blocks: [tiny(1), tiny(2), block3(3), block3(4), block3(5)], budgetTokens: 10, keepNewest: 3, glm: okGlm() }), /would not shrink/);
});

test('recompactWithEnv: COMPACT_MERGE=1 merges; on GLM failure it folds instead, logged; off by default', async (t) => {
  const keys = ['COMPACT_MERGE', 'GLM_API_KEY', 'GLM_BASE_URL', 'COMPACT_FOLD_KEEP_NEWEST', 'COMPACT_MERGE_ATTEMPTS', 'GLM_MODEL', 'GLM_FALLBACK_MODEL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  delete process.env.GLM_MODEL; delete process.env.GLM_FALLBACK_MODEL;
  t.after(() => { globalThis.fetch = realFetch; resetGlmFallback(); for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  let calls = 0, lastBody = null;
  globalThis.fetch = async (url, init) => { calls++; lastBody = JSON.parse(init.body); return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: merged.\n- worked on /srv/app/part1.js ${'more '.repeat(80)}` }], stop_reason: 'end_turn', usage: {} }; } }; };
  process.env.GLM_API_KEY = 'k'; process.env.GLM_BASE_URL = 'https://stub.invalid';
  delete process.env.COMPACT_MERGE;
  const off = await recompactWithEnv({ blocks: stack(), budgetTokens: 1000 });
  assert.equal(calls, 0, 'off by default: no GLM call');
  assert.equal(off.blocks.length, 6, 'folded, not merged');
  process.env.COMPACT_MERGE = '1';
  const on = await recompactWithEnv({ blocks: stack(), budgetTokens: 1000 });
  assert.equal(calls, 1);
  assert.equal(on.blocks.length, 4);
  assert.equal(on.stats.merged, 3);
  assert.equal(lastBody.max_tokens, 131072, 'the full output room from the first attempt');
  const models = [];
  globalThis.fetch = async (url, init) => { calls++; models.push(JSON.parse(init.body).model); return { ok: false, status: 500, async text() { return 'down'; }, headers: new Map() }; };
  const logs = [];
  process.env.COMPACT_RECOMPACT_GLM = '1';   // even with the old per-note path on, merge mode never enters it (Codex r7)
  t.after(() => { delete process.env.COMPACT_RECOMPACT_GLM; });
  const before = calls;
  const fb = await recompactWithEnv({ blocks: stack(), budgetTokens: 1000, log: (x) => logs.push(x) });
  // the merge attempts only (COMPACT_MERGE_ATTEMPTS default 2), no second GLM path; each attempt is one call that tries
  // the primary and its fallback (the second starts on the fallback: the breaker is open)
  assert.equal(calls - before, 4, 'the merge attempts only (COMPACT_MERGE_ATTEMPTS default 2), no second GLM path');
  assert.deepEqual(models, ['glm-5.4', 'glm-5.3', 'glm-5.3', 'glm-5.4']);
  assert.equal(fb.blocks.length, 6, 'fallback: the fold, never a partial merge');
  assert.ok(fb.stats.foldedBlocks > 0);
  assert.ok(logs.some((x) => /merge failed .*GLM HTTP 500.*folding instead/.test(x)), logs.join('\n'));
});

test('trigger: a merged stack is published, reloads valid and keeps rendering to its summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-merge-'));
  const glm = okGlm();
  let round = 0;
  const logs = [];
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack,
    summaryBudget: 2500,
    // as recompactWithEnv does: too few old blocks to merge is not a failure
    recompact: async ({ blocks, budgetTokens }) => { try { return await mergeOldest({ blocks, budgetTokens, keepNewest: 3, glm }); } catch (e) { if (e.nothingToMerge) return { blocks, stats: {} }; throw e; } },
    compact: async () => { round++; const blocks = [block3(round, round === 1 ? { owner: ['[id 10000001] owner says hi'], skills: [TG1] } : {})]; return { blocks, summary: renderStack(blocks) }; } });
  const head = [{ role: 'user', content: [{ type: 'text', text: 'OPEN' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }];
  const turns = (k) => Array.from({ length: k }, (_, i) => [{ role: 'user', content: [{ type: 'text', text: `q${i}` }] }, { role: 'assistant', content: [{ type: 'text', text: `a${i}${'x'.repeat(20000)}` }] }]).flat();
  let rule;
  for (let k = 6; k <= 6 * 6; k += 6) {
    t.onRequest('s', { metadata: { user_id: JSON.stringify({ session_id: 'merge-1' }) }, messages: [...head, ...turns(k), { role: 'user', content: [{ type: 'text', text: `n${k}` }] }] });
    rule = (await t.onUsage('s', { cache_read_input_tokens: 1e6 })) || rule;
  }
  assert.ok(rule.blocks.some((b) => b.attrs?.merged), `a merge happened: ${logs.join('\n')}`);
  assert.ok(rule.blocks.length < round, `${rule.blocks.length} blocks for ${round} compactions`);
  const again = new RuleStore(path.join(dir, 'store'), () => {}).rules('s').find((x) => x.prefixLen === rule.prefixLen);
  assert.ok(again, 'valid on reload');
  assert.ok(again.summary.endsWith(renderStack(again.blocks)), 'stored blocks render to the stored summary');
  assert.ok(again.summary.includes('[id 10000001] owner says hi'), 'owner message exact after the merge');
  assert.deepEqual(again.skills.map((k) => k.text), [TG1], 'skill carried');
});
