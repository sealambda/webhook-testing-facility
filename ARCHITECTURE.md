# Architecture

Webhook Testing Facility (WTF) is a single-Worker Standard Webhooks receiver and
diagnostic inspector running on the **Cloudflare Workers Free Tier** with
SQLite-backed Durable Objects.

## Data Flow

```mermaid
flowchart LR
    Sender["Webhook Sender"] -->|"POST /in/:token or /in/:binId/:token"| Worker["Cloudflare Worker (src/index.ts)"]
    Worker -->|"1. Constant-time token check & body cap"| Verifier["Pure Verifier (src/verify/)"]
    Verifier -->|"2. Web Crypto HMAC-SHA256 + hints"| Worker
    Worker -->|"3. Raw bytes BLOB + verification JSON"| DO["FacilityDO (SQLite)"]
    DO -->|"4. Atomic ring-buffer prune & alarm"| Storage[("DO SQLite Storage")]
    Browser["Inspector SPA (web/)"] -->|"Bearer READ_TOKEN /api/*"| Worker
    Worker -->|"Events, retry chains, chaos config"| DO
    Browser -.->|"100% offline Paste & Diagnose"| Verifier
```

## Key Components

- **`src/verify/` (Pure Verifier Core):** Zero-dependency, portable Standard
  Webhooks verifier using only `crypto.subtle` over raw `Uint8Array` bytes and
  ordered `[string, string][]` header tuples. Runs identically in Cloudflare
  Workers, browsers (for offline **Paste & Diagnose**), CLIs, and Vitest.
  - Full `(v1_token × local_key)` verification matrix (no short-circuiting) for
    rotation health classification (`SINGLE_ACTIVE`, `DUAL_ROTATION_HEALTHY`,
    `RETIRING_ONLY`, `STAGED_READY`).
  - Dual-clock skew evaluation: **Arrival Skew** (stored, authoritative ±300 s
    check) vs. **Live / Replay Skew** (recomputed on read against current wall
    clock).
  - Read-only post-failure heuristic probes (`hints.ts`) invoked **only** when
    canonical verification returns `INVALID`.
- **`src/facility-do.ts` (SQLite Durable Object):** One isolated Durable Object
  per facility (`default` or `:binId`).
  - Stores exact raw request bytes as `BLOB`, ordered headers as JSON,
    verification report as JSON, and a monotonic
    `seq INTEGER PRIMARY KEY AUTOINCREMENT` cursor (for future Phase 2 WebSocket
    catch-up).
  - Reserves `enc_mode` (default `'plaintext'`), `ephemeral_pub_b64`, and
    `iv_b64` columns for optional future Encrypt-on-Ingest.
  - Prunes excess events inside the same synchronous SQLite transaction
    (`transactionSync`).
  - Applies chaos HTTP status and `strict_reject` (`401` on `INVALID`) inside
    the DO; applies `response_delay_ms` (capped at `5000 ms`) in the Worker so
    the DO is never blocked during sleeps.
- **`src/index.ts` (Edge Router):** A [Hono](https://hono.dev) app, the only
  runtime dependency. The facility API is one sub-app, mounted for the default
  facility and for `:binId`, and each route names its auth middleware. The
  ingest route reads the raw `Request`, never a Hono body helper, because
  verification needs the exact bytes. It has constant-time token auth
  (`INGEST_TOKEN`, `READ_TOKEN`, optional `FACILITIES_JSON`), streaming
  body-size cap (`MAX_BODY_BYTES`, default `1 MiB`), strict response headers
  (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`), and a
  fallthrough to Worker Static Assets.
- **`src/api.ts` (API Contract):** The response types of `/api/*`. The Worker
  and the inspector import the same file, so a changed field fails the type
  check on both sides.
- **`index.html` and `web/` (Static Inspector SPA):** Vite builds the page into
  `dist/client/` and the Worker into `dist/worker/`, and `wrangler deploy`
  uploads both. The page is React with TanStack Router, which keeps the
  facility, the event and the filters in the URL, and TanStack Query, which
  polls and caches `/api/*`. Everything is bundled, with zero external CDNs. The
  read token lives only in `sessionStorage` and the signing secrets of the
  playground only in memory; neither is ever in a URL. The look is Tailwind with
  [shadcn/ui](https://ui.shadcn.com) components, preset `b6t6A7bOs`, which
  `pnpm dlx shadcn@latest add` copies into `web/src/components/ui/`. The Content
  Security Policy blocks a component that injects a `<style>` element, such as
  the shadcn Select and ScrollArea, so the page uses Native Select. Vite's dev
  server does not send `web/public/_headers`, so check a new component or a
  change to the policy with `pnpm run build && pnpm exec wrangler dev`.

## Storage Lifecycle & PITR Note

- **Ring Buffer:** Default `1,000` events per facility (configurable `1..10,000`
  via `PATCH .../config`).
- **TTL Alarm:** Default `14` days retention (configurable `1..90` via
  `PATCH .../config`). A Durable Object `alarm()` deletes events older than
  `retention_days` and reschedules itself for the oldest remaining event.
- **Cloudflare PITR:** Cloudflare retains SQLite Durable Object Point-in-Time
  Recovery snapshots (up to 30 days) at the platform layer even after rows are
  deleted by the ring buffer or TTL alarm.

## Threat Model & Mitigations

| Threat                                     | Mitigation                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unauthenticated ingest / data exfiltration | Separate `INGEST_TOKEN` and `READ_TOKEN`, compared in constant time over their SHA-256 digests.                                                                                                                                                                                    |
| Secret leakage                             | Raw `whsec_` secrets are stripped from `KeyDiagnostic`, never returned by `/api/config`, and Biome forbids `console` in `src/`. Workers Logs are off in `wrangler.jsonc`, because an invocation log stores the request URL, which holds the ingest token, and the request headers. |
| SSRF via webhook forwarding                | Eliminated by design — WTF performs **zero** server-side outbound HTTP requests.                                                                                                                                                                                                   |
| Stored XSS from malicious payloads         | Strict CSP (`default-src 'self'`), lint ban on `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`dangerouslySetInnerHTML`, and React text rendering.                                                                                                                                   |
| DoS via huge payloads / long delays        | Streaming body cap (default `1 MiB`, `413` on overflow) and `response_delay_ms` hard-capped at `5000 ms`.                                                                                                                                                                          |
| Timing side channels                       | Constant-time token checks and Web Crypto `crypto.subtle.verify`.                                                                                                                                                                                                                  |

## Explicit Non-Goals (v1.0)

- **No server-side outbound URL forwarding.** Localhost relaying belongs in a
  pull-based client/CLI over WebSocket Hibernation (Phase 2).
- **No multi-tenant anonymous public sandbox** without Turnstile, strict fixed
  TTLs, and Encrypt-on-Ingest (deferred to Phase 2 / Milestone 8).
- **No server-side HTML/SVG template rendering** of captured webhook data.
