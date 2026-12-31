# Security policy

## Report a vulnerability

Report it privately with
[GitHub's form](https://github.com/sealambda/webhook-testing-facility/security/advisories/new).
Never open a public issue for it.

The
[Sealambda security policy](https://github.com/sealambda/.github/blob/main/SECURITY.md)
says what to include, what to expect and which rules good-faith research
follows. Only the latest commit of `main` receives security fixes.

## Run a facility safely

- **Use long random tokens.** Generate each one with `openssl rand -hex 32`, and
  use different values for `INGEST_TOKEN` and `READ_TOKEN`.
- **Treat the ingest URL as a secret.** It contains the `INGEST_TOKEN`. Whoever
  has it can store events, but cannot read them.
- **Treat the `READ_TOKEN` as access to every payload.** Bodies and headers are
  stored without encryption by WTF, and the API returns them. This includes any
  credential that a sender puts in a header.
- **Separate teams with `FACILITIES_JSON`.** Facilities that it does not list
  all share the same tokens. See
  [Facilities](docs/reference/configuration.md#facilities).
- **Leave `ALLOW_CF_ACCESS_AUTH` off unless Cloudflare Access covers every
  hostname of the Worker.** The Worker trusts the header
  `Cf-Access-Authenticated-User-Email` and does not verify the Access JWT. On a
  hostname without Access, such as `*.workers.dev`, anyone can send that header
  and read every event.
- **Remember that deleted events remain recoverable.** Cloudflare keeps up to 30
  days of recovery history for a SQLite Durable Object, so avoid live production
  payloads that must be erasable.

## Security invariants

A change that breaks one of these is a vulnerability:

1. **No secret leaves the Worker.** The code in `src/` logs nothing, and
   `wrangler.jsonc` keeps Workers Logs off. No response contains a signing
   secret.
2. **The body is verified as received.** It is read once as bytes, and never
   parsed and serialized again before the check.
3. **Comparisons take constant time.** Tokens are compared with
   `crypto.subtle.timingSafeEqual` over SHA-256 digests, and signatures with
   `crypto.subtle.verify`.
4. **The server sends no request to an address that a user supplies.**
5. **A payload is never rendered as HTML or SVG.** The inspector shows it as
   text, and its Content Security Policy allows only its own files.
6. **API and ingest responses are not cached or sniffed.** They set
   `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

The [threat model](ARCHITECTURE.md#threat-model) explains how the code enforces
them.
