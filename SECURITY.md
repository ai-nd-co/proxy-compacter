# Security

Please report a vulnerability privately through GitHub: the repository's **Security** tab, **Report a vulnerability**.
Do not open a public issue for it. We aim to answer within a week.

The proxy listens on `127.0.0.1` only. An installed proxy serves only requests that carry its client key (checked
before the request body is read), refuses browser requests and unexpected `Host` headers, and proves its identity to
`proxy-compacter wrap` with an HMAC of a fresh nonce and its port. Without the key it answers only its health endpoint
and Claude Code's bodiless `/api/hello` check (forwarded as a new request with none of the caller's headers, under a
small budget and a 10 s deadline). It passes your Claude Code credentials unchanged to the Anthropic
API (or to the `UPSTREAM` you configure, which must be `https://` unless it is on this machine).

The summariser you choose reads the conversation material it summarises, which can include secrets that appeared in
the conversation. The README's "Privacy" section lists exactly what is sent where.

Known limits:

- Loopback has no server certificate. `wrap` checks the proxy's proof just before it starts Claude Code, and Claude
  Code then opens its own connection; a program that takes the port in between would receive that session's requests.
  The same holds for a route persisted with `env --persist` while the proxy is stopped.
- A proxy configured by hand without `COMPACT_CLIENT_KEY` serves every local caller, and warns at start.
- Config files and the `COMPACTOR` module have the authority of local code (see "Configuration" in the README).
