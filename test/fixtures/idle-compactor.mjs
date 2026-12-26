// Test compactor for the idle-wake tests: deterministic, no network. Takes COMPACT_TEST_DELAY_MS, fails its first
// COMPACT_TEST_FAIL calls, waits for the file COMPACT_TEST_GATE (when set) to exist, and touches COMPACT_TEST_MARK (when set) just before it returns a summary, so a fake
// upstream can tell whether a request reached it before the compaction finished.
import fs from 'node:fs';

let calls = 0;
export async function compactWithEnv({ messages, keepHead }) {
  const n = ++calls;
  await new Promise((r) => setTimeout(r, Number(process.env.COMPACT_TEST_DELAY_MS || 100)));
  if (n <= Number(process.env.COMPACT_TEST_FAIL || 0)) throw new Error(`stub failure ${n}`);
  while (process.env.COMPACT_TEST_GATE && !fs.existsSync(process.env.COMPACT_TEST_GATE)) await new Promise((r) => setTimeout(r, 20));
  if (process.env.COMPACT_TEST_MARK) fs.writeFileSync(process.env.COMPACT_TEST_MARK, String(n));
  return { summary: `<compacted-history>idle stub: ${messages.length - keepHead} messages summarized</compacted-history>` };
}
