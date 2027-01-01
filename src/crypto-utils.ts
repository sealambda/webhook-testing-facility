import { encodeBase64, encodeUtf8 } from './verify/base64.ts'

/**
 * Constant-time string comparison using SHA-256 digests so neither value
 * length nor prefix timing leaks across secret checks.
 */
export async function timingSafeEqualString(provided: string, expected: string): Promise<boolean> {
  if (expected.length === 0) return false
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encodeUtf8(provided).slice()),
    crypto.subtle.digest('SHA-256', encodeUtf8(expected).slice()),
  ])
  return crypto.subtle.timingSafeEqual(aHash, bHash)
}

export function generateEventId(): string {
  return `evt_${crypto.randomUUID().replace(/-/g, '')}`
}

/** 128 random bits as 22 characters of Base64url, so the ingest URL stays short. */
export function generateIngestToken(): string {
  return encodeBase64(crypto.getRandomValues(new Uint8Array(16)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}
