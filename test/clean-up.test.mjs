import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeAtEnd, stopAtEnd } from './fixtures/clean-up.mjs';

test('clean-up: a process the test left running is stopped before its folder is deleted', async (t) => {
  let dir, p, runningAtNextHook;
  await t.test('leaves a process running', (s) => {
    dir = removeAtEnd(s, fs.mkdtempSync(path.join(os.tmpdir(), 'pc-clean-')));
    s.after(() => { runningAtNextHook = p.code === undefined; });   // runs right after the folder's hook
    const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' });
    p = { proc };
    p.exited = new Promise((r) => proc.on('exit', (code) => { p.code = code; r(); }));
    stopAtEnd(s, p);
  });
  assert.equal(runningAtNextHook, false);
  assert.ok(!fs.existsSync(dir));
});
