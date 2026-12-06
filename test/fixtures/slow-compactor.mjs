// Test compactor: deterministic, no network, takes COMPACT_TEST_DELAY_MS to answer (a slow GLM).
export async function compactWithEnv({ messages, keepHead }) {
  await new Promise((r) => setTimeout(r, Number(process.env.COMPACT_TEST_DELAY_MS || 1000)));
  return { summary: `<compacted-history>slow stub: ${messages.length - keepHead} messages summarized</compacted-history>` };
}
