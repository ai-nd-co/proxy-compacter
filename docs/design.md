# proxy-compacter: design notes

How the proxy works inside: the substitution rules, the compaction layouts, the summariser backends, the budgets and
the measured rules the design rests on. For installing and using it, see the [README](../README.md).

## Layout

- `src/proxy.mjs` — thin pass-through: headers and body bytes untouched unless a rule applies, response piped raw.
  Env: `PORT`, `STORE_DIR` (rules, per session), `COMPACTOR` (module exporting `compactWithEnv`; unset = never
  compact), `COMPACT_TRIGGER` (default 400000 context tokens), `COMPACT_FRACTION` (default 0.5 of the
  not-yet-summarized conversation), `CAPTURE_DIR` (request bodies — private context, never commit), `USAGE_LOG`,
  `BINDING_DIAG=1` (adds the thinking-binding beta so dropped thinking is reported and alarmed),
  `COMPACT_HARD_CAP` (default 900000 estimated tokens, checked against the request after substitution).
- `src/substitute.mjs` — pure rule matching (longest prefix hash), application, strip pinning, cut choice.
- `src/trigger.mjs` — per-session state and rule store; a main-thread response over the trigger starts one
  background compaction. The latest client prefix must still match the candidate when the rule is saved.
  Re-compaction appends the new summary to the previous one (older summaries are never re-summarized).
- `src/compactor.mjs` — builds the summary text for one span with GLM (see Compaction). The proxy places it.
- `src/backends.mjs` — the summariser backends besides GLM: `claude-cli`, `codex-cli` (see Summariser backends).
- `bin/proxy-compacter.mjs`, `src/cli.mjs`, `src/config.mjs`, `src/service.mjs` — the installer CLI (see Installing it
  as a service).
- `tools/compact-capture.mjs` — compacts a captured request body; `--dry` classifies without calling GLM.
- `tools/stub-compactor.mjs` — offline deterministic compactor for pipeline tests.
- `tools/mkrule.mjs` — makes a substitution rule by hand from a captured request and a summary file.
- `npm test` — unit tests (no network).

## Compaction

`compact({ messages, keepHead, cut, fraction, glm: { baseUrl, apiKey, model }, chunkTokens, log })`
returns `{ summary, stats }` for the span `messages[keepHead..cut)`; `compactWithEnv({ messages,
keepHead, cut, fraction })` is the same with GLM taken from the environment (`GLM_API_KEY`,
`GLM_BASE_URL`, `GLM_MODEL`, `COMPACT_CHUNK_TOKENS`) — that is what the proxy loads via
`COMPACTOR=<path>`. `COMPACT_GLM_TIMEOUT_MS` (default 300000) bounds one GLM call, headers and
body both, and `COMPACT_TOTAL_TIMEOUT_MS` (default 1500000) bounds the whole compaction, so a
stalled endpoint fails the swap instead of hanging the client. A blocking request shares one
`COMPACT_TOTAL_TIMEOUT_MS` deadline across the wait for the session lock and all compaction rounds.
The blocking deadline uses the default when the setting is unset or non-positive. If the request that
would be sent still exceeds `COMPACT_HARD_CAP`, it is forwarded as before and logged; Claude Code's own
compaction is the safety net. Only a main-thread request still estimated over `COMPACT_CONTEXT_LIMIT`
(default 1000000, the model's real context window, which the API would reject anyway; never below the hard
cap) while a compaction for it is still running gets a retryable HTTP 529 `overloaded_error`, so that round
can finish and save a rule for the retry; a retry that finds no newer rule is forwarded, so 529s never loop.
With no compaction running it is forwarded and the API answers it.
`count_tokens` uses saved rules immediately.

Idle-wake compaction (`COMPACT_IDLE_MIN_TOKENS`, unset = off): a main-thread request (one whose cache breakpoints ask
for the 1-hour TTL, as Claude Code's main threads do; its subagents use 5 minutes) of a conversation quiet longer than
`COMPACT_IDLE_SECS` (default 3600) whose context is at least `COMPACT_IDLE_MIN_TOKENS` is held: nothing of it goes
upstream until a blocking compaction (fraction `COMPACT_FRACTION`) has settled, then it goes out once, on the compacted
conversation. Its whole prefix is rewritten on that request anyway, so this is the cheapest moment to compact. The
context is the last answered request's usage, or the calibrated estimate when there is none (or a newer rule since).
That usage survives a restart in `<store>/calibration.json`, kept with idle-wake on for every candidate (a 1-hour-cache
request of it was sent) at least half the threshold, not only those forwarded under a rule: the estimate alone runs well below the real context, and a wake
right after a restart was otherwise sized too small and let through uncompacted. Another request of the
same conversation waits for the same compaction; a compaction already running is joined. A failed compaction is tried
once more; a second failure (or `COMPACT_TOTAL_TIMEOUT_MS`) forwards the request under its current rule and logs
`idle-wake compaction failed … forwarded uncompacted`. When each conversation was last requested is kept in
`<store>/idle-seen.json` (refreshed at most once a minute per key); after a restart a conversation with no record is
not idle. A graceful stop writes what both files' throttles still hold (the last send, the last usage); an arrival held
in an idle wake is never recorded, so a restart mid-hold leaves the retry idle. The request is held the way the hard-cap path holds one: no bytes go to the client until the upstream
answers; a client that gives up meanwhile is not forwarded, and its retry joins the compaction.

The background trigger can start earlier based on how fast this conversation has grown and how long
its last compaction took, down to `COMPACT_TRIGGER_FLOOR` (default: `COMPACT_TRIGGER`, so no earlier start
unless set). It never raises `COMPACT_TRIGGER`, and an early start is logged as `starting early`.
The logs distinguish `rule saved`, `rule first applied` (once per rule per proxy process), and
`prefix superseded during compaction`.

`COMPACT_GLM_CONTEXT_TOKENS` (default 400000; `0` = no limit) is GLM's context window: a part with more material than
fits one call (`glmChunkTokens`: the window less 16000 prompt tokens and the calls' `max_tokens`, at least 64000, times
0.85; set the window well above `COMPACT_GLM_MAX_TOKENS`) is summarised in several calls, as for a CLI backend
(live 2026-12-06: 7.4M chars in one call, HTTP 400). Chunks are cut only before an assistant turn, so one run of
messages larger than that still goes as one call, logged as an ALARM.

`COMPACT_GLM_MAX_TOKENS` (default 131072, the models' maximum; clamped to 16000..131072; anything
but a whole number is the default) is the `max_tokens` of every GLM call — summary, corrections,
merge and re-compaction — from the first attempt. It covers GLM's thinking as well as its answer,
so it never sizes the notes; thinking is left unlimited. A call cut off at `max_tokens` is not sent
again unchanged (logged `cut off at max_tokens …; not repeating the same request`): the part takes
its usual fallback, unless a correction is pending for the other model.

The notes' size is limited on the text GLM returns. Each prompt states a budget (summary
`nativeBudgetChars`, up to 16000 chars; merge `mergeBudgetChars`; re-compaction its shrink budget).
The returned notes are measured, not cut: when they pass that budget by more than 1.25x they are
kept as written and a `WARNING notes over budget (<n> chars, budget <b>); kept as written` line is
logged; no further GLM call is made on GLM's own answer, and nothing is truncated. The measure leaves
out the files section, and in layout 3 the open-items section, which is rendered under its own cap
(`MAX_OPEN_ITEMS`).

