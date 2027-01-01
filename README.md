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
| Signature is not in standard Base64 | Used the URL-safe alphabet, or left out the `=` padding             |
| Signature without "v1," before it   | Sent `v1=<signature>`, or the signature alone                       |
| Signed content in the wrong format  | Joined the ID, the timestamp and the body in another way            |
| Signed other line breaks or no BOM  | Signed the body before its line breaks or byte order mark changed   |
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
printf 'READ_TOKEN=%s\n' "$(openssl rand -hex 32)" > .dev.vars
pnpm run dev
```

Open <http://localhost:5173/playground> and load an example. The playground
verifies a pasted webhook in your browser and sends nothing over the network.
You can also paste a whole `curl` command, and sign an edited webhook again.

![The WTF playground with the example "Re-serialized JSON Bug". Keys, headers and body are on the left, and the verdict with the signed content is on the right.](docs/images/playground.webp)

The inspector, at <http://localhost:5173>, asks for the `READ_TOKEN` of
`.dev.vars`.

## Deploy

### 1. Generate the read token

`READ_TOKEN` is the password of the inspector and the API. Keep this shell open
for the next steps, and save the value in your password manager. Cloudflare does
not show a secret again.

```bash
READ_TOKEN="$(openssl rand -hex 32)"
echo "$READ_TOKEN"
```

### 2. Deploy the Worker

**With the button.** Cloudflare copies this repository to your GitHub or GitLab
account, asks for the value and deploys.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sealambda/webhook-testing-facility)

**Or from a clone** of this repository. Use `pnpm run deploy`, because
`pnpm deploy` is a different, built-in command.

```bash
pnpm install
pnpm exec wrangler login
pnpm run deploy

printf %s "$READ_TOKEN" | pnpm exec wrangler secret put READ_TOKEN
```

### 3. Connect your sender

Open the address that the deployment printed, and enter the `READ_TOKEN`.

1. Select **Create ingest URL**, and register that URL as the webhook URL of
   your sender.
2. Under **Details**, select **Edit keys**. Add the signing secret of your
   sender, or generate one and give it to your sender.
3. Select **Send test webhook**. WTF signs a webhook with your active key and
   stores it, so you see what a valid one looks like.

To rotate a key, set the old one to `retiring` and add the new one as `active`.
Under **Details** you can also replace the ingest URL, verify the stored events
again after a change of keys, change how many events a bin keeps, and create a
bin with its own URL and keys for each sender.

### 4. Send a webhook from outside

This command does what a sender does, so it also tests the ingest URL. Copy the
ingest URL from **Details**. `SECRET` is a signing secret that you added there.

```bash
INGEST_URL="https://<your-worker>.workers.dev/in/<token>"
SECRET="whsec_..."
WEBHOOK_ID="msg_test_001"
TS="$(date +%s)"
BODY='{"type":"invoice.paid","amount":4200}'

# The key is the Base64-decoded part after `whsec_`. The signed content is `id.timestamp.body`.
KEY="$(printf %s "${SECRET#whsec_}" | openssl base64 -d -A | od -An -vtx1 | tr -d ' \n')"
SIG="$(printf '%s.%s.%s' "$WEBHOOK_ID" "$TS" "$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY" -binary | openssl base64 -A)"

curl -i -X POST "$INGEST_URL" \
  -H "Content-Type: application/json" \
  -H "webhook-id: $WEBHOOK_ID" \
  -H "webhook-timestamp: $TS" \
  -H "webhook-signature: v1,$SIG" \
  --data-raw "$BODY"
```

The answer contains `"verdict":"VALID"`. The inspector shows the event, and the
API returns it:

```bash
curl -sS "${INGEST_URL%/in/*}/api/events" -H "Authorization: Bearer $READ_TOKEN"
```

## Limits

- WTF does not forward webhooks, to localhost or anywhere else. To replay one
  yourself, use **Copy as curl** in the inspector and replace the URL, which
  points at WTF. The command keeps the original timestamp, so a strict receiver
  refuses it after 5 minutes.
- It verifies symmetric `v1` signatures (HMAC-SHA256) with a `whsec_` secret,
  and asymmetric `v1a` signatures (Ed25519) with a `whpk_` public key. It
  reports `v2a` signatures, and skips them.
- It stores bodies, headers and the signing secrets that you enter without
  encryption of its own. Use test secrets. Anyone with the `READ_TOKEN` can read
  the bodies and headers, and anyone with access to the storage in your
  Cloudflare account can read all of it.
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
