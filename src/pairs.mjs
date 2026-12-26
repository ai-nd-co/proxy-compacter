// COMPACT_PAIRS_DIR: every part a layout-3 compaction sends to the summariser is also saved as a file of its own, the
// exact request and each raw answer, so an own summary model can later be tuned or compared on real pairs. Off unless
// the variable names an absolute directory. The files hold conversation text as it was sent, credentials included:
// directories are created 0700 and files 0600, and nothing here deletes them.
// A failure to save is one log line without content; it never reaches the compaction. The write is not waited for, so
// a pair still being written when the process stops can be lost (its .tmp file may stay behind).
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzip = promisify(zlib.gzip);

export function recordPair(dir, pair, log = () => {}) {
  return save(dir, pair).catch((e) => { log(`pair not saved (${e?.code || e?.name || 'error'})`); return null; });
}

async function save(dir, pair) {
  const at = new Date().toISOString();
  const day = path.join(dir, at.slice(0, 10));
  const data = await gzip(JSON.stringify({ v: 1, at, ...pair }));
  await fsp.mkdir(day, { recursive: true, mode: 0o700 });
  const file = path.join(day, `${at.replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}.json.gz`);
  await fsp.writeFile(`${file}.tmp`, data, { mode: 0o600, flag: 'wx' });
  await fsp.rename(`${file}.tmp`, file);
  return file;
}
