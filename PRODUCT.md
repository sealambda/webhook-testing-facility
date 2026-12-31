# Webhook Testing Facility (WTF) — Implementation Milestones

A phased plan to **unblock private live Standard Webhooks testing on Day 1**
while keeping the repository structured for a clean, **1-click self-hosted
open-source launch** on Cloudflare Workers—with advanced features deferred until
earned.

---

## Guiding Constraints & Invariants

Lock these in from Milestone 1 so later phases are strictly additive:

- **Runtime & Storage:** Single Cloudflare Worker + SQLite-backed Durable Object
  (`FacilityDO`), compatible with the **Workers Free Tier**.
- **Repo Layout:** Keep `wrangler.jsonc` and `package.json` at the repository
  root (no sibling workspace imports) so Cloudflare's 1-click **Deploy to
  Cloudflare** button works out of the box.
- **Pure Verifier Core:** Zero-dependency Standard Webhooks diagnostic verifier
  (`src/verify/`) using only standard Web Crypto (`crypto.subtle`) over raw
  `Uint8Array` bytes and ordered `[string, string][]` header tuples—portable
  across Workers, browsers, CLI, and tests.
- **Future-Proof Schema:** Store exact raw request bytes (`BLOB`), include a
  monotonic `seq` cursor for future WebSocket catch-up, and reserve `enc_mode`
  (default `'plaintext'`) plus nullable `ephemeral_pub_b64` / `iv_b64` columns
  for optional Encrypt-on-Ingest.
- **Security Non-Negotiables:**
- Never `console.log` request bodies, headers, or `whsec_` secrets.
- Never parse and re-stringify bodies before verification.
- Never render webhook payloads as HTML/SVG; set
  `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on all API
  responses.
- Never implement server-side outbound URL forwarding (eliminates SSRF;
  localhost relay is pull-only via CLI WebSocket in Phase 2).

---

## Target Repository Layout

```text
webhook-testing-facility/
├── MILESTONES.md           # This roadmap
├── ARCHITECTURE.md         # Threat model, storage lifecycle, explicit non-goals
├── README.md               # Deploy to Cloudflare button, quickstart, diagnostics
├── wrangler.jsonc          # Declarative SQLite DO export + Worker Assets (Phase 1)
├── package.json            # Root package (no monorepo workspace imports)
├── tsconfig.json
├── src/
│   ├── index.ts            # Thin HTTP router, constant-time auth, caps, headers
│   ├── facility-do.ts      # SQLite Durable Object, ring buffer, TTL Alarm, WS (Phase 2)
│   └── verify/
│       ├── types.ts        # Verifier input/output types, codes, LocalKey schema
│       ├── engine.ts       # Strict Standard Webhooks check, rotation matrix, dual-clock skew
│       ├── hints.ts        # Post-failure read-only heuristic probes
│       └── vectors.test.ts # Deterministic 14-vector test suite (TV-01 .. TV-14)
├── index.html              # Entry of the inspector page, at the root because Vite looks there
├── web/                    # Phase 1: static inspector UI + Paste & Diagnose playground
└── test/                   # Worker + DO integration tests

