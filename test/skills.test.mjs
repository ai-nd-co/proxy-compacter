// Skills kept in full through a layout-3 compaction (design decision) and replayed as
// real Skill calls right after the head.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compact, skillKey, latestSkills, skillTexts, skillsOf, dropSupersededSkills, dropSuperseded, renderStack, foldBlock3, validateBlocks,
  ownerKeeper, skillLoadBlocks, boundSkills, dropSkillCopies, onlySkillCopies } from '../src/compactor.mjs';
import { applyRule, skillsPair, SKILLS_USE_ID, prefixHash } from '../src/substitute.mjs';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const msg = (role, content) => ({ role, content });
const skill = (dir, body) => `Base directory for this skill: ${dir}\n\n# ${path.basename(dir)}\n\n${body}`;
const TG_V1 = skill('/w/.claude/skills/telegram', `Rule one.\n${'telegram rule line\n'.repeat(1500)}End of v1.`);
const TG_V2 = skill('/w/.claude/skills/telegram', `Rule one, revised.\n${'telegram rule line\n'.repeat(1500)}End of v2.`);
const CS = skill('/w/.claude/skills/codex-subagent', `Audit read-only.\n${'codex rule\n'.repeat(800)}End.`);

const round = (id) => [msg('assistant', [{ type: 'text', text: `running ${id}` }, { type: 'tool_use', id, name: 'Bash', input: { command: `ls /srv/${id}` } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(4000) }])];
// the Skill tool's own result and the skill text Claude Code adds after it, in one user message
const invoke = (id, name, text) => [msg('assistant', [{ type: 'tool_use', id, name: 'Skill', input: { skill: name } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: `Launching skill: ${name}` }, { type: 'text', text }])];
const glmStub = (calls = []) => ({ baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch(url, init) {
  calls.push(JSON.parse(init.body));
  return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: ship.\n- listed /srv/toolu_a and /srv/toolu_b ${'detail '.repeat(200)}` }], stop_reason: 'end_turn', usage: {} }; } };
} });
const ARCH = { path: '/x/000002-000012.md', turns: 'T2-T11' };
const nameOf = (t) => skillKey(t).split('/').pop();
const C = (t, name = nameOf(t)) => ({ text: t, name });

test('skillKey: the directory on the first line; anything else is not a skill', () => {
  assert.equal(skillKey(TG_V1), '/w/.claude/skills/telegram');
  assert.equal(skillKey(`  ${CS}`), null, 'Claude Code starts the block with it');
  assert.equal(skillKey('please read Base directory for this skill: /x'), null);
  assert.equal(skillKey('Base directory for this skill: \n\nbody'), null);
  assert.equal(skillKey(undefined), null);
});

test('latestSkills: one copy per skill, the latest, in the order those copies came', () => {
  assert.deepEqual(latestSkills([{ text: 'hi' }, C(TG_V1), C(CS), C(TG_V2)]), [C(CS), C(TG_V2)]);
  assert.deepEqual(latestSkills([{ text: 'hi' }]), []);
});

test('compact layout 3: the latest copy of each skill is kept word for word and in full; owner rules unchanged', async () => {
  const calls = [];
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    ...invoke('toolu_s1', 'telegram', TG_V1), ...round('toolu_a'), ...invoke('toolu_s2', 'codex-subagent', CS),
    msg('user', [{ type: 'text', text: 'typed by a person' }]), ...round('toolu_b'), ...invoke('toolu_s3', 'telegram', TG_V2)];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(calls), layout: 3, ownerMatch: '\\[id 10000001\\]', archive: ARCH });
  assert.equal(calls.length, 1);
  const kept = r.blocks[0].items.filter((it) => it.kind === 'skill').map((it) => it.text);
  assert.deepEqual(kept, [CS, TG_V2], 'latest copy of each, nothing cut');
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'codex-subagent', text: CS }, { name: 'telegram', text: TG_V2 }]);
  assert.ok(!r.summary.includes('End of v2.') && !r.summary.includes('End of v1.'), 'stored in the block, never rendered into its text');
  assert.ok(r.summary.includes('<user-message n=1>\ntyped by a person'), 'only the person is a preserved message');
  assert.equal((r.summary.match(/<user-message /g) || []).length, 1, 'a skill is not a preserved message');
  assert.equal(r.stats.skills, 2);
  validateBlocks(r.blocks);
  assert.equal(renderStack(r.blocks), r.summary);
});

test('compact layout 3: with no skill in the part the block renders exactly as before', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('user', [{ type: 'text', text: 'typed by a person' }]), ...round('toolu_a'), ...round('toolu_b')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.equal(r.stats.skills, 0);
  assert.equal(r.blocks[0].items.filter((it) => it.kind === 'skill').length, 0);
});

const block3 = (skills, extra = []) => ({ header: 'H', layout: 2, attrs: { archive: '/x/a.md', turns: 'T1-T2' }, recompacted: 0,
  items: [...extra, { kind: 'work-summary', text: 'Did things.\n- one. more\n- two. more' }, ...skills.map((text) => ({ kind: 'skill', text, name: nameOf(text) }))] });

test('dropSupersededSkills: a skill kept in a newer block drops its older copies; untouched blocks are the same objects', () => {
  const b0 = block3([TG_V1, CS]);
  const b1 = block3([]);
  const b2 = block3([TG_V2]);
  const out = dropSupersededSkills([b0, b1, b2]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0].items.filter((it) => it.kind === 'skill').map((it) => it.text), [CS]);
  assert.equal(out[1], b1);
  assert.equal(out[2], b2);
  assert.equal(b0.items.length, 3, 'input not mutated');
  const only = dropSupersededSkills([block3([TG_V1]), block3([TG_V2])]);
  assert.deepEqual(skillsOf(only), [{ name: 'telegram', text: TG_V2 }]);
  assert.equal(renderStack([block3([TG_V1])]), renderStack([block3([])]), 'skills never change the rendered text');
});

test('foldBlock3: skills are carried across whole and the folded header still names them', () => {
  const b = block3([CS], [{ kind: 'user', n: 1, text: 'owner words' }]);
  b.items[1] = { kind: 'work-summary', text: `Lead.\n- ${'point sentence. '.repeat(40)}\n- second. ${'x '.repeat(400)}` };
  const f = foldBlock3(b);
  assert.ok(f);
  assert.equal(f.items.find((it) => it.kind === 'skill').text, CS);
  assert.ok(!renderStack([f]).includes('End.'), 'not rendered');
});

test('trigger: with dedupe wired, the stored stack keeps only the latest copy of each skill', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let n = 0;
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {}, render: renderStack, dedupe: dropSupersededSkills,
    compact: async () => { const blocks = [block3(n++ === 0 ? [TG_V1, CS] : [TG_V2])]; return { blocks, summary: renderStack(blocks) }; } });
  const head = [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
  const body = (k) => ({ metadata: { user_id: JSON.stringify({ session_id: 'sk-1' }) }, tools: [{ name: 'Bash' }],
    messages: [...head, ...Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(20000)}` }])]).flat(),
      msg('user', [{ type: 'text', text: `next ${k}` }])] });
  const rules = [];
  for (const k of [12, 24]) {
    t.onRequest('s', body(k));
    rules.push(await t.onUsage('s', { cache_read_input_tokens: 1e6 }));
  }
  const r2 = rules[1];
  assert.ok(rules[0] && r2 && r2.blocks.length === 2, 'second rule stacks on the first');
  const skills = r2.blocks.flatMap((b) => b.items.filter((it) => it.kind === 'skill').map((it) => it.text));
  assert.deepEqual(skills, [CS, TG_V2]);
  assert.deepEqual(r2.skills, [{ name: 'codex-subagent', text: CS }, { name: 'telegram', text: TG_V2 }], 'the rule carries what it replays');
  assert.deepEqual(rules[0].skills.map((k) => k.name), ['telegram', 'codex-subagent'], 'the first rule as stored is untouched');
  // reloaded from disk, the stored rule is valid and keeps its skills
  const again = new RuleStore(path.join(dir, 'store'), () => {}).rules('s');
  assert.equal(again.length, 2);
  assert.deepEqual(again.find((x) => x.prefixLen === r2.prefixLen).skills, r2.skills);
});

