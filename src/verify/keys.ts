import {
  bytesEqualConstantTime,
  concatBytes,
  decodeBase64Strict,
  encodeBase64,
  encodeUtf8,
} from './base64.ts'
import type { KeyScheme, LocalKey } from './types.ts'

const SYMMETRIC_PREFIX = 'whsec_'
const PUBLIC_PREFIX = 'whpk_'
const ED25519_KEY_BYTES = 32
const ED25519_SIGNATURE_BYTES = 64
/** What comes before the 32 raw bytes of an Ed25519 public key in DER SPKI (RFC 8410). */
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
])

export interface KeyMaterial {
  scheme: KeyScheme
  /** The HMAC key of `v1`, or the 32 raw bytes of the Ed25519 public key of `v1a`. */
  bytes: Uint8Array
}

/** Whether the verifier checks signatures of this version. */
export function isKeyScheme(version: string): version is KeyScheme {
  return version === 'v1' || version === 'v1a'
}

function decodeEd25519PublicKey(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length === ED25519_KEY_BYTES) return bytes
  const prefixLength = ED25519_SPKI_PREFIX.length
  return bytes.length === prefixLength + ED25519_KEY_BYTES &&
    bytesEqualConstantTime(bytes.subarray(0, prefixLength), ED25519_SPKI_PREFIX)
    ? bytes.slice(prefixLength)
    : null
}

/** Decodes a `whsec_` secret or a `whpk_` public key, or returns null if it cannot verify anything. */
export function decodeKeyMaterial(secret: string): KeyMaterial | null {
  if (secret.startsWith(SYMMETRIC_PREFIX)) {
    const bytes = decodeBase64Strict(secret.slice(SYMMETRIC_PREFIX.length))
    return bytes?.length ? { scheme: 'v1', bytes } : null
  }
  if (secret.startsWith(PUBLIC_PREFIX)) {
    const decoded = decodeBase64Strict(secret.slice(PUBLIC_PREFIX.length))
    const bytes = decoded && decodeEd25519PublicKey(decoded)
    return bytes && { scheme: 'v1a', bytes }
  }
  return null
}

/** Why `decodeKeyMaterial` refused a key, without any part of the key. */
export function describeKeyError(secret: string): string {
  if (secret.startsWith(SYMMETRIC_PREFIX)) {
    return 'Key material after "whsec_" is not valid non-empty standard Base64.'
  }
  if (secret.startsWith(PUBLIC_PREFIX)) {
    return 'Key material after "whpk_" is not an Ed25519 public key (32 raw bytes or DER SPKI) in standard Base64.'
  }
  return 'Key must start with "whsec_" or "whpk_".'
}

export function importVerifyKey({ scheme, bytes }: KeyMaterial): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    bytes.slice(),
    scheme === 'v1' ? { name: 'HMAC', hash: 'SHA-256' } : { name: 'Ed25519' },
    false,
    ['verify'],
  )
}

export async function verifyWithKey(
  scheme: KeyScheme,
  key: CryptoKey,
  signature: Uint8Array,
  message: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (scheme === 'v1') return crypto.subtle.verify('HMAC', key, signature.slice(), message)
  // Some runtimes throw for another length, and do not return false.
  if (signature.length !== ED25519_SIGNATURE_BYTES) return false
  return crypto.subtle.verify({ name: 'Ed25519' }, key, signature.slice(), message)
}

export async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.slice(),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message.slice()))
}

/** The bytes of the key that can sign: the first active `whsec_` key, or else the first usable one. */
export function findSigningKey(keys: readonly LocalKey[]): Uint8Array | null {
  const usable = keys.flatMap(({ status, secret }) => {
    const material = decodeKeyMaterial(secret)
    return material?.scheme === 'v1' ? [{ status, bytes: material.bytes }] : []
  })
  return (usable.find(({ status }) => status === 'active') ?? usable[0])?.bytes ?? null
}

/** The `v1,<base64>` signature of a webhook. */
export async function signV1(
  keyBytes: Uint8Array,
  webhookId: string,
  timestamp: string,
  rawBody: Uint8Array,
): Promise<string> {
  const content = concatBytes([encodeUtf8(`${webhookId}.${timestamp}.`), rawBody])
  return `v1,${encodeBase64(await hmacSha256(keyBytes, content))}`
}
