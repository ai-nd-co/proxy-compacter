// What every request does must not hold up the others: a bounded number of hashing passes per request, state files written in the background.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canon, mediaCanon, mediaPrefixHash, prefixHash, resume2Canon, resume2PrefixHash, resumeCanon, resumePrefixHash } from '../src/substitute.mjs';
import { BackgroundFile } from '../src/safefs.mjs';
import { CALIBRATION_FILE, IDLE_SEEN_FILE, RuleStore, Trigger } from '../src/trigger.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pc-loop-'));
const conversation = (n) => Array.from({ length: n }, (_, i) => (i % 2
  ? { role: 'assistant', content: [{ type: 'thinking', thinking: `t${i}`, signature: `s${i}` }, { type: 'text', text: `answer ${i} é 😀` }] }
  : { role: 'user', content: i % 6 ? `question ${i}\nline` : [{ type: 'image', source: { data: `p${i}` } }, { type: 'text', text: `q${i}`, cache_control: { type: 'ephemeral' } }] }));
// the definition the running pass must equal: the lines joined by newlines, hashed whole
const whole = (M, len, k, line) => sha(M.slice(0, len).map((m, i) => (i < k ? canon(m) : line(m))).join('\n'));

test('prefix hashes: any length in any order equals the hash of the whole prefix, in every form', () => {
  const M = conversation(300);
  for (const len of [200, 64, 63, 65, 128, 300, 1, 0, 2, 299, 192, 5, 300, 400, 64]) {
    assert.equal(prefixHash(M, len), whole(M, len, 0, canon), `exact ${len}`);
    for (const k of [2, 3]) {
      assert.equal(mediaPrefixHash(M, len, k), whole(M, len, k, mediaCanon), `media ${len}/${k}`);
      assert.equal(resumePrefixHash(M, len, k), whole(M, len, k, resumeCanon), `resume ${len}/${k}`);
      assert.equal(resume2PrefixHash(M, len, k), whole(M, len, k, resume2Canon), `resume2 ${len}/${k}`);
    }
  }
});

test('prefix hashes: an array whose entry was replaced, or that grew or shrank, is hashed as it is now', () => {
  const M = conversation(200);
  prefixHash(M, 200); prefixHash(M, 70);
  M[10] = { role: 'user', content: 'replaced' };
  assert.equal(prefixHash(M, 200), whole(M, 200, 0, canon));
  assert.equal(prefixHash(M, 70), whole(M, 70, 0, canon));
  assert.equal(prefixHash(M, 9), whole(M, 9, 0, canon));
  M.push(...conversation(5));
  assert.equal(prefixHash(M, 205), whole(M, 205, 0, canon));
  M.length = 150;
  assert.equal(prefixHash(M, 205), whole(M, 150, 0, canon));
});

test('prefix hashes: asking for many prefixes of one request serializes each message a bounded number of times', () => {
  const M = conversation(640);
  let reads = 0;
  // the media form is not cached per message, so each pass over a message reads its content again
  const counted = M.map((m) => ({ role: m.role, get content() { reads++; return m.content; } }));
  mediaPrefixHash(counted, 640, 2);
  const once = reads;
  for (let len = 640; len > 0; len -= 64) for (let i = 0; i < 20; i++) mediaPrefixHash(counted, len, 2);
  assert.equal(reads, once, 'lengths at a kept state are not hashed again');
  mediaPrefixHash(counted, 639, 2);
  assert.ok(reads - once <= once / 640 * 64, 'any other length starts at the nearest kept state');
});

test('a state file is written in the background: one write at a time, the newest version last, private, no temporary file left', async () => {
  const dir = tmp(), file = path.join(dir, 'sub', 'state.json'), done = [];
  const f = new BackgroundFile(file, (e) => done.push(e));
  for (let i = 0; i < 50; i++) f.write(`v${i}`);
  assert.ok(!fs.existsSync(file), 'nothing is written before the caller goes on');
  await f.settled();
  assert.equal(fs.readFileSync(file, 'utf8'), 'v49');
  assert.ok(done.length <= 2 && done.every((e) => e === null), `${done.length} writes`);
  assert.equal(f.settled(), null);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
  f.write('later'); await f.settled();
  assert.equal(fs.readFileSync(file, 'utf8'), 'later');
});

test('a state file that cannot be written is reported, leaves nothing behind, and the next version is written', async () => {
  const dir = tmp(), file = path.join(dir, 'state.json'), done = [];
  fs.mkdirSync(path.join(file, 'x'), { recursive: true });
  const f = new BackgroundFile(file, (e) => done.push(e));
  f.write('a'); await f.settled();
  assert.ok(done[0] instanceof Error);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  fs.rmSync(file, { recursive: true });
  f.write('b'); await f.settled();
  assert.equal(done[1], null);
  assert.equal(fs.readFileSync(file, 'utf8'), 'b');
});

test('a reporter that throws does not end the writing, and each report names the version it is about', async () => {
  const file = path.join(tmp(), 'state.json'), seen = [];
  const f = new BackgroundFile(file, (e, version) => { seen.push(version); throw new Error('reporter'); });
  f.write('a', 1); f.write('b', 2); await f.settled();
  f.write('c', 3); await f.settled();
  assert.equal(seen.at(-1), 3);
  assert.ok(seen.includes(2), 'the newest queued version was written');
  assert.equal(fs.readFileSync(file, 'utf8'), 'c');
});

test('what changed while a state file was being written stays marked as unsaved, and only that', async () => {
  const dir = tmp();
  const t = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: () => {} });
  const file = path.join(dir, CALIBRATION_FILE), scaleOf = (k) => JSON.parse(fs.readFileSync(file, 'utf8'))[k].scale;
  t.saveCalibration('k', { scale: 1, applied: 'a'.repeat(64) });          // written
  t.saveCalibration('k', { scale: 2, applied: 'a'.repeat(64) });          // within the minute: held back
  await t.settled();
  assert.equal(scaleOf('k'), 1);
  assert.equal(t.calibDirty, true);
  t.flush();
  assert.equal(scaleOf('k'), 2);
  assert.equal(t.calibDirty, false);
  // a first write that fails and a queued one that lands: nothing is left to write
  fs.rmSync(file); fs.mkdirSync(file);
  t.log = () => fs.rmSync(file, { recursive: true, force: true });
  t.saveCalibration('k', { scale: 3, applied: 'b'.repeat(64) });
  await Promise.resolve();
  t.saveCalibration('k', { scale: 4, applied: 'c'.repeat(64) });
  await t.settled();
  assert.equal(scaleOf('k'), 4);
  assert.equal(t.calibDirty, false);
  assert.equal(t.calibFailed, false);
});

test('after the flush of a stop, what still arrives is on disk before the call returns', async () => {
  const dir = tmp();
  const t = new Trigger({ store: new RuleStore(dir), idleMinTokens: 1000, log: () => {} });
  t.flush();
  t.seenSent('a', Date.now());
  assert.ok(!fs.existsSync(path.join(dir, IDLE_SEEN_FILE)), 'an ordinary flush changes nothing: still in the background');
  await t.settled();
  t.flush({ stopped: true });
  t.saveCalibration('k', { scale: 7, applied: 'a'.repeat(64) });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, CALIBRATION_FILE), 'utf8')).k.scale, 7);
  t.seenSent('b', Date.now());
  assert.ok('b' in JSON.parse(fs.readFileSync(path.join(dir, IDLE_SEEN_FILE), 'utf8')));
  assert.equal(t.settled(), null);
});
