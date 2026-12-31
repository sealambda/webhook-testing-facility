# Webhook Testing Facility (WTF)

A self-hosted **Standard Webhooks** receiver, verifier, and diagnostic inspector
built on **Cloudflare Workers + SQLite Durable Objects** (Free Tier compatible).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sealambda/webhook-testing-facility)

## Features

- **Exact Raw-Byte Verification:** Captures raw request bytes (`BLOB`) and
  ordered `[name, value]` header tuples — never parses and re-stringifies before
  HMAC-SHA256 verification.
- **Full Rotation Matrix:** Evaluates every `(v1_token × local_key)` pair across
  `active`, `retiring`, and `staged` keys (`SINGLE_ACTIVE`,
  `DUAL_ROTATION_HEALTHY`, `RETIRING_ONLY`, `STAGED_READY`).
- **Dual-Clock Skew Check:** Compares authoritative **Arrival Skew** (±300 s)
  against **Live / Replay Skew** so stale replays are flagged without corrupting
  original verification results.
- **Root-Cause Failure Hints:** When a signature fails, read-only heuristic
  probes pinpoint the exact bug without altering the `INVALID` verdict:
  - `KEY_ENCODING_LITERAL_UTF8_HINT` — forgot to strip `whsec_` or Base64-decode
    it
  - `BODY_RESERIALIZED_HINT` — signed compact `JSON.stringify()` instead of raw
    wire bytes
  - `SIGNATURE_HEX_ENCODING_HINT` — sent 64-char hex instead of Base64
  - `SIGNED_WITHOUT_METADATA_HINT` — signed body only instead of
    `id.timestamp.body`
  - `SIGNATURE_COMMA_DELIMITED_SUSPECTED` — joined multiple signatures with `,`
    instead of space
  - `LEGACY_SVIX_HEADERS_DETECTED` — sent `svix-*` headers instead of
    `webhook-*`
  - `TIMESTAMP_MILLISECONDS_DETECTED` — sent 13-digit Unix ms instead of seconds
- **Chaos Mode & Retry-Chain Correlation:** Toggle HTTP status codes (`200`,
  `202`, `204`, `400`, `401`, `429`, `500`, `503`), response delay
  (`0..5000 ms`), and `strict_reject` (`401` on `INVALID`), and inspect retries
  grouped by `webhook-id` with backoff deltas and stale-timestamp-reuse
  warnings.
- **Offline "Paste & Diagnose" Playground:** Runs `src/verify/` 100% locally in
  the browser with zero network calls.
- **Shareable Links:** The URL holds the facility, the selected event, and the
  filters, but never a token. Whoever opens the link needs a `READ_TOKEN`.
- **Single- or Multi-Facility Routing:** Works out of the box on
  `/in/:ingestToken` and `/api/*`, and also supports isolated bins at
  `/in/:binId/:ingestToken` and `/api/facilities/:binId/*`.
- **Zero Server-Side Forwarding (No SSRF):** Strict `Content-Security-Policy`,
  `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, zero
  `innerHTML`, zero `console.log` in `src/`, and one runtime dependency in the
  Worker ([Hono](https://hono.dev)).

## 60-Second Quickstart

### 1. Deploy to Cloudflare

Click **Deploy to Cloudflare** above, or deploy from a clone. Use
`pnpm run deploy`, because `pnpm deploy` is a different, built-in pnpm command:

```bash
pnpm install
pnpm run deploy
```

### 2. Configure Secrets

Until `INGEST_TOKEN` and `READ_TOKEN` are set, the Worker refuses every webhook
and every read. Generate the values and keep the shell open for the next step:

```bash
INGEST_TOKEN="$(openssl rand -hex 32)"
READ_TOKEN="$(openssl rand -hex 32)"
SECRET="whsec_$(openssl rand -base64 32)" # or the secret of your sender

