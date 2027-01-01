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

- **Use a long random `READ_TOKEN`.** Generate it with `openssl rand -hex 32`.
  If you also set `INGEST_TOKEN`, use a different value.
- **Treat the ingest URL as a secret.** It contains the ingest token. Whoever
  has it can store events, but cannot read them. If it leaks, replace it and
  turn off **Keep the old URL working for 24 hours**.
- **Treat the `READ_TOKEN` as full control of a facility.** Bodies and headers
  are stored without encryption by WTF, and the API returns them. This includes
  any credential that a sender puts in a header. The token also shows and
  replaces the ingest URL, changes the signing keys, and deletes a facility. It
  cannot read a signing secret, and cannot choose what the test webhook signs.
- **Use test signing secrets.** A secret that you enter in the inspector is
  stored in a Durable Object, without encryption by WTF. Whoever can read the
  storage in your Cloudflare account can read it. A Worker secret, such as
  `SIGNING_SECRETS`, cannot be read back.
- **Separate teams with `FACILITIES_JSON`.** Facilities that it does not list
  all share the same read token. See
  [Facilities](docs/reference/configuration.md#facilities).
- **Let only the right people through Cloudflare Access.** With
  `ALLOW_CF_ACCESS_AUTH`, everybody whom the policy of the Access application
  lets in has full control of every facility, also of those in
  `FACILITIES_JSON`. The Worker verifies the JWT of Access, so a hostname
  without Access, such as `*.workers.dev`, stays closed. Set `CF_ACCESS_AUD` to
  the applications of this Worker only. See
  [Cloudflare Access](docs/reference/configuration.md#cloudflare-access).
- **Remember that deleted data remains recoverable.** Cloudflare keeps up to 30
  days of recovery history for a SQLite Durable Object. It holds deleted events
  and removed signing secrets, so avoid live production payloads that must be
  erasable.

## Security invariants

A change that breaks one of these is a vulnerability:

1. **No signing secret and no read token leaves the Worker.** The code in `src/`
   logs nothing, and `wrangler.jsonc` keeps Workers Logs off. No response
   contains either of them. The ingest token is only in an answer to a request
   that may read the facility.
2. **The body is verified as received.** It is read once as bytes, and never
   parsed and serialized again before the check.
3. **Comparisons take constant time.** Tokens are compared with
   `crypto.subtle.timingSafeEqual` over SHA-256 digests, and signatures with
   `crypto.subtle.verify`.
4. **The server sends no request to an address that a user supplies.** Its only
   request loads the public keys of Cloudflare Access from
   `<team>.cloudflareaccess.com`. The operator sets the team, and the Worker
   accepts no other host.
5. **A payload is never rendered as HTML or SVG.** The inspector shows it as
   text, and its Content Security Policy allows only its own files.
6. **API and ingest responses are not cached or sniffed.** They set
   `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

The [threat model](ARCHITECTURE.md#threat-model) explains how the code enforces
them.
