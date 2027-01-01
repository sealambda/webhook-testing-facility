# Architecture

WTF is one Cloudflare Worker that receives webhooks, a SQLite-backed Durable
Object that stores them, and a static page that shows them.

## Data flow

```mermaid
flowchart LR
    Sender["Webhook sender"] -->|"POST /in/..."| Worker["Worker (src/index.ts)"]
    Worker -->|"exact body bytes and headers"| Verifier["Verifier (src/verify/)"]
    Verifier -->|"report"| Worker
    Worker -->|"body, headers, report"| DO[("FacilityDO (SQLite)")]
    Inspector["Inspector (web/)"] -->|"/api/* with READ_TOKEN"| Worker
    Inspector -.->|"playground, in the browser"| Verifier
```

For each webhook, the Worker:

1. Looks up the ingest token and the keys of the facility, and compares the
   token in constant time.
2. Reads the body as a stream, and stops when it is larger than the limit.
3. Verifies the signature over the exact bytes.
4. Stores the event in the Durable Object of the facility, which also picks the
   response status.
5. Waits for the configured delay, then answers.

## Components

### Verifier

`src/verify/` checks a webhook and explains the result. It has no dependencies
and uses only Web Crypto, so the same code runs in the Worker, in the browser
for the playground, and in Node.js for the tests.

- It checks every signature against every key of the same scheme, and does not
  stop at the first match. A `whsec_` secret checks `v1` (HMAC-SHA256), and a
  `whpk_` public key checks `v1a` (Ed25519). The full matrix shows how far a key
  rotation is.
- It compares the timestamp with two clocks. Only the arrival time counts toward
  the verdict, and it is stored. The current time is computed on each read.
- `keys.ts` decodes, imports and uses the keys of both schemes.
- `hints.ts` runs only when the verdict is `INVALID`, and cannot change it.
- `cause.ts` picks the one diagnostic that explains a verdict best.

[Diagnostics](docs/reference/diagnostics.md) lists what it reports.

### Worker

`src/index.ts` is a [Hono](https://hono.dev) app, the only runtime dependency of
the Worker. The facility API is one sub-app, mounted once for the default
facility and once for `:binId`, and each route names its own authentication.

The ingest route reads the raw `Request` and never a Hono body helper, because
verification needs the exact bytes. The headers are less exact: the `Headers`
object of the Workers runtime returns names in lowercase and sorted, and joins
the values of a repeated header with commas.

`src/cf-access.ts` verifies the JWT of Cloudflare Access, if the operator turned
that on. It loads the public keys of the team and keeps them in memory for 10
minutes. An unknown key ID loads them again, at most once a minute, so a rotated
key works soon.

`src/api.ts` holds the response types. The Worker and the inspector import the
same file, so a changed field fails the type check on both sides.

### Durable Object

`src/facility-do.ts` stores one facility in one Durable Object.

- The body is a `BLOB`. The headers and the report are JSON.
- `seq` increases with every event. Clients pass it as `since_seq` to ask only
  for new events. The inspector polls this way, because it reads far fewer rows
  than the full list and the Free plan limits the rows read per day. After a
  change it reloads only the list, and the open event only if a retry of it
  arrived. Older events come in pages, with `before_seq`.
- The tables are created on the first use of an object, and not in the
  constructor, so the registry below has none.
- Inserting an event and deleting the oldest ones happen in one transaction.
- The response delay runs in the Worker, so a slow answer does not block the
  facility.
- A Worker cannot list its Durable Objects, so one more object of the same
  class, named `:registry`, remembers the bins that somebody created or that
  received a webhook. `/api/facilities` returns only the bins that the token can
  read. `default` and the bins of `FACILITIES_JSON` are not in its list, because
  the Worker knows them without it.
- The registry also holds the ingest token and the signing keys that the
  inspector saved for a bin. Each of the two wins over the secret of the Worker.
  The Worker asks for them on every webhook and does not cache them, so a
  replaced token stops at once, or after 24 hours if the operator chose that.
  They are not in the object of the bin, because a request with a wrong token
  would then create a database for any bin ID.
- The columns `enc_mode`, `ephemeral_pub_b64` and `iv_b64` are reserved. Every
  event is stored as `plaintext`.

### Inspector

Vite builds `index.html` and `web/` into `dist/client/` and the Worker into
`dist/worker/`. `wrangler deploy` uploads both.

The page is React with TanStack Router and TanStack Query. The URL holds the
facility, the selected event and the filters, so a link can be shared. It never
holds a token: whoever opens the link needs a `READ_TOKEN`. The read token stays
in `sessionStorage`, and the signing secrets of the playground stay in memory.
The page loads nothing from another origin.

## Storage lifecycle

- **Count.** A facility keeps the newest 1,000 events by default.
- **Age.** A Durable Object alarm deletes events after 14 days by default, then
  schedules itself for the oldest event that is left.
- **Recovery history.** Cloudflare can restore a SQLite Durable Object to
  [any point in the past 30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api).
  Deleted events stay in that history until it expires.

[Configuration](docs/reference/configuration.md#facility-settings) gives the
ranges.

## Threat model

| Threat                           | Mitigation                                                                                                                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone else writes or reads     | The ingest token and the read token are separate, and their SHA-256 digests are compared in constant time. Without a token, the Worker refuses the request.                                                                                               |
| A signing secret leaks           | The API returns only the ID and the status of a key. Reports never contain a secret. The browser generates a new secret, so no response ever has one. In the storage, a saved secret has no encryption by WTF.                                            |
| Someone fakes an Access login    | The Worker ignores the email header of Cloudflare Access. It verifies the signature, issuer, audience and time of the JWT, and refuses it if the configuration is incomplete or the keys cannot be loaded.                                                |
| A log leaks a token or a payload | Biome forbids `console` in `src/`. `wrangler.jsonc` turns Workers Logs off, because an invocation log stores the request URL, which holds the ingest token, and the headers.                                                                              |
| A payload runs as a script       | React renders everything as text. A lint rule and a test forbid `innerHTML` and similar sinks. The Content Security Policy allows only the page's own files.                                                                                              |
| Server-side request forgery      | The Worker sends no request to an address that a user supplies. Its only request goes to `<team>.cloudflareaccess.com`, which the operator configures, and follows no redirect.                                                                           |
| A large body or a long delay     | The body limit is 1 MiB by default and 7 MiB at most. The delay is 5 seconds at most.                                                                                                                                                                     |
| Someone fills the storage        | Only a holder of an ingest token can store an event, and a facility keeps at most 10,000. There is no rate limit. The shared `INGEST_TOKEN`, if it is set, works for any bin ID without its own token, so its holder can create any number of facilities. |

## Non-goals

- **Forwarding webhooks from the server.** It would let a facility send requests
  to any address.
- **A public, anonymous sandbox.** Payloads are stored without encryption, and
  there is no rate limit.
- **Rendering payloads as HTML or SVG.** A payload is untrusted text.
