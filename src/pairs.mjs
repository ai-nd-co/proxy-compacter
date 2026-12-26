// COMPACT_PAIRS_DIR: every part a layout-3 compaction sends to the summariser is also saved as a file of its own, the
// request as built and each answer, so an own summary model can later be tuned or compared on real pairs. Off unless
// the variable names an absolute directory. The files hold conversation text as it was sent, credentials included:
// the directory and each day's directory must be this user's own, not a link, and are kept 0700 (ensurePrivate; on Windows
// their ACLs decide), files are 0600, and nothing here deletes them.
// A failure to save is one log line without content; it never reaches the compaction. The write is not waited for, so
// a pair still being written when the process stops can be lost (its .tmp file may stay behind).
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { ensurePrivate, writeFileAtomicAsync } from './safefs.mjs';

const gzip = promisify(zlib.gzip);

export function recordPair(dir, pair, log = () => {}) {
  return save(dir, pair).catch((e) => {
    try { log(`pair not saved (${e?.code || e?.name || 'error'})`); } catch { /* a log that throws must not reach the proxy */ }
    return null;
  });
}

async function save(dir, pair) {
  const at = new Date().toISOString();
  const data = await gzip(JSON.stringify({ v: 1, at, ...pair }));
  // resolved, so a trailing slash cannot hide a link; each directory is checked before anything is made inside it
  const root = path.resolve(dir), day = path.join(root, at.slice(0, 10));
  for (const d of [root, day]) { await fsp.mkdir(d, { recursive: true, mode: 0o700 }); ensurePrivate(d, { dir: true }); }
  const file = path.join(day, `${at.replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}.json.gz`);
  await writeFileAtomicAsync(file, data);
  return file;
}