```

---

## Phase 0: Private Live Receiver (Day 1 Goal)

**Objective:** Deploy a private, always-on HTTPS receiver in your own Cloudflare
account that captures live B2B webhooks, verifies Standard Webhooks signatures
across key rotations, and lets you inspect exact payloads safely.

### Milestone 1: Repo Scaffold & Pure Standard Webhooks Verifier

Estimated effort: 2–3 hours

- [ ] Initialize root `package.json`, `tsconfig.json`, Vitest test runner, and
      baseline `wrangler.jsonc`.
- [ ] Define `src/verify/types.ts` with verdict enums (`VALID`,
      `VALID_WITH_WARNINGS`, `INVALID`, `UNVERIFIED_NO_KEYS`), severity levels
      (`ERROR`, `WARN`, `HINT`), `LocalKey` (`active`, `retiring`, `staged`),
      and structured matrix/skew result types.
- [ ] Implement `src/verify/engine.ts`:
- [ ] Case-insensitive, duplicate-aware extraction of `webhook-id`,
      `webhook-timestamp`, and `webhook-signature` from ordered
      `[string, string][]` tuples.
- [ ] Strict integer timestamp parsing (`^[0-9]+$`) with millisecond detection
      (`13`-digit hint) and cross-SDK non-strict format warnings.
- [ ] Dual-clock skew evaluation: **Arrival Skew** (`receivedAtMs` vs. `ts`,
      authoritative ±300 s check) and **Live / Replay Skew** (`nowMs` vs. `ts`,
      replay staleness warning).
- [ ] Space-delimited signature tokenization (`v1`, tolerance for `v2a` / `v1a`
      / unknown versions without failing valid `v1`).
- [ ] Exact canonical byte assembly
      (`UTF8(id + "." + ts + ".") || rawBodyBytes`) and full
      `(v1_token × local_key)` constant-time verification via
      `crypto.subtle.verify`.
- [ ] Rotation state classification (`SINGLE_ACTIVE`, `DUAL_ROTATION_HEALTHY`,
      `RETIRING_ONLY`, `STAGED_READY`).

- [ ] Implement `src/verify/hints.ts` (invoked **only** when canonical
      verification fails; never flips verdict):
- [ ] `KEY_ENCODING_LITERAL_UTF8_HINT` (unstripped or non-base64-decoded
      `whsec_`).
- [ ] `BODY_RESERIALIZED_HINT` (compact JSON re-serialization match).
- [ ] `SIGNATURE_HEX_ENCODING_HINT` (64-char hex digest instead of Base64).
- [ ] `SIGNED_WITHOUT_METADATA_HINT` (body-only HMAC).
- [ ] `SIGNATURE_COMMA_DELIMITED_SUSPECTED` and `LEGACY_SVIX_HEADERS_DETECTED`.

- [ ] Implement `src/verify/vectors.test.ts` covering all 14 deterministic test
      vectors (`TV-01` through `TV-14`) derived dynamically from fixed 32-byte
      fixture secrets.

**Acceptance Criteria:**

- `pnpm test` passes all 14 vectors with zero Node-only crypto imports
  (`node:crypto` banned inside `src/verify/`).
- Verifier produces identical output for valid, rotated, expired, skewed, and
  buggy-sender fixtures.

---

### Milestone 2: SQLite `FacilityDO`, Edge Router & Live Deployment

Estimated effort: 3–4 hours

- [ ] Configure `wrangler.jsonc` with SQLite-backed `FacilityDO`, current
      `compatibility_date`, and secret bindings (`INGEST_TOKEN`, `READ_TOKEN`,
      `SIGNING_SECRETS` JSON/comma list).
- [ ] Implement `src/facility-do.ts`:
- [ ] Initialize `facility_meta` and `events` SQLite tables in `constructor`
      inside `ctx.blockConcurrencyWhile()`.
- [ ] Schema includes `seq INTEGER PRIMARY KEY AUTOINCREMENT`, `event_id`,
      `received_at`, `http_method`, `body_bytes`, `response_status`,
      `headers_json`, `raw_body BLOB`, `verification_json`, `webhook_id`, plus
      reserved `enc_mode DEFAULT 'plaintext'`, `ephemeral_pub_b64`, `iv_b64`.
- [ ] Enforce `max_events` ring-buffer pruning inside the same synchronous
      SQLite write transaction.
- [ ] Schedule and handle Durable Object `alarm()` for automatic TTL cleanup
      (`ctx.storage.deleteAll()` or per-event retention window).

- [ ] Implement `src/index.ts`:
- [ ] `POST /in/:ingestToken`: constant-time token check, configurable body-size
      cap (default 1 MB private), read raw bytes via `request.arrayBuffer()`,
      capture ordered headers, run `verify()`, persist to `FacilityDO`, return
      `200` (or `401` if strict-reject mode enabled).
- [ ] `GET /api/events`: Bearer `READ_TOKEN` check (constant-time), supports
      `since_seq`, `limit`, `webhook_id`, and `sig_status` filters.
- [ ] `GET /api/events/:eventId`: returns full event including headers,
      base64/UTF-8 raw body, and full diagnostic verification report.
- [ ] Enforce `Content-Type: application/json`,
      `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store` on all
      responses; verify zero plaintext logging.

- [ ] Deploy to your private Cloudflare account, configure `wrangler secret put`
      for tokens and `whsec_` keys, and register the HTTPS ingest URL in your
      B2B API.

**Acceptance Criteria:**

- End-to-end test with `curl` (valid event, rotated dual-signature event,
  intentionally corrupted signature, oversized payload, bad token).
- Real test and live events from your B2B API are received with `200`, verified
  as `VALID`, and inspectable via `curl` + `jq` and Cloudflare Data Studio.
- **Phase 0 Exit:** You are unblocked for ongoing live webhook testing.

---

## Phase 1: Open-Source v1.0 ("WTF" 1-Click Self-Hosted Launch)

**Objective:** Turn the working private receiver into a polished, self-hostable
open-source Standard Webhooks debugger that any developer can deploy to their
Cloudflare Free Tier in under 60 seconds.

### Milestone 3: Multi-Facility Routing, Chaos Mode & Retry Correlation

Estimated effort: 1 weekend

- [ ] Support clean default single-facility mode (for instant 1-click deploys)
      alongside multi-facility routing (`/in/:binId/:ingestToken` and
      `/api/facilities/:binId/...`).
- [ ] Add `PATCH /api/facilities/:binId/config` to control:
- [ ] Chaos HTTP response codes (`200`, `202`, `204`, `400`, `401`, `429`,
      `500`, `503`).
- [ ] Capped response delay (`response_delay_ms`, max `5000 ms`) to test sender
      timeouts.
- [ ] Strict rejection mode (return `401` on invalid signature vs. always return
      configured status).
- [ ] Retention / TTL settings.

- [ ] Implement retry-chain correlation by `webhook-id` (attempt count,
      inter-attempt backoff delta, and warning if sender reused a stale
      `webhook-timestamp` across retries).
- [ ] Add Worker + Durable Object integration tests
      (`@cloudflare/vitest-plugin`) covering ingest, ring-buffer pruning, TTL
      alarm wipe, auth failures, and chaos responses.

**Acceptance Criteria:**

- Integration test suite passes locally against Miniflare/workerd.
- Setting chaos mode to `500` causes your B2B sender to retry, and the API
  groups all attempts under one retry chain showing backoff intervals and fresh
  signatures.

---

### Milestone 4: Static Inspector Console & Local "Paste & Diagnose" Playground (`web/`)

Estimated effort: 1–2 weekends

- [ ] Configure Cloudflare Worker Assets in `wrangler.jsonc` to serve a
      lightweight static SPA from `web/` (no server-side template rendering).
- [ ] Implement token login screen (`READ_TOKEN` kept in `sessionStorage`, never
      in URLs; optional Cloudflare Access compatibility).
- [ ] Build core Event Inspector views:
- [ ] Filterable event feed with verdict badges (`VALID`, `VALID_WITH_WARNINGS`,
      `INVALID`), `webhook-id`, arrival skew, and duplicate/retry grouping.
- [ ] Diagnostic panel rendering the `(signature × key)` verification matrix,
      dual-clock skew comparison, retry timeline, and root-cause hints.
- [ ] Payload viewer with strict text escaping (raw bytes/text, formatted JSON,
      ordered raw headers table, copy-as-`curl` command).
- [ ] Chaos control bar (toggle response status / delay directly from the UI).

- [ ] Build the **"Paste & Diagnose"** tab running `src/verify/` entirely
      client-side in the browser (paste raw body + headers + `whsec_` secrets,
      get instant diagnostics without sending anything over the network).

**Acceptance Criteria:**

- XSS test payloads (`<script>`, inline SVG, malformed HTML) in headers and body
  render inertly as escaped text.
- "Paste & Diagnose" runs offline with zero network calls and reproduces all
  `hints.ts` diagnostics.

---

### Milestone 5: Open-Source Packaging & v1.0.0 Launch

Estimated effort: 3–4 hours

- [ ] Verify the **Deploy to Cloudflare** button flow end-to-end on a clean
      Cloudflare Free Tier account (confirming automatic SQLite DO provisioning,
      zero monorepo build errors, and clear first-run setup).
- [ ] Write `README.md` (clear Standard Webhooks positioning, Deploy button,
      60-second quickstart, annotated screenshot of diagnostic failure hints).
- [ ] Write `ARCHITECTURE.md` (data flow, threat model, Cloudflare 30-day PITR
      note, and explicit non-goals such as no server-side outbound forwarding).
- [ ] Add `LICENSE` (MIT or Apache-2.0), `SECURITY.md`, and GitHub Actions CI
      workflow (typecheck, lint, unit + Worker integration tests).
- [ ] Tag `v1.0.0` and publish repository.

**Acceptance Criteria:**

- A fresh user with only a GitHub + Cloudflare Free account can deploy WTF, send
  a test webhook, and inspect a signature failure in under 2 minutes following
  `README.md`.

---

## Phase 2: Earned Extras (Pull-Based, Post-v1.0)

Start each milestone below **only when driven by a real workflow bottleneck or
external user demand**.

### Milestone 6: WebSocket Hibernation & `wtf` CLI (`listen`, `wait`, `replay`)

_Trigger: You or users need live localhost forwarding or CI test assertions._

- [ ] Add `GET /api/facilities/:binId/ws` to `FacilityDO` using Cloudflare's
      **WebSocket Hibernation API** (`ctx.acceptWebSocket`, first-frame auth
      with no query-string token leaks, `setWebSocketAutoResponse` for
      `"ping"`/`"pong"`, and `since_seq` catch-up).
- [ ] Build the `wtf` CLI sharing `src/verify/`:
- [ ] `wtf init` — save facility profile to `~/.config/wtf/facilities.json`
      (`0600`).
- [ ] `wtf listen --forward http://localhost:3000/webhooks` — pull events over
      WS and forward exact raw bytes + headers to loopback addresses only
      (`127.0.0.1`, `::1`, `localhost`).
