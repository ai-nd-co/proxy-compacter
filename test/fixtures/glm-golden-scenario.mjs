// The GLM requests a fixed set of compactions sends, captured at the transport (URL, headers, body bytes), for the
// byte-identical regression test (test/backends.test.mjs): adding summariser backends must
// not change one byte of what it sends. The golden file was generated from the code before the backends existed and
// regenerated only for deliberate prompt-text changes (the invented examples in the summariser prompt), with
// `node test/fixtures/glm-golden-scenario.mjs --write`. All fixtures are invented.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const GOLDEN = path.join(here, 'glm-requests.golden.json');

const msg = (role, content) => ({ role, content });
function span() {
  const round = (id, said) => [msg('assistant', [{ type: 'text', text: said }, { type: 'tool_use', id, name: 'Bash', input: { command: `gh pr view 41 --json state #${id}` } }]),
    msg('user', [{ type: 'tool_result', tool_use_id: id, content: `state OPEN on /srv/app/a.js ${'log line '.repeat(300)}` }])];
  return [msg('user', 'opening: you run the review track'), msg('assistant', [{ type: 'text', text: 'ok' }]), msg('user', [{ type: 'text', text: 'watch PR #41' }]),
    ...round('toolu_a', 'checking PR #41 for Alice and Bob'), ...round('toolu_b', 'still checking PR #41')];
}
const BODY = `Task: watch PR #41.\n- checked PR #41 with gh pr view; state OPEN ${'and the log said so '.repeat(30)}\n## Open items\n- none`;
const ENV_KEYS = ['GLM_API_KEY', 'GLM_BASE_URL', 'GLM_MODEL', 'GLM_FALLBACK_MODEL', 'COMPACT_GLM_FALLBACK_MINUTES', 'COMPACT_LAYOUT',
  'COMPACT_BACKEND', 'COMPACT_BACKEND_MODEL', 'COMPACT_BACKEND_FALLBACK', 'COMPACT_GLM_MAX_TOKENS', 'COMPACT_OPEN_ITEMS'];

// Runs the scenario against a compactor module; returns every request as { url, headers, body } (body: the exact string)
export async function captureGlmRequests(mod) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  const requests = [];
  let failFirst = false;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers, body: init.body });
    const model = JSON.parse(init.body).model;
    if (failFirst && model === 'glm-5.4') {
      return { ok: false, status: 529, headers: { get: () => null }, async text() { return '{"type":"error","error":{"type":"overloaded_error"}}'; } };
    }
    const segs = [...String(JSON.parse(init.body).messages[0].content).matchAll(/^=== SEGMENT (\d+)\b/gm)].map((m) => Number(m[1]));
    const text = segs.length ? segs.map((n) => `=== NOTES ${n} ===\nnotes\n- ${'detail '.repeat(40)}`).join('\n') : BODY;
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, async json() {
      return { content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } };
    } };
  };
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.GLM_API_KEY = 'golden-test-key';
    // layout 3 (the archive layout) from the environment
    process.env.COMPACT_LAYOUT = '3';
    await mod.compactWithEnv({ messages: span(), keepHead: 2, cut: span().length, archive: { path: '/x/000002-000007.md', turns: 'T2-T6' }, openItems: ['old item one'], log: () => {} });
    // layout 1 from the environment, with a non-default base URL and models
    process.env.COMPACT_LAYOUT = '1';
    process.env.GLM_BASE_URL = 'https://glm.example.invalid/api/anthropic/';
    process.env.GLM_MODEL = 'glm-5.4';
    process.env.GLM_FALLBACK_MODEL = 'glm-5.3';
    mod.resetGlmFallback();
    await mod.compactWithEnv({ messages: [msg('user', 'head'), msg('user', 'ask'), msg('assistant', [{ type: 'text', text: 'd'.repeat(3000) }])], keepHead: 1, cut: 3, log: () => {} });
    // the primary overloaded: the same request again on the fallback model
    failFirst = true;
    mod.resetGlmFallback();
    await mod.compactWithEnv({ messages: [msg('user', 'head'), msg('user', 'ask'), msg('assistant', [{ type: 'text', text: 'e'.repeat(3000) }])], keepHead: 1, cut: 3, log: () => {} });
    mod.resetGlmFallback();
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  return requests;
}

if (process.argv.includes('--write')) {
  const mod = await import(pathToFileURL(path.join(here, '..', '..', 'src', 'compactor.mjs')).href);
  const reqs = await captureGlmRequests(mod);
  fs.writeFileSync(GOLDEN, `${JSON.stringify(reqs, null, 1)}\n`);
  console.log(`wrote ${reqs.length} request(s) to ${GOLDEN}`);
}
