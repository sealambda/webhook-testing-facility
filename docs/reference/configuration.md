# Configuration

The Worker reads its configuration from secrets and from plaintext variables. A
facility also has settings of its own, which the inspector and the API change.

## Secrets

Set a secret with `pnpm exec wrangler secret put <NAME>`, or in the settings of
the Worker in the Cloudflare dashboard. For local development, put it in
`.dev.vars`.

| Name              | Description                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `INGEST_TOKEN`    | The secret part of the ingest URL, `/in/<INGEST_TOKEN>`. Without it, the Worker answers every webhook with 503. |
| `READ_TOKEN`      | The bearer token of the inspector and of `/api/*`. Without it, the Worker answers every read with 401.          |
| `SIGNING_SECRETS` | The keys that verify a signature. Without it, no webhook is verified.                                           |
| `FACILITIES_JSON` | Optional. Tokens and keys for single [facilities](#facilities).                                                 |

Generate each token with `openssl rand -hex 32`.

### If you lose the read token

`READ_TOKEN` is a password, not an encryption key. Cloudflare does not show a
secret again, so you cannot recover it, but you can replace it:

```bash
openssl rand -hex 32 # save this value in your password manager
pnpm exec wrangler secret put READ_TOKEN
```

The old token stops working, and the facility keeps its events and settings. For
a facility in `FACILITIES_JSON`, set that whole secret again with a new
`read_token`.

### Signing secrets

A key is `whsec_` followed by standard Base64. Each key has a status:

| Status     | Meaning                                                        |
| ---------- | -------------------------------------------------------------- |
| `active`   | The sender signs with this key now.                            |
| `retiring` | The old key of a rotation. A webhook that only it signs warns. |
| `staged`   | The next key. A webhook that only it signs warns.              |

`SIGNING_SECRETS` takes one of these forms:

- A comma-separated list. The first key is active and the others are retiring:
  `whsec_...,whsec_...`
- A comma-separated list with the status of each key:
  `active:whsec_...,retiring:whsec_...,staged:whsec_...`
- A JSON array of strings, with the same statuses as the first form:
  `["whsec_...","whsec_..."]`
- A JSON array of objects, which also names each key:
  `[{"id":"2026-key","status":"active","secret":"whsec_..."}]`

A key without an `id` is named `key-1`, `key-2` and so on. A JSON array that
does not parse counts as no keys.

## Variables

Set a variable under `vars` in `wrangler.jsonc`. Every value is a string. A
value that is not valid or is out of range is ignored, and the default applies.

| Name                     | Default     | Range               | Description                                                                                                                                               |
| ------------------------ | ----------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_BODY_BYTES`         | `"1048576"` | `1024` to `7340032` | The largest body in bytes. A larger one gets 413. The upper limit is 7 MiB, because a Durable Object row holds 8 MB.                                      |
| `STRICT_REJECT`          | `"false"`   | `"true"`, `"false"` | The first value of `strict_reject` in a new facility.                                                                                                     |
| `DEFAULT_MAX_EVENTS`     | `"1000"`    | `1` to `10000`      | The first value of `max_events` in a new facility.                                                                                                        |
| `DEFAULT_RETENTION_DAYS` | `"14"`      | `1` to `90`         | The first value of `retention_days` in a new facility.                                                                                                    |
| `ALLOW_CF_ACCESS_AUTH`   | `"false"`   | `"true"`, `"false"` | Accepts the user header of Cloudflare Access in place of the `READ_TOKEN`. Read the [warning](../../SECURITY.md#run-a-facility-safely) before you use it. |

`STRICT_REJECT`, `DEFAULT_MAX_EVENTS` and `DEFAULT_RETENTION_DAYS` apply once,
when a facility is first used. After that, change the
[facility settings](#facility-settings).

## Facility settings

Change them with [`PATCH /api/config`](api.md#change-the-settings). The
inspector changes the first three under **Response**.

| Name                | Default | Values                                                 | Description                                                                |
| ------------------- | ------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| `chaos_status`      | `200`   | `200`, `202`, `204`, `400`, `401`, `429`, `500`, `503` | The status that the sender gets, for a valid and for an invalid signature. |
| `response_delay_ms` | `0`     | `0` to `5000`                                          | How long the Worker waits before it answers.                               |
| `strict_reject`     | `false` | `true`, `false`                                        | Answers 401 when the verdict is `INVALID`, whatever `chaos_status` is.     |
| `max_events`        | `1000`  | `1` to `10000`                                         | How many events the facility keeps. A new event deletes the oldest.        |
| `retention_days`    | `14`    | `1` to `90`                                            | How long the facility keeps an event.                                      |

A lower `max_events` or `retention_days` deletes the events beyond it at once.

## Facilities

A facility, or bin, is a separate store of events with its own settings. The
paths without a bin ID use the facility `default`. Any other bin ID creates a
facility on first use: `/in/<binId>/<INGEST_TOKEN>`. A bin ID has 1 to 64
letters, digits, `_` or `-`.

The inspector lists the facilities that your token can read. One that is not in
`FACILITIES_JSON` appears after its first webhook, and stays in the list.

By default every facility uses the same tokens and keys, so whoever can read one
can read all of them. `FACILITIES_JSON` gives a facility its own:

```json
{
  "team-a": {
    "ingest_token": "...",
    "read_token": "...",
    "signing_secrets": ["whsec_..."]
  }
}
```

- `signing_secrets` takes every form of `SIGNING_SECRETS`.
- A listed facility never falls back to the shared values. Without an
  `ingest_token` or a `read_token`, it refuses webhooks or reads.
- A facility that is not listed uses the shared values.
- A value that is not a valid JSON object is ignored, and every facility uses
  the shared values.
