# Webhook Testing Facility (WTF)

[![CI](https://github.com/sealambda/webhook-testing-facility/actions/workflows/ci.yml/badge.svg)](https://github.com/sealambda/webhook-testing-facility/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Find out why a webhook signature does not verify.

WTF receives [Standard Webhooks](https://www.standardwebhooks.com/) on your own
Cloudflare account. It keeps the exact bytes of every request body, checks the
signature against your keys, and tests a failed signature for the usual sender
mistakes.

![The WTF inspector. A list of webhooks with their verdicts is on the left. The selected one reads "INVALID: Secret used without Base64-decoding" and explains how the sender built the signature.](docs/images/inspector.webp)

It is one Worker with a SQLite Durable Object, and it runs on the
[Workers Free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## What it shows you

**The sender's mistake.** WTF tests an invalid webhook for the mistakes below.
Where it can, it rebuilds the signature the wrong way: if the result matches,
the cause is proven.

| The inspector says                  | What the sender did                                                 |
| ----------------------------------- | ------------------------------------------------------------------- |
| Secret used without Base64-decoding | Used the `whsec_...` text as the key, not the bytes it encodes      |
| Signed a re-serialized body         | Signed compact JSON, then sent different bytes                      |
| Signed the body alone               | Left `webhook-id` and `webhook-timestamp` out of the signed content |
| Signature sent as hex               | Encoded the signature as hex, not Base64                            |
| Signatures joined with commas       | Separated several signatures with `,` and not with a space          |
| Legacy `svix-*` headers             | Sent `svix-id` and the others, not `webhook-id`                     |
| Timestamp in milliseconds           | Sent `webhook-timestamp` in milliseconds, not seconds               |

[Diagnostics](docs/reference/diagnostics.md) lists every code and its fix.

**Key rotation.** Each signature is checked against each of your active,
retiring and staged keys, so you see which key the sender uses now.

**Clock problems.** Only the age of a webhook on arrival counts toward the
verdict. Its age now is shown separately, so a stored event does not turn
invalid.

**Retries.** Answer with an error status or a delay to make the sender retry.
WTF groups the attempts by `webhook-id`, with the time between them, and warns
when a retry reuses an old timestamp.

## Try it locally

You need Node.js 22.19 or later and [pnpm](https://pnpm.io/installation). You do
not need a Cloudflare account.

```bash
git clone https://github.com/sealambda/webhook-testing-facility.git
cd webhook-testing-facility
pnpm install
printf 'INGEST_TOKEN=%s\nREAD_TOKEN=%s\nSIGNING_SECRETS=whsec_%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" > .dev.vars
pnpm run dev
```

Open <http://localhost:5173/playground> and load an example. The playground
verifies a pasted webhook in your browser and sends nothing over the network.

![The WTF playground with the example "Re-serialized JSON Bug". Keys, headers and body are on the left, and the verdict with the signed content is on the right.](docs/images/playground.webp)

The inspector, at <http://localhost:5173>, asks for the `READ_TOKEN` of
`.dev.vars`.

## Deploy

### 1. Generate the secrets

Keep this shell open for the next steps, and save the values in your password
manager. Cloudflare does not show a secret again.

```bash
INGEST_TOKEN="$(openssl rand -hex 32)"
READ_TOKEN="$(openssl rand -hex 32)"
SECRET="whsec_$(openssl rand -base64 32)" # or the signing secret of your sender

printf '%s\n' "INGEST_TOKEN=$INGEST_TOKEN" "READ_TOKEN=$READ_TOKEN" "SIGNING_SECRETS=$SECRET"
```

- `INGEST_TOKEN` is part of the URL that your sender calls.
- `READ_TOKEN` opens the inspector and the API.
- `SIGNING_SECRETS` holds the keys that WTF verifies with.

### 2. Deploy the Worker

**With the button.** Cloudflare copies this repository to your GitHub or GitLab
account, asks for the three values and deploys.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sealambda/webhook-testing-facility)

**Or from a clone** of this repository. Use `pnpm run deploy`, because
`pnpm deploy` is a different, built-in command.

```bash
pnpm install
pnpm exec wrangler login
pnpm run deploy

printf %s "$INGEST_TOKEN" | pnpm exec wrangler secret put INGEST_TOKEN
printf %s "$READ_TOKEN" | pnpm exec wrangler secret put READ_TOKEN
printf %s "$SECRET" | pnpm exec wrangler secret put SIGNING_SECRETS
```

Until `INGEST_TOKEN` and `READ_TOKEN` are set, the Worker refuses every webhook
and every read.

### 3. Send a test webhook

Set `WTF_URL` to the address that the deployment printed.

```bash
WTF_URL="https://<your-worker>.workers.dev"
WEBHOOK_ID="msg_test_001"
TS="$(date +%s)"
BODY='{"type":"invoice.paid","amount":4200}'

# The key is the Base64-decoded part after `whsec_`. The signed content is `id.timestamp.body`.
KEY="$(printf %s "${SECRET#whsec_}" | openssl base64 -d -A | od -An -vtx1 | tr -d ' \n')"
SIG="$(printf '%s.%s.%s' "$WEBHOOK_ID" "$TS" "$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY" -binary | openssl base64 -A)"

curl -i -X POST "$WTF_URL/in/$INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -H "webhook-id: $WEBHOOK_ID" \
  -H "webhook-timestamp: $TS" \
  -H "webhook-signature: v1,$SIG" \
  --data-raw "$BODY"
```

The answer contains `"verdict":"VALID"`. Open `WTF_URL` in a browser and enter
the `READ_TOKEN` to see the event, or read it with the API:

```bash
curl -sS "$WTF_URL/api/events" -H "Authorization: Bearer $READ_TOKEN"
```

### 4. Connect your sender

Register `https://<your-worker>.workers.dev/in/<INGEST_TOKEN>` as the webhook
URL of your sender. If the sender creates the signing secret, store it with
`pnpm exec wrangler secret put SIGNING_SECRETS`, or in the settings of the
Worker in the Cloudflare dashboard.

## Limits

- WTF does not forward webhooks, to localhost or anywhere else. To replay one
  yourself, use **Copy as curl** in the inspector and replace the URL, which
  points at WTF. The command keeps the original timestamp, so a strict receiver
  refuses it after 5 minutes.
- It verifies symmetric `v1` signatures (HMAC-SHA256). It reports asymmetric
  `v1a` and `v2a` signatures, and skips them.
- It stores bodies and headers without encryption of its own. Anyone with the
  `READ_TOKEN` or access to your Cloudflare account can read them.
- The body is exact, but the headers are not. The Workers runtime gives them in
  lowercase and sorted, and joins a repeated header with commas.

## Documentation

- [Configuration](docs/reference/configuration.md): secrets, variables, key
  formats and several facilities in one Worker.
- [HTTP API](docs/reference/api.md): every route, parameter and error.
- [Diagnostics](docs/reference/diagnostics.md): verdicts, rotation states and
  every code.
- [Architecture](ARCHITECTURE.md): how it works, the threat model and the
  non-goals.
- [Security policy](SECURITY.md): how to report a vulnerability, and how to run
  a facility safely.

## Contributing

Bug reports and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). Copyright 2026
[Sealambda GmbH](https://www.sealambda.com).

WTF is an independent project. It is not affiliated with Cloudflare, Svix or the
Standard Webhooks project.
