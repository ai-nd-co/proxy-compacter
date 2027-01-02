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
- `src/responses.mjs`, `src/codex-exec.mjs` — the adapter for Codex (OpenAI Responses): see [codex.md](codex.md).
- `src/backends.mjs` — the summariser backends besides GLM: `claude-cli`, `codex-cli`, `agy-cli` (see Summariser backends).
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
The blocking deadline uses the default when the setting is unset or non-positive.

A main-thread request over `COMPACT_HARD_CAP` never goes upstream (one exception, Codex: [codex.md](codex.md)): Claude Code would compact the whole conversation
itself close to its window, which replaces everything by one short summary. It is held until a compaction has brought it
under the cap (`holdUntilUnder`):
- Each try has a deadline of its own. After a failed one the next starts after `COMPACT_HOLD_RETRY_MS` (default 15000),
  doubling to five minutes, or as soon as the first out-of-usage window ends. The second failed try, and ten minutes of
  waiting, log an `ALARM`.
- The wait is silent. Claude Code (2.1.355, measured) leaves a silent request after 305 s and comes back up to ten times,
  so about 55 minutes in all; its retry joins the compaction that is running, and tries and time are counted per
  conversation. After that its turn ends with an error and the next message waits again. A 529 would not make it wait:
  three tries within two seconds, then the turn ends.
- The size is the last real usage plus the estimated growth since. An estimate can read half, so whenever the request
  could be over the cap at four times its estimated growth plus 5% of the cap (without a real size under this rule, or when it did
  not grow: at three times its estimate)
  the provider counts it first (`/v1/messages/count_tokens`, the caller's own credentials, 30 s at most). Without an
  answer that upper bound counts, and it is asked again after every failed try. A count belongs to exactly the request
  it was made for. Gemini and Codex requests are not counted: their calibrated estimate decides.
- A 400 or 413 that says the prompt is too long is not handed on: exactly that request is never sent again, it is held,
  compacted and sent smaller. A refusal by a model whose own window is smaller than the cap is handed on. If a
  substitution fails on a request that could be over the cap, the connection is cut and the caller retries.
- Finished parts of a failed or abandoned compaction are kept in memory for two hours after their last use (at most 1024), so the next try asks
  only for the missing ones. A part is reused only for exactly the same text and settings, and
  after a compaction that completed at most once more. Layouts 2 and 3 only.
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
once more; a second failure (or `COMPACT_TOTAL_TIMEOUT_MS`) forwards the request under its current rule, unless it
is over the hard cap, and logs `idle-wake compaction failed … forwarded uncompacted`. When each conversation was last requested is kept in
`<store>/idle-seen.json` (refreshed at most once a minute per key); after a restart a conversation with no record is
not idle. A graceful stop writes what both files' throttles still hold (the last send, the last usage); an arrival held
in an idle wake is never recorded, so a restart mid-hold leaves the retry idle. The request is held the way the hard-cap path holds one: no bytes go to the client until the upstream
answers; a client that gives up meanwhile is not forwarded, and its retry joins the compaction.

The background trigger can start earlier based on how fast this conversation has grown and how long
its last compaction took, down to `COMPACT_TRIGGER_FLOOR` (default: `COMPACT_TRIGGER`, so no earlier start
unless set). It never raises `COMPACT_TRIGGER`, and an early start is logged as `starting early`.
The logs distinguish `rule saved`, `rule first applied` (once per rule per proxy process), and
`prefix superseded during compaction`: the newest request no longer holds the compacted messages as they were, so the
finished summary is not saved. An image or document after the retained head that Claude Code replaced with its marker
meanwhile, that very one and not one put there in between, is not such a change (it is under the shared `default-` key and in a Gemini request, where rules are not matched that way).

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
(`COMPACT_OPEN_SHOWN`).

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

Pairs for tuning (`COMPACT_PAIRS_DIR`, off by default, layout 3 only): each part's request is saved as it was built
(`system`, `messages`, `tools`; a CLI backend gets the same request rendered as plain text, without the tools), with one
entry per attempt in `calls` (model, status, usage, the `correction` block added to that attempt, the `answer`'s text
blocks joined by newlines, and whether its text was `used`), and `notes`, the sections this step returned (null when it
failed; a later check of the whole part can still refuse them). When a provider fails and the next one answers within the
same attempt, only the answer is in the file; the failed try is in the log, and an attempt that ends with no provider or no
fitting window is not in it at all. `archive` and `turns` name the archive file and the turns of the whole compaction. One gzipped JSON file
per part, or per piece of a part that had to be split, under `<dir>/<date>/`, directories 0700 and files 0600; a directory
that is a link or belongs to someone else is refused (on Windows its ACLs decide). The write is not waited for, and a failure is one log line
(`pair not saved (<code>)`); a stop can lose the pair being written. Merges, re-compactions and the digests of the owner's messages are not saved. Nothing
limits or deletes the files: watch the disk.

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

In layout 3 only what a person wrote stays word for word. A hub bridge delivers everything in the user turn, so other
agents' messages, watcher events, channel events and background-task notices look typed; they are recognised by the
line the bridge or Claude Code puts first, alone or inside its wrappers (`[Batched N Agent Hub messages in arrival
order…]`, the audience notice, the mid-turn lead, the briefing), and go to the summariser instead, about 24,000
characters of each delivery (a batch is one) and without the briefing. A message or event header that is
not complete is typed text. What other people write in a watched chat is material too; the owner's own words there are not. A delivery
that also holds a person's message (a relay's `[Message from … (Telegram user id …)]`, an owner follow-up, or a match of
`COMPACT_OWNER_MATCH`) stays whole. This applies to the part being summarised only: the notes of a stored block were
written while the summariser was told not to repeat the messages kept beside them, so those are left where they are.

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

