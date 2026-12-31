// The two live protocols, frozen: hashes of made-up Claude and Gemini conversations and of the bytes sent once a rule is
// applied, recorded on 99a73f4. A stored rule is found by these hashes and the provider's cache by these bytes, so a
// change in the shared code made for another protocol must leave every value as it is. A value may be recorded again
// only for an intended change of one of these two protocols, which then also needs a path for the rules already stored.
// PRINT_GOLDEN=1 prints the present values.
import './fixtures/own-tmp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRule, canon, matchRule, mediaDigests, mediaPrefixHash, PREFIX_CANON, prefixDigestsOf, prefixHash, replayPlan, RESUME2_CANON, RESUME_CANON,
  resume2PrefixHash, resumeMediaDigests, resumePrefixHash, sha, spanToolRefs, thinkingKey, TOOL_LOADED_TEXT } from '../src/substitute.mjs';
import { projected, sessionKey, spanAttachments } from '../src/trigger.mjs';
import { applyGeminiRule, geminiSessionKey, geminiToCanonical } from '../src/gemini.mjs';

const REMOVED = '[media removed: request limit. You have already seen this, and what you concluded from it still stands. It made room for newer images and documents. Re-reading pushes out others and re-sends everything, so don\'t re-read them all.]';
const png = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const text = (t, extra = {}) => ({ type: 'text', text: t, ...extra });
const user = (...content) => ({ role: 'user', content });
const assistant = (...content) => ({ role: 'assistant', content });
const thinking = (n) => ({ type: 'thinking', thinking: '', signature: `made-up-signature-${n}` });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, extra = {}) => ({ type: 'tool_result', tool_use_id: id, content, ...extra });

const claudeBody = () => ({
  model: 'claude-example',
  system: [text('You look after a made-up greenhouse.', { cache_control: { type: 'ephemeral' } })],
  tools: ['Bash', 'Read', 'Edit', 'Skill', 'ToolSearch', 'Grep'].map((name) => ({ name, description: `${name} tool`, input_schema: { type: 'object' } })),
  messages: [
    user(text('<system-reminder>\nmade-up context\n</system-reminder>'), text('Water the ferns.', { cache_control: { type: 'ephemeral' } })),
    { role: 'system', content: 'mid-conversation note' },
    assistant(thinking(1), text('Looking first.'), use('toolu_1', 'Bash', { command: 'ls /srv/ferns', description: 'list' })),
    user(result('toolu_1', 'pot-a\npot-b')),
    assistant(thinking(2), use('toolu_2', 'ToolSearch', { query: 'select:Grep', max_results: 1 }), use('toolu_3', 'Bash', { command: 'false' })),
    user(result('toolu_2', [{ type: 'tool_reference', tool_name: 'Grep' }]), result('toolu_3', 'exit 1', { is_error: true }), text(TOOL_LOADED_TEXT)),
    assistant(use('toolu_4', 'Read', { file_path: '/srv/ferns/pot.png' })),
    user(result('toolu_4', [text('picture'), png('QUFB')])),
    { role: 'system', content: [{ type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'mist', description: 'mist a pot', input_schema: { type: 'object' } } } }] },
    user(text('Here is how they should look.'), png('QkJC'), text(REMOVED)),
    assistant(thinking(3), use('toolu_5', 'Edit', { file_path: '/srv/ferns/plan.md', old_string: 'a', new_string: 'b' })),
    user(result('toolu_5', 'ok', { cache_control: { type: 'ephemeral' } })),
    assistant(text('Pot A is watered.')),
    { role: 'user', content: 'And pot B? “Soon” – please.' },
    assistant(thinking(4), use('toolu_6', 'Bash', { command: 'echo b > /srv/ferns/b.txt' })),
    user(result('toolu_6', '')),
    assistant(thinking(5), text('Pot B is watered.')),
    user(text('Thanks.')),
    assistant(text('Done.')),
    user(text('Next week again.')),
  ],
});