- [ ] `wtf wait --event-type ... --timeout 60s --json` — blocking CI helper
      exiting `0` on match or `124` on timeout.
- [ ] `wtf replay :eventId --to http://localhost:... [--resign]` — verbatim
      replay or explicit opt-in re-sign with fresh `webhook-timestamp` and
      preserved `webhook-id`.
- [ ] `wtf chaos` / `wtf list` / `wtf destroy`.

---

### Milestone 7: Local Stdio MCP Server (`wtf mcp`)

_Trigger: Coding agents regularly need to trigger, wait for, and inspect
webhooks during development._

- [ ] Add `wtf mcp` subcommand exposing a local stdio MCP server backed by
      `~/.config/wtf/facilities.json`.
- [ ] Implement read-first tools: `wtf_get_facility`, `wtf_list_events`,
      `wtf_inspect_event`, `wtf_wait_for_event`, `wtf_replay_to_localhost`
      (loopback-enforced), and `wtf_set_chaos_response`.
- [ ] Exclude destructive operations (`destroy`) and guarantee raw `whsec_`
      secrets and private keys are never returned in MCP tool outputs.

---

### Milestone 8 (Optional): Encrypt-on-Ingest & Public Hosted Sandbox

_Trigger: You decide to operate a disposable multi-tenant hosted sandbox
alongside the self-hosted repo._