The notes can be written by GLM (HTTP, the default) or by the person's own Claude Code, Codex or Antigravity
CLI, with their own login. Every backend has one interface, `complete({ system, messages, maxOutput }) -> { text, thinkingText?, usage?, stop }`
plus `{ name, model, contextTokens, supportsThinking }`; every summariser call (summary, open-items correction, merge,
re-compaction) goes through it, so the fallback, retries, corrections, checks and the call log (`GLM call <n> <model>`,
the model being e.g. `claude-cli:sonnet`) are the same for all of them. The fold is code only.

- `COMPACT_BACKEND` — `glm` (default) | `claude-cli` | `codex-cli` | `agy-cli`, optionally `:<model>` (`claude-cli:haiku`,
  `glm:glm-5.3`).
  Unset, or `glm` with no `COMPACT_BACKEND_FALLBACK`, is the GLM setup above, and each call's request is the same as
  before (`test/backends.test.mjs` compares one with a golden capture). What the chain adds even there: GLM 1113, 1308
  and 1310 open an out-of-usage window (below); a layout-3 part larger than the window is split at whole rounds; a part
  measured over the window is split again; and a usage line per provider. A CLI backend needs no `GLM_API_KEY`.
- `COMPACT_BACKEND_MODEL` — the primary CLI backend's model (GLM's is `GLM_MODEL` or the spec's suffix). claude-cli default `sonnet`; Haiku fits when the material
  does (see context below). codex-cli and agy-cli default: the CLI's own.
- `COMPACT_BACKEND_FALLBACK` — the backends a call moves on to, in order, comma-separated (e.g.
  `claude-cli:sonnet,codex-cli` behind `glm`, or `glm:glm-5.3,claude-cli` to keep the second GLM model first); `none`
  turns it off. One entry is the single fallback of before, with the chain's additions: the windows below, layout 3 and
  the merge planned for the model that answers now, and a skip window for a CLI that cannot answer at all. Unset: a CLI
  primary has no fallback, `glm` keeps `GLM_FALLBACK_MODEL`.
- `COMPACT_SPARE_FILE` — an absolute path to a JSON file `{ "at": <epoch s>, "plans": { "glm": { "left": <percent>,
  "reset": <epoch s> }, "claude-cli": …, "codex-cli": …, "agy-cli": … } }`: each plan's share left and when its week ends. At the start
  of a compaction the chain is sorted by what is going spare, the share left minus the share of the week still to run,
  and kept in that order for all its calls; every provider stays in it as a fallback. A plan with no usable figure, or at
  its floor, goes behind the others in the configured order. A file that is missing, unreadable or older than 30 minutes
  leaves the configured order. One log line says what was chosen and why. The proxy does not fetch the figures: whatever
  does writes a local file of at most 64 KiB and replaces it by a rename. The
  owner digest stays with GLM, and merges and re-compactions keep the configured order. Unset = off.