const call = (name, args, extra = {}) => ({ functionCall: { name, args, ...extra }, thoughtSignature: `made-up-${name}` });
const answer = (name, response, extra = {}) => ({ functionResponse: { name, response, ...extra } });
const geminiContents = () => [
  { role: 'user', parts: [{ text: '<USER_REQUEST>\nWater the ferns.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmade-up time\n</ADDITIONAL_METADATA>' }] },
  { role: 'model', parts: [{ text: 'I should look.', thought: true, thoughtSignature: 'made-up-thought' }, { text: 'Looking first.' }, call('run_command', { CommandLine: 'ls /srv/ferns' })] },
  { role: 'model', parts: [answer('run_command', { output: 'pot-a\npot-b' })] },
  { role: 'model', parts: [call('read_file', { Path: '/srv/ferns/a.md', StartLine: 2, EndLine: 9 }, { id: 'r1' }), call('read_file', { Path: '/srv/ferns/pot.png' }, { id: 'r2' })] },
  { role: 'model', parts: [answer('read_file', { output: 'text' }, { id: 'r1' }), answer('read_file', { output: 'picture' }, { id: 'r2', parts: [{ inlineData: { mimeType: 'image/png', data: 'QUFB' } }] })] },
  { role: 'user', parts: [{ text: '<USER_REQUEST>\nLike this one.\n</USER_REQUEST>' }, { inlineData: { mimeType: 'image/png', data: 'QkJC' } }] },
  { role: 'model', parts: [call('edit_file', { Path: '/srv/ferns/plan.md', Edits: [{ from: 'a', to: 'b' }] })] },
  { role: 'model', parts: [answer('edit_file', { error: 'no such text' })] },
  { role: 'user', parts: [{ text: REMOVED }] },
  { role: 'model', parts: [{ text: 'Pot A is watered.', thoughtSignature: 'made-up-text' }] },
  { role: 'user', parts: [{ text: '<SYSTEM_MESSAGE>\ntimer fired\n</SYSTEM_MESSAGE>' }] },
  { role: 'model', parts: [call('run_command', { CommandLine: 'echo b' })] },
  { role: 'model', parts: [answer('run_command', { output: '' })] },
  { role: 'model', parts: [{ text: 'Done.' }] },
  { role: 'user', parts: [{ text: '<USER_REQUEST>\nNext week again.\n</USER_REQUEST>' }] },
];
const geminiAgent = () => ({
  project: 'made-up', requestId: 'agent/00000000-0000-4000-8000-000000000001/1/e/1', requestType: 'agent', model: 'gemini-example',
  request: { systemInstruction: { parts: [{ text: 'You look after a made-up greenhouse.' }] }, labels: { cascade_id: '00000000-0000-4000-8000-000000000001' },
    tools: [{ functionDeclarations: ['read_file', 'edit_file', 'run_command'].map((name) => ({ name, description: `${name} tool` })) }], contents: geminiContents() },
});
const geminiDirect = () => ({ model: 'gemini-example', contents: geminiContents() });

const h = (v) => sha(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 16);
const hashes = (M, keepHead, cut) => ({
  prefix: h(prefixHash(M, cut)), media: h(mediaPrefixHash(M, cut, keepHead)), resume: h(resumePrefixHash(M, cut, keepHead)), resume2: h(resume2PrefixHash(M, cut, keepHead)),
  digests: h(prefixDigestsOf(M, cut, keepHead)), mediaDigests: h(mediaDigests(M, keepHead, cut)), resumeMediaDigests: h(resumeMediaDigests(M, keepHead, cut)),
});
const ruleOf = (M, keepHead, cut, extra = {}) => ({
  keepHead, prefixLen: cut, prefixHash: resume2PrefixHash(M, cut, keepHead), prefixCanon: RESUME2_CANON, media: resumeMediaDigests(M, keepHead, cut), summary: `made-up summary to ${cut}`,
  attachments: spanAttachments(M.slice(keepHead, cut)), changedFiles: ['/srv/ferns/plan.md'], skills: [{ name: 'watering', text: 'Made-up skill: water slowly.' }],
  reads: [{ input: { file_path: '/srv/ferns/a.md', offset: 2, limit: 8 }, text: 'text' }], toolRefs: [...new Set(spanToolRefs(M.slice(keepHead, cut)))], ...extra,
});

function claudeValues() {
  const body = claudeBody(), M = body.messages, out = { session: sessionKey({ ...body, metadata: { user_id: '{"session_id":"made-up"}' } }) };
  const valid = new Set([4, 5].map((n) => thinkingKey(thinking(n))));
  const rules = [10, 14].map((cut) => ruleOf(M, 2, cut));   // the second is chained on the first: same head, later cut
  assert.equal(matchRule(M, rules), rules[1]);
  assert.equal(matchRule(M.slice(0, 13), rules), rules[0]);
  for (const [canonName, hash] of [[PREFIX_CANON, mediaPrefixHash], [RESUME_CANON, resumePrefixHash]]) {
    const old = { ...rules[0], prefixCanon: canonName, prefixHash: hash(M, 10, 2), media: canonName === PREFIX_CANON ? mediaDigests(M, 2, 10) : rules[0].media };
    assert.equal(matchRule(M, [old]), old);
  }
  for (const rule of rules) {
    const plan = replayPlan(rule, M, body.tools, ['inline-tools-2026-09-15']);
    const sent = { ...body, messages: applyRule(M, { ...rule, toolRefs: plan.toolRefs, toolAdds: plan.toolAdds }, (k) => valid.has(k), plan) };
    out[`cut ${rule.prefixLen}`] = { ...hashes(M, 2, rule.prefixLen), applied: h(JSON.stringify(sent)), projected: h(projected(body, rule)) };
  }
  return out;
}

