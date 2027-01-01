# HTTP API

The routes of the Worker. The response types are in
[`src/api.ts`](../../src/api.ts) and
[`src/verify/types.ts`](../../src/verify/types.ts).

## Routes

| Method   | Path                       | Authentication | Description                                               |
| -------- | -------------------------- | -------------- | --------------------------------------------------------- |
| `POST`   | `/in/:ingestToken`         | Token in path  | [Receive a webhook](#receive-a-webhook)                   |
| `GET`    | `/api/events`              | `READ_TOKEN`   | [List events](#list-events)                               |
| `GET`    | `/api/events/:eventId`     | `READ_TOKEN`   | [Read an event](#read-an-event)                           |
| `DELETE` | `/api/events`              | `READ_TOKEN`   | Delete every event of the facility                        |
| `GET`    | `/api/config`              | `READ_TOKEN`   | [Read the settings](#change-the-settings)                 |
| `PATCH`  | `/api/config`              | `READ_TOKEN`   | [Change the settings](#change-the-settings)               |
| `PUT`    | `/api/keys`                | `READ_TOKEN`   | [Replace the signing keys](#replace-the-signing-keys)     |
| `PUT`    | `/api/ingest-token`        | `READ_TOKEN`   | [Replace the ingest token](#replace-the-ingest-token)     |
| `GET`    | `/api/facilities`          | Any read token | [List the facilities](#list-the-facilities)               |
| `PUT`    | `/api/test-webhook`        | `READ_TOKEN`   | [Store a test webhook](#store-a-test-webhook)             |
| `PUT`    | `/api/events/verification` | `READ_TOKEN`   | [Verify stored events again](#verify-stored-events-again) |
| `PUT`    | `/api/facilities/:binId`   | `READ_TOKEN`   | [Create a facility](#create-a-facility)                   |
| `DELETE` | `/api/facilities/:binId`   | `READ_TOKEN`   | [Delete a facility](#delete-a-facility)                   |
| `GET`    | `/api/auth/status`         | None           | Say whether the request is authorized                     |
| `GET`    | `/health`                  | None           | Say that the Worker runs                                  |

Except for `/api/facilities`, these paths use the facility `default`. For
[another facility](configuration.md#facilities), use `/in/:binId/:ingestToken`
and `/api/facilities/:binId/*`.

Send the read token as `Authorization: Bearer <READ_TOKEN>`. Behind
[Cloudflare Access](configuration.md#cloudflare-access), its JWT can replace the
token. Times are Unix milliseconds, except `webhook_timestamp`, which is the
header as the sender sent it.

## Receive a webhook

`POST /in/:ingestToken` stores the request and answers with the `chaos_status`
of the facility, or with 401 when `strict_reject` is on and the verdict is
`INVALID`. A 204 has no body.

```json
{
  "received": true,
  "event_id": "evt_103865fcf5cf4c8d8259c4c294d817ca",
  "seq": 1,
  "verdict": "VALID",
  "rotation_state": "SINGLE_ACTIVE"
}
```

[Diagnostics](diagnostics.md) explains `verdict` and `rotation_state`.

## List events

`GET /api/events` returns `events`, the `retry_chains` of their webhook IDs,
`latest_seq`, the highest `seq` in the facility, and `has_more`, which says
whether more events match after this page. Filters combine.

| Parameter             | Description                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `limit`               | How many events to return, 1 to 200. The default is 50, and a higher number counts as 200. |
| `since_seq`           | Only events with a higher `seq`, oldest first. Without it, the newest event comes first.   |
| `before_seq`          | Only events with a lower `seq`, newest first. It cannot be used with `since_seq`.          |
| `webhook_id`          | Only events with exactly this `webhook-id`.                                                |
| `webhook_id_contains` | Only events with this text in the `webhook-id`. Case matters.                              |
| `sig_status`          | Only events with this [verdict](diagnostics.md#verdicts).                                  |

To follow new events, pass the `seq` of the last event that you read as
`since_seq`. To read older events, pass the `seq` of the last event of a page as
`before_seq`, until `has_more` is `false`.

An event in the list has `cause`, the code of the diagnostic that explains its
verdict best, and `retry`, its place among the attempts with the same
`webhook-id`. A retry chain covers the events that the facility still holds.

## Read an event

`GET /api/events/:eventId` returns one event with:

- `raw_body_b64`, the exact body as Base64, and `raw_body_utf8`, the same as
  text. `is_valid_utf8` is `false` when the text cannot show every byte.
- `headers`, as name and value pairs. The Workers runtime gives the names in
  lowercase and sorted, and joins the values of a repeated header with commas.
- `verification`, the full report: tokens, keys, the matches between them, clock
  skew, diagnostics and hints. `skew.liveSkewSeconds` is the age at the time of
  this request.
- `retry_chain`, every attempt with the same `webhook-id`, or `null` without
  one.

## Verify stored events again

`PUT /api/events/verification` verifies stored events with the current keys, as
of the arrival of each event, and replaces their verdicts. `response_status`
stays, because it is what the sender got.

One request verifies up to 50 events, the oldest first:

```json
{ "checked": 50, "changed": 3, "next_after_seq": 50 }
```

`changed` counts the events that got another verdict. Repeat the request with
`?after_seq=<next_after_seq>` until `next_after_seq` is `null`.

## Store a test webhook

`PUT /api/test-webhook` signs a webhook with fixed content and the first active
`whsec_` key, stores it, and returns its `event_id` and `verdict`. The answer
does not depend on `chaos_status` or `response_delay_ms`, but the event shows
the status that a sender would get. The request has no body, and the Worker
sends nothing over the network.

## List the facilities

`GET /api/facilities` returns the bin IDs that the token can read, for example
`{"bins": ["default", "team-a"]}`. The list holds `default`, the facilities of
`FACILITIES_JSON`, and up to 200 others that somebody created or that have
received a webhook.

## Create a facility

`PUT /api/facilities/:binId` creates a facility with its own ingest token, and
returns its [settings](#change-the-settings). If the facility exists, nothing
changes.

## Delete a facility

`DELETE /api/facilities/:binId` deletes the events, the settings, the ingest
token and the signing keys of a facility. `default` and the facilities of
`FACILITIES_JSON` answer 409.

## Change the settings

`PATCH /api/config` takes a JSON object with one or more of the
[facility settings](configuration.md#facility-settings) and returns all of them.
Unknown names are ignored.

The answer, like that of `GET /api/config`, also has `ingest_token`, which is
`null` if the facility has none, `old_ingest_token_expires_at`, which is `null`
unless a replaced token still works, and `configured_keys`, the ID, the status
and the `scheme` of each signing key. The scheme is `v1` or `v1a`, and is absent
if the key is malformed. No answer contains a signing secret or an old token.

```bash
curl -sS -X PATCH "$WTF_URL/api/config" \
  -H "Authorization: Bearer $READ_TOKEN" \
  --data-raw '{"chaos_status":503,"response_delay_ms":1000}'
```

## Replace the signing keys

`PUT /api/keys` takes a JSON array with every key that the facility should have,
10 at most, and returns the settings. A `secret` is a `whsec_` secret or a
`whpk_` [public key](configuration.md#signing-secrets). A key without a `secret`
keeps the one that is stored for its `id`. This request rotates a key:

```bash
curl -sS -X PUT "$WTF_URL/api/keys" \
  -H "Authorization: Bearer $READ_TOKEN" \
  --data-raw '[{"id":"old","status":"retiring"},{"id":"new","status":"active","secret":"whsec_..."}]'
```

## Replace the ingest token

`PUT /api/ingest-token` generates a new ingest token and returns the settings.
The old token stops working at once, and so does one from an earlier
replacement. With `?keep_old=true`, the token that you replace works for 24 more
hours. The request has no body.

## Errors

An error has the form `{"error":"<CODE>","message":"<text>"}`.

| Status | Code                          | Cause                                                                        |
| ------ | ----------------------------- | ---------------------------------------------------------------------------- |
| 400    | `INVALID_BIN_ID`              | The bin ID has a character or a length that is not allowed.                  |
| 400    | `INVALID_QUERY`               | A query parameter is not valid.                                              |
| 400    | `INVALID_JSON`                | The body of the request is not JSON.                                         |
| 400    | `INVALID_CONFIG`              | A setting is out of range, or a key is not valid.                            |
| 401    | `UNAUTHORIZED`                | The token is missing or wrong.                                               |
| 404    | `EVENT_NOT_FOUND`             | The event does not exist, or the facility deleted it.                        |
| 404    | `NOT_FOUND`                   | The path does not exist.                                                     |
| 405    | `METHOD_NOT_ALLOWED`          | The `Allow` header names the right methods.                                  |
| 409    | `BIN_NOT_DELETABLE`           | The configuration of the Worker names this facility.                         |
| 409    | `NO_SIGNING_KEY`              | No key of the facility can sign a test webhook. A `whpk_` key only verifies. |
| 413    | `PAYLOAD_TOO_LARGE`           | The body is larger than `MAX_BODY_BYTES`.                                    |
| 503    | `INGEST_TOKEN_NOT_CONFIGURED` | The facility has no ingest token.                                            |