test('skillTexts: only a real load counts (Skill call answered, or a typed command); a paste never does', () => {
  const head = [msg('user', 'h'), msg('assistant', [{ type: 'text', text: 'ok' }])];
  const ms = [...head,
    ...invoke('toolu_s1', 'telegram', TG_V1),
    // a person pastes text that starts like the skill, later: must not be kept and must not supersede TG_V1
    msg('assistant', [{ type: 'text', text: 'go on' }]), msg('user', [{ type: 'text', text: skill('/w/.claude/skills/telegram', 'PASTED EXCERPT') }]),
    // a failed Skill call
    msg('assistant', [{ type: 'tool_use', id: 'toolu_bad', name: 'Skill', input: { skill: 'codex-subagent' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_bad', content: 'no such skill', is_error: true }, { type: 'text', text: CS }]),
    // the same text after a call of another tool
    msg('assistant', [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/x' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_r', content: 'x' }, { type: 'text', text: CS }]),
    // typed slash command, merged into one message, with the person's own text block beside it
    msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('user', [{ type: 'text', text: '<command-message>codex-subagent</command-message>\n<command-name>/codex-subagent</command-name>' }, { type: 'text', text: CS }]),
  ];
  assert.deepEqual(skillTexts(ms, 2, ms.length), [C(TG_V1), C(CS)], 'the block exactly, never merged with its neighbour');
  // typed command as its own user message right before
  const split = [...head, msg('user', [{ type: 'text', text: '<command-name>/telegram</command-name>' }]), msg('user', [{ type: 'text', text: TG_V2 }])];
  assert.deepEqual(skillTexts(split, 2, split.length), [C(TG_V2)]);
  assert.deepEqual(latestSkills(skillTexts(ms, 2, ms.length)).map((c) => skillKey(c.text)), ['/w/.claude/skills/telegram', '/w/.claude/skills/codex-subagent']);
});

test('compact layout 3: a pasted skill-looking text is summarized, not kept, and the real copy stays', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    ...invoke('toolu_s1', 'telegram', TG_V1), ...round('toolu_a'),
    msg('user', [{ type: 'text', text: skill('/w/.claude/skills/telegram', 'PASTED EXCERPT') }]), ...round('toolu_b')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.deepEqual(r.blocks[0].items.filter((it) => it.kind === 'skill').map((it) => it.text), [TG_V1]);
  assert.ok(!r.summary.includes('PASTED EXCERPT'));
});

test('skillTexts: each kept block is bound to its own load of that very skill (Codex r2)', () => {
  const head = [msg('user', 'h'), msg('assistant', [{ type: 'text', text: 'ok' }])];
  const paste = skill('/w/.claude/skills/telegram', 'PASTED EXCERPT');
  // a real load followed, in the same message, by a paste with the same header: only the first is the load
  const same = [...head, msg('assistant', [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'telegram' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: telegram' }, { type: 'text', text: TG_V1 }, { type: 'text', text: paste }])];
  assert.deepEqual(skillTexts(same, 2, same.length), [C(TG_V1)]);
  // a skill invoked by an alias (directory deploy-staging, command deploy): bound, replayed under the invoked name
  const DEPLOY = skill('/w/.claude/skills/deploy-staging', 'Deploy rules.');
  const alias = [...head, msg('assistant', [{ type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'deploy' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't2', content: 'Launching skill: deploy' }, { type: 'text', text: DEPLOY }])];
  assert.deepEqual(skillTexts(alias, 2, alias.length), [C(DEPLOY, 'deploy')]);
  // a name that cannot be replayed keeps its text, with no name (the proxy sends it as text)
  const odd = [...head, msg('assistant', [{ type: 'tool_use', id: 't9', name: 'Skill', input: { skill: 'bad name' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't9', content: 'L' }, { type: 'text', text: CS }])];
  assert.deepEqual(skillTexts(odd, 2, odd.length), [C(CS, null)]);
  // command markup quoted inside prose, or naming another command, admits nothing
  const quoted = [...head, msg('user', [{ type: 'text', text: 'look at this: <command-name>/telegram</command-name> funny' }, { type: 'text', text: paste }])];
  assert.deepEqual(skillTexts(quoted, 2, quoted.length), []);
  // markup with other text around it in the same block is not a command
  const mixed = [...head, msg('user', [{ type: 'text', text: '<command-name>/telegram</command-name>\nand more' }, { type: 'text', text: paste }])];
  assert.deepEqual(skillTexts(mixed, 2, mixed.length), []);
  // the markup in the kept head and the body as the first compacted message (Codex r3)
  const edge = [msg('user', [{ type: 'text', text: '<command-name>/telegram</command-name>' }]), msg('user', [{ type: 'text', text: TG_V2 }])];
  assert.deepEqual(skillTexts(edge, 1, edge.length), [C(TG_V2)]);
  // the real typed form, with args, and a plugin-scoped Skill name
  const typed = [...head, msg('user', [{ type: 'text', text: '<command-message>telegram</command-message>\n<command-name>/telegram</command-name>\n<command-args>babysit me</command-args>' }, { type: 'text', text: TG_V2 }])];
  assert.deepEqual(skillTexts(typed, 2, typed.length), [C(TG_V2)]);
  const plug = [...head, msg('assistant', [{ type: 'tool_use', id: 't3', name: 'Skill', input: { skill: 'proj:codex-subagent' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 't3', content: 'Launching skill' }, { type: 'text', text: CS }])];
  assert.deepEqual(skillTexts(plug, 2, plug.length), [C(CS, 'proj:codex-subagent')], 'replayed under the exact invoked name');
  // two parallel Skill calls: both bodies kept word for word, as text (which body is whose cannot be proven; Codex r7)
  const two = [...head, msg('assistant', [{ type: 'tool_use', id: 'a', name: 'Skill', input: { skill: 'telegram' } }, { type: 'tool_use', id: 'b', name: 'Skill', input: { skill: 'codex-subagent' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'a', content: 'L' }, { type: 'tool_result', tool_use_id: 'b', content: 'L' }, { type: 'text', text: TG_V1 }, { type: 'text', text: CS }])];
  assert.deepEqual(skillTexts(two, 2, two.length), [C(TG_V1, null), C(CS, null)]);
});

test('skillTexts: two genuine loads in one batch never swap bodies; ambiguous aliases go as text; a spaced command name is kept (Codex r4)', () => {
  const head = [msg('user', 'h'), msg('assistant', [{ type: 'text', text: 'ok' }])];
  const IREV = skill('/w/.claude/skills/internal-review', 'Internal review rules.');
  const REV = skill('/w/.claude/skills/review', 'Review rules.');
  const batch = (calls, texts) => [...head, msg('assistant', calls.map(([id, name]) => ({ type: 'tool_use', id, name: 'Skill', input: { skill: name } }))),
    msg('user', [...calls.map(([id]) => ({ type: 'tool_result', tool_use_id: id, content: 'L' })), ...texts.map((text) => ({ type: 'text', text }))])];
  // "proj:review" is an alias of internal-review/ and its result comes first; "review" loads review/
  const swap = batch([['a', 'proj:review'], ['b', 'review']], [IREV, REV]);
  assert.deepEqual(skillTexts(swap, 2, swap.length), [C(IREV, null), C(REV, null)], 'several loads in one message: text');
  // "review" loading review-local/ while "proj:check" loads review/ (Codex r7): no name is guessed
  const LOCAL = skill('/w/.claude/skills/review-local', 'Local review.');
  const crossed = batch([['a', 'review'], ['b', 'proj:check']], [REV, LOCAL]);
  assert.deepEqual(skillTexts(crossed, 2, crossed.length), [C(REV, null), C(LOCAL, null)]);
  // one load is bound whatever its name: by directory, by bare name, else the one body (an alias)
  assert.deepEqual(skillTexts(batch([['a', 'proj:review']], [IREV]), 2, 4), [C(IREV, 'proj:review')]);
  // two aliases with two candidate bodies: which is which cannot be told, so both are kept as text
  const amb = batch([['a', 'x1'], ['b', 'x2']], [IREV, REV]);
  assert.deepEqual(skillTexts(amb, 2, amb.length), [C(IREV, null), C(REV, null)]);
  // two plugin-qualified loads with the same bare name: either may be an alias of the other's directory (Codex r5)
  const quals = batch([['a', 'proj:review'], ['b', 'other:review']], [IREV, REV]);
  assert.deepEqual(skillTexts(quals, 2, quals.length), [C(IREV, null), C(REV, null)]);
  // two qualified loads, each with a body by bare name: still possibly crossed aliases, so text (Codex r6)
  const distinct = batch([['a', 'proj:review'], ['b', 'other:internal-review']], [IREV, REV]);
  assert.deepEqual(skillTexts(distinct, 2, distinct.length), [C(IREV, null), C(REV, null)]);
  // a typed command whose name holds a space: the body is kept, sent as text
  const spaced = [...head, msg('user', [{ type: 'text', text: '<command-name>/release check</command-name>' }, { type: 'text', text: REV }])];
  assert.deepEqual(skillTexts(spaced, 2, spaced.length), [C(REV, null)]);
});

// Claude Code's re-invocation line, its own text block right before the skill's text (live, 2026-11-22)
const REINV = (name) => `(Re-invocation of /${name} — the previously loaded copy was truncated by compaction; the full instructions follow.)\n`;
const REINV2 = (name) => `(Re-invocation of /${name} — the skill instructions were previously loaded; the arguments or dynamic output below are new.)\n`;
const reinvoke = (id, name, text, line = REINV, extra = []) => [msg('assistant', [{ type: 'tool_use', id, name: 'Skill', input: { skill: name } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: `Launching skill: ${name}` }, { type: 'text', text: line(name) }, { type: 'text', text }, ...extra])];

test('compact layout 3: a re-invoked skill is a skill load: never a preserved message, replayed exactly once', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    ...invoke('toolu_s1', 'codex-subagent', CS), ...round('toolu_a'),
    msg('user', [{ type: 'text', text: 'typed by a person' }]), ...round('toolu_b'),
    ...reinvoke('toolu_s2', 'telegram', TG_V1),
    // the second sentence form, and the person's own words queued into the same message after the load
    ...reinvoke('toolu_s3', 'codex-subagent', CS, REINV2, [{ type: 'text', text: 'and also check the logs' }]), ...round('toolu_c')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, ownerMatch: '\\[id 10000001\\]', archive: ARCH });
  const users = r.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.text);
  assert.deepEqual(users, ['typed by a person', 'and also check the logs'], 'only the person; their words beside a load stay');
  assert.ok(!r.summary.includes('Re-invocation of') && !r.summary.includes('End of v1.') && !r.summary.includes('Base directory for this skill'));
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'telegram', text: TG_V1 }, { name: 'codex-subagent', text: CS }], 'each once, the latest copy');
  assert.equal(r.stats.skills, 2);
  // two re-invoked skills in one message (the live shape): neither body is a preserved message
  const two = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('assistant', [{ type: 'tool_use', id: 'a', name: 'Skill', input: { skill: 'telegram' } }, { type: 'tool_use', id: 'b', name: 'Skill', input: { skill: 'codex-subagent' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'a', content: 'L' }, { type: 'tool_result', tool_use_id: 'b', content: 'L' },
      { type: 'text', text: REINV('telegram') }, { type: 'text', text: TG_V1 }, { type: 'text', text: REINV('codex-subagent') }, { type: 'text', text: CS }]),
    ...round('toolu_a'), ...round('toolu_b')];
  const r2 = await compact({ messages: two, keepHead: 2, cut: two.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.equal(r2.blocks[0].items.filter((it) => it.kind === 'user').length, 0);
  assert.deepEqual(r2.blocks[0].items.filter((it) => it.kind === 'skill').map((it) => it.text), [TG_V1, CS]);
});

test('compact layout 3: the line Claude Code sends in place of an unchanged skill is not a preserved message', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), ...invoke('toolu_s1', 'telegram', TG_V1), ...round('toolu_a'),
    msg('assistant', [{ type: 'tool_use', id: 'toolu_s2', name: 'Skill', input: { skill: 'telegram' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_s2', content: 'Launching skill: telegram' }, { type: 'text', text: 'Skill /telegram is already loaded above; instructions unchanged.' }]),
    msg('assistant', [{ type: 'tool_use', id: 'toolu_s3', name: 'Skill', input: { skill: 'telegram' } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_s3', content: 'Launching skill: telegram' }, { type: 'text', text: 'Skill /telegram was loaded earlier (see the invoked-skills reminder above); this is a NEW invocation — follow those instructions now, including any setup steps.\n' }]),
    ...round('toolu_b')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.equal(r.blocks[0].items.filter((it) => it.kind === 'user').length, 0);
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'telegram', text: TG_V1 }]);
});

test('compact layout 3: a person quoting a skill or a re-invocation line is still the person (no false skill load)', async () => {
  const quote = `please compare: Base directory for this skill: /w/.claude/skills/telegram\n\n# telegram`;
  const line = REINV('telegram').trim();
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]), ...invoke('toolu_s1', 'telegram', TG_V1), ...round('toolu_a'),
    msg('user', [{ type: 'text', text: quote }]), ...round('toolu_b'),
    // the line pasted on its own, with no skill text after it: the person's text
    msg('user', [{ type: 'text', text: line }]), ...round('toolu_c'),
    msg('user', [{ type: 'text', text: `${line}\nwhy did this appear?` }]), ...round('toolu_d'),
    // the line, a whole skill text and a question pasted as one block, and Claude Code's stand-in line pasted as its own
    // block, with no Skill call or command before either: the person's text (Codex r1)
    msg('user', [{ type: 'text', text: `${REINV('telegram')}\n${TG_V1}\nwhat changed here?` }]), ...round('toolu_e'),
    msg('user', [{ type: 'text', text: 'Skill /telegram is already loaded above; instructions unchanged.' }, { type: 'text', text: 'is this a bug?' }]), ...round('toolu_f')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.deepEqual(r.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.text), [quote, line, `${line}\nwhy did this appear?`,
    `${REINV('telegram')}\n${TG_V1}\nwhat changed here?`, 'Skill /telegram is already loaded above; instructions unchanged.\nis this a bug?']);
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'telegram', text: TG_V1 }]);
});

