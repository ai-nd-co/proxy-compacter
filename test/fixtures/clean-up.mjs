// Clean-up shared by the tests. Hooks run in the order they were registered, and one that throws skips the rest, so the
// hook that deletes a test's folder first stops the processes the test started there: Windows cannot delete a folder
// while a process has files open in it, and a process left running would keep the test file alive.
import fs from 'node:fs';

const started = new WeakMap();
const stop = async (p) => { if (p.code === undefined) p.proc.kill('SIGKILL'); await p.exited; };

// `p`: { proc, code (undefined while it runs), exited (a promise) }
export function stopAtEnd(t, p) {
  started.set(t, [...(started.get(t) || []), p]);
  t.after(() => stop(p));
}

// Windows can hold a file for a moment after its process ended, so a locked folder is tried again.
export const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

export function removeAtEnd(t, dir) {
  t.after(async () => { for (const p of started.get(t) || []) await stop(p); remove(dir); });
  return dir;
}