- `COMPACT_SPARE_FLOOR` — percent left at which a plan is no longer preferred (default 10), with exceptions per plan:
  `10,codex-cli=30`.
- `COMPACT_QUOTA_MINUTES` — how long a plan that answered "out of usage" is skipped (default 60); a sooner stated reset
  shortens it, nothing lengthens it.
- `COMPACT_BACKEND_CONTEXT_TOKENS` — the CLI model's context window (default 200000), for every CLI backend;
  `COMPACT_CLAUDE_CONTEXT_TOKENS` / `COMPACT_CODEX_CONTEXT_TOKENS` / `COMPACT_AGY_CONTEXT_TOKENS` override it for one (in a chain their windows differ,
  e.g. a larger Claude window and Codex's default model at 272,000, about 258,000 usable).
- `COMPACT_BACKEND_EFFORT` — passed as claude's and agy's `--effort` / codex's `model_reasoning_effort` when set; unset, the
  backend's own default. Nothing else limits thinking or output.
- `COMPACT_CLAUDE_BIN`, `COMPACT_CODEX_BIN`, `COMPACT_AGY_BIN` — the binaries (default `claude`, `codex`, `agy` on `PATH`).
- `COMPACT_CODEX_USER_CONFIG=1` — keep the person's `~/.codex/config.toml` (a custom provider); by default it is ignored.

How they run: no shell. The binary is found on `PATH` (on Windows by `PATHEXT` only, so npm's `.cmd` shim wins over its
extensionless sh launcher; the shim is read and its script run with node, and any other `.cmd`/`.bat` is refused: set
the binary to the `.exe` or the script). Each call gets an empty working directory of its own (removed afterwards: it
holds the prompt), the prompt on stdin, and the call's deadline (`COMPACT_GLM_TIMEOUT_MS`), which also bounds the
one-time `--help` check; at the deadline the child's process group is killed by pid, descendants included (Windows:
`taskkill /T` while the CLI itself still runs). A failure is an error with a category (`CLI_TIMEOUT`, `CLI_EXIT`,
`CLI_AUTH`, `CLI_QUOTA`, `CLI_BAD_OUTPUT`, `CLI_ERROR`, `CLI_SPAWN`, `CLI_SETUP`), never the CLI's output, which may quote the
material. Not logged in, not installed, or missing its isolation flags (`CLI_AUTH`, `CLI_SPAWN`, `CLI_SETUP`) is not
retried; in a chain the CLI is skipped for `COMPACT_GLM_FALLBACK_MINUTES` instead (below). `CLI_AUTH`, like
`CLI_QUOTA`, is read from the CLI's own error text only (stderr, an error result, error events), never from stdout,
which holds the summary. At start the proxy logs the chain and an `ALARM summariser:` line for a CLI it
cannot find on the `PATH` the child gets, or a node script (an npm-installed `codex`) with no `node` on that `PATH`:
run by its full path it still cannot start, and every call would fail as `CLI_SETUP` (no help output), whose error then
says the same.

**The provider chain** (`chainOf`, `fetchGlm`). A call goes to the primary, then the fallbacks in order. Two kinds of
failure move it on:

- *busy*: any availability failure (429, 5xx, a timeout, a network error, GLM 1305 overloaded; for a CLI anything
  but the answers below). The model is skipped for `COMPACT_GLM_FALLBACK_MINUTES` (15); the last model of the chain
  never is.