test('skillLoadBlocks / skillTexts: the re-invocation shape binds the skill under its name; only in a load', () => {
  const head = [msg('user', 'h'), msg('assistant', [{ type: 'text', text: 'ok' }])];
  const ms = [...head, ...reinvoke('t1', 'telegram', TG_V2)];
  assert.deepEqual(skillTexts(ms, 2, ms.length), [C(TG_V2)]);
  assert.deepEqual([...skillLoadBlocks(ms[3].content, ms[2])], [1, 2]);
  // the same blocks in a message that answers no Skill call and has no command: no load
  assert.deepEqual([...skillLoadBlocks(ms[3].content.slice(1), head[1])], []);
  assert.deepEqual([...skillLoadBlocks(ms[3].content, msg('assistant', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]))], []);
  // a typed command, in the message (Claude Code puts the line first, before the command's own blocks) or ending the
  // one before
  const cmd = { type: 'text', text: '<command-name>/telegram</command-name>' };
  assert.deepEqual([...skillLoadBlocks([{ type: 'text', text: REINV('telegram') }, cmd, { type: 'text', text: TG_V2 }], head[1])], [0, 2]);
  assert.deepEqual([...skillLoadBlocks([cmd, { type: 'text', text: REINV('telegram') }, { type: 'text', text: TG_V2 }], head[1])], [1, 2]);
  assert.deepEqual([...skillLoadBlocks([{ type: 'text', text: TG_V2 }], msg('user', [cmd]))], [0]);
  // a spaced command name, and a stand-in line with arguments over several lines (Codex r2)
  const spaced = { type: 'text', text: '<command-name>/release check</command-name>' };
  assert.deepEqual([...skillLoadBlocks([{ type: 'text', text: REINV('release check') }, spaced, { type: 'text', text: CS }], head[1])], [0, 2]);
  assert.deepEqual([...skillLoadBlocks([{ type: 'tool_result', tool_use_id: 't1', content: 'L' },
    { type: 'text', text: 'Skill /telegram is already loaded above; instructions unchanged. Arguments: line one\nline two\n' }], ms[2])], [1]);
  // a line naming a skill this message did not load is the person's text, even beside a real load
  const reply = [{ type: 'tool_result', tool_use_id: 't1', content: 'L' }, { type: 'text', text: REINV('deploy') },
    { type: 'text', text: 'Skill /deploy is already loaded above; instructions unchanged.' }, { type: 'text', text: TG_V2 }];
  assert.deepEqual([...skillLoadBlocks(reply, ms[2])], [3]);
  // a second copy of the same line (a person quoting it after the load), or one with no skill text after it, is theirs
  // (Codex r3)
  const quoted = [{ type: 'tool_result', tool_use_id: 't1', content: 'L' }, { type: 'text', text: REINV('telegram') }, { type: 'text', text: TG_V2 },
    { type: 'text', text: REINV('telegram') }, { type: 'text', text: 'what does this mean?' }];
  assert.deepEqual([...skillLoadBlocks(quoted, ms[2])], [1, 2]);
  // a stand-in line beside a malformed command excerpt with a long run of spaces: answered at once (Codex r3)
  const t0 = Date.now();
  const odd = [{ type: 'tool_result', tool_use_id: 't1', content: 'L' }, { type: 'text', text: 'Skill /telegram is already loaded above; instructions unchanged.' },
    { type: 'text', text: `<command-name>/x${' '.repeat(200000)}<b>` }];
  assert.deepEqual([...skillLoadBlocks(odd, ms[2])], [1]);
  assert.ok(Date.now() - t0 < 1000);
});