- [ ] Activate `enc_mode = 'ingest_sealed'` using Web Crypto `X25519` +
      `HKDF-SHA256` + `AES-256-GCM` in Worker RAM before SQLite persistence,
      with AAD bound to `bin_id|event_id|received_at`.
- [ ] Add optional `X-WTF-Encrypted: v1` passthrough
      (`enc_mode = 'sender_e2ee'`) for custom encrypted senders.
- [ ] Move verification and search fully client-side (browser IndexedDB / CLI
      keychain + opt-in `#fragment` read-only link sharing).
- [ ] Deploy public sandbox on an isolated Cloudflare account with Turnstile bin
      creation, strict 6–12 h fixed TTL, 128–256 KB body cap, and per-IP rate
      limits.

---

## Pre-Flight Decisions Before Milestone 1

Settle these three quick defaults before writing the first commit:

1. **License:** MIT (simplest adoption) or Apache-2.0 (matches official
   `standardwebhooks` repos and includes patent grant)?
2. **Invalid signature HTTP response in Phase 0:** Return `200` (capture
   everything without risking your sender auto-disabling your test endpoint) or
   `401` (actively test sender retry/failure handling), with a config flag to
   switch?
3. **Default Phase 0 retention:** 14 or 30 days via DO Alarm, and max
   ring-buffer size (e.g., 500 or 1,000 events)?
