# Configuration

Only `READ_TOKEN` is required. The inspector and the API change the ingest URL,
the signing keys and the settings of each facility. The Worker reads the rest
from secrets and from plaintext variables.

## Ingest URL and signing keys

The inspector shows both under **Details**:

- **Ingest URL.** It ends in a token of 22 random characters. When you replace
  it, the old URL works for 24 more hours, or stops at once if you turn that
  off. After that it answers 401. Only the last old URL is kept.
- **Signing keys.** A facility has up to 10, each with an ID, a
  [status](#signing-secrets) and a secret. Nobody can read a saved secret back.
  A change applies to new webhooks. **Verify stored events again** replaces the
  stored verdicts with those of the current keys, as of the arrival of each
  event.

The ingest token and the list of keys are each saved for one facility. A saved
value wins over the secret of the Worker, also after you change that secret.
Until you save one, the facility uses `INGEST_TOKEN` and `SIGNING_SECRETS`, or
its entry in `FACILITIES_JSON`. The first change of a key also saves the other
keys that the facility has at that time.

## Secrets

Set a secret with `pnpm exec wrangler secret put <NAME>`, or in the settings of
the Worker in the Cloudflare dashboard. For local development, put it in
`.dev.vars`.

| Name              | Description                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `READ_TOKEN`      | The bearer token of the inspector and of `/api/*`. Without it, the Worker answers every read with 401. |
| `INGEST_TOKEN`    | Optional. The ingest token of every facility that has not saved its own.                               |
| `SIGNING_SECRETS` | Optional. The keys of every facility that has not saved its own.                                       |
| `FACILITIES_JSON` | Optional. Tokens and keys for single [facilities](#facilities).                                        |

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

A key has one of two forms, both with standard Base64:

- `whsec_` and a shared secret, for symmetric `v1` signatures (HMAC-SHA256).
- `whpk_` and the public key of the sender, for asymmetric `v1a` signatures
  (Ed25519). It holds the 32 raw bytes of the key, or the 44 bytes of its DER
  SPKI form. A public key cannot sign a test webhook.

Each key has a status:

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

| Name                     | Default     | Range                         | Description                                                                                                               |
| ------------------------ | ----------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `MAX_BODY_BYTES`         | `"1048576"` | `1024` to `7340032`           | The largest body in bytes. A larger one gets 413. The upper limit is 7 MiB, because a Durable Object row holds 8 MB.      |
| `STRICT_REJECT`          | `"false"`   | `"true"`, `"false"`           | The first value of `strict_reject` in a new facility.                                                                     |
| `DEFAULT_MAX_EVENTS`     | `"1000"`    | `1` to `10000`                | The first value of `max_events` in a new facility.                                                                        |
| `DEFAULT_RETENTION_DAYS` | `"14"`      | `1` to `90`                   | The first value of `retention_days` in a new facility.                                                                    |
| `ALLOW_CF_ACCESS_AUTH`   | `"false"`   | `"true"`, `"false"`           | Accepts a login of [Cloudflare Access](#cloudflare-access) in place of the `READ_TOKEN`. It needs the next two variables. |
| `CF_ACCESS_TEAM_DOMAIN`  | None        | `<team>.cloudflareaccess.com` | The team domain of Cloudflare Access, with or without `https://`.                                                         |
| `CF_ACCESS_AUD`          | None        | One or more tags              | The audience (AUD) tag of the Access application. Separate several with commas.                                           |

`STRICT_REJECT`, `DEFAULT_MAX_EVENTS` and `DEFAULT_RETENTION_DAYS` apply once,
when a facility is first used. After that, change the
[facility settings](#facility-settings).

### Cloudflare Access

Cloudflare Access can protect the inspector and the API with the login of your
organization, in place of the `READ_TOKEN`:

1. Create an Access application for the hostname of the Worker. Leave out the
   path `/in/`, or Access also blocks your senders.
2. Set `ALLOW_CF_ACCESS_AUTH` to `"true"`, `CF_ACCESS_TEAM_DOMAIN` to your team
   domain, and `CF_ACCESS_AUD` to the audience tag of the application.

The Worker verifies the JWT that Access adds to each request. If a variable is
missing or not valid, only the `READ_TOKEN` works. Whoever passes Access can
read and change every facility, so read the
[security advice](../../SECURITY.md#run-a-facility-safely) first.

## Facility settings

The inspector changes the first three under **Response** and the others under
**Details**. The API changes them with
[`PATCH /api/config`](api.md#change-the-settings).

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
paths without a bin ID use the facility `default`. Create another one in the
inspector under **Details**, which gives it its own ingest URL,
`/in/<binId>/<token>`. If you set the shared `INGEST_TOKEN`, a webhook to
`/in/<binId>/<INGEST_TOKEN>` also creates a facility. A bin ID has 1 to 64
letters, digits, `_` or `-`.

The inspector lists the facilities that your token can read. One that is not in
`FACILITIES_JSON` appears when you create it or after its first webhook, and
stays in the list until you delete it.

**Delete Bin** deletes the events, the settings, the ingest URL and the keys of
a facility. `default` and the facilities of `FACILITIES_JSON` cannot be deleted.
A webhook with the shared `INGEST_TOKEN` creates a deleted facility again.

By default every facility has the same read token, so whoever can read one can
read all of them. `FACILITIES_JSON` gives a facility its own:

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
- A listed facility never falls back to the shared values. Without a
  `read_token` it refuses reads, and without an `ingest_token` it refuses
  webhooks until you create its ingest URL in the inspector.
- A facility that is not listed uses the shared values.
- A value that is not a valid JSON object is ignored, and every facility uses
  the shared values.