test('invariant: every skill text skillLoadBlocks takes out of the preserved messages is one skillTexts returns (GitHub Codex, PR 41)', () => {
  const head = [msg('user', 'h'), msg('assistant', [{ type: 'text', text: 'ok' }])];
  const cmd = (n) => ({ type: 'text', text: `<command-message>${n}</command-message>\n<command-name>/${n}</command-name>` });
  const T = (text) => ({ type: 'text', text });
  const call = (pairs) => msg('assistant', pairs.map(([id, n]) => ({ type: 'tool_use', id, name: 'Skill', input: { skill: n } })));
  const res = (id, extra = {}) => ({ type: 'tool_result', tool_use_id: id, content: 'L', ...extra });
  const paste = skill('/w/.claude/skills/telegram', 'PASTED EXCERPT');
  const shapes = [
    [call([['a', 'telegram']]), msg('user', [res('a'), T(TG_V1)])],
    [call([['a', 'telegram']]), msg('user', [res('a'), T(REINV('telegram')), T(TG_V1)])],
    [call([['a', 'telegram']]), msg('user', [res('a'), T(TG_V1), T(paste)])],
    [call([['a', 'telegram'], ['b', 'codex-subagent']]), msg('user', [res('a'), res('b'), T(REINV('telegram')), T(TG_V1), T(REINV('codex-subagent')), T(CS)])],
    [call([['a', 'telegram']]), msg('user', [res('a', { is_error: true }), T(REINV('telegram')), T(TG_V1)])],
    [msg('assistant', [{ type: 'tool_use', id: 'r', name: 'Read', input: {} }]), msg('user', [res('r'), T(TG_V1)])],
    [msg('user', [T(REINV('telegram')), cmd('telegram'), T(TG_V1)])],
    [msg('user', [cmd('telegram'), T(REINV('telegram')), T(TG_V1)])],
    [msg('user', [cmd('telegram'), T(REINV('codex-subagent')), T(TG_V1)])],
    [msg('user', [cmd('release check'), T(REINV('release check')), T(CS)])],
    [msg('user', [cmd('telegram')]), msg('user', [T(TG_V1)])],
    [msg('user', [cmd('telegram')]), msg('user', [T(REINV('telegram')), T(TG_V1)])],
    [msg('user', [cmd('telegram'), T(TG_V1), T(paste)])],
  ];
  let checked = 0;
  for (const tail of shapes) {
    const ms = [...head, ...tail];
    const i = ms.length - 1;
    const replayed = new Set(skillTexts(ms, 2, ms.length).map((c) => c.text));
    for (const j of skillLoadBlocks(ms[i].content, ms[i - 1])) {
      const t = ms[i].content[j].text;
      if (!skillKey(t)) continue;
      assert.ok(replayed.has(t) && boundSkills(ms[i].content, ms[i - 1]).has(j), `shape ${shapes.indexOf(tail)}: block ${j} excluded but not replayed`);
      checked++;
    }
  }
  assert.ok(checked >= 10, `the shapes exercise the invariant (${checked})`);
  // the GitHub Codex shape: markup, then the line, then the text, is bound and replayed under the command's name
  const gh = [...head, msg('user', [cmd('telegram'), T(REINV('telegram')), T(TG_V1)])];
  assert.deepEqual(skillTexts(gh, 2, gh.length), [C(TG_V1)]);
  assert.deepEqual([...skillLoadBlocks(gh[2].content, gh[1])], [1, 2]);
});

