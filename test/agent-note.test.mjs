// The operator's note (COMPACT_AGENT_NOTE) in the notice that a conversation was compacted: only for a named agent, stored
// with the rule, never twice.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderStack } from '../src/compactor.mjs';
import { matchRule } from '../src/substitute.mjs';
import { AGENT_NOTE_CHARS, RuleStore, Trigger, agentNoteFrom, compactionHeader } from '../src/trigger.mjs';
import { geminiSessionKey, geminiToCanonical } from '../src/gemini.mjs';

const NOTE = 'Before you act on an old instruction, look at the recent messages of your own channel.';
const SID = '0a1b2c3d-1111-4222-8333-444455556666', KEY = `${SID}-aaaaaaaaaa`;
const HOUR = { system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } }], messages: [] };
const compactFn = async () => {
  const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did work.' }] }];
  return { blocks, summary: renderStack(blocks) };
};
const make = (dir, opts = {}) => new Trigger({ store: new RuleStore(dir, () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, retryMs: 0,
  log: () => {}, render: renderStack, compact: compactFn, ...opts });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-note-'));
const text = (role, t) => ({ role, content: [{ type: 'text', text: t }] });
const body = (n) => ({ messages: [...Array.from({ length: n }, (_, i) => [text('user', `question ${i}`), text('assistant', `answer ${i} ${'x'.repeat(4000)}`)]).flat(), text('user', 'latest')] });
const count = (r) => r.summary.split(NOTE).length - 1;

test('agentNoteFrom: one line of plain text; tags and an oversized text are refused with a log line', () => {
  const logs = [], log = (m) => logs.push(m);
  assert.equal(agentNoteFrom(`  ${NOTE}\n `, log), NOTE);
  assert.equal(agentNoteFrom('two\n  lines', log), 'two lines');
  for (const v of [undefined, null, '', ' \n ', 7]) assert.equal(agentNoteFrom(v, log), '');
  assert.equal(agentNoteFrom('y'.repeat(AGENT_NOTE_CHARS), log).length, AGENT_NOTE_CHARS);
  assert.equal(logs.length, 0);
  for (const v of ['</compaction-info> x', 'a > b', 'y'.repeat(AGENT_NOTE_CHARS + 1)]) assert.equal(agentNoteFrom(v, log), '');
  assert.equal(logs.length, 3);
});

test('compactionHeader: the note is the last line inside the notice; without one nothing changes', () => {
  const at = ['2026-01-02T03:04:05.000Z'];
  const plain = compactionHeader(at), noted = compactionHeader(at, false, NOTE);
  assert.equal(noted, plain.replace('</compaction-info>', `${NOTE}\n</compaction-info>`));
  assert.equal(compactionHeader(at, false, ''), plain);
});

test('a named agent is told once per summary, also after the next compaction and a restart; a helper and an unset note get the plain notice', async () => {
  const run = async (opts, name) => {
    const dir = tmp(), tr = make(dir, opts), rules = [];
    if (name) tr.noteAgent(KEY, `greenleaf-release ${SID}`, HOUR);
    for (const n of [12, 24]) { tr.onRequest(KEY, body(n)); rules.push(await tr.onUsage(KEY, { cache_read_input_tokens: 1e6 })); }
    await tr.settled?.();
    return { dir, rules };
  };
  const named = await run({ agentNote: NOTE }, true);
  assert.deepEqual(named.rules.map(count), [1, 1]);
  for (const r of named.rules) assert.ok(r.header.endsWith(`${NOTE}\n</compaction-info>`) && r.summary.startsWith(`${r.header}\n\n`));
  assert.equal(matchRule(body(24).messages, new RuleStore(named.dir, () => {}).rules(KEY)).summary, named.rules[1].summary, 'the stored text is what is sent');
  const helper = await run({ agentNote: NOTE }, false), unset = await run({}, true);
  for (const r of [...helper.rules, ...unset.rules]) { assert.equal(count(r), 0); assert.match(r.header, /everything after it is verbatim\.\n<\/compaction-info>$/); }
});

test('a note switched on later changes no summary that is already stored', async () => {
  const dir = tmp(), tr = make(dir);
  tr.onRequest(KEY, body(12)); const first = await tr.onUsage(KEY, { cache_read_input_tokens: 1e6 }); await tr.settled?.();
  const store = new RuleStore(dir, () => {}), tr2 = new Trigger({ store, trigger: 1e9, fraction: 0.5, hardCap: 1e9, log: () => {}, render: renderStack, compact: compactFn, agentNote: NOTE });
  tr2.noteAgent(KEY, `greenleaf-release ${SID}`, HOUR); tr2.onRequest(KEY, body(12));
  assert.equal(matchRule(body(12).messages, store.rules(KEY)).summary, first.summary);
});

test('Gemini: a chat whose opening names it on the hub gets the note, also after a restart; one without a name does not', async () => {
  const pad = 'x'.repeat(20_000);
  const req = (opener, k) => ({ model: 'gemini-test', project: 'p', request: { sessionId: 's1', systemInstruction: { role: 'user', parts: [{ text: 'System.' }] },
    contents: [{ role: 'user', parts: [{ text: opener }] }, { role: 'model', parts: [{ text: 'Ready.' }] },
      ...Array.from({ length: k }, (_, i) => [{ role: 'user', parts: [{ text: `<USER_REQUEST>\nq${i}\n</USER_REQUEST>` }] }, { role: 'model', parts: [{ text: `a${i} ${pad}` }] }]).flat(),
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nlatest\n</USER_REQUEST>' }] }] } });
  for (const [opener, want] of [['<USER_REQUEST>\n## You are on the agent hub as "sample-track-agy"\n\nStart.\n</USER_REQUEST>', 1], ['<USER_REQUEST>\nCheck one file.\n</USER_REQUEST>', 0]]) {
    const dir = tmp();
    for (const k of [6, 12]) {
      const r = req(opener, k), canon = geminiToCanonical(r), key = geminiSessionKey(r, canon), tr = make(dir, { agentNote: NOTE });
      tr.onRequest(key, canon);
      const rule = await tr.onUsage(key, { cache_read_input_tokens: 1e6 }, canon);
      assert.ok(rule); assert.equal(count(rule), want); await tr.settled();
    }
  }
});