Every summary call is logged as soon as it returns: `GLM call <n> <model>: <in> in (<cached> cached, <w> cache
write) / <out> out (thinking <t>, text <x>; notes <c> chars, budget <b>), max <max_tokens>, stop <reason>, <s> s,
outcome pending`, and once more when its fate is known: `GLM call <n> outcome: used | discarded (<why>)`, where why is
a category (`max_tokens`, `starved: notes too short`, `open-items correction`, `HTTP 529`, `timeout`, `an earlier
answer was kept`, …), never request or answer text. A count the
response did not give is `?`, never 0. A request that failed and was retried on the fallback
model (`GLM call <n>a`) knows its fate at once and gets one line ending `discarded (<why>; retried on the other model)`. Thinking is the
reported count, or an estimate (`est`) from the thinking blocks' length. Each compaction, merge or re-compaction
closes with `GLM total: <calls> call(s), <in> in (<cached> cached, <w> cache write) / <out> out; discarded <n>
call(s), <in> in / <out> out[; usage unknown for <k> call(s)]`. A call whose output
passes `COMPACT_GLM_OUTPUT_WARN_TOKENS` (default 64000), or that ends at `max_tokens`, also logs
`WARNING glm-output …` with model, thinking, text and material size.

GLM model and fallback (summary, merge and re-compaction alike): `GLM_MODEL` is the primary
(default `glm-5.4`), `GLM_FALLBACK_MODEL` the model a call is retried on at once when the primary
is unavailable (default `glm-5.3`; empty, or equal to `GLM_MODEL`, turns the fallback off).
Unavailable means HTTP 429, any 5xx (529 "overloaded" included), a network error, a timeout, or a
4xx body saying the model is overloaded, unknown or unavailable; any other 4xx (a bad request, a
bad key) is the request's own fault and is not retried. After the primary fails that way the
fallback is called first for `COMPACT_GLM_FALLBACK_MINUTES` (default 15, in memory, per primary
model), then the primary is tried again. A correction goes to the model whose answer it corrects.
When both models fail, the usual retries and back-off apply, each retry again trying both. Every
switch is logged, the per-part line and a closing `GLM answered by …` line name the model, and
the `rule saved` line ends with `GLM <model(s)>`.

Compaction is selective, not uniform:

- **Verbatim, byte for byte**: the human's own messages, and notifications delivered to the
  session — `<channel source=… >…</channel>`, `<task-notification>`, `<teammate-message>`. Channel
  events are also boundaries: the work before and after one is summarized separately, never
  across it. Both measured shapes are handled — an arrival while the session was idle (its own
  `role:"user"` message) and an arrival mid-turn (a `role:"system"` message, possibly carrying
  several elements, whose fixed "a message arrived … / IMPORTANT: this is NOT from your user"
  wrapper is dropped in favour of one `arrived=` marker on the kept element).
- **Summarized by GLM**: assistant text, tool calls, tool results, system reminders, hook output.
  A wrapper counts as harness output only while it sits in the LEADING run of envelopes in its
  block — measured over every transcript on this machine, injections arrive as whole blocks
  (9866) or at the very start of one (8), and trailing: zero. From the human's first word onwards
  everything is theirs, so `Explain <system-reminder>…</system-reminder>` is one verbatim
  `<user-message>`, as is an envelope that is never closed or nested past the bounds. Nesting is
  counted, so an envelope that quotes its own tag ends at its own closing tag.

  The parser runs inside the proxy's event loop, where synchronous work cannot be interrupted by
  an abort timer, so it is linear by construction. Tags are read by a hand-written scanner rather
  than a regex: an attribute class like `[^>]*>` rescans the whole suffix at every candidate
  position when the text never closes, which is quadratic on pasted text full of
  `<system-reminder ` fragments — measured at 400ms for 8k of them, and it grew fourfold per
  doubling. Now `<` and `>` are found with `indexOf` from a position that only ever advances, so
  no character is examined twice; nesting is bounded at 32 and a tag must close within 1024
  chars, past which the text is simply text. A candidate with another `<` before its terminating
  `>` is incomplete markup rather than a tag, and the scan resumes at that inner `<` without
  consuming it, so `<div class="x"` inside a notification cannot take the `>` of the element's
  own closing tag. A failed candidate reports how far it looked, so callers that try several
  carry one forward cursor and never re-examine a region. 50k fragments parse in 0.2ms, 50k
  distinct unclosed `*-hook` candidates in a system message in 5ms, a megabyte of prose full of
  stray angle brackets in 0.2ms.
  Tool results and tool inputs are truncated head/tail before being sent, with the elided size
  stated, so a long result still appears as a round that happened.
- **Quoted in full**: a stretch of work under `smallRunChars` (default 2500) is cheaper and more
  faithful to keep than to summarize; it lands in `<work-detail>`. The same happens to any segment
  whose notes came back no shorter than the material they replace — measured behaviour, not a
  hypothetical: asked to summarize a few hundred characters, GLM writes more than it was given.
- **Attachments**: an image or document the user attached becomes a one-line marker inside its
  `<user-message>` saying the attachment is kept verbatim after the block — the proxy carries the
  original blocks forward. The base64 payload never enters the summary.
- Thinking blocks are skipped: mid-conversation they carry no displayable text.
- An earlier `<compacted-history>` block passes through untouched if one ever reaches the span.
- A `role:"system"` message in the span that carries no channel element (an environment block, for
  instance) is material to summarize, never mistaken for the human talking.

The output is one `<compacted-history>` block whose items follow the original order, so the model
reads the same sequence it originally saw. Nothing is numbered globally and no timestamp or id is
generated, so two blocks concatenate cleanly when a session is compacted twice.

The summarization prompt's priority list is sourced, not invented: the task first, then decisions
and their reasons, instructions and constraints (security-relevant ones preserved verbatim so they
stay in effect after compaction), identifiers, the contents or diff of any file created or edited,
the state of the work, what changed in explicit order, verified versus assumed, and the outputs.
"Be complete on these even at the cost of length; keep everything else concise" — bounded by the
segment budget, which is the outer limit. Sources are cited in the comment above `SYSTEM_PROMPT`;
Claude Code's `<analysis>` phase and its verbatim current-work quote are deliberately left out.
The task line is asked for per segment, not just listed as a priority: in a real run, 0 of 12
segments opened with the task until the per-segment rules demanded the line, then 12 of 12 did.

GLM's summary is kept as written (by design). Two deterministic checks read it, and
both are log only: they never change the notes or the open items and never cause a GLM call. They run once on the
notes each part returns and write one line per part: counts by type, and with `COMPACT_LOG_SAMPLES=1` up to three
samples (never the notes' text):
`part 1/1: checks (log only, notes kept as written): identifiers 1 (1 path; would flag "repos/queue-bax", nearest
"repos/queue-box"); attribution 1 (1 PR; would flag "PR #77" as this agent's act)`. `COMPACT_CHECKS=off` turns the
line off (default `log`). The attribution check flags a commit or PR the notes present as this agent's own act that none
of its own write commands shows; without that evidence (merge, re-compaction) the line says `attribution not checked`.

The identifier check compares each segment's notes against the material they came from (a live compaction wrote
`repos/queue-bax` for `repos/queue-box`). Tokens that
look like identifiers (paths, names, hashes, hosts, `#412`, `host:port`, `image:tag`) and that the
material never contained at a token boundary, but which sit within two edits of one it did, are
flagged. A token with no
near neighbour is GLM's own wording and is left alone. There is no exemption for hyphenated
English words, because `read-only` is structurally identical to `queue-box` and exempting one
would exempt the other; instead the comparison is tuned by what a real run produced. Presence is
checked at a token boundary, so `ab-similarity` counts as present in `ab-similarity/` while a
truncation like `MARK-P` for `MARK-P-A` stays visible, and a short lowercase suffix is treated as
English morphology (`re-encode` / `re-encoded`) rather than a miscopy. Those four false positives
all came from one real compaction, before the rule was tightened.

