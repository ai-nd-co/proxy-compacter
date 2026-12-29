// Pinned files: a track's role file re-read in full at every compaction (design decision).
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger, pinnedPaths, capturePinned, READ_FILE_CHARS } from '../src/trigger.mjs';
import { renderStack } from '../src/compactor.mjs';

const msg = (role, content) => ({ role, content });
const readCall = (id, file) => [msg('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }]),
  msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])];
const PIN = /[\\/]prompts[\\/]tracks[\\/][^\\/]+\.md$/;

function tree() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pin-')));
  fs.mkdirSync(path.join(dir, 'prompts', 'tracks'), { recursive: true });
  const role = path.join(dir, 'prompts', 'tracks', 'support-desk.md');
  fs.writeFileSync(role, `# Track guide\n${'a rule the track follows\n'.repeat(2000)}END v1\n`);
  const other = path.join(dir, 'notes.md');
  fs.writeFileSync(other, 'scratch\n');
  return { dir, role, other };
}

test('pinnedPaths: files the span read that match, plus those carried from the previous rule; nothing else', () => {
  const { dir, role, other } = tree();
  const base = path.join(dir, 'prompts', 'tracks', '_shared-base.md');
  fs.writeFileSync(base, 'shared\n');
  const span = [...readCall('t1', role), ...readCall('t2', other)];
  assert.deepEqual(pinnedPaths(span, PIN), [role]);
  assert.deepEqual(pinnedPaths([], PIN, [base]), [base], 'carried even when this span never read it');
  const gone = path.join(dir, 'prompts', 'tracks', 'gone.md');
  assert.deepEqual(pinnedPaths(span, PIN, [base, gone]), [base, gone, role], 'a remembered path stays as it is (capture skips it while missing)');
  assert.deepEqual(capturePinned([gone]), []);
  assert.deepEqual(pinnedPaths(span, null), [], 'off without a pattern');
});

test('capturePinned: the whole file, past the ordinary re-read cap; never cut, never a link, never a credential', () => {
  const { dir, role } = tree();
  const [r] = capturePinned([role]);
  assert.ok(r.text.length > READ_FILE_CHARS, 'longer than an ordinary re-read may be');
  assert.ok(r.text.startsWith('     1\t# Track guide') && r.text.endsWith('\tEND v1'), 'every line, numbered like Read');
  assert.deepEqual(r.input, { file_path: role });
  assert.deepEqual(capturePinned([role], { perFile: 1000 }), [], 'too large: left out, not cut');
  const link = path.join(dir, 'prompts', 'tracks', 'link.md');
  fs.symlinkSync(role, link);
  assert.deepEqual(capturePinned([link]), []);
  const cred = path.join(dir, 'prompts', 'tracks', 'cred.md');
  fs.writeFileSync(cred, 'api_key = "abcd1234efgh5678"\n');
  assert.deepEqual(capturePinned([cred]), []);
});

test('trigger: a pinned role file is replayed in full first, carried to later rules and re-read fresh each time', async () => {
  const { dir, role } = tree();
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: () => {}, render: renderStack, pin: PIN, reads: 3,
    compact: async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; } });
  const head = [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
  const turns = (k, withRead) => Array.from({ length: k }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat();
  const body = (k) => ({ metadata: { user_id: JSON.stringify({ session_id: 'pin-1' }) }, tools: [{ name: 'Read' }],
    messages: [...head, ...readCall('t1', role), ...turns(k), msg('user', [{ type: 'text', text: `next ${k}` }])] });
  t.onRequest('s', body(12));
  const r1 = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r1);
  assert.deepEqual(r1.pinned, [role]);
  assert.equal(r1.reads[0].path, role);
  assert.ok(r1.reads[0].text.endsWith('\tEND v1'));
  fs.writeFileSync(role, '# Track guide\nchanged rules\nEND v2\n');
  t.onRequest('s', body(30));
  const r2 = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r2 && r2.prefixLen > r1.prefixLen);
  assert.deepEqual(r2.pinned, [role], 'carried');
  assert.equal(r2.reads[0].text, '     1\t# Track guide\n     2\tchanged rules\n     3\tEND v2', 'fresh from disk');
  assert.equal(r2.reads.filter((x) => x.path === role).length, 1, 'never twice');
  const again = new RuleStore(path.join(dir, 'store'), () => {}).rules('s');
  assert.deepEqual(again.find((x) => x.prefixLen === r2.prefixLen).pinned, [role], 'valid on reload');
});