- *out of usage*: GLM 1113 (no balance or package), 1308 (5-hour limit), 1310 (longer limit); a CLI's own usage-limit
  answer (`CLI_QUOTA`, read from its error text only: Claude Code's "You've hit your limit", "You've hit your 5-hour
  limit", "5-hour limit reached", "Weekly limit reached", "usage limit reached", "credit balance is too low"; Codex's
  "You've hit your usage limit", `usage_limit_reached`; Antigravity's "Individual quota reached", "exhausted your capacity"). Every model on that plan (all GLM models share the key; a CLI
  is its own login) is skipped at once; a limit that names a model ("You've hit your Fable limit", "Opus 4.5 limit",
  "Opus weekly limit") skips that model only, a plan's period ("5-hour", "weekly", "session") the whole login. The window lasts `COMPACT_QUOTA_MINUTES`, or until the reset the answer
  states when that is sooner (GLM's `Retry-After`; Claude Code's `|<unix time>`; Codex's "try again in …"; at least
  1 min). It is never longer: usage can come back before the stated reset (a login that switches account, a plan reset
  by hand), and a refused probe per window costs nothing. Any other wording (Claude Code's "resets Dec 28, 3am (…)", a
  clock time) is not read, and the window is `COMPACT_QUOTA_MINUTES`. The error text is never logged, only its status, type and code.
