import { encodeUtf8 } from './verify/base64.ts'
import { findSigningKey, signV1 } from './verify/keys.ts'
import type { LocalKey } from './verify/types.ts'

// Nobody can choose the content. With a free text, whoever has the read token could sign anything
// with a secret that they cannot read.
const BODY = '{"type":"test.webhook","data":{"sent_by":"Webhook Testing Facility"}}'

/**
 * A webhook that is signed now with the first active `whsec_` key, or null if no key can sign. A
 * `whpk_` key is public, so it only verifies.
 */
export async function buildTestWebhook(
  keys: readonly LocalKey[],
  nowMs: number,
): Promise<{ headers: [string, string][]; rawBody: Uint8Array } | null> {
  const keyBytes = findSigningKey(keys)
  if (!keyBytes) return null

  const id = `msg_test_${crypto.randomUUID().replaceAll('-', '')}`
  const timestamp = String(Math.floor(nowMs / 1000))
  const rawBody = encodeUtf8(BODY)
  return {
    headers: [
      ['content-type', 'application/json'],
      ['webhook-id', id],
      ['webhook-signature', await signV1(keyBytes, id, timestamp, rawBody)],
      ['webhook-timestamp', timestamp],
    ],
    rawBody,
  }
}
