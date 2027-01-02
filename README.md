# proxy-compacter

A local proxy between [Claude Code](https://docs.claude.com/en/docs/claude-code) and the Anthropic API that keeps
long conversations going. When a conversation grows past a threshold, the proxy has a summariser write notes for an
old part of it and, from then on, sends the notes in place of that part. Your own messages are kept word for word
(how much else is kept depends on the layout, see the design notes), and while a stored replacement applies it is
sent byte-identically on every turn, so the prompt cache stays warm.

It runs on your machine, listens on `127.0.0.1` only, serves only clients that present its per-install client key, and
passes your Claude Code credentials through to the API unchanged. Nothing changes for a Claude Code session that is
not routed through it.

Codex conversations can be served too, set by hand: see [docs/codex.md](docs/codex.md).

## Requirements

- Node.js 22 or later
- Claude Code
- One summariser: the Claude Code CLI (default), the Codex CLI, Google's Antigravity CLI (set by hand, see below), or a GLM API key

Linux (systemd user service), macOS (launchd agent) and Windows (Task Scheduler task at logon) are supported. No
administrator rights are needed.

## Install

```
npm install -g @ai-nd-co/proxy-compacter@next
proxy-compacter install
```

Version 1.0 is in release candidates, which are published under the `next` tag; once 1.0.0 is out, drop `@next`.

`npx @ai-nd-co/proxy-compacter@next install` works too. A package run from npm's cache (or by `pnpm dlx` or `bunx`)
is copied into the data directory first (`package-copy/`), and the service starts that copy, so a cache
cleanup cannot break it. To update, run the newer version's `install`; it replaces the copy. After a global install,
the service starts the globally installed package: after `npm update -g`, run `proxy-compacter restart`.

`install` writes the config file, registers the per-user service, starts it and checks that a request reaches the API
through it. Run it again to change a setting; it restarts the service.

`install` also creates a random client key (`client-key` beside the config, readable by you only). The proxy refuses
every request that does not carry it in the `x-proxy-compacter-key` header, before reading the request, so other
programs and web pages on this machine cannot use it or spend your summariser's quota. Claude Code sends the header
from `ANTHROPIC_CUSTOM_HEADERS`. Two requests need no key: the health endpoint (it proves the key without revealing it)
and Claude Code's bodiless `/api/hello` connectivity check, which the proxy answers with its own request to the API
that carries none of the caller's headers.

Then route Claude Code through the proxy, one of:

- one session: `proxy-compacter wrap -- <claude arguments>`. It first checks that the proxy on the port proves it
  holds the client key, then starts Claude Code (see SECURITY.md for the moment between the two).
- the current shell: `proxy-compacter env` prints the lines that set `ANTHROPIC_BASE_URL=http://127.0.0.1:8790` and
  `ANTHROPIC_CUSTOM_HEADERS` (they read the key from its file; it is not printed). Apply them with
  `eval "$(proxy-compacter env --shell bash)"` (or `zsh`), `proxy-compacter env --shell fish | source`,
  `proxy-compacter env --shell powershell | Out-String | Invoke-Expression`, or by pasting the `cmd` lines. They
  replace any `ANTHROPIC_CUSTOM_HEADERS` the shell had.
- every session: `proxy-compacter env --persist` adds both to `~/.claude/settings.json` after asking you at the
  terminal (a copy of the old file is kept, and the file is made readable by you only). This fails closed: while the
  proxy is stopped no session reaches the API. The persisted route also points at the port when the proxy is not
  running, so another program that takes the port then would receive the requests with your credentials and the
  client key. Use `wrap` if that matters on your machine.

The installer never edits your Claude Code settings or shell profile otherwise.

## Commands

```
proxy-compacter install [--backend claude-cli|codex-cli|glm] [--model M] [--port 8790] [--name N]
proxy-compacter status | doctor | start | stop [--force] | restart
proxy-compacter uninstall [--purge] [--force]
proxy-compacter env [--shell bash|zsh|fish|powershell|cmd] [--persist]
proxy-compacter wrap -- <claude arguments>
proxy-compacter run [--config FILE] [--port P] [--backend B] [--model M] [--log-file FILE]
```

- `status`: service state, port, summariser and the last compaction lines.
- `doctor`: checks node, the service manager, the summariser CLI and its login (or the GLM key), the port, and whether
  this shell routes through the proxy.
- `uninstall` removes the service and keeps the config and data; `--purge` also deletes them.
- `run` starts the proxy in the foreground (what the service runs).

## Summariser backends

| Backend | Uses | Notes |
|---|---|---|
| `claude-cli` (default) | your own `claude` login | runs `claude -p` with no tools, no MCP servers, no settings files and no saved session; default model `sonnet` |
| `codex-cli` | your own `codex` login | runs `codex exec` with its command tools turned off, a read-only sandbox, your config ignored and no saved session; never chosen by default |
| `agy-cli` | your own Antigravity login | runs `agy --print` under an agent with no tools; Antigravity saves every run, so the proxy removes what it saved (best effort); not offered by `install`: set `COMPACT_BACKEND` or `COMPACT_BACKEND_FALLBACK`, with the model in it (`agy-cli:<model>`) |
| `glm` | a GLM API key (Z.ai) | asked for at install, stored next to the config, readable by you only |

Choose one with `--backend` and its model with `--model`, for example
`proxy-compacter install --backend claude-cli --model haiku`.

A CLI backend runs in an empty temporary directory with a minimal environment: what the CLI needs to start and find
its own login (`PATH`, `HOME`, the locale, the temp directory, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, proxy and
certificate settings, and on Windows the system variables), never the proxy's other variables. If your CLI signs in
with a variable, name it in `COMPACT_BACKEND_ENV` (comma separated, `PREFIX_*` for a prefix; every CLI in the chain
gets it), for example `OPENAI_API_KEY`. A CLI version that lacks the flags this isolation needs is refused with a message to update it.
`COMPACT_CODEX_USER_CONFIG=1` loads your Codex configuration (for a custom provider); its MCP servers and tools are then
available to the summariser, outside the guarantees above.

Backends can be chained so compaction keeps working when one runs out of usage: `COMPACT_BACKEND_FALLBACK` takes a
comma-separated list, tried in order, for example `COMPACT_BACKEND=glm` with
`COMPACT_BACKEND_FALLBACK=claude-cli:sonnet,codex-cli`. A provider that answers "out of usage" is skipped, with every
model on the same plan (a limit that names one model skips only that model), for `COMPACT_QUOTA_MINUTES` (default 60,
shorter when it states a sooner reset); a busy one, or a CLI in the chain that is not logged in or cannot start, for
15 minutes. In a chain of CLIs, set each one's window with
`COMPACT_CLAUDE_CONTEXT_TOKENS` / `COMPACT_CODEX_CONTEXT_TOKENS` / `COMPACT_AGY_CONTEXT_TOKENS` (they override `COMPACT_BACKEND_CONTEXT_TOKENS`).
`COMPACT_SPARE_FILE` lets each compaction start with the provider whose weekly allowance is used slowest, from a small
file of figures you keep up to date yourself (the form is in `docs/design.md`).
When none can answer, the log says so once and requests over the hard cap wait until one can. When the proxy
runs as a service, set `COMPACT_CLAUDE_BIN` / `COMPACT_CODEX_BIN` / `COMPACT_AGY_BIN` to full paths if the service `PATH` lacks them, and
make sure `node` is on that `PATH` for an npm-installed `codex`; the proxy names a CLI it cannot find at start.

## Configuration

`install` keeps its settings in `config.json` in the OS config directory:

- Linux: `$XDG_CONFIG_HOME/proxy-compacter` (usually `~/.config/proxy-compacter`)
- macOS: `~/Library/Application Support/proxy-compacter`
- Windows: `%APPDATA%\proxy-compacter`

Rules and archives live in the data directory (`$XDG_DATA_HOME/proxy-compacter`,
`~/Library/Application Support/proxy-compacter/data`, `%LOCALAPPDATA%\proxy-compacter`).

The config's `env` object passes any other proxy setting, for example:

```json
{
  "env": {
    "COMPACT_TRIGGER": "400000",
    "COMPACT_LAYOUT": "3"
  }
}
```

Command-line flags win over the config file, which wins over the environment. The settings and how compaction works
are described in the [design notes](https://github.com/ai-nd-co/proxy-compacter/blob/main/docs/design.md).

The config file and the `COMPACTOR` module have the authority of local code: the config names the programs the proxy
starts and their environment, and `COMPACTOR` is loaded as a module. On Linux and macOS the proxy refuses a config file
or module that belongs to another user or that every user can write, and warns about one its group can write. Only
use a config file you would run as a script.

Re-reading files after a compaction (`COMPACT_READS`, `COMPACT_PIN`, Linux only) reads only files inside the
directories in `COMPACT_READ_ROOTS` (separated by `:`). Without it, the roots are the workspace of `COMPACT_ROLE_DIR`
and the `COMPACT_READ_FIRST_ROOTS` directories; with neither, nothing is re-read. `COMPACT_SKILL_DOCS=100000` (characters,
off by default, same roots) also brings back, whole, the Markdown files that a loaded skill refers to and the agent has read.

Other limits: `COMPACT_MAX_BODY_BYTES` (request body, default 128 MiB), `COMPACT_MAX_REQUESTS` (requests served at
once, default 256) and `COMPACT_MAX_BUFFERED_BYTES` (body bytes held across all requests, default 512 MiB). Logs hold status codes, error types and counts; `COMPACT_LOG_SAMPLES=1` adds short quotes of the
summariser checks' findings for debugging.

## Privacy

What leaves your machine, and where to:

- **To the summariser** (with `claude-cli` Anthropic, with `codex-cli` OpenAI, with `agy-cli` Google, with `glm` Z.ai, each under your own
  account or key): the conversation's opening context, excerpts of the part being compacted (your messages, the
  assistant's text, tool calls with their inputs, and tool results), the notes carried from earlier compactions and,
  in layout 3, archived messages it is asked to summarise again. Transcripts can contain secrets that appeared in the
  conversation; the proxy does not remove them. A configured fallback backend (`COMPACT_BACKEND_FALLBACK`) can send
  the same material to a second provider.
- **To GLM only when you agree**: `COMPACT_OWNER_DIGEST=1` summarises your archived messages with GLM. It runs only
  when GLM is your summariser or you set `COMPACT_OWNER_DIGEST_BACKEND=glm`.
- **To the Anthropic API** (or `UPSTREAM`): your requests and Claude Code credentials, as before, plus the stored
  notes in place of the old part and, with re-reads on, the current contents of files the conversation used (inside
  the read roots), which are stored in the rule and replayed on later requests.
- `UPSTREAM` and `GLM_BASE_URL` must be `https://` unless they point at this machine. GLM requests do not follow
  redirects.
- On disk: rules, notes and archives in your data directory (or where `STORE_DIR` and `COMPACT_ARCHIVE_DIR` point),
  readable by you only. Put custom locations under directories only you can write. On Windows the files rely on the
  ACLs of your profile directories and of the directories `install` creates; a key file in a custom directory that
  others can read is not checked there. `CAPTURE_DIR` (off by default) writes full request bodies, for debugging only.
- On disk, only if you set `COMPACT_PAIRS_DIR` (layout 3): the request to the summariser and its answers, one
  `.json.gz` file per part. They hold conversation text, secrets included, and are never deleted for you.
- The proxy sends nothing anywhere else and has no telemetry.

## Development

```
npm ci --ignore-scripts
npm test
npm run scan     # the pre-publish scan: gitleaks plus a check for internal identifiers
```

The package has no runtime dependencies.

## License

MIT, see [LICENSE](LICENSE).