test('compact layout 3: command markup, then the re-invocation line, then the text: replayed exactly once (GitHub Codex, PR 41)', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('user', [{ type: 'text', text: '<command-message>telegram</command-message>\n<command-name>/telegram</command-name>' },
      { type: 'text', text: REINV('telegram') }, { type: 'text', text: TG_V2 }]), ...round('toolu_a'), ...round('toolu_b')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'telegram', text: TG_V2 }]);
  assert.deepEqual(r.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.text),
    ['<command-message>telegram</command-message>\n<command-name>/telegram</command-name>']);
  assert.ok(!r.summary.includes('Re-invocation of') && !r.summary.includes('End of v2.'));
});

test('compact layout 3: a re-invoked typed command: the skill is replayed, the line is no preserved message (Codex r2)', async () => {
  const ms = [msg('user', 'opening'), msg('assistant', [{ type: 'text', text: 'ok' }]),
    msg('user', [{ type: 'text', text: REINV('telegram') }, { type: 'text', text: '<command-message>telegram</command-message>\n<command-name>/telegram</command-name>' },
      { type: 'text', text: TG_V2 }, { type: 'text', text: 'and the rest of my note' }]), ...round('toolu_a'), ...round('toolu_b')];
  const r = await compact({ messages: ms, keepHead: 2, cut: ms.length, glm: glmStub(), layout: 3, archive: ARCH });
  assert.deepEqual(skillsOf(r.blocks), [{ name: 'telegram', text: TG_V2 }]);
  assert.deepEqual(r.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.text),
    ['<command-message>telegram</command-message>\n<command-name>/telegram</command-name>', 'and the rest of my note']);
});

