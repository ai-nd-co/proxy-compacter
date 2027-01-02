# Codex behind the proxy

`src/responses.mjs` lets the same compaction serve Codex (the CLI, `codex exec`, `codex app-server`), measured with Codex
0.177.3 signed in with ChatGPT. Run it as a process of its own, with its own port and store.

## Settings of the proxy

| Setting | Value |
|---|---|
| `UPSTREAM` | `https://chatgpt.com` |
| `COMPACTOR` | `src/compactor.mjs` of this repository (or another module exporting `compactWithEnv`). **Unset, nothing is ever compacted**; the configuration of an installed proxy sets it, but also requires a client key, so start this process with its settings in the environment. The summariser's own settings are in [design.md](design.md) |
| `PORT`, `STORE_DIR`, `COMPACT_ARCHIVE_DIR` | its own |
| `COMPACT_TRIGGER`, `COMPACT_HARD_CAP` | below 90 % of the model's window, where Codex compacts by itself (784,800 for a window of 872,000), e.g. 700000 and 760000 |
| `COMPACT_READ_ROOTS` | the folders whose skill files may be read back from disk |
| `COMPACT_CLIENT_KEY` | unset: Codex's built-in provider cannot send that header |
| `COMPACT_IDLE_MIN_TOKENS` | unset |
| `COMPACT_LAYOUT` | `3` (the default, 1, repeats short exchanges word for word, which can free too little in a long chat of short messages) |

## Settings of Codex

For one run, or in `config` of `thread/start` and `thread/resume`:

```
codex exec -c openai_base_url="http://127.0.0.1:8792/agent/my-agent/backend-api/codex" -c features.enable_request_compression=false …
```

- `my-agent` marks the conversation as a named agent's: with `COMPACT_AGENT_NOTE` set, its summaries carry that sentence, and
  those of its sub-agents do not. The name is not in the log. Without one the path is `/backend-api/codex`.
- The built-in provider is used on purpose. Codex refuses to change the provider of an existing thread, and a thread
  started on a provider of its own cannot be opened without it. With a moved address, leaving the setting out on the next
  resume sends the same thread directly again.
- A setting given for a thread that is already loaded is ignored without an error.
- `model_auto_compact_token_limit` must not be lower than the hard cap, or Codex compacts first.
- With compression left on, requests are passed on untouched and never compacted; the log says so once per thread.

## How a request is handled

- The conversation is the header `thread-id`. The session id and the cache key are shared by a thread and all its
  sub-agents, so they identify none of them. A fork, and a sub-agent that was given the history, may use the summary of the
  thread it was copied from: the rule still has to match by hash.
- Tools and developer messages at the start come from each request as they are. Everything after the summary is sent as it
  came, encrypted reasoning included; the provider accepts it after the part before it was replaced.
- From the replaced part these items are sent on as they were: later developer messages, tool updates, loaded skills and
  context, Codex's own opaque summaries, and items of an unknown type. Of those that state a present condition only the
  newest stays. A message that starts with `# YOUR ROLE FILES HAVE CHANGED` carries whole files under lines
  `===== <path> =====`; the newest text of each path stays, word for word, and the summariser sees only
  the paths.
- A tool call and its output are never parted: the provider refuses that with an error event inside a 200 stream. The first
  events of such a stream are held back until it is clear that the request was accepted (at most 64 KB and one minute).
- A request over the hard cap waits without response headers, for as long as a summary fails. Codex waited 330 seconds
  that way; after headers it gives up after 300 seconds of silence.
- A context-length error is not passed on while a compaction can help: Codex would take its history as full and compact it.
- Over the hard cap with nothing left to compact, the request is sent on as it is with an `ALARM`, and a refusal is passed on:
  then Codex's own compaction is what helps.
- A request over the hard cap with nothing left to compact is sent on as it is, with an `ALARM`; a refusal then goes to
  Codex. Claude and Gemini requests are never sent over the cap.
- Codex's own compaction stays the safety net. If it happens, its request gets the stored summary, the log has an `ALARM`,
  and the thread goes on under a new key.

## Limits

- Files changed and skills read are found only in shell commands written as plain text in the `exec` call.
- `COMPACT_SKILL_DOCS=100000` with `COMPACT_READ_ROOTS` (and `COMPACT_READ_FIRST_ROOTS` for named workspaces) brings back the
  Markdown files the skills refer to and the thread has read, as text beside the summary ([design.md](design.md), "Files a
  skill refers to"). It works without `COMPACT_PIN` and `COMPACT_READS`. Files read by a computed command are not found.
- There is no exact token count before sending; the size is estimated from the last answer's usage.
- The body limit of the provider is not known. Codex sends the whole history each time.