The comparison corpus is exactly what the model was shown for that segment: its own material plus
the context the prompt embedded (the head extract and the verbatim items actually included,
truncated as they were). Not less, or a name correctly copied from the head is "corrected" towards
a near miss; not more, so another segment's material does not vouch for a name. Exemptions apply
to plain words only — `repos/queue-boxx` is not `repos/queue-box`, and `CONFIG_PATH` is not
`config_path`, while `re-encode` / `re-encoded` and a capitalized plain word still are. A
structured identifier gets no case exemption at all: the one that existed also let `cONFIG_PATH`
and `Repos/queue-box` through, so a flag on a path capitalized at a sentence start is accepted
instead. Distance
is a banded Levenshtein over two reused buffers (exact up to the cap, O(len × cap) rather than
O(len²), pinned against a plain implementation over 12,000 random pairs), candidates are bucketed
by length. Every token first gets the exact and alias checks (uncapped lookups); only the near-match
search after them is capped (`identifierMaxComparisons`) — past the cap whatever was already found
is still reported, and the tokens the search did not reach are counted by type (`near-match budget
spent: unchecked 3 (2 path, 1 name)`) rather than guessed at. A near
match is a candidate: the log says `"x", nearest "y"`. `≈` and `~` around a value, and a
`-` glued to a hash the material holds, are not part of the value (`≈` only around a value that starts with a digit).

Plain-prose wrappers are handled too, because not everything arrives in an envelope. A mid-turn
message the user typed (`The user sent a new message while you were working:`) is kept verbatim as
the human's; a bound-thread or peer arrival (`A message arrived in the bound thread…`,
`[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT]`) is kept verbatim as a notification. The whole
block is kept in each case — splitting the human's words out of the boilerplate would be guesswork.

A `role:"system"` message that carries a channel element AND other substantive text keeps the
element verbatim and sends the rest to GLM as material; only the fixed `A message arrived from … /
IMPORTANT: This is NOT from your user` wrapper is dropped — the known marker plus the rest of its
own sentence, nothing else on the line, so an instruction sharing a line with the boilerplate
survives. It used to be thrown away with it.

Attachments are numbered in span order — ascending over messages from `keepHead` to `cut`, and
within a message in block order, counting `image` and `document` blocks of user-role messages only
— so `[image 3 attached by the user — … as attachment 3]` lines up with the third attachment the
proxy carries forward. `attachmentOffset` continues the numbering across compaction rounds, since
the proxy's carried labels accumulate while each span starts over; `stats.attachments` reports how
many this span numbered.

The leading messages the proxy keeps verbatim are not in the span, so a bounded extract of their
human text (4k chars, reminders stripped) is passed to GLM as context for the `Task:` line. It is
marked as context, never summarized into the output and never copied there.

Chronology is the thing a summarizer loses first, so it is enforced on both sides: the prompt makes
state changes explicit ("initially X; then changed to Y because Z; final state: Y") and forbids
reporting anything as merged, deployed or done unless the material says it happened, while the code
never reorders, merges or dedupes segments — packs may complete in any order, notes are keyed by
their segment's position, and assembly walks the original sequence.

A note that comes back near-empty for real material (GLM can spend an entire max_tokens budget on
thinking and return a sentence) is rejected, not accepted: the segment is retried with more
headroom, and if it keeps coming back unusable — starved or cut off at max_tokens — its material is
kept verbatim. Together with the anti-inflation rule, neither failure direction can put a sentence
or a bloated restatement in place of real work.

Work between two verbatim items forms a *run*; runs are split at `chunkTokens` (default 60k,
tokens estimated as chars/3.5) and several runs are **packed into one GLM call** as numbered
segments, because a session with a live watch channel interleaves notifications with work every
few turns and one call per run would mean dozens of requests. Each segment gets its own notes
back, so placement stays exact; a pack that answers in the wrong shape is retried one segment per
call, and at most `maxSegmentsPerPack` (6) segments share a call so the answer fits in one
response. Each segment carries an explicit length budget (a quarter of its material, floored at
400 and capped at 6000 chars) and `max_tokens` is scaled to the sum of those budgets plus room for
GLM's thinking. Calls run at concurrency 2, temperature 0. If a chunk still fails after its
retries the whole compaction throws and the proxy simply does not swap — a partial summary is
never emitted.

## Summariser backends

The notes can be written by GLM (HTTP, the default) or by the person's own Claude Code or Codex CLI, with their own
login. Every backend has one interface, `complete({ system, messages, maxOutput }) -> { text, thinkingText?, usage?, stop }`
plus `{ name, model, contextTokens, supportsThinking }`; every summariser call (summary, open-items correction, merge,
re-compaction) goes through it, so the fallback, retries, corrections, checks and the call log (`GLM call <n> <model>`,
the model being e.g. `claude-cli:sonnet`) are the same for all of them. The fold is code only.

- `COMPACT_BACKEND` — `glm` (default) | `claude-cli` | `codex-cli`, optionally `:<model>` (`claude-cli:haiku`,
  `glm:glm-5.3`).
  Unset, or `glm` with no `COMPACT_BACKEND_FALLBACK`, is exactly the GLM setup above: same requests, byte for byte
  (`test/backends.test.mjs` compares them with a golden capture). A CLI backend needs no `GLM_API_KEY`.
- `COMPACT_BACKEND_MODEL` — the primary CLI backend's model (GLM's is `GLM_MODEL` or the spec's suffix). claude-cli default `sonnet`; Haiku fits when the material
  does (see context below). codex-cli default: the CLI's own.
- `COMPACT_BACKEND_FALLBACK` — a backend spec the call is retried on when the primary is unavailable (same rules and
  window as the GLM fallback), e.g. `codex-cli` behind `claude-cli`, or `claude-cli` behind `glm`; `none` turns it off.
  Unset: a CLI primary has no fallback, `glm` keeps `GLM_FALLBACK_MODEL`.
- `COMPACT_BACKEND_CONTEXT_TOKENS` — the CLI model's context window (default 200000).
- `COMPACT_BACKEND_EFFORT` — passed as claude's `--effort` / codex's `model_reasoning_effort` when set; unset, the
  backend's own default. Nothing else limits thinking or output.
- `COMPACT_CLAUDE_BIN`, `COMPACT_CODEX_BIN` — the binaries (default `claude`, `codex` on `PATH`).
- `COMPACT_CODEX_USER_CONFIG=1` — keep the person's `~/.codex/config.toml` (a custom provider); by default it is ignored.

How they run: no shell. The binary is found on `PATH` (on Windows by `PATHEXT` only, so npm's `.cmd` shim wins over its
extensionless sh launcher; the shim is read and its script run with node, and any other `.cmd`/`.bat` is refused: set
the binary to the `.exe` or the script). Each call gets an empty working directory of its own (removed afterwards: it
holds the prompt), the prompt on stdin, and the call's deadline (`COMPACT_GLM_TIMEOUT_MS`), which also bounds the
one-time `--help` check; at the deadline the child's process group is killed by pid, descendants included (Windows:
`taskkill /T` while the CLI itself still runs). A failure is an error with a category (`CLI_TIMEOUT`, `CLI_EXIT`,
`CLI_AUTH`, `CLI_BAD_OUTPUT`, `CLI_ERROR`, `CLI_SPAWN`, `CLI_SETUP`), never the CLI's output, which may quote the
material. Not logged in, not installed, or missing its isolation flags (`CLI_AUTH`, `CLI_SPAWN`, `CLI_SETUP`) is not
retried unless a fallback is configured.

- **claude-cli**: `claude -p --output-format json --model <m> --system-prompt-file <f> --tools= --strict-mcp-config
  --setting-sources= --safe-mode --no-session-persistence --disable-slash-commands`, prompt on stdin. No tools, no MCP
  servers, no settings files, no `--dangerously-*` flag. Recursion guard: `ANTHROPIC_BASE_URL` is removed from the
  child's environment and settings files (whose `env` could set it) are not loaded, so the call goes to Anthropic
  directly, never through this proxy. The flags are checked once against `claude --help`: a version without `--tools`,
  `--setting-sources` or `--strict-mcp-config` (or whose help cannot be read) is refused before any text is sent
  (`CLI_SETUP`); `--safe-mode` and the session flags are added when present; a version without `--system-prompt-file`
  gets the system prompt at the head of stdin. Text, usage and stop reason come from the JSON, and only from a run that
  exited 0.