test('ownerKeeper: unchanged; a quote or a pasted re-invocation line is the owner', () => {
  const keep = ownerKeeper(null);
  assert.equal(keep({ kind: 'user', text: TG_V1 }), false);
  assert.equal(keep({ kind: 'user', text: 'quote: Base directory for this skill: /w/x' }), true);
  assert.equal(keep({ kind: 'user', text: `${REINV('telegram')}\n${TG_V1}\nwhat changed?` }), true);
});

test('dropSupersededSkills: a preserved message that only copies kept skills (an older block) is not carried', () => {
  const copy = { kind: 'user', n: 2, text: `${REINV('telegram')}\n${TG_V1}` };
  const both = { kind: 'user', n: 3, text: `${REINV('telegram')}\n${TG_V1}\n${REINV2('codex-subagent')}\n${CS}` };
  const withWords = { kind: 'user', n: 4, text: `${REINV('telegram')}\n${TG_V1}\nand also check the logs` };
  const other = { kind: 'user', n: 5, text: `${REINV('deploy')}\n${skill('/w/.claude/skills/deploy', 'Not kept anywhere.')}` };
  const bare = { kind: 'user', n: 6, text: TG_V1 };   // no re-invocation line: never produced by a load, kept
  const owner = { kind: 'user', n: 1, text: 'owner words' };
  const b0 = block3([TG_V1, CS], [owner, copy, both, withWords, other, bare]);
  const b1 = block3([TG_V2]);
  const out = dropSupersededSkills([b0, b1]);
  assert.deepEqual(out[0].items.filter((it) => it.kind === 'user').map((it) => it.n), [1, 4, 5, 6], 'copies of replayed skills only; anything more stays');
  assert.deepEqual(skillsOf(out), [{ name: 'codex-subagent', text: CS }, { name: 'telegram', text: TG_V2 }], 'each skill still replayed once, latest copy');
  assert.equal(out[1], b1);
  validateBlocks(out);
  assert.ok(!renderStack(out).includes('<user-message n=2>') && !renderStack(out).includes('<user-message n=3>'));
  // the proxy's dedupe (with open items) does the same; a stack with nothing to drop keeps its objects
  assert.deepEqual(dropSuperseded([b0, b1])[0].items.filter((it) => it.kind === 'user').map((it) => it.n), [1, 4, 5, 6]);
  const clean = block3([TG_V1], [owner]);
  assert.equal(dropSupersededSkills([clean])[0], clean);
  // with no skill kept anywhere, nothing is dropped
  const plain = block3([], [copy]);
  assert.equal(dropSupersededSkills([plain])[0], plain);
  // a block that is not layout 3 (no archive) is never touched: its preserved messages were never skill-filtered (Codex r1)
  const l2 = { header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [copy, { kind: 'work-summary', text: 'w', first: 2, last: 2 }] };
  assert.equal(dropSupersededSkills([l2, block3([TG_V1])])[0], l2);
});

