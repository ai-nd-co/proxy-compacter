// Private files: written whole through an exclusive temporary file, appended without following a link, and checked
// (POSIX) to belong to this user with no access for anyone else. Windows has no mode bits: there the files rely on the
// per-user profile directories they live in (and the installer's explicit ACLs, service.mjs restrictToUser).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const POSIX = process.platform !== 'win32';
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

// `data` written to a new temporary file beside `file` (a random name opened with O_EXCL, so a link or file planted
// under a predictable name is never written through), then renamed over `file`. The result is mode `mode`.
export function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    // on the descriptor, so the mode is set on the file this process created (the umask may have narrowed it)
    if (POSIX) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, data);
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

// The same as writeFileAtomic without blocking the process: a rename over an existing file can take seconds on a busy
// disk, and every request of every conversation would wait for it.
export async function writeFileAtomicAsync(file, data, { mode = 0o600 } = {}) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fh = null;
  try {
    fh = await fs.promises.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    if (POSIX) await fh.chmod(mode);
    await fh.writeFile(data);
    await fh.close(); fh = null;
    await fs.promises.rename(tmp, file);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

// A small state file rewritten whole and often. `write(data, version)` returns at once; one write runs at a time, and of
// the versions that arrive meanwhile only the newest is written. `onDone(error or null, version)` follows each write.
// `settled()` is the running work (it never rejects), or null when there is none: a stop waits for it to end before its
// own last write, so an older version cannot land over a newer one.
export class BackgroundFile {
  constructor(file, onDone) { this.file = file; this.onDone = onDone; this.next = null; this.work = null; }
  write(data, version) { this.next = { data, version }; this.work ??= this.run(); }
  settled() { return this.work; }
  async run() {
    while (this.next !== null) {
      const { data, version } = this.next; this.next = null;
      let error = null;
      try {
        await fs.promises.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await writeFileAtomicAsync(this.file, data);
      } catch (e) { error = e; }
      try { this.onDone(error, version); } catch { /* a reporter that throws must not end the writing */ }
    }
    this.work = null;
  }
}

// `data` appended to `file`, created mode 600; a link in its place is refused (ELOOP) instead of followed, and so is a
// file that is not a regular file of this user's or that others can read (POSIX, checked on the opened descriptor).
export function appendPrivate(file, data, { uid = process.getuid?.() } = {}) {
  // non-blocking: a FIFO put in its place cannot stall the process before the check below refuses it
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW | (fs.constants.O_NONBLOCK || 0), 0o600);
  try {
    if (POSIX) {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (uid != null && st.uid !== uid) || (st.mode & 0o077)) throw Object.assign(new Error(`${file} is not a private regular file of this user`), { code: 'EPERM' });
    }
    fs.writeFileSync(fd, data);
  } finally { fs.closeSync(fd); }
}