- **codex-cli**: `codex exec --sandbox read-only --skip-git-repo-check --json -C <empty dir> -o <file> --ephemeral
  --ignore-user-config --color never [-m <model>] -`; the system prompt leads the stdin prompt, after one line asking
  for text only. The final message is the `-o` file; usage and reasoning come from the JSON events. A version without
  `--ignore-user-config` is refused unless `COMPACT_CODEX_USER_CONFIG=1`.

Context fitting: a backend with a known window gets material it can hold. Per call, about
`(contextTokens - 16000 prompt - 64000 answer) * 0.85` tokens of material (`fitChunkTokens`; 102,000 at 200k). Layout 3,
one call per part on GLM, then uses its multi-chunk path (the part split before an assistant turn, one call per chunk,
each chunk's notes and open items gathered as layout 2 does); layouts 1 and 2 chunk no larger than that; re-compaction
likewise. A merge is one call over notes and is never split (that would summarize summaries): notes that do not fit are
not merged and the stack is folded instead. GLM's sizing is unchanged. Known limits: a chunk is cut only before an
assistant turn, so one very large turn can still pass the target (the call then fails and the compaction with it, as
any failed call); with several layout-3 chunks each chunk sees the same carried open-items list, and a closure in one
chunk and an update in another are merged by the existing rank rule. When one part fails, sibling calls already queued still run
(the existing worker pool), though the compaction is failed.

Isolation limits: codex-cli's sandbox is read-only, not tool-free: the model is asked for text only, but it could still
run read-only commands and read local files, and what it reads would go to OpenAI as tool output. For that reason
claude-cli is the default for new installations and codex-cli is offered but never the default (an installer must not
pick it on its own). Claude Code's managed (policy) settings still apply under
`--setting-sources=` and `--safe-mode`, so a managed installation's policy hooks see the prompt.

## Keeping a stack of blocks inside a budget

`compact()` returns `blocks` alongside `summary`: plain-JSON structure, normally one block, with
the invariant `renderStack(result.blocks) === result.summary`. The structure is authoritative and
the text is only ever rendered from it — nothing in this module parses rendered output.

```
{ header, attrs: { recompacted?: "1" }, recompacted: 0, items: [
    { kind: 'user',         n, text },     // the human's message, verbatim
    { kind: 'channel',      attrs?, text },// a notification, verbatim
    { kind: 'work-summary', text },        // GLM's notes
    { kind: 'work-detail',  text },        // a short stretch of work, quoted
    { kind: 'verbatim',     text },        // an earlier block carried through, rendered as-is
] }
```

`recompactOldest({ blocks, budgetTokens, glm })` and `recompactWithEnv({ blocks, budgetTokens })`
bring a stack back under budget, returning new `blocks`. Under budget they return the same array
and call nothing. Over budget the OLDEST block's work notes are compressed further, then the next
oldest; the newest block is never touched, and a block already re-compacted can be re-compacted
again — notes of notes, accepted degradation — carrying `recompacted="N"`.

Verbatim items are copied across by reference: they cannot be rewritten, by construction rather
than by care. That matters because rendered payloads are not escaped — a user message quoting
`</user-message>` or `<compacted-history>` is ordinary text to us, but it was a real hazard while
re-compaction parsed its own output: such a payload could end an item early and turn the human's
words into an editable work item. Operating on structure removes the question entirely, which is
why the old text parser is gone rather than hardened.

A block's new version is accepted only if the whole rendered stack gets shorter, so the
`recompacted="N"` marker's own bytes have to be paid for. Failure rules match `compact()`: a GLM
failure throws and the caller keeps its blocks, notes that do not come back shorter are discarded
in favour of the stored ones, and a starved segment keeps its existing notes.

## One-time graft of an old rule (`COMPACT_GRAFT`)

`COMPACT_GRAFT=<session uuid>=<absolute path of an old rule .json>[,…]` (unset = off, every rule byte-identical) gives
a Claude session back a compacted history whose rules stopped matching (the 2026-12-06 restart). At the next proxy
compaction (background or blocking) of that session's MAIN conversation (the conversation that held the old rule; any
conversation Claude Code continued after its own compaction, so every key of a chain of compactions and resumes, its
continuation message found after the reminders, or after exactly the notice Claude Code puts first when the summary
restates Artifact content; or one that shares
messages in memory with a known main conversation of the session, transitively over trims; a key recognised once stays
main for the life of the proxy process; never a subagent, which starts with its task),
once:
- the old rule's blocks become the oldest blocks of the new stack, unchanged (notes, the owner's messages, pointers,
  digests, `archive=`), each marked `grafted="1"`, and the rule's fixed text gets one line after the compaction info:
  `Blocks marked grafted="1": History from before the 2026-12-06 restart, as it was then; the full text of each part
  is in its archive file.` The old rule's skills, pins and re-read files are not copied;
- its open-items list is merged into the newest list of the stack, ahead of it, as carried items with their stored
  ages (they age out as usual); an item already there word for word is not added twice; only the newest block keeps
  a list;
- then the owner pointers / digest and the fold run as usual, so the grafted blocks fold first. The graft itself
  calls no model.

The old rule is only read. It must pass the store's rule checks and `validateBlocks`, render to its own summary and
sit in a store directory of that session; otherwise it is logged, the session is marked done with an error and never
tried again. A graft that would make the request grow is left out of that compaction (the rule is published as it
would have been) and the session stays pending. Sessions grafted or refused are kept in `<store>/graft-done.json`,
so a restart never grafts twice; a stack that already holds grafted history (recorded via `hasGraftedHistory: true`
across merges and folds, `grafted="1"` block markers, `made.graft` ancestry, or a `graft-done.json` entry whose
`into` rule sits in the same conversation key) is never grafted again and hard-cap stack-drop recovery refuses to
rebuild from a point that would drop grafted history absent from the incoming request. The log:
`graft: N session(s) still pending` or `graft: list empty` at start and after each graft, and
`graft: <session8> grafted N part(s) from <old rule> (<chars> chars, ~<tok> est tokens); stack before fold X chars
(~T est tokens), after fold Y chars (~T est tokens); open items +K carried`. A merge (`COMPACT_MERGE=1`) that merges
grafted blocks gives a block without the mark, and the line goes with the last marked block.

## Open items (layout 3)

Layout-3 notes end with a required `## Open items` section (before `## Files to re-read`): one bullet per promise
the agent made to someone, question put to a named person, decision still owed or unmet precondition (merge gate,
approval), each naming who owes what to whom with its last known state; hedges stay hedges. Each bullet takes one of
four forms, shown to GLM with an example each and a counter-example of a finished act:
`OWES: agent → <whom>: <what>. As of <time>: <state>.`, `ASKED: agent → <whom>: <question>. As of …`,
`WAITS: <who> → <decision>. As of …`, `GATE: <step> needs <condition>. As of …`. The (log-only) attribution check reads
the kind: the obligation (first sentence) is a future act, not a claimed one, while an explicit "I merged/pushed …"
anywhere and any finished act in the state clauses ("merged PR #12") is still flagged. Every bullet is carried as GLM
wrote it. The compactor takes the
section out of the notes and stores it as the block's list: a `work-summary` item with an `open` array, rendered as
its text at the block's end (a rollback renders it the same, as one more work summary).

- **Validation**: a missing section, or `- none` where the agent's or people's text reads as open ("waiting for",
  "before merging", "I'll tell …"), gets one corrective retry on the existing retry path, as does a section not in the
  asked shape. Past its correction the notes are kept and a `WARNING` is logged: it never blocks a compaction. The
  identifier and attribution checks read the section too, log only.