- *unusable*: in a chain, a CLI that is not logged in, cannot start or is not set up (`CLI_AUTH`, `CLI_SPAWN`,
  `CLI_SETUP`) is skipped like a plan out of usage, for the busy window (`COMPACT_GLM_FALLBACK_MINUTES`, 15: one passing
  or misread failure must not silence a working backup for an hour), and logged for what it is ("not logged in
  (CLI_AUTH)"), so one plan out of usage and the other CLI logged out is "no summariser can answer" too.

When a window ends the next call tries the plan again; its answer clears the outage, another out-of-usage answer opens
a new window (and a new ALARM when every plan is out again). An answer to a call sent after the refused one (another
part's call already on its way) closes the window at once; an answer to a call sent before it is old news and closes
nothing (as for the busy breaker). The state is in memory and shared by every part and conversation of the process. One attempt makes at most
two calls that fail busy (out-of-usage answers cost nothing and do not count), so a part's attempts (4) are not
multiplied by the chain; the back-off before the next attempt honours the `Retry-After` of busy answers only, a spent
plan's is its window's. When every plan is out, no call is made: one `ALARM … no summariser can answer` line, naming
each plan's reason, the compaction fails at once (`NO_PROVIDER`), and requests over
the hard cap stay held and try again when the first window ends, as the background trigger does. The owner digest has a chain of its own (GLM only): GLM out of usage there raises no such ALARM
and does not count as a failure of the block for its back-off.

**The owner digest runs after the save.** A compaction holds the caller's request, so it uses only digests that are ready
and makes no digest call itself. Once the rule is saved, the digests its folded blocks still owe are asked for in the
background and kept in memory and as files in `.owner-digests` inside the archive directory; the next compaction puts
them in, also after a restart. A file is found by a hash of the whole request (messages, prompt, model), so it can only
answer that request; one that cannot be read or is not such an answer counts as none. An answer over 2 MiB is kept in memory only. The files are private like the archives (0700 / 0600) and hold the same kind of
text; nothing deletes them, except an answer that did not shorten its block. The saved rule is never changed (its text is the
caller's cached prefix). Until then those messages stay as they are and are not turned into pointers. A failure, or a
restart during the call, costs one more round of the longer text, never a message. Over the hard cap room comes first: the messages
become pointers at once, and their digest is made from the archive. The background call has a queue of its own
(`withSummariserSlot`): it starts only when no compaction waits, and with `COMPACT_MAX_PARALLEL` of 2 or more it leaves
one slot free. A compaction that makes two calls at once can still wait with the second one.

Part size follows the model that answers. Layout 3 and the merge plan their calls for the window of the model the chain
would call first now (`answerChunkTokens`), not the smallest one; layouts 1 and 2 and the re-compaction keep their
small chunks, within every model's window (`contextChunkTokens`). A model whose window cannot hold a call is skipped
for it; when one was passed over as too small and every model tried failed (busy or out of usage), no further call is
made (`TOO_LARGE`) and layout 3 splits that part again at its assistant-turn boundaries for the smaller window, the
pieces in its place, so every message is in exactly one call and in order. Each piece is told it is one ("part 1 of 1,
piece 2 of 3", in the prompt and the log); a piece may be split once more for a still smaller window. A correction
that meets this keeps the earlier usable answer, as any failed correction does. A run that cannot be split is sent whole, as before (with its ALARM); a merge that does not fit is not made
and the stack is folded instead. A merge is one call, never split: when its model answers busy and the fallback cannot
hold it, the merge is given up after that one busy answer and the stack is folded. A model that holds a call but is in
its busy window is not called for it when a smaller open one was passed over: the part is split for the open one. Each compaction's log names the model of every call, which answered (`GLM answered
by …`) and a `Summariser usage by provider:` line with each model's calls and tokens (in, cached, cache write, out).

A last part under a tenth of the part size is avoided (`planNative`): the span keeps its number of parts, but each is
made as small as that number allows. Such small parts were no faster than full ones in the live log, so the caller
waited for them. Every other plan fills its parts up.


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
- **agy-cli** (Google Antigravity): `agy --no-server --agent proxy-compacter-notes --settings <deny rules> --log-file <f>
  --input-format stream-json --output-format stream-json [--model <m>] --print=`. agy has no "no tools" flag, so the call
  runs under an agent file written to the empty directory, with no tools and none of the person's customizations; deny
  rules for every tool are a second lock, and an answer from a run with any other step than the prompt and the reply is
  refused. agy shortens a single message at about 190 KB without failing, but not the agent's own text: the system prompt
  and the conversation go into the agent file, and only the last text, what to write, is the message. An answer whose
  reported input is missing or under a sixth of the characters sent is refused as cut (a smaller cut is not seen), and so
  is output that is not one run in order: its start, the prompt, the reply, one result without an error, nothing after it. agy can stay open long after its
  result: 10 s later it is stopped and the answer used. agy saves every run: the saved conversation (`agy conversations clean
  --yes <id>`) and the folder of its logs are removed by the run's own id, beside the answer, which does not wait for it.
  That is best effort: a run that failed before it named itself, or a proxy stopped at that moment, can leave one behind;
  a removal that failed is a WARNING with the id. Out of usage is read from the error, stderr and the end of the call's
  own log. Set it in `COMPACT_BACKEND` or `COMPACT_BACKEND_FALLBACK`; `run --backend` takes the installer's names only. `ANTIGRAVITY_CLOUD_CODE_ENDPOINT`, which can
  point at this proxy, never passes to the child, and `--no-server` keeps it off a server started with that setting.

Context fitting: a backend with a known window gets material it can hold. Per call, about
`(contextTokens - 16000 prompt - 64000 answer) * 0.85` tokens of material (`fitChunkTokens`; 102,000 at 200k). Layout 3,
one call per part on GLM, then uses its multi-chunk path (the part split before an assistant turn, one call per chunk,
each chunk's notes and open items gathered as layout 2 does); layouts 1 and 2 chunk no larger than that; re-compaction
likewise. A merge is one call over notes and is never split (that would summarize summaries): notes that do not fit are
not merged and the stack is folded instead. GLM's sizing is unchanged. Known limits: a chunk is cut only before an
assistant turn, so one very large turn can still pass the target (the call then fails and the compaction with it, as
any failed call); with several layout-3 chunks the calls
run one after the other when the open-items list is on: each chunk is shown the list as the chunk before it left it, so
what one chunk opened a later one can update or close (asked side by side, an item finished in the later chunk stayed
open). Such a compaction takes the sum of its calls. A chunk that ends without usable notes
stops the ones after it, because the compaction is refused anyway. Ages grow by one per compaction, not per
chunk. Without the list the chunks still run two at a time; when one part fails there, sibling calls already queued still run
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
so a restart never grafts twice; a stack that already holds grafted blocks is never grafted again either. The log:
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
  bullet, then the carried copy (within one part's answer; a later part's word is newer than an earlier part's). An item GLM writes as unchanged and nothing else (`- E3: unchanged.`) is no update:
  its text stays and it ages like any item left alone, it stays open even if the same answer's `Closed:` line names it, and a remark in parentheses
  goes to the end of the notes with the item's text. Nothing is evicted: past `COMPACT_OPEN_SHOWN` (default 40)
  the newest are rendered after one line counting the older ones, every item stays in the stored list and GLM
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

- `COMPACT_OPEN_SHOWN` and `COMPACT_OPEN_MAX_AGE` go together: the items a higher age keeps are the oldest, so on a list
  already past the limit the agent would not see them (in 176 live compactions 95 % of the items that aged out at 3
  would have been carried to 6 unseen). A list is read back whatever number it was rendered with. A proxy from before
  this setting reads only the default rendering, so before rolling back to one set `COMPACT_OPEN_SHOWN=40` and let each
  conversation compact once. As above, that rewrites only the newest rule: an older one (a fork could still match it) stays
  unreadable as a list to the older proxy, so prefer turning the setting back to 40 over an older build.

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
   `resume2` match) so AGY rolling inline-image eviction inside compacted turns continues matching (AGY removes
   the picture and appends `[image "…" (mime, size) at file://…; omitted: <reason>]` to that tool result's text; the
   fingerprint is of the original text, and a tool result missing N of its pictures may have at most N such trailing lines) while non-media turns
   stay hashed in strict non-marker form, promoted media stay bound to their `tool_use_id`, and competing or unbackfilled
   forks are refused as ambiguous (unbackfilled pre-fix assistant-image-only forks fail closed conservatively until
   backfilled, as pre-fix rules do not store per-message assistant image digests). On rollback to a pre-`mediaOmit` build (`a13576c`), new rules stay readable via their
   standard `resume2` hash, and any successor compacted while rolled back is recognized by its `made.from` lineage on
   re-upgrade. A conversation with rules that matches none logs where it differs
   from its previous request (`note #N no rule matches …`: message index, role, block types, thinking counts; no content).
   Which old images and documents Claude Code has replaced with its "media removed" text is state of the running client:
   within one conversation a rule matches with an image where it stored that text, and the other way round, never with
   one image in place of another.
   A few old messages may differ in ways no form foresees (a client re-encodes an old tool call, or words the note for a
   removed image another way). They sit inside the span the model sees only as the summary, so the rule still stands for
   them (`tolerantMatch`): its last 10 messages must be unchanged and at their places, and at most 2 % of its messages
   (or 3) may differ, none in the retained head and no system message. Going back to an earlier message writes everything
   after it anew, so such a history ends the span with the same run only if every one of those messages, answers and
   tool ids included, came out the same again. Old images are not compared here: which of them the client still sends, and
   what it writes in their place, changes from request to request, and the model sees none of them in that span. Only a
   conversation's own rules, never the shared `default-` key, never Gemini rules; two histories that both pass are refused as ambiguous. The
   rule made next, and all later ones, serve this conversation only (`ownOnly`): an image that became ordinary text leaves
   nothing to tell it from another conversation's. Still a miss: messages added
   or removed inside the span, a change in its last 10, more than the share, a changed message together with a moved
   effort message (6), and a rule that has only a `.resume2` sidecar. A build from before `ownOnly` ignores it.
6. Line up the retained head when only Claude Code's effort message moved: a system message with no content and an
   `output_config`, sent after `messages[0]` only to models that take it. A fallback to another model drops it and every
   later message moves up one; going back brings it back. A rule in the current form (under any key but the shared
   `default-` one, with the same first message) then matches through a view in the request's positions (the request's
   own head is sent, the cut moves with it; logged once as `matched with its head lined up`). Rules store the effort messages of their head (`headControls`); an older rule
   is lined up only where its stored per-message digest names one of the known effort levels. At the same cut a rule
   of the conversation's own key wins, and within a key a rule matched as it is. Thinking signed under a lined-up head is recorded under a tag of that head.
7. A compaction never drops the stack the conversation was last answered under (`<store>/calibration.json` keeps that
   rule's id and the estimate's usage calibration per conversation key across restarts; written at once when the rule
   changes, otherwise at most once a minute). When that rule matches no longer, or only an older rule of the stack does,
   while the request still holds the messages just before that rule's cut (in their order), nothing is compacted and
   `ALARM [compact] … not compacting …` is logged. An answer under a rule that does not carry that stack does not
   replace it while the request still holds its history, nor does a late answer to an older request. When another
   conversation's longer rule won the match, the compaction starts from this conversation's own rule that carries the
   stack. The check runs again right before a new rule is published. A conversation rewound to before that cut
   compacts as usual.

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
directory (a name starting with `./` or `../`: against the role file's own directory first); at most 10 files, 200k characters each and 300k in all, a file over a cap logged and left out, never cut.
Role files get the slots and the budget first, then their shared bases, then their read-first files; once a shared
base (or a read-first file) is over the total cap, nothing below it is taken in its place. Pinned copies of one role
file (the same name, e.g. one in a scratch worktree) collapse to one: the copy in `COMPACT_ROLE_DIR` when it is among
them, otherwise the most recently used; the dropped copy is logged `pin collapsed: <dropped> -> <kept>` and is not
re-read either. A file with the same content as one already replayed is sent once.
A path phrased "the Name workspace `docs/…`" resolves only against a root named in
`COMPACT_READ_FIRST_ROOTS=name=/abs/dir,…` and is otherwise logged as not found. A read-first
`<root>/.claude/skills/<name>/<file>.md` (root: the role file's workspace or a named root) is the one `.claude` path
allowed, and only as a read-first file; everything else under `.claude`, and any home `~/.claude`, stays out
(except the files of "Files a skill refers to", below). A carried pin whose file is gone is
dropped. With `COMPACT_ROLE_DIR=/abs/dir` a conversation with no role file pinned gets `<dir>/<hub name>.md`, the
name taken from the agent-hub plugin's SessionStart text; a conversation with no such text (a session started outside
the workspace that has the hub hook) takes it from its first user message when that starts "You are the <name> track"
(after Claude Code's own reminders; later messages never count). The hub name wins when both are there.
A conversation that names no agent at all (converted from another client, say) takes it from the header
`x-proxy-compacter-agent: <name> <session id>`, which a launcher sets with `ANTHROPIC_CUSTOM_HEADERS`. It counts
only for the session it names, so a helper that inherits the environment gets nothing, and only on requests that ask for
the 1-hour cache, which a subagent (same session id, same headers) was not seen to do (clients 2.1.322 and 2.1.355; measure
again when the client changes). A main conversation that has not asked for that cache since the proxy started gets the
warning below instead. Gemini requests do not use the header. It is never forwarded. Once found,
the role file is a pin like any other: a fork of the conversation carries it on, whatever name its own header gives.
When no role file is found, the compaction logs `WARNING no role file found for this conversation`.
Each skill the rule replays adds the files its first 80 lines say to read first, after every role file's own files:
the role-file cue, plus "before" anywhere in the sentence ("Before sending any message, read `docs/people.md`") and
"open" or "load" for "read"; the verb must be an instruction (at the start of a sentence or clause, or after "must",
"always", "then" and the like), and "; " ends a sentence. Only the paths after the verb count ("Before editing `a`,
read `b`" names `b`), and an instruction ending in ":" takes the list items right under it. A relative path resolves
against the workspace holding the skill's `.claude/skills` (a skill in the home `~/.claude` has none), a bare name
missing there against the skill's own directory, and a name starting with `./` or `../` against that directory first
(only a missing file is then looked for in the workspace: one refused or over a cap is left out, not replaced); the guards, the per-file cap and the total cap are those of a role's
read-first files (the `.claude/skills` exception only under a pinned role file's workspace or a named root, never
because the skill's text names a directory), and these files
share a 60k-character budget of their own. A file already pinned is not repeated. They are derived from the skill's
text at each compaction (`skill read-first: <skill> -> <path> (<chars> chars)` in the log), so they last as long as
the skill is replayed. All of these are off without `COMPACT_PIN`; the files a skill says to read first also work with
`COMPACT_SKILL_DOCS` alone.
A conversation with no role file pinned (a pinned `_shared-base.md` alone does not count as one) also takes the role
files of the newest rule of another conversation of the same Claude session that pinned one, when it continues that
conversation (Claude Code's continuation message, the first text after the `<system-reminder>` blocks it leads
with, or messages it shares with that conversation's latest request in memory); a subagent of the session does not.

Each summary opens with a notice that says how often and when the conversation was compacted. `COMPACT_AGENT_NOTE` adds
one sentence to it (at most 1000 characters, no angle brackets), for example where an agent should check what its owner
meant before it acts on an old instruction. Only a conversation that a launcher named with `x-proxy-compacter-agent`
gets it: a helper chat has no channel of its own. (A fork that shares a named conversation's history also shares its
summary, sentence included: the stored bytes are never edited, and sending the fork without the summary would cost the
whole history.) On Gemini, which has no such header, the hub name
decides instead (a chat whose opening turn Gemini has just cut or replaced may go one compaction without the sentence). The sentence is stored with the summary, so switching it on
or changing it touches new summaries only and no cached prefix.

### Files a skill refers to

`COMPACT_SKILL_DOCS=<characters>` (unset or 0 = off; 100000 is a sensible value; Linux only) replays the Markdown files a
replayed skill refers to **and** the agent has read. It needs neither `COMPACT_READS` nor `COMPACT_PIN`, so it also works for
Codex, where a skill is a `SKILL.md` file read by a command or a `<skill>` item.

- Skills: those the rule replays, and those that stay in the request as they are: in the opening messages, or as the
  user's text (layouts 1 and 2), and Codex's `<skill>` items.
- Referred to: a path ending in `.md` anywhere in the skill's text (link target, backticks, command, prose), or any
  `.md` file below the skill's own directory. A relative path is read against the skill's directory, the workspace
  holding its `.claude/skills` (or `.agents/skills`, `.codex/skills`), and a named root when its name stands in the
  three words before it; `~/` and `$HOME/` against the home directory; any other leading `$VARIABLE/` against the
  workspace and every named root. Whole paths are compared, also the real ones. Not recognised: names with spaces or
  brackets, a word over 1000 characters, more than 1000 names in a skill.
- Read: opened with Read, or shown by `cat`, `sed` (not `-i`), `head`, `tail`, `less`, `more`, `bat` or `nl` in a call
  that did not fail. The command line may hold variables set in it, `cd`, comments and here-documents. It is a tolerant
  reading: a command that ran but printed nothing of the file (`false && cat a.md; true`) can count, which adds a file a
  loaded skill names. Where the directory of a relative path is not known, it is looked up in the workspaces of the
  loaded skills only (through a relative `cd` too), and is one file: that of the newest skill that names it. Not counted: a search (it shows lines,
  not the file), output sent to a file or a variable, a loop or a glob over files. A file an earlier rule brought back
  or remembered counts as read, so it survives every later compaction for as long as its skill names it. A file read
  before its skill was loaded, in a part compacted earlier, was not remembered and does not come back until it is read
  again.
- Each file is read from disk at the compaction and replayed whole or left out, the most recently used first: at most
  the given number of characters (300000 is the most the setting takes, 200000 one file) and 10 files, after the role
  files and the read-first files and outside their budgets. With pins off the setting also turns on
  the read-first files (60000 characters), so at 100000 a request can carry about 46000 tokens more than without it.
  A file already sent, or one with the same content, is not repeated. The root, credential, link and volatile-path guards are those of every re-read file, except that a skills
  folder (`.claude/skills/` and the like) itself does not make a path credential-like. "Whole" is about this setting: a
  file left out for room may still come back as an ordinary re-read (`COMPACT_READS`), as without it, and that can be a
  part of the file.
- The log names each: `skill doc: <skill> -> <path> (<n> chars)` or `skill doc left out: <skill> -> <path> (<reason>)`.
  The rule remembers the paths (`skillDocs`, at most 30, those left out for room or missing just now included). A rule
  still holds at most 20 files in all, so an older version reads it after a rollback; it ignores `skillDocs`, and drops
  the files at its next compaction. When the request would grow past the usual tolerance (2% and 200 tokens), these
  files are left out of that rule before anything else gives way. If a file to read first that only this setting brought
  would go with them, it is tried without the others first, the ordinary re-reads included, as none may take its room.
  If that is not enough, or no such file is at stake, the rule has the re-read files it would have without the setting,
  and only then can the compaction be refused. The log has one more line for each step, with the number of files left out.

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
`idle-seen.json` and `calibration.json` are written in the background (one write at a time, the newest version last; a
busy disk must not hold up requests). A stop waits for a write that is running, then writes what is newer in memory. A
hard kill can lose the version being written.