test('store: a rule with the most pinned files AND the most ordinary re-reads is valid on reload', () => {
  const { dir, role } = tree();
  const read = (p) => ({ path: p, input: { file_path: p }, text: '     1\tx' });
  const reads = [...Array.from({ length: 5 }, () => read(role)), ...Array.from({ length: 10 }, (_, i) => read(path.join(dir, `f${i}.md`)))];
  const rule = { keepHead: 1, prefixLen: 4, prefixHash: 'a'.repeat(64), summary: 'S', attachments: [], toolRefs: [], reads, pinned: [role] };
  new RuleStore(path.join(dir, 'store'), () => {}).publish('s', rule);
  const logs = [];
  const again = new RuleStore(path.join(dir, 'store'), (x) => logs.push(x)).rules('s');
  assert.equal(again.length, 1, `reloaded, not quarantined: ${logs.join(' | ')}`);
  assert.equal(again[0].reads.length, 15);
});

test('pinnedPaths: a remembered pin turned into a link stays that path (never switches file); a secret-named alias is not pinned', () => {
  const { dir, role } = tree();
  const other = path.join(dir, 'prompts', 'tracks', 'other-track.md');
  fs.writeFileSync(other, '# Another track\n');
  const old = path.join(dir, 'prompts', 'tracks', 'old.md');
  fs.symlinkSync(other, old);                              // the remembered file was replaced by a link
  assert.deepEqual(pinnedPaths([], PIN, [old]), [old], 'not re-resolved to the file the link points at');
  assert.deepEqual(capturePinned([old]), [], 'and not replayed while it is a link');
  const alias = path.join(dir, 'secret-notes');
  fs.symlinkSync(role, alias);                             // a credential-looking name for a matching file
  assert.deepEqual(pinnedPaths(readCall('t1', alias), PIN), [], 'the name the conversation used must pass too');
});

test('trigger: a pinned file too large to replay whole is not replayed cut as an ordinary re-read', async () => {
  const { dir, role } = tree();
  fs.writeFileSync(role, `# Track guide\n${'a long rule line that the track follows\n'.repeat(6000)}END\n`);   // > PIN_FILE_CHARS
  const logs = [];
  const t = new Trigger({ store: new RuleStore(path.join(dir, 'store'), () => {}), trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), render: renderStack, pin: PIN, reads: 3,
    compact: async () => { const blocks = [{ header: 'H', layout: 2, attrs: {}, recompacted: 0, items: [{ kind: 'work-summary', text: 'Did.' }] }]; return { blocks, summary: renderStack(blocks) }; } });
  const head = [msg('user', [{ type: 'text', text: 'USER-OPENING' }]), msg('assistant', [{ type: 'text', text: 'Ready.' }])];
  const turns = Array.from({ length: 12 }, (_, i) => [msg('user', [{ type: 'text', text: `q${i}` }]), msg('assistant', [{ type: 'text', text: `a${i}${'x'.repeat(30000)}` }])]).flat();
  t.onRequest('s', { metadata: { user_id: JSON.stringify({ session_id: 'pin-2' }) }, tools: [{ name: 'Read' }],
    messages: [...head, ...readCall('t1', role), ...turns, msg('user', [{ type: 'text', text: 'next' }])] });
  const r = await t.onUsage('s', { cache_read_input_tokens: 1e6 });
  assert.ok(r);
  assert.deepEqual(r.pinned, [role]);
  assert.equal((r.reads || []).filter((x) => x.path === role).length, 0, 'left out, not cut');
  assert.ok(logs.some((x) => /1 pinned file\(s\) not replayed/.test(x)));
});

test('pinnedPaths: a carried pin this span used again is not the one the cap evicts (Codex r5)', () => {
  const { dir } = tree();
  const f = (x) => { const p = path.join(dir, 'prompts', 'tracks', `${x}.md`); fs.writeFileSync(p, `${x}\n`); return p; };
  const [A, B, Cc, D, E, F] = ['a', 'b', 'c', 'd', 'e', 'f'].map(f);
  assert.deepEqual(pinnedPaths([...readCall('t1', A), ...readCall('t2', F)], PIN, [A, B, Cc, D, E]), [Cc, D, E, A, F], 'B (used longest ago) goes, A (just used) stays');
});
