// Test compactor: every summariser out of usage (summarizerOutageWithEnv), a compaction that would take
// COMPACT_TEST_DELAY_MS. A request over the hard cap must be forwarded at once, without starting it.
export async function compactWithEnv({ messages, keepHead }) {
  console.error('outage stub: compaction started');
  await new Promise((r) => setTimeout(r, Number(process.env.COMPACT_TEST_DELAY_MS || 1000)));
  return { summary: `<compacted-history>outage stub: ${messages.length - keepHead} messages summarized</compacted-history>` };
}
export const summarizerOutageWithEnv = () => ({ until: Date.now() + 600000, plans: ['glm', 'claude-cli'], reasons: { glm: 'out of usage', 'claude-cli': 'not logged in (CLI_AUTH)' } });