printf %s "$INGEST_TOKEN" | pnpm exec wrangler secret put INGEST_TOKEN
printf %s "$READ_TOKEN" | pnpm exec wrangler secret put READ_TOKEN
printf %s "$SECRET" | pnpm exec wrangler secret put SIGNING_SECRETS
```

`SIGNING_SECRETS` takes one of these forms:

- a comma-separated list, where a prefix sets the status:
  `active:whsec_...,retiring:whsec_...`
- a JSON array of `whsec_...` strings: the first is active, the others are
  retiring
- a JSON array of objects:
  `[{"id":"primary","status":"active","secret":"whsec_..."}]`

The optional secret `FACILITIES_JSON` gives a facility its own tokens:
`{"<binId>":{"ingest_token":"...","read_token":"...","signing_secrets":[...]}}`.
A facility that it does not list uses the tokens above.

Optional plaintext `vars` in `wrangler.jsonc`:

- `MAX_BODY_BYTES` (default `"1048576"`, 1 MiB; at most `"7340032"`, 7 MiB,
  because a Durable Object row holds 8 MB)
- `STRICT_REJECT` (default `"false"` — returns `200` on invalid signatures;
  `"true"` returns `401`)
- `DEFAULT_MAX_EVENTS` (default `"1000"`)
- `DEFAULT_RETENTION_DAYS` (default `"14"`)
- `ALLOW_CF_ACCESS_AUTH` (default `"false"` — read the warning in
  [SECURITY.md](SECURITY.md#operational-recommendations) first)

### 3. Send & Inspect a Test Webhook

```bash
WTF_URL="https://<your-worker>.workers.dev"
WEBHOOK_ID="msg_test_001"
TS="$(date +%s)"
BODY='{"type":"invoice.paid","amount":4200}'
# Standard Webhooks v1 signature: strip `whsec_` and base64-decode the rest to get the key.
KEY="$(printf %s "${SECRET#whsec_}" | openssl base64 -d -A | od -An -vtx1 | tr -d ' \n')"
SIG="$(printf '%s.%s.%s' "$WEBHOOK_ID" "$TS" "$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY" -binary | openssl base64 -A)"

curl -i -X POST "$WTF_URL/in/$INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -H "webhook-id: $WEBHOOK_ID" \
  -H "webhook-timestamp: $TS" \
  -H "webhook-signature: v1,$SIG" \
  --data-raw "$BODY"

# Inspect via API:
curl -sS "$WTF_URL/api/events" -H "Authorization: Bearer $READ_TOKEN" | jq
```

Or open the Worker URL in your browser and enter your `READ_TOKEN` (stored
strictly in `sessionStorage`).

## API Reference

| Method   | Route                     | Auth                | Description                                                                                            |
| -------- | ------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET`    | `/health`                 | None                | Liveness probe                                                                                         |
| `POST`   | `/in/:ingestToken`        | Path token          | Ingest to `default` facility                                                                           |
| `POST`   | `/in/:binId/:ingestToken` | Path token          | Ingest to isolated `:binId` facility                                                                   |
| `GET`    | `/api/events`             | Bearer `READ_TOKEN` | List events (`since_seq`, `limit`, `webhook_id`, `webhook_id_contains`, `sig_status`) + `retry_chains` |
| `GET`    | `/api/events/:eventId`    | Bearer `READ_TOKEN` | Full event detail (raw bytes b64/UTF-8, ordered headers, diagnostics, retry chain)                     |
| `DELETE` | `/api/events`             | Bearer `READ_TOKEN` | Clear all events in the facility                                                                       |
| `GET`    | `/api/config`             | Bearer `READ_TOKEN` | Read chaos/retention config + key metadata (never raw secrets)                                         |
| `PATCH`  | `/api/config`             | Bearer `READ_TOKEN` | Update `chaos_status`, `response_delay_ms`, `strict_reject`, `max_events`, `retention_days`            |

All `/api/*` endpoints also accept `/api/facilities/:binId/*` for multi-facility
isolation.

## Local Development & Verification

`nix develop` gives the pinned toolchain: Node.js, pnpm, lefthook and the
linters. Run `lefthook install` in it once per clone. Without Nix, Node.js 22.19
or later and pnpm are enough for the commands below.

```bash
pnpm install
printf 'INGEST_TOKEN=%s\nREAD_TOKEN=%s\nSIGNING_SECRETS=whsec_%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" > .dev.vars
pnpm run dev
```

| Command              | What it does                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| `pnpm run dev`       | Starts the Worker and the inspector locally with Vite, and reloads on a change                     |
| `pnpm run check`     | Everything below; CI and the pre-push hook run it                                                  |
| `pnpm run typecheck` | Generates the types of the bindings, then checks the Worker, the browser code and the Node.js code |
| `pnpm run lint`      | Biome: format, lint and the security rules of [SECURITY.md](SECURITY.md)                           |
| `pnpm run format`    | Biome again, but it fixes what it can                                                              |
| `pnpm run knip`      | Finds unused files, exports and dependencies                                                       |
| `pnpm run test`      | Tests of the verifier in Node.js, the inspector in jsdom, and the Worker in `workerd`              |
| `nix flake check`    | Markdown, Nix, workflow and spelling checks shared by all Sealambda repositories                   |

## License

[Apache-2.0](./LICENSE)