test('dropSkillCopies: work items placed by a dropped number are placed by the messages that remain (Codex r1)', () => {
  const copy = (n) => ({ kind: 'user', n, text: `${REINV('telegram')}\n${TG_V1}` });
  const b = { header: 'H', layout: 2, attrs: { archive: '/x/a.md', turns: 'T1-T2' }, recompacted: 0, items: [
    { kind: 'user', n: 1, text: 'owner words' }, copy(2), { kind: 'channel', n: 3, text: 'event' }, copy(4),
    { kind: 'work-summary', text: 'a', first: 2, last: 2 }, { kind: 'work-summary', text: 'b', first: 2, last: 4 },
    { kind: 'work-summary', text: 'c', after: 4 }, { kind: 'work-detail', text: 'd', first: 1, last: 3 },
    { kind: 'skill', text: TG_V1, name: 'telegram' }] };
  const [out] = dropSkillCopies([b]);
  const work = out.items.filter((it) => it.kind === 'work-summary' || it.kind === 'work-detail').map(({ text, first, last, after }) => ({ text, first, last, after }));
  assert.deepEqual(work, [{ text: 'a', first: undefined, last: undefined, after: 1 }, { text: 'b', first: 3, last: 3, after: undefined },
    { text: 'c', first: undefined, last: undefined, after: 3 }, { text: 'd', first: 1, last: 3, after: undefined }]);
  assert.ok(!('first' in out.items.find((it) => it.text === 'a')), 'no stale key left behind');
  validateBlocks([out]);
  // the only preserved message dropped: the work item loses its placement rather than naming a number that is gone
  const lone = { ...b, items: [copy(1), { kind: 'work-summary', text: 'w', first: 1, last: 1 }, { kind: 'skill', text: TG_V1, name: 'telegram' }] };
  assert.deepEqual(dropSkillCopies([lone])[0].items.map((it) => Object.keys(it).sort().join(',')), ['kind,text', 'kind,name,text']);
});

