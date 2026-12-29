// A pinned `_shared-base.md` is not a role file (live 2026-12-06, one rule: the agent re-read the shared
// base in the span, COMPACT_PIN pinned it, and the role lookup never ran, so the rule carried no role file). Alone it
// must not stop the role lookup: inheritance from the session's other conversation runs as if nothing were pinned.
// All fixtures are invented.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuleStore, Trigger } from '../src/trigger.mjs';

const u = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const CONTINUED = 'This session is being continued from a previous conversation that ran out of context. Summary: invented.';
const big = (i) => [{ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i} ${'x'.repeat(4000)}` } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `ok ${i} ${'y'.repeat(4000)}` }] }];
const readOf = (id, file) => [{ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'text' }] }];

function rig() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pinbase-')));
  const tracks = path.join(dir, 'prompts', 'tracks');
  fs.mkdirSync(tracks, { recursive: true });
  const role = path.join(tracks, 'support-desk.md'), base = path.join(tracks, '_shared-base.md');
  fs.writeFileSync(role, '# role\nrules\n');
  fs.writeFileSync(base, '# shared base\nrules for every track\n');
  const logs = [];
  const store = new RuleStore(path.join(dir, 'store'), () => {});
  const t = new Trigger({ store, trigger: 10, fraction: 0.5, hardCap: 1e9, log: (x) => logs.push(x), pin: /[\\/]prompts[\\/]tracks[\\/][^\\/]+\.md$/, compact: async () => ({ summary: 'S' }) });
  const round = async (key, messages) => { t.onRequest(key, { tools: [{ name: 'Read' }], messages }); return t.onUsage(key, { cache_read_input_tokens: 500000 }); };
  return { dir, role, base, logs, store, round };
}

test('a lone pinned shared base does not stop the role lookup: the continued conversation inherits the role file', async () => {
  const g = rig();
  const A = 'sb-sid-1111111111', B = 'sb-sid-2222222222';
  const ra = await g.round(A, [u('You are the support-desk track'), ...readOf('r1', g.role), ...Array.from({ length: 12 }, (_, i) => big(i)).flat()]);
  assert.deepEqual(ra.pinned, [g.role]);
  // after Claude Code's own compaction: a continuation, and the agent re-read only the shared base
  // as Claude Code sends it: its reminders first, then the continuation message (measured in a track's requests)
  const lead = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\ninvented context\n</system-reminder>' }, { type: 'text', text: CONTINUED }] };
  const rb = await g.round(B, [lead, ...readOf('r2', g.base), ...Array.from({ length: 12 }, (_, i) => big(50 + i)).flat()]);
  assert.ok(rb.pinned.includes(g.role), `role file inherited: ${JSON.stringify(rb.pinned)}`);
  assert.ok(rb.pinned.includes(g.base), 'its own base stays, beside the role file');
  assert.ok(g.logs.some((x) => x.includes('no role file pinned in this conversation (only 1 shared base(s)); 2 pinned file(s) taken from the session\'s conversation sb-sid-1111111111')), g.logs.join('\n'));
});

test('a conversation whose earlier rule pinned only the shared base gets the role file at its next compaction', async () => {
  const g = rig();
  const D = 'sb-sid-4444444444', A = 'sb-sid-1111111111';
  // D compacts first, while no conversation of the session has a role file: only the base is pinned
  const first = [u(CONTINUED), ...readOf('r2', g.base), ...Array.from({ length: 12 }, (_, i) => big(50 + i)).flat()];
  const d1 = await g.round(D, first);
  assert.deepEqual(d1.pinned, [g.base]);
  assert.equal(g.store.inheritedPins('sb-sid-5555555555'), null, 'a base-only rule has no role to give');
  await g.round(A, [u('You are the support-desk track'), ...readOf('r1', g.role), ...Array.from({ length: 12 }, (_, i) => big(i)).flat()]);
  // D's next compaction (its first rule is the previous one) now finds the role file
  const d2 = await g.round(D, [...first, ...Array.from({ length: 12 }, (_, i) => big(200 + i)).flat()]);
  assert.ok(d2.pinned.includes(g.role), JSON.stringify(d2.pinned));
});

test('negative control: a subagent of the session that read the shared base inherits nothing', async () => {
  const g = rig();
  await g.round('sb-sid-1111111111', [u('You are the support-desk track'), ...readOf('r1', g.role), ...Array.from({ length: 12 }, (_, i) => big(i)).flat()]);
  const rc = await g.round('sb-sid-3333333333', [u('subagent task'), ...readOf('r3', g.base), ...Array.from({ length: 12 }, (_, i) => big(100 + i)).flat()]);
  assert.deepEqual(rc.pinned, [g.base]);
});