- **Carry-forward**: the trigger passes the stack's newest list to the next compaction; GLM sees it as `E1..En`
  and names the items the new part closed on a `Closed:` line. Closed ones go, the rest are kept word for word,
  new ones follow. A kinded item that repeats another (same kind and parties, the same obligation as written, only
  spacing and closing punctuation aside; the state may differ) is one item, in the earlier one's place, with the most
  current text: an explicit `- E n:` update, then a bullet of the returned list, then an earlier answer's validated
  bullet, then the carried copy. Nothing is evicted: past `MAX_OPEN_ITEMS` (40)
  the newest 40 are rendered after one line counting the older ones, every item stays in the stored list and GLM
  sees them all at the next compaction. An update in a section not in the asked shape (the directive rule authorizes
  nothing there) goes to the notes, above the first open-items or files heading, never into either section. Only the newest block keeps a list (`dropSuperseded`); the fold never outlines
  it, the merge layer carries the newest list of the merged blocks as it is, and GLM re-compaction never rewrites it.
- `COMPACT_OPEN_ITEMS=0` turns the section off.
- Age-out: each stored item has an age, the compactions since it was added or last
  updated (`ages` beside `open`; a list written before this has none and starts at 0). A new item and an `- E n:`
  update that changes its text are 0; a carried item left as it was (or only repeated word for word) is one older.
  An item that reaches `COMPACT_OPEN_MAX_AGE` (default 3) leaves the list and is written, as stored, to that
  compaction's archive in a final `## Aged-out open items` section after the turns (the index stays right). The
  list then ends with a note giving the count, the archive file(s) (the newest 5, plus a `grep -l` line for older
  ones) and what to search them for; the record (`agedOut`) is carried forward with the list. If that archive section
  cannot be written (or the file already exists without exactly that section), nothing ages out that round; an
  archive file is created whole and never replaced. `COMPACT_OPEN_MAX_AGE=0` turns age-out off: the stored list is
  then exactly what it was before the feature (no ages, no note; an earlier note is dropped, the archives keep the
  items). A proxy without age-out reads a list that has the note as no list, so before rolling back set
  `COMPACT_OPEN_MAX_AGE=0` and let each conversation compact once. That rewrites only each conversation's newest rule:
  an older stored rule with the note (one a fork could still match) stays unreadable as a list to the older proxy.

Three invariants hold whatever GLM answers (each has a property-style test in `test/open-items.test.mjs` sweeping the
reply shapes the audit used: short, below-minimum, list-only, rewrites, typos, unproven acts, HTTP 400 on retry):

1. Open-items validation never blocks or fails a compaction that has a publishable answer: on any failure the notes
   are published with the previous validated list carried, and the failure is logged.
2. A carried or validated item goes only when a reply explicitly closes it (`Closed: E1`) or updates it (`- E1: …`);
   never by omission, `- none` or a short reply. A malformed section closes and updates nothing. A new item an earlier
   answer validated is carried even if the returned list leaves it out (a new item has no label to close it by).
3. The identifier and attribution checks never change the list, for concise and full replies alike: a misspelled name
   or an act the agent's own write commands do not show is carried as GLM wrote it, and only logged.

## Rules the design rests on (measured)

1. Pass auth through; configure clients with `ANTHROPIC_BASE_URL` only.
2. Keep Claude Code's leading context messages verbatim; fold the summary into `messages[0]` (a mid-conversation
   `system` message must stay followed by an assistant turn).
3. Strip thinking from every assistant turn that predates the first substituted request, once, deterministically
   (preserved thinking binds each block to its exact prefix).
4. Cut only at an assistant-turn boundary, never inside a tool round.
5. Match a rule's compacted span in a form a resume cannot change: Claude Code resumed on another model re-sends the
   history without that model's thinking blocks (and without a "Tool loaded." text after a ToolSearch result), so
   rules hash the span without them and with sorted keys (`prefixCanon: "resume"` / `"resume2"`); text, tool calls and results and
   their order count exactly, the retained head exactly. Older rules record that fingerprint next to them
   (`<rule>.resume` / `<rule>.resume2`) on their next exact match. Non-anonymous Gemini rules (`geminiCanon: 2`) that hold media
   also carry `mediaOmit` (and pre-existing rules backfill a rule-bound `<rule>.media-omit` sidecar on their first intact
   `resume2` match) so AGY rolling inline-image eviction inside compacted turns continues matching while non-media turns
   stay hashed in strict non-marker form, promoted media stay bound to their `tool_use_id`, and competing or unbackfilled
   forks are refused as ambiguous (unbackfilled pre-fix assistant-image-only forks fail closed conservatively until
   backfilled, as pre-fix rules do not store per-message assistant image digests). On rollback to a pre-`mediaOmit` build (`a13576c`), new rules stay readable via their
   standard `resume2` hash, and any successor compacted while rolled back is recognized by its `made.from` lineage on
   re-upgrade. A conversation with rules that matches none logs where it differs
   from its previous request (`note #N no rule matches …`: message index, role, block types, thinking counts; no content).
6. Line up the retained head when only Claude Code's effort message moved: a system message with no content and an
   `output_config`, sent after `messages[0]` only to models that take it. A fallback to another model drops it and every
   later message moves up one; going back brings it back. A rule in the current form (under any key but the shared
   `default-` one, with the same first message) then matches through a view in the request's positions (the request's
   own head is sent, the cut moves with it; logged once as `matched with its head lined up`). Rules store the effort messages of their head (`headControls`); an older rule
   is lined up only where its stored per-message digest names one of the known effort levels. At the same cut a rule
   of the conversation's own key wins, and within a key a rule matched as it is. Thinking signed under a lined-up head is recorded under a tag of that head.
