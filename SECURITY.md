# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Webhook Testing Facility (WTF),
please **do not** open a public GitHub issue with exploit details. Report it
privately via GitHub Security Advisories or by contacting the repository
maintainers directly.

## Security Invariants

WTF enforces the following design guarantees in code, Biome rules, and tests:

1. **Zero Secret / Payload Logging:** Biome's `noConsole` is an error across
   `src/`, and `wrangler.jsonc` turns Workers Logs off, because an invocation
   log stores the request URL (with the ingest token) and the headers. Request
   bodies, headers, and `whsec_` signing secrets are never logged or returned in
   API responses (`GET /api/config` returns key `id` and `status` metadata
   only).
2. **Exact Raw Byte Verification:** Bodies are read once as raw bytes via
   streaming caps (`request.body.getReader()`) and never parsed and
   re-stringified prior to HMAC-SHA256 verification.
3. **Constant-Time Auth & Verification:** Ingest and read tokens are hashed with
   SHA-256 and compared with `crypto.subtle.timingSafeEqual`. Standard Webhooks
   `v1` signatures are verified using Web Crypto `crypto.subtle.verify`.
4. **No Server-Side Outbound Forwarding (Zero SSRF):** WTF never fetches
   user-supplied URLs from the Worker or Durable Object.
5. **Strict XSS Prevention:** Webhook payloads and headers are never rendered as
   HTML or SVG. The static Inspector SPA enforces a strict Content Security
   Policy (`default-src 'self'`), bans
   `innerHTML`/`outerHTML`/`insertAdjacentHTML` and React's
   `dangerouslySetInnerHTML` with lint rules and a test, and renders everything
   as React text.
6. **Hardened API Responses:** All Worker responses set
   `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

## Operational Recommendations

- Use long random values (32+ bytes) for `INGEST_TOKEN` and `READ_TOKEN`.
- Only set `ALLOW_CF_ACCESS_AUTH=true` when the deployment is strictly protected
  behind Cloudflare Access; never enable it on a publicly reachable Worker. The
  Worker trusts the `Cf-Access-Authenticated-User-Email` header and does not
  verify the Access JWT, so on any hostname that Access does not cover, such as
  `*.workers.dev`, anyone can send that header and read every event.
- Remember that Cloudflare SQLite Durable Objects maintain **Point-in-Time
  Recovery (PITR)** history (up to 30 days). Treat self-hosted facilities as
  sensitive storage when capturing live production payloads.
