import { decodeSecret } from './crypto-utils.ts'
import { encodeBase64, encodeUtf8 } from './verify/base64.ts'
import { hmacSha256 } from './verify/hints.ts'
import type { LocalKey } from './verify/types.ts'

// Nobody can choose the content. With a free text, whoever has the read token could sign anything
// with a secret that they cannot read.
const BODY = '{"type":"test.webhook","data":{"sent_by":"Webhook Testing Facility"}}'

/** A webhook that is signed now with the first active key, or null if no key can sign. */
export async function buildTestWebhook(
  keys: readonly LocalKey[],
  nowMs: number,
): Promise<{ headers: [string, string][]; rawBody: Uint8Array } | null> {
  const usable = keys.filter((key) => decodeSecret(key.secret))
  const key = usable.find(({ status }) => status === 'active') ?? usable[0]
  const keyBytes = key && decodeSecret(key.secret)
  if (!keyBytes) return null

  const id = `msg_test_${crypto.randomUUID().replaceAll('-', '')}`
  const timestamp = String(Math.floor(nowMs / 1000))
  const signature = await hmacSha256(keyBytes, encodeUtf8(`${id}.${timestamp}.${BODY}`))
  return {
    headers: [
      ['content-type', 'application/json'],
      ['webhook-id', id],
      ['webhook-signature', `v1,${encodeBase64(signature)}`],
      ['webhook-timestamp', timestamp],
    ],
    rawBody: encodeUtf8(BODY),
  }
}