function geminiValues(raw) {
  const body = geminiToCanonical(raw), M = body.messages, out = { session: geminiSessionKey(raw, body), canonical: h(M.map(canon)) };
  const rules = [6, 11].map((cut) => ruleOf(M, 1, cut, { geminiCanon: 2 }));
  assert.equal(matchRule(M, rules), rules[1]);
  assert.equal(matchRule(M.slice(0, 9), rules), rules[0]);
  for (const rule of rules) out[`cut ${rule.prefixLen}`] = { ...hashes(M, 1, rule.prefixLen), applied: h(JSON.stringify(applyGeminiRule(raw, rule))), projected: h(projected(body, rule)) };
  return out;
}

const GOLDEN = {
  'claude': {
    'session': 'made-up-ac97e67b26',
    'cut 10': { prefix: '9665ec97d83f6e91', media: '7896a127fb75b872', resume: '070e3f6a0e7b3fca', resume2: 'bfe4141c8ed9ee0b', digests: 'c5109e448f9acac3', mediaDigests: 'e46cdb7d45a0518b', resumeMediaDigests: 'bd1b2f31253f7132', applied: '7707b49571e78ef4', projected: 'ee604f95e62aae85' },
    'cut 14': { prefix: 'e8169c8b379d0bad', media: '2ec3bebdc0ea0c34', resume: 'ae237c60c1e084e1', resume2: 'bea34433f3ed7e96', digests: 'd1a46307a8cd3e78', mediaDigests: 'e46cdb7d45a0518b', resumeMediaDigests: 'bd1b2f31253f7132', applied: '3d6cf1c7edf881c5', projected: '46b57f1d289905a7' },
  },
  'gemini agent': {
    'session': 'gemini-ccpa-da53422a-00000000-0000-4000-8000-000000000001-ad5dda3b77',
    'canonical': '0ecbca437a9ae3c9',
    'cut 6': { prefix: '1ee27f490f8e7471', media: '4de0bb0ea650e410', resume: '79b982e3cbf09b9a', resume2: '79b982e3cbf09b9a', digests: 'cff2bd8b41df7864', mediaDigests: '2b61056bdc84a98a', resumeMediaDigests: 'fa34a75e7255d08e', applied: '6d1fee6e24c80e35', projected: '3763fd98a7b2194b' },
    'cut 11': { prefix: 'f96c7524f8209075', media: '4fac6e2d4c272fc2', resume: '51cb25b65ee68f82', resume2: '51cb25b65ee68f82', digests: '4ec87bf1664dcca8', mediaDigests: 'f7f3294f55b80d61', resumeMediaDigests: 'c4e1413700580dbe', applied: '5c2cf5ae4b783dbd', projected: '37276bc8ef49034f' },
  },
  'gemini direct': {
    'session': 'gemini-direct-nocred-anon-94eb60de12',
    'canonical': '8a4cbf9790cb0020',
    'cut 6': { prefix: '6e328eb9f0a939e2', media: 'ce80da1d4198acda', resume: 'e2e51f66792b68fe', resume2: 'e2e51f66792b68fe', digests: 'df2b478188d5eaa9', mediaDigests: '2b61056bdc84a98a', resumeMediaDigests: 'fa34a75e7255d08e', applied: '649307ff11565a32', projected: 'f284d5541fe5012d' },
    'cut 11': { prefix: 'a4def558941dd826', media: '192f2175f1520a80', resume: '6a38de5612c8ca2f', resume2: '6a38de5612c8ca2f', digests: '934b3a8eddf13d63', mediaDigests: 'f7f3294f55b80d61', resumeMediaDigests: 'c4e1413700580dbe', applied: '1868adf53b1f973b', projected: 'a4cc5b8e58e21707' },
  },
};

const now = { claude: claudeValues, 'gemini agent': () => geminiValues(geminiAgent()), 'gemini direct': () => geminiValues(geminiDirect()) };
if (process.env.PRINT_GOLDEN) console.log(JSON.stringify(Object.fromEntries(Object.entries(now).map(([k, f]) => [k, f()])), null, 2));
for (const [name, values] of Object.entries(now)) {
  test(`${name}: prefix hashes, digests and the bytes sent under a rule are as recorded`, () => assert.deepEqual(values(), GOLDEN[name]));
}