7. Below the hard cap, a compaction never drops the stack the conversation was last answered under
   (`<store>/calibration.json` keeps that rule's id and the estimate's usage calibration per conversation key across
   restarts; written at once when the rule changes, otherwise at most once a minute). When that rule matches no longer,
   or only an older rule of the stack does, while the request still holds the messages just before that rule's cut (in
   their order, or by stored-digest in-place continuity at shift 0), nothing is compacted on the background trigger
   or on idle-wake and `ALARM [compact] … not compacting …` is logged. An answer under a rule that does not carry that
   stack does not replace it while the request still holds its history, nor does a late answer to an older request
   (ordered by monotonic request sequence for both applied-rule — incorporating the latest active miss sequence/timestamp
   for non-carrying transitions while preserving out-of-order descendant advancement — and usage-calibration updates when
   available, else request timestamp). When another conversation's longer rule won the match, the compaction starts from this
   conversation's own rule that carries the stack. The check runs again right before a new rule is published (including
   repeating ambiguity/pending/incomplete verification before ordinary publication, not only hard-cap recovery). A
   conversation rewound strictly before that cut (`messages.length < ref.prefixLen`) compacts as usual, while a request
   holding all `ref.prefixLen` messages (`messages.length >= ref.prefixLen`) remains eligible for in-place continuity.
   Only on the hard-cap blocking path (`ensureUnder`), when
   the match is unambiguous and at least `STACK_RECOVERY_MISSES` (2) consecutive unambiguous main-thread requests
   (counted once at observation via immutable request sequence and generation `refGen`; reset on any match, rewind,
   ambiguity, or indeterminate authoritative/ancestry lookup so misses cannot accumulate across an unobserved rewind
   during an I/O or unresolved-parent outage) have missed the applied stack while stored per-message digests verify in-place continuity (same opener,
   head-control-aligned shift 0, and either ≥50% in-place with exact last-3 tail, ≥75% in-place with at least one match
   in the last 10 prefix messages, or — for pre-`mediaOmit` media-bearing Gemini rules subject to dense user-turn image
   eviction — ≥45% overall with ≥2 assistant turns, ≥85% assistant-turn match, and a match in the last 10 messages) and
   three-valued grafted-history provenance (`hasGraftedHistory` / `grafted="1"` / `made.graft` ancestry / same-conversation `graft-done.json`
   entry; checked both pre- and post-summarisation for both named and anonymous recovery symmetrically against
   predecessor rule ancestry, refusing whenever either `ref` or `prev` ancestry is broken/missing/unreadable or
   `graft-done.json` is unreadable as well as when grafted history would be dropped, and requiring any reused
   pre-existing candidate to match the selected predecessor and carry the required grafted provenance) is positively verified safe, the proxy recovers by re-compacting
   fresh from the longest exact non-tolerant `made.from` ancestor (or turn 0), recording `made.recoveredFrom` and
   carrying owned non-anonymous recovery skills/pins/hub identity strictly at lowest priority. Before invoking the
   summariser it runs read-only `<store>/<session>/superseded/` preflight (for all named and anonymous recovery paths,
   including named borrowers whose own directory has zero victims); after summarisation and before writing archives or publishing, it checks
   `latestPrefix`, `refGen`, unresolved pending-recovery state, ambiguity, and full two-pass preflight including an
   ownership-verified hard-link capability probe (`probeHardLink`, capturing BigInt identity from the exclusively opened
   descriptor via `fstatSync` before unlinking only verified owned files and failing preflight on any cleanup or
   identity error) between each required active directory and its `superseded/` destination (refusing cleanly before
   writing `PENDING_RECOVERY` or publishing a candidate on filesystems without hard links, so the prior active stack
   remains usable and no unresolved transaction is left behind), then validates every planned victim's on-disk JSON
   generation against the cached victim (identity, cut, predecessor, `lineage()`, graft provenance
   `hasGraftedHistory`/`made.graft`/grafted blocks, and `sigFileFor` replacement digest; also refusing retirement
   whenever an on-disk victim carries grafted history that the recovery predecessor does not, invalidating cache and
   aborting cleanly without quarantining rules on OS I/O errors) and writes a generation-specific file-manifest journal
   (`<store>/<session>/PENDING_RECOVERY`, `v: 2`, no `.json` suffix so older binaries ignore it) recording the planned
   candidate SHA-256 (or exact persisted digest when reusing a verified same-provenance candidate) and every planned
   JSON (including a collision-free `reservedSigDstName` for signature-free victims), sidecar, and `.sigs` move (with
   exact byte length + prefix SHA-256 for append-only `.sigs` journals, strictly disjoint from the candidate path
   including case-insensitive aliases; for anonymous recovery, a candidate-only journal with `anonCandidateOnly: true`
   and `moves: []` that can never retire pre-existing rules) before strict hard-link-only exclusive publication
   (`createPrivate(..., { strictHardLink: true })`, writing the complete payload to a private temporary file and
   linking atomically into place, treating only verified `ENOENT` as absence so a concurrently arriving canonical file
   or dangling symlink is never overwritten and an unexpected link failure cannot leave partial bytes at the final
   candidate pathname). Only after publication succeeds (rejecting any unrelated pre-existing rule at the same
   prefix identity) does it strictly execute the planned moves after verifying each planned file's presence and
   generation for the conversation's own uncarried `made.from` lineage into `<store>/<session>/superseded/` without
   deleting files, never touching unrelated branches, borrowed rules of other conversations, or pre-existing rules in
   shared anonymous directories, keeping JSON and sidecars on one collision-free stem, redirecting in-flight `.sigs`
   writes into `superseded/` across cache evictions via shared path redirection (`sigRedirects`, keeping each rule
   handle's `_sigFile` at its canonical active path, pre-installing redirects for planned signature-free victims as
   soon as `PENDING_RECOVERY` is written — so even an early failure before retirement routes legitimate late first
   signatures to `reservedSigDstName` instead of creating an unverified active journal — installing redirects
   immediately on each forward `.sigs` move,
   updating routing immediately when each `.sigs` file returns to active during per-victim rollback, live restoration,
   or incremental replay — determining signature-free ownership strictly by exact equality with `origSigFile` even when
   an older generation's `.sigs` file shares the JSON basename, and validating & hard-linking any late-created `reservedSigDstName` regular journal back to
   active for signature-free victims while keeping the superseded hard link and redirect intact until `PENDING_RECOVERY`
   clears so any interrupted restoration retains recorded BigInt inode proof across retries and any unverified active
   occupant at the signature-free path is preserved untouched and frozen fail-closed — while centralizing
   generation-wide freezing via `freezeSigGeneration` in `brokenSigJournals` and keeping redirects intact whenever
   signature restoration or committed/uncommitted replay fails (including early stat/read errors, digest mismatches,
   collisions, missing generations, or move failures) in per-victim
   rollback, full activation restoration, or replay so conflicting active
   occupants are never modified, synchronizing `_sigs` and `_journalBroken`/`brokenSigJournals` across cached handles
   sharing the same generation on late `addSig` without bypassing a frozen journal boundary, and clearing only the
   exact restored victim generation's digest-verified derived `sigFileFor` / sig move on live restore or same-process
   rollback replay so earlier committed redirects survive — even across regenerated rules sharing the same canonical
   JSON basename — and outstanding restored handles write back to active `.sigs`), enforcing regular-file checks
   (`lstatSync(...).isFile()`) uniformly across active (`readJournal`) and retired (`superseded/*.sigs`) signature
   reads so symlinks and dangling symlinks freeze provenance conservatively, and keeping `superseded/*.sigs`
   readable by `summaryThinkingKeys` (failing closed / marking frozen whenever root enumeration fails, a session
   directory has unresolved pending recovery, an incomplete I/O read, or any active/retired generation in that
   directory with a frozen signature journal in this process) and superseded rules (including moved
   `.resume`/`.resume2`/`.media-omit` sidecars) resolvable via `ruleByIdDetailed` / `findSupersededByIdDetailed` for
   borrowers (propagating accumulated `incomplete: true` across both active and superseded lookups whenever root
   enumeration fails, a retired `.json` or sidecar is non-regular, malformed, or schema-invalid, or any scanned
   parent/sibling directory has incomplete reads or unresolved `PENDING_RECOVERY`,
   without discarding earlier incompleteness on a later match, so borrowers never bypass the stack-drop guard or
   advance `applied` while an authoritative reference or parent transaction is unavailable; note operationally that
   because Claude matching scans eligible non-Gemini directories in the shared store, a persistent unresolved recovery
   or incomplete read in one Claude directory suppresses cross-conversation matching for sibling Claude sessions until
   reconciled or repaired). Calibration persistence
   (`calibration.json`, guarded against overwriting corrupt files, preserving malformed per-session entries verbatim
   and refreshing both repaired entries AND updated still-malformed raw values on every successful read even before
   first session initialization or during transient refresh read errors while retaining dirty
   updates for retry, overwriting authoritative calibration with provisional defaults when a transient read error
   recovers during a save, or pruning dormant pending sessions unless `PENDING_RECOVERY` is positively proven absent via
   `ENOENT`, and holding provisional applied-rule transitions and compaction until whole-file or per-session repair
   rehydrates authoritative state) runs before committing live `applied` state; live transaction publication,
   retirement, post-publish matching, and rollback run under transaction-scoped ownership (`activePendingTx`, avoiding
   self-reconciliation and corrupt-rule quarantine on cache misses or transient read errors while tracking
   `txIncomplete` across JSON and matching-sidecar reads so an incomplete transactional read can never publish, retire,
   cache, or activate a partial rule set and invalidates all affected transaction keys including legacy Gemini keys on
   failure; ordinary rule loading likewise never quarantines files on OS I/O errors, reuses its directory listing
   without unguarded re-reads including during corrupt-rule quarantine, records legacy `SUBSTITUTED` substitution
   evidence in memory (`this.marked`) as soon as directory listing observes any rule or quarantined rule even when an
   earlier rule/sidecar read fails, leaves the directory uncached for retry if marker creation fails — with
   `everSubstituted` also failing closed conservatively to `true` on incomplete reads, unresolved pending recovery,
   non-`ENOENT` marker stat errors, or store-root enumeration errors — and tracks `incompleteReads` across
   directory listing, rule JSON, and matching sidecar OS I/O errors — while keeping genuinely malformed sidecars
   ignorable/self-healing — so matching, compaction, `onUsage` applied-rule transitions and `held` caching (rechecking
   unresolved state after cold rule loading and propagating both `incompleteReads` and `unresolvedPending`), ordinary
   publication, and `summaryThinkingKeys` all fail closed without caching a partial list until I/O recovers), strict retirement enforces complete planned-move
   accounting so a missing or transiently unreadable planned victim can never be silently skipped, and post-publish
   activation verifies directly against disk (independent of warm cache, treating only genuine `ENOENT` as
   legacy-directory absence) that BOTH the in-memory published object AND the post-match cached object for the canonical
   candidate match the persisted manifest SHA-256, complete normalized matching metadata, and all replacement-bound fields
   (`summary`, `replacementDigest`, presence-preserving `toolRefs`/`toolAdds`, `pinned`, `blocks`, `legacy`, `header`,
   `hubName`, graft provenance, and `made.recoveredFrom`), and that every other active/legacy `.json` rule is schema-valid
   and its complete matching metadata (`ruleId`, `prefixLen`, `keepHead`, `prefixHash`, `prefixCanon`, `geminiCanon`, `made.from`,
   `lineage()` normalized `compactedAt`/`made.at`, `prefixDigests`, `headControls`, `media`, normalized attachment
   count, and `.resume`/`.resume2`/`.media-omit` sidecars) matches the post-match cache with no conflicting same-ID
   alternative `.json` file in either primary or legacy directories; every pre-commit failure exit (thrown publication, null publication — retaining
   `PENDING_RECOVERY` on unknown/I/O candidate state for both newly planned and reused pre-existing candidates just like thrown publication — unrelated-rule rejection, or
   failed retirement/matching/verification/calibration) converges through a single verified cleanup path
   that moves aside only the exact newly created candidate file whose persisted digest still matches the planned
   generation (including on anonymous recovery, never touching pre-existing rules under alternative filenames or
   external replacement bytes), restores previously retired files non-overwritingly via `moveExclusive` (using atomic
   hard-link + unlink with optional pre- and post-link BigInt inode and SHA-256 verification so candidate replay removal
   cannot move replacement bytes arriving after initial verification, failing closed with zero modification to source or destination on unexpected post-publication
   hard-link errors and preserving both generations if a newly arrived file occupies the original path), and clears
   `PENDING_RECOVERY` only after verifying candidate absence/rollback, reconciling pre-installed signature-free
   redirects, and verifying all planned original victim files
   are intact on disk (retaining `PENDING_RECOVERY` and holding the session fail-closed with transaction-wide cache
   invalidation otherwise), with repeated attempts for an unchanged active rule set (preserving the pre-activation
   rule-set signature across unresolved reconciliation) across the session and any legacy Gemini key bounded by
   `retryMs`. Once calibration commits, `PENDING_RECOVERY` is cleared (or if removal fails, the session stays
   unresolved with invalidated cache — blocking matching, publication, calibration writes, and late `onUsage`
   applied-rule regressions — until cleanup succeeds). Across process interruptions (temp-file atomic replace without
   explicit fsync; power-loss durability is not claimed), the next store load replays the manifest file-by-file and
   idempotently — verifying the committed candidate digest before finishing victim retirement when `calibration.json`
   committed `candidateId`, or verifying a reused pre-existing candidate / rolling back a verified newly published
   uncommitted candidate (moving candidate sidecars/sigs before candidate JSON, re-verifying the candidate's BigInt
   identity and SHA-256 at removal time via `moveExclusive` before unlinking, and sweeping orphaned candidate sidecars
   across repeated interruptions; treating only genuine `ENOENT` as absent and holding unreadable or non-regular
   candidates fail-closed) and restoring SHA-256-verified victims (prefix-verified + append-validated from the single
   already-read buffer for `.sigs`, verifying or deriving exact `origSigName` from digest-verified victim JSON,
   reconciling any late-created `reservedSigDstName` journal back to active, and requiring matching BigInt device and
   inode across all committed, candidate-cleanup, and victim-restore replay branches whenever both source and
   destination exist so independently created byte-identical files are never unlinked) otherwise, and holding the
   session fail-closed if the journal, calibration, candidate, or files cannot be verified cleanly. Note on rollback: older binaries (`711a7c0`, `5af6763`) read recovered active rules cleanly and ignore
   `superseded/` and `PENDING_RECOVERY`, so they do not reconcile pending recoveries or scan `superseded/*.sigs` on
   Claude (existing `SUBSTITUTED` thinking-stripping safety nets remain active).