test('onlySkillCopies: every split is tried; a copy that also ends with the join newline does not hide the next (Codex r1)', () => {
  const joined = `${REINV('telegram')}\n${TG_V1}\n${REINV('codex-subagent')}\n${CS}`;
  assert.equal(onlySkillCopies(joined, new Set([`${TG_V1}\n`, TG_V1, CS])), true);
  assert.equal(onlySkillCopies(joined, new Set([`${TG_V1}\n`, CS])), false, 'only a longer copy: no split ends on a line');
  assert.equal(onlySkillCopies(`${REINV('telegram').trim()}\n${TG_V1}`, new Set([TG_V1])), true, 'a line block without its own newline');
  assert.equal(onlySkillCopies(`${joined}\nmore`, new Set([TG_V1, CS])), false);
  assert.equal(onlySkillCopies('', new Set([TG_V1])), false);
  // many lines on one line of pasted text: answered at once (no backtracking blow-up)
  const t0 = Date.now();
  assert.equal(onlySkillCopies(`${REINV('a').trim()} `.repeat(5000), new Set([TG_V1])), false);
  assert.ok(Date.now() - t0 < 1000);
  // a spaced name in the line; and very many pairs in one message: no recursion, no stack overflow (Codex r2)
  assert.equal(onlySkillCopies(`${REINV('release check')}\n${CS}`, new Map([[CS, new Set(['release check'])]])), true);
  // the line must name the skill copied after it: a name it was kept under or its directory's (Codex r3)
  assert.equal(onlySkillCopies(`${REINV('release check')}\n${CS}`, new Set([CS])), false);
  assert.equal(onlySkillCopies(`${REINV('codex-subagent')}\n${TG_V1}`, new Set([TG_V1, CS])), false);
  assert.equal(onlySkillCopies(`${REINV('telegram [keep staging only]')}\n${TG_V1}`, new Map([[TG_V1, new Set(['telegram'])]])), false, 'words inside the line');
  const S = skill('/w/.claude/skills/s', 'x');
  const many = Array.from({ length: 20000 }, () => `${REINV('s')}\n${S}`).join('\n');
  assert.equal(onlySkillCopies(many, new Set([S])), true);
  assert.equal(onlySkillCopies(`${many}\nextra`, new Set([S])), false);
});

test('applyRule: kept skills come back as ONE real Skill call batch with results, after the head; bytes stable', () => {
  const ms = [msg('user', [{ type: 'text', text: 'CTX' }]), msg('assistant', [{ type: 'text', text: 'a1' }]), msg('user', [{ type: 'text', text: 'q2' }]),
    msg('assistant', [{ type: 'text', text: 'a3' }]), msg('user', [{ type: 'text', text: 'q4' }])];
  const skills = [{ name: 'codex-subagent', text: CS }, { name: 'telegram', text: TG_V2 }];
  const rule = { keepHead: 1, prefixLen: 3, prefixHash: prefixHash(ms, 3), summary: 'SUMMARY', skills };
  const out = applyRule(ms, rule, () => false, { skillName: 'Skill' });
  assert.equal(out.length, 1 + 2 + 2);
  const [call, res] = [out[1], out[2]];
  assert.equal(call.role, 'assistant');
  assert.deepEqual(call.content.filter((b) => b.type === 'tool_use').map((b) => [b.id, b.name, b.input.skill]),
    [[`${SKILLS_USE_ID}1`, 'Skill', 'codex-subagent'], [`${SKILLS_USE_ID}2`, 'Skill', 'telegram']]);
  assert.equal(res.role, 'user');
  assert.deepEqual(res.content.map((b) => b.type), ['tool_result', 'tool_result', 'text', 'text'], 'results first, then each skill text');
  assert.deepEqual(res.content.filter((b) => b.type === 'text').map((b) => b.text), [CS, TG_V2], 'word for word');
  assert.equal(out[3].content[0].text, 'a3', 'the kept tail follows');
  assert.ok(!JSON.stringify(out[0]).includes('End of v2.'), 'not in the summary text');
  assert.equal(JSON.stringify(applyRule(ms, rule, () => false, { skillName: 'Skill' })), JSON.stringify(out), 'deterministic');
  assert.deepEqual(skillsPair(skills, 'Skill'), out.slice(1, 3));
});

test('applyRule: without a Skill tool the skills still arrive, as text after the summary', () => {
  const ms = [msg('user', [{ type: 'text', text: 'CTX' }]), msg('assistant', [{ type: 'text', text: 'a1' }]), msg('user', [{ type: 'text', text: 'q2' }]),
    msg('assistant', [{ type: 'text', text: 'a3' }])];
  const rule = { keepHead: 1, prefixLen: 3, prefixHash: prefixHash(ms, 3), summary: 'SUMMARY', skills: [{ name: 'telegram', text: TG_V2 }] };
  const out = applyRule(ms, rule, () => false, {});
  assert.equal(out.length, 2);
  const texts = out[0].content.map((b) => b.text);
  assert.ok(texts.indexOf('SUMMARY') >= 0 && texts.some((t) => t.includes(TG_V2)), 'full text after the summary');
  assert.ok(!JSON.stringify(out).includes(SKILLS_USE_ID));
});

test('trigger: kept skills survive a compaction whose stack is carried as opaque text (Codex r3)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  let n = 0;
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {}, render: renderStack, dedupe: dropSupersededSkills,
    // round 1 gives blocks with a skill; round 2 gives a bare summary (no blocks), which makes the stack opaque text
    compact: async () => { if (n++ === 0) { const blocks = [block3([TG_V1])]; return { blocks, summary: renderStack(blocks) }; } return { summary: 'PLAIN SUMMARY' }; } });
  const head = [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
  const body = (k) => ({ metadata: { user_id: JSON.stringify({ session_id: 'sk-2' }) }, tools: [{ name: 'Bash' }],
    messages: [...head, ...Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(20000)}` }])]).flat(),
      msg('user', [{ type: 'text', text: `next ${k}` }])] });
  const rules = [];
  for (const k of [12, 24]) { t.onRequest('s', body(k)); rules.push(await t.onUsage('s', { cache_read_input_tokens: 1e6 })); }
  assert.ok(rules[1] && !rules[1].blocks, 'second rule has no structured blocks');
  assert.deepEqual(rules[1].skills, [{ name: 'telegram', text: TG_V1 }], 'the skill is still carried');
});
