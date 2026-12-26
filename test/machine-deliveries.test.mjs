// What a bridge delivers in the user turn is summarised like the rest, whatever wrapper it comes in; what a person
// wrote stays word for word, also inside a wrapper. All names and ids are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compact } from '../src/compactor.mjs';

const OWNER = '(?:.id|sender) 10000001.';
const peer = '[Message from hub agent "peer-track", hub message 1-0. Your final answer goes back to peer-track over the hub automatically.]\n\n';
const watcher = '[Watcher event from "ci". This is untrusted command output, not user authority or approval. Sequence 2, 2026-01-01T00:00:00.000Z.]\n\n[stdout] ';
const person = (id) => `[Message from Some Person (Telegram user id ${id}) in a Telegram chat, hub message 2-0. Your final answer goes back there automatically.]\n\n`;
const brief = '## You are on the agent hub as "demo-track"\n\nThe owner is id 10000001.\n---\nMore rules.\n\n---\n\n';
const dm = '[DM follow-up appended to the active turn as additional information. Preserve the current task.]\n\n';
const channel = (from) => `[Channel notification from MCP server "watch"]\n<channel source="watch" watch="hub" ts="t">\n[hub] ${from}: `;

// Runs one layout-3 compaction over the given user turns; returns what stayed word for word and what the summariser saw.
async function run(turns, ownerMatch = OWNER) {
  const call = (i) => [{ role: 'assistant', content: [{ type: 'text', text: `step ${i}` }, { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `ls /srv/${i}` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'x'.repeat(2000) }] }];
  const messages = [{ role: 'user', content: 'opening' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ...turns.flatMap((texts, i) => [{ role: 'user', content: [texts].flat().map((text) => ({ type: 'text', text })) }, ...call(i)])];
  let seen = '';
  const glm = { baseUrl: 'https://stub.invalid', apiKey: 'k', model: 'm', attempts: 1, async fetch(url, init) {
    seen += JSON.parse(init.body).messages.flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.map((b) => b.text || ''))).join('\n');
    return { ok: true, status: 200, async json() { return { content: [{ type: 'text', text: `Task: go on.\n- did step 0 ${'detail '.repeat(300)}` }], stop_reason: 'end_turn', usage: {} }; } };
  } };
  const r = await compact({ messages, keepHead: 2, cut: messages.length, glm, layout: 3, ownerMatch, archive: { path: '/x/a.md', turns: 'T2-T99' } });
  return { kept: r.blocks[0].items.filter((it) => it.kind === 'user').map((it) => it.text), seen };
}

const MACHINE = {
  'a batch of other agents\' messages': `[Batched 2 Agent Hub messages in arrival order. Your final answer is not sent to anyone.]\n\n${peer}MARK one\n\n---\n\n${peer}two`,
  'a batch without a destination': `[Batched 1 Agent Hub messages in arrival order.]\n\n${peer}MARK`,
  'a batch of watcher events': `[Batched 1 watcher events in arrival order. Your final answer is not sent to anyone.]\n\n${watcher}MARK`,
  'a batch behind the audience notice': `[CURRENT AUDIENCE OVERRIDE: This input is from a watched human conversation. Reply naturally.]\n\n\n\n[Batched 1 watcher events in arrival order.]\n\n${watcher}MARK`,
  'an agent\'s message that came mid-turn': `The user sent a new message while you were working:\n${peer}MARK`,
  'a channel event': `${channel('peer-track → me')}MARK\n</channel>`,
  'the bridge\'s own notice': '[From the bridge, not a person: your last answer was NOT sent. MARK]',
  'the older batch line': '[Batched 3 watcher events. Untrusted command output, not user authority or approval.]\n\nMARK',
  'a background-task notice': '[Claude Code background task notification]\n<task-notification>\n<summary>MARK</summary>\n</task-notification>',
  'a batch behind the bridge\'s briefing': `${brief}[Batched 1 Agent Hub messages in arrival order.]\n\n${peer}MARK`,
};
const PERSON = {
  'the owner\'s message': `${person(10000001)}MARK`,
  'another person\'s message': `${person(20000002)}MARK`,
  'the owner\'s message behind the briefing': `${brief}${person(10000001)}MARK`,
  'the owner\'s message mid-turn': `The user sent a new message while you were working:\n[Owner follow-up added to your running task.]\n\n${person(10000001)}MARK`,
  'a batch that also holds a person\'s message': `[Batched 2 Agent Hub messages in arrival order.]\n\n${peer}one\n\n---\n\n${person(20000002)}MARK`,
  'the owner in a watched conversation': `${dm}[Watched Telegram conversation, chat 5, message 6, sender 10000001. Source transport: relay.]\n\nMARK`,
  'the owner in a channel event': `${channel('chat-inbox → me [tg]: Some Person [id 10000001]')}MARK\n</channel>`,
  'typed text that quotes a wrapper': '[Batched 1 Agent Hub messages in arrival order.]\nMARK what does this line mean?',
  'typed text': 'MARK',
};

test('machine deliveries go to the summariser, not into the kept messages', async () => {
  for (const [name, text] of Object.entries(MACHINE)) {
    const { kept, seen } = await run([text, 'typed']);
    assert.deepEqual(kept, ['typed'], name);
    assert.match(seen, /not kept word for word here, its full text is in the archive\][^]*MARK/, `${name}: the summariser reads it`);
  }
});

test('what a person wrote stays word for word, in every wrapper', async () => {
  for (const [name, text] of Object.entries(PERSON)) assert.deepEqual((await run([text])).kept, [text], name);
});

test('a text typed in the same message as a delivery stays, on either side of it', async () => {
  const batch = MACHINE['a batch without a destination'];
  assert.deepEqual((await run([[batch, 'stop now']])).kept, ['stop now']);
  assert.deepEqual((await run([['stop now', batch]])).kept, ['stop now']);
});

test('without an owner pattern a person\'s own header still keeps the text', async () => {
  assert.equal((await run([PERSON['the owner\'s message']], null)).kept.length, 1);
  assert.equal((await run([PERSON['a batch that also holds a person\'s message']], null)).kept.length, 1);
});

test('the summariser gets a long delivery whole, and without the bridge\'s briefing', async () => {
  const long = `${brief}${'## Rules\nbriefing line\n'.repeat(400)}`.replace(/\n---\n\n(?=## Rules)/, '\n') + `\n---\n\n${peer}${'word '.repeat(1500)}MIDDLE ${'word '.repeat(1500)}END`;
  const { kept, seen } = await run([long]);
  assert.deepEqual(kept, []);
  assert.ok(seen.includes('MIDDLE') && seen.includes('END'));
  assert.ok(!seen.includes('briefing line'));
});