// `data` published at `file` only if nothing is there yet (an exclusive temporary file hard-linked into place): two
// writers racing end with one file, never one overwriting the other. Returns false when `file` already existed.
// Without hard links (some Windows file systems) the file is created with O_EXCL directly.
export function createPrivate(file, data, { mode = 0o600 } = {}) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
    if (POSIX) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, data);
    fs.closeSync(fd); fd = null;
    try { fs.linkSync(tmp, file); return true; } catch (e) {
      if (e.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(e.code)) throw e;
    }
    try { fs.writeFileSync(file, data, { mode, flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

// A secret file's text (POSIX: opened without following a link, and on the descriptor a regular file of this user that
// nobody else can read or write); null when it does not exist. Throws with the reason for anything else: a secret that
// someone else could have written or read is not used.
export function readSecretFile(file, { uid = process.getuid?.(), max = 4096 } = {}) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | (fs.constants.O_NONBLOCK || 0)); } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e.code === 'ELOOP') throw new Error(`${file} is a symbolic link; a key file must be a regular file`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if (POSIX && uid != null && st.uid !== uid) throw new Error(`${file} belongs to uid ${st.uid}, not to this user: not used as a key`);
    if (POSIX && (st.mode & 0o077)) throw new Error(`${file} is readable or writable by others (mode ${(st.mode & 0o777).toString(8)}): not used as a key (chmod 600, or delete it and run \`proxy-compacter install\`)`);
    if (st.size > max) throw new Error(`${file} is larger than a key`);
    const buf = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// POSIX: `p` (a file, or a directory with `dir`) must be this user's own and not a link; access for group or others is
// taken away (mode 600 / 700). Returns 'fixed' when the mode was narrowed, 'ok', or 'missing'; throws with the reason
// when `p` is a link, someone else's, or its mode cannot be fixed. Windows: 'ok' without a check (see above).
export function ensurePrivate(p, { dir = false, uid = process.getuid?.() } = {}) {
  if (!POSIX) return 'ok';
  let st;
  try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return 'missing'; throw e; }
  if (st.isSymbolicLink()) throw new Error(`${p} is a symbolic link; refusing to use it for private data`);
  if (dir ? !st.isDirectory() : !st.isFile()) throw new Error(`${p} is not a ${dir ? 'directory' : 'regular file'}`);
  if (uid != null && st.uid !== uid) throw new Error(`${p} belongs to uid ${st.uid}, not to this user (uid ${uid}); refusing to use it for private data`);
  if ((st.mode & 0o077) === 0) return 'ok';
  fs.chmodSync(p, dir ? 0o700 : 0o600);
  return 'fixed';
}

// POSIX: whether a file that is read as configuration or loaded as code (`what`) can be trusted: it must belong to this
// user (or root) and must not be writable by others. Returns null when it can, a warning for a group-writable file, and
// throws for anything worse. Windows: null (no mode bits to check).
export function checkTrustedFile(file, what, { uid = process.getuid?.() } = {}) {
  if (!POSIX) return null;
  let st;
  try { st = fs.statSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (uid != null && st.uid !== uid && st.uid !== 0) throw new Error(`${what} ${file} belongs to uid ${st.uid}, not to this user: it has the authority of local code, refusing to use it`);
  if (st.mode & 0o002) throw new Error(`${what} ${file} is writable by every user: it has the authority of local code, refusing to use it (chmod o-w)`);
  if (st.mode & 0o020) return `${what} ${file} is writable by its group: anyone in that group can change what this proxy runs (chmod g-w)`;
  return null;
}

// An archive file's text, or null. The path comes from a block's attributes, which a request carries: with `root` (the
// archive directory) the file must lie inside it, by its real path before the open and, on Linux, by the path the
// kernel gives the opened descriptor. Always a regular file of at most 64 MB, opened without following a link (and
// without blocking on a FIFO), read with a bound. `root` null: nothing is read; undefined: no directory check (a direct
// library call).
export const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
export function readArchiveFile(p, root = undefined, { max = ARCHIVE_MAX_BYTES } = {}) {
  if (root === null || typeof p !== 'string' || !path.isAbsolute(p)) return null;
  let fd = null;
  try {
    const real = fs.realpathSync.native(p);
    let r = null;
    if (root !== undefined) {
      try { r = fs.realpathSync.native(root); } catch { r = path.resolve(root); }
      if (!real.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) return null;
    }
    fd = fs.openSync(real, fs.constants.O_RDONLY | NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
    if (process.platform === 'linux') {
      const opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (opened !== real || (r && !opened.startsWith(r.endsWith(path.sep) ? r : r + path.sep))) return null;
    }
    const st = fs.fstatSync(fd, { bigint: true });
    const at = fs.lstatSync(real, { bigint: true });
    if (!st.isFile() || st.size > BigInt(max) || st.dev !== at.dev || st.ino !== at.ino) return null;
    const buf = Buffer.allocUnsafe(Number(st.size) + 1);
    let n = 0;
    for (let got; n < buf.length && (got = fs.readSync(fd, buf, n, buf.length - n, null)) > 0;) n += got;
    if (n > max) return null;
    return buf.subarray(0, n).toString('utf8');
  } catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}
