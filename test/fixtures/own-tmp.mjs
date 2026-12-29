// One temp folder per test process, removed when it ends, whether its tests passed or not. Imported first by every test
// file that makes temp folders: os.tmpdir(), here and in every program a test starts, is inside it from then on. (Each
// test made its own folder right in the system's temp folder and most never removed it: 139,000 were left on one machine.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-t-'));
for (const k of ['TMPDIR', 'TMP', 'TEMP']) process.env[k] = dir;
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* a program still writing there: left behind, never a failed test */ } });
