import { concatBytes, encodeBase64, encodeUtf8 } from '../src/verify/base64.ts'

async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.slice(),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, message.slice())
  return new Uint8Array(sig)
}

async function signV1Token(
  keyBytes: Uint8Array,
  webhookId: string,
  timestampStr: string,
  rawBody: Uint8Array,
): Promise<string> {
  const canonical = concatBytes([encodeUtf8(`${webhookId}.${timestampStr}.`), rawBody])
  return `v1,${encodeBase64(await hmacSha256(keyBytes, canonical))}`
}

export async function createSignedRequest(options: {
  url: string
  webhookId?: string
  timestampSeconds?: number
  body?: string | Uint8Array
  signingKeys: readonly Uint8Array[]
  extraHeaders?: readonly [string, string][]
}): Promise<Request> {
  const webhookId = options.webhookId ?? `msg_${crypto.randomUUID()}`
  const ts = options.timestampSeconds ?? Math.floor(Date.now() / 1000)
  const tsStr = String(ts)
  const rawBody =
    options.body instanceof Uint8Array
      ? options.body
      : encodeUtf8(options.body ?? JSON.stringify({ event: 'test.ping' }))

  const tokens: string[] = []
  for (const keyBytes of options.signingKeys) {
    tokens.push(await signV1Token(keyBytes, webhookId, tsStr, rawBody))
  }

  const headers = new Headers()
  headers.set('Content-Type', 'application/json')
  headers.set('webhook-id', webhookId)
  headers.set('webhook-timestamp', tsStr)
  headers.set('webhook-signature', tokens.join(' '))
  if (options.extraHeaders) {
    for (const [k, v] of options.extraHeaders) {
      headers.append(k, v)
    }
  }

  return new Request(options.url, {
    method: 'POST',
    headers,
    body: rawBody.slice(),
  })
}