## Safety

Never point a live session at it, never edit `~/.claude/settings.json` for a test; drive tests with a throwaway
`claude -p` that has its own `ANTHROPIC_BASE_URL`, hooks off and no MCP servers.

## Verified behaviour (throwaway sessions, 2026-10-06)

- Auto-trigger: fires on the first main-thread response over `COMPACT_TRIGGER`, saves the rule, the next request
  applies it; following turns write ≤ ~300 cache tokens; no thinking dropped (`input_transformations: []`).
- Oversized history: a resumed session with ~1.8M estimated tokens of local history is sent by Claude Code as-is
  (it trusts API usage, does not compact or block on its own); the hard-cap path compacts it before forwarding.
- Proxy down: the client retries ~3 minutes, then fails that turn with ECONNREFUSED; the session survives. A
  restart shorter than that is invisible; rules persist on disk. Run it supervised (Restart=always).

## Installing it as a service

`proxy-compacter` (the package's `bin`) installs the proxy as a per-user service on Linux, macOS and Windows. No
administrator rights; it never edits `~/.claude/settings.json` or a shell profile unless asked (`env --persist`).

```
proxy-compacter install [--backend claude-cli|codex-cli|glm] [--model M] [--port 8790] [--name N]
proxy-compacter status | doctor | start | stop [--force] | restart
proxy-compacter uninstall [--purge] [--force]
proxy-compacter env [--shell bash|zsh|fish|powershell|cmd] [--persist]
proxy-compacter wrap -- <claude arguments>
proxy-compacter run [--config FILE] [--port P] [--backend B] [--model M] [--log-file FILE]
```

- **install** writes `config.json` (mode 600) to the OS config directory — Linux `$XDG_CONFIG_HOME/proxy-compacter`
  (`~/.config/…`), macOS `~/Library/Application Support/proxy-compacter`, Windows `%APPDATA%\proxy-compacter` — and
  keeps rules and archives in the data directory (`$XDG_DATA_HOME/proxy-compacter`, `…/Application Support/proxy-compacter/data`,
  `%LOCALAPPDATA%\proxy-compacter`). The default summariser for a new install is `claude-cli`; its binary is looked
  up now (a service starts with a short PATH) and its sign-in checked. Only `--backend glm` asks for a key, which is
  stored in `glm-key` next to the config, mode 600 (Windows: an ACL for the user alone). It then registers the service
  — a systemd `--user` unit (`~/.config/systemd/user/<name>.service`, log in the journal), a launchd LaunchAgent
  (`~/Library/LaunchAgents/io.github.ai-nd-co.<name>.plist`), or a Task Scheduler task at logon (a hidden `wscript`
  launcher; where a policy refuses the task, the launcher goes into the user's Startup folder) — starts it, waits for
  its health answer, and sends Claude Code's own `/api/hello` through it to the API. Running it again changes the
  settings given and restarts the service. Every file it writes carries a "Written by `proxy-compacter install`" line
  and the config path: a service of the same name it did not write for this config (a hand-written unit such as
  `deploy/proxy-compacter.service`) is never stopped, overwritten or removed. An install under another `--name` keeps
  its data in its own subdirectory. Paths with `$` (systemd) or `%` (Windows) are refused rather than escaped.
- **uninstall** stops and removes the service and keeps the config and data; `--purge` deletes the files the
  installer and the proxy wrote (config, key, store, archive, logs, control file), and a directory only when that
  leaves it empty. A stop that fails leaves everything in place.
- **status**: service state, port, summariser, the last compaction lines. **doctor**: node, the service manager, the
  summariser CLI and its sign-in (or the GLM key), the port, and whether this shell routes through the proxy.
- **Client key.** `install` (and `run`, for a config made before client keys) creates `client-key` beside the config
  (user-only). An installed proxy runs with `COMPACT_CLIENT_KEY` and `COMPACT_REQUIRE_CLIENT_KEY=1` and answers 401 to
  any request without the key in `x-proxy-compacter-key`, before reading its body; the header is never forwarded.
  Claude Code's own `/api/hello` check (no body, no custom headers) is forwarded without it. Every request must also
  have `Host: 127.0.0.1:<port>` or `localhost:<port>` and no `Origin`/`Sec-Fetch-Site`/`Sec-Fetch-Dest`/`Sec-Fetch-User`
  (browsers), and fit `COMPACT_MAX_BODY_BYTES` and `COMPACT_MAX_REQUESTS`. A hand-configured proxy without a key serves
  every local caller and warns at start.
- **env** prints the lines that route Claude Code through the proxy for the given shell: `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_CUSTOM_HEADERS` with the client key, read from the key file when the line runs. **wrap** runs one `claude`
  with both, nothing else changed, and only after the proxy on that port answered a fresh nonce with the HMAC of this
  install's key. This proves the listener at the moment of the check; Claude Code then opens its own connection, so a
  program that took the port between the two would still receive the session (loopback has no certificate to pin).
  `env --persist` asks at the terminal before it adds both settings to `~/.claude/settings.json` (a copy of the old
  file is kept; the file is written user-only). It fails closed: no session reaches the API while the proxy is
  stopped, and whatever then listens on the port receives the requests.
- **run** is the proxy in the foreground, which is what the services start. Settings: command-line flags over the
  config file over the environment. Without a config file and flags it is `node src/proxy.mjs` with the environment
  as it is, so a hand-written unit with an `EnvironmentFile` (as in `deploy/`) works unchanged. The config's `env`
  object passes any other proxy setting (`COMPACT_TRIGGER`, …).

Stopping: systemd and launchd send SIGTERM (graceful drain, below). Windows has no SIGTERM and a task's End is a hard
kill, so the installed proxy also listens on `/_proxy-compacter/` — `GET …/health`, and `POST …/stop` with the token
it writes to `control.json` in the data directory (user-only) — which starts the same drain; `proxy-compacter stop`
and `uninstall` use it and end the task once the process has exited. A proxy that cannot drain (no control file, or
still draining after 90 s) is ended only with `--force`. A console Ctrl+Break (SIGBREAK) drains too. These paths exist only
when `COMPACT_CONTROL_FILE` is set (always under `run` with a config); a proxy started without it forwards them like
any other path.

On Linux, `PROXY_COMPACTER_SYSTEMD_DIR` puts the unit in another directory the user's systemd reads (tests use it).

Re-read files (`COMPACT_READS`, `COMPACT_PIN`) are checked to be the file at the real path that passed the filters: on
Linux by asking the kernel for the open descriptor's path; on macOS and Windows, which have no such call in Node, by
the real path and the device and inode. The latter can be beaten by a local process that swaps a directory link back
and forth between the checks, so on macOS and Windows both features are off: the installer writes `COMPACT_READS=0`
and no `COMPACT_PIN`, and the proxy ignores either there with a note in its log (there is no override). Every
re-read, pinned, role and read-first file must also lie inside the read roots (`COMPACT_READ_ROOTS`, default the
workspace of `COMPACT_ROLE_DIR` and the `COMPACT_READ_FIRST_ROOTS` directories), by the name the conversation used and
by its real path; a role directory reached through a link needs its target inside a root too. Rules made before the
roots were set keep the reads they stored until their conversation compacts again. `doctor` also checks that the node
binary the service starts with still exists (after a node upgrade, run `install` again).

Pinned files (`COMPACT_PIN`, a regex on the real path, e.g. `/prompts/tracks/[^/]+[.]md$`) are re-read in full at
every compaction once the conversation has read one. Each pinned role file is replayed with the `_shared-base.md`
beside it and the files its first 40 lines name as read first (backticked paths in a sentence that says "read
first", "read in this order" or "read … before"), resolved against the workspace that holds its `prompts/`
directory; at most 10 files, 200k characters each and 300k in all, a file over a cap logged and left out, never cut.
Role files get the slots and the budget first, then their shared bases, then their read-first files; once a shared
base (or a read-first file) is over the total cap, nothing below it is taken in its place. Pinned copies of one role
file (the same name, e.g. one in a scratch worktree) collapse to one: the copy in `COMPACT_ROLE_DIR` when it is among
them, otherwise the most recently used; the dropped copy is logged `pin collapsed: <dropped> -> <kept>` and is not
re-read either. A file with the same content as one already replayed is sent once.
A path phrased "the Name workspace `docs/…`" resolves only against a root named in
`COMPACT_READ_FIRST_ROOTS=name=/abs/dir,…` and is otherwise logged as not found. A read-first
`<root>/.claude/skills/<name>/<file>.md` (root: the role file's workspace or a named root) is the one `.claude` path
allowed, and only as a read-first file; everything else under `.claude`, and any home `~/.claude`, stays out. A carried pin whose file is gone is
dropped. With `COMPACT_ROLE_DIR=/abs/dir` a conversation with no role file pinned gets `<dir>/<hub name>.md`, the
name taken from the agent-hub plugin's SessionStart text; a conversation with no such text (a session started outside
the workspace that has the hub hook) takes it from its first user message when that starts "You are the <name> track"
(after Claude Code's own reminders; later messages never count). The hub name wins when both are there.
Each skill the rule replays adds the files its first 80 lines say to read first, after every role file's own files:
the role-file cue, plus "before" anywhere in the sentence ("Before sending any message, read `docs/people.md`") and
"open" or "load" for "read"; the verb must be an instruction (at the start of a sentence or clause, or after "must",
"always", "then" and the like), and "; " ends a sentence. Only the paths after the verb count ("Before editing `a`,
read `b`" names `b`), and an instruction ending in ":" takes the list items right under it. A relative path resolves
against the workspace holding the skill's `.claude/skills` (a skill in the home `~/.claude` has none), a bare name
missing there against the skill's own directory; the guards, the per-file cap and the total cap are those of a role's
read-first files (the `.claude/skills` exception only under a pinned role file's workspace or a named root, never
because the skill's text names a directory), and these files
share a 60k-character budget of their own. A file already pinned is not repeated. They are derived from the skill's
text at each compaction (`skill read-first: <skill> -> <path> (<chars> chars)` in the log), so they last as long as
the skill is replayed. All of these are off without `COMPACT_PIN`.
A conversation with no role file pinned (a pinned `_shared-base.md` alone does not count as one) also takes the role
files of the newest rule of another conversation of the same Claude session that pinned one, when it continues that
conversation (Claude Code's continuation message, the first text after the `<system-reminder>` blocks it leads
with, or messages it shares with that conversation's latest request in memory); a subagent of the session does not.

## Running it for a real session

One session at a time. `deploy/proxy-compacter.service` (systemd --user, restarts on
failure) and `deploy/env.example`. A session joins by being launched with `ANTHROPIC_BASE_URL=http://127.0.0.1:8790`
in its own environment; `~/.claude/settings.json` is never changed. Watch the journal for `ALARM` lines and the
usage log for cache numbers. Leaving: relaunch the session without the variable — the proxy's rules stay on disk
and do nothing for a session that no longer sends through it.

Stopping (`systemctl --user restart` sends SIGTERM): the proxy stops accepting connections at once, closes idle
keep-alive connections, lets every open request finish (streams included) and exits 0. `COMPACT_DRAIN_MS` (default
75000, below systemd's 90 s stop timeout) bounds the wait; past it the remaining connections are cut and the clients
retry. A background compaction still running is not waited for: it is logged, and starts again on that conversation's
next response over `COMPACT_TRIGGER` (or its next request over the hard cap). Its archive and rule are written only
after its last GLM call, so an exit never leaves them half-written.
