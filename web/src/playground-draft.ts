import {
  encodeBase64,
  encodeHex,
  encodeUtf8,
  findSigningKey,
  hmacSha256,
  signV1,
  verifyWebhook,
} from '../../src/verify/index.ts'
import type { LocalKey, VerificationResult } from '../../src/verify/types.ts'
import { formatHeadersText, parseHeaderLines } from './format.ts'

export interface DraftKey extends LocalKey {
  /** Identifies the row, because the user can edit the id. */
  rowId: number
}

export interface PlaygroundDraft {
  keys: DraftKey[]
  headersText: string
  bodyText: string
  /** Unix seconds; blank means now. */
  receivedAt: string
}

export interface Diagnosis {
  result: VerificationResult | null
  error: string
}

const DEMO_BYTES = new Uint8Array(32).map((_, i) => (i + 17) & 0xff)
const DEMO_BYTES_ALT = new Uint8Array(32).map((_, i) => (i + 81) & 0xff)
const DEMO_KEY_PRIMARY = `whsec_${encodeBase64(DEMO_BYTES)}`
const DEMO_KEY_RETIRING = `whsec_${encodeBase64(DEMO_BYTES_ALT)}`
// A fixed Ed25519 key pair for the example only: the seed of the private key, and its public key.
const DEMO_ED25519_SEED = new Uint8Array(32).map((_, i) => i + 33)
const DEMO_KEY_PUBLIC = 'whpk_5/FioQvsVZr+oZXk3OhLaVaNXSywlj60RsBoXisX8vA='
/** What comes before the seed in a PKCS #8 private key (RFC 8410). */
const ED25519_PKCS8_PREFIX = [
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]
const DEMO_ID = 'msg_playground_demo_001'
const DEMO_BODY = '{\n  "type": "invoice.paid",\n  "amount": 4200\n}'

const UNIX_SECONDS_RE = /^[0-9]+$/
const SIGNED_HEADERS = new Set(['webhook-id', 'webhook-timestamp', 'webhook-signature'])

let nextRowId = 0
export function draftKey(key: LocalKey): DraftKey {
  nextRowId += 1
  return { ...key, rowId: nextRowId }
}

const primaryKey = () => draftKey({ id: 'primary', status: 'active', secret: DEMO_KEY_PRIMARY })
const publicKey = () => draftKey({ id: 'public', status: 'active', secret: DEMO_KEY_PUBLIC })
const retiringKey = () => draftKey({ id: 'old-key', status: 'retiring', secret: DEMO_KEY_RETIRING })

export const INITIAL_DRAFT: PlaygroundDraft = {
  keys: [primaryKey()],
  headersText: '',
  bodyText: DEMO_BODY,
  receivedAt: '',
}

export const PRESETS = [
  ['valid', 'Valid v1'],
  ['rotation', 'Dual Rotation'],
  ['v1a', 'Asymmetric v1a (Ed25519)'],
  ['literal_key', 'Literal whsec_ Bug'],
  ['reserialized', 'Re-serialized JSON Bug'],
  ['hex_sig', 'Hex Signature Bug'],
  ['body_only', 'Body-Only HMAC Bug'],
  ['comma_sig', 'Comma-Delimited Bug'],
  ['svix', 'Legacy svix-* Headers'],
] as const

function trimmedKeys(draft: PlaygroundDraft): LocalKey[] {
  return draft.keys
    .map(({ id, status, secret }) => ({ id: id.trim() || 'key', status, secret: secret.trim() }))
    .filter((key) => key.secret.length > 0)
}

export function canSignDraft(draft: PlaygroundDraft): boolean {
  return findSigningKey(trimmedKeys(draft)) !== null
}

type PresetId = (typeof PRESETS)[number][0]

async function signEd25519(message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    new Uint8Array([...ED25519_PKCS8_PREFIX, ...DEMO_ED25519_SEED]),
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key, encodeUtf8(message).slice())
  return new Uint8Array(signature)
}

async function presetSignature(preset: PresetId, timestamp: number): Promise<string> {
  const sign = (keyBytes: Uint8Array, body: string) =>
    hmacSha256(keyBytes, encodeUtf8(`${DEMO_ID}.${timestamp}.${body}`))
  const signBase64 = async (keyBytes: Uint8Array, body: string) =>
    encodeBase64(await sign(keyBytes, body))
  switch (preset) {
    case 'valid':
    case 'svix':
      return `v1,${await signBase64(DEMO_BYTES, DEMO_BODY)}`
    case 'rotation':
    case 'comma_sig': {
      const retiring = await signBase64(DEMO_BYTES_ALT, DEMO_BODY)
      const active = await signBase64(DEMO_BYTES, DEMO_BODY)
      return `v1,${retiring}${preset === 'rotation' ? ' ' : ','}v1,${active}`
    }
    case 'v1a':
      return `v1a,${encodeBase64(await signEd25519(`${DEMO_ID}.${timestamp}.${DEMO_BODY}`))}`
    case 'literal_key':
      return `v1,${await signBase64(encodeUtf8(DEMO_KEY_PRIMARY), DEMO_BODY)}`
    case 'reserialized':
      return `v1,${await signBase64(DEMO_BYTES, JSON.stringify(JSON.parse(DEMO_BODY)))}`
    case 'hex_sig':
      return `v1,${encodeHex(await sign(DEMO_BYTES, DEMO_BODY))}`
    case 'body_only':
      return `v1,${encodeBase64(await hmacSha256(DEMO_BYTES, encodeUtf8(DEMO_BODY)))}`
  }
}

/** A demo webhook, signed now, because the form takes a blank arrival time as now. */
export async function loadPreset(preset: PresetId): Promise<PlaygroundDraft> {
  const prefix = preset === 'svix' ? 'svix' : 'webhook'
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = await presetSignature(preset, timestamp)
  return {
    ...INITIAL_DRAFT,
    keys:
      preset === 'rotation' || preset === 'comma_sig'
        ? [primaryKey(), retiringKey()]
        : [preset === 'v1a' ? publicKey() : primaryKey()],
    headersText: `${prefix}-id: ${DEMO_ID}\n${prefix}-timestamp: ${timestamp}\n${prefix}-signature: ${signature}`,
  }
}

/**
 * Signs the draft with its first active `whsec_` key, and replaces the three headers of Standard
 * Webhooks. An existing webhook-id and all other headers stay. Null if no key can sign.
 */
export async function signDraftWithActiveKey(
  draft: PlaygroundDraft,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<PlaygroundDraft | null> {
  const keyBytes = findSigningKey(trimmedKeys(draft))
  if (!keyBytes) return null
  const headers = parseHeaderLines(draft.headersText)
  const id =
    headers.find(([name, value]) => name.toLowerCase() === 'webhook-id' && value)?.[1] ??
    `msg_playground_${encodeHex(crypto.getRandomValues(new Uint8Array(8)))}`
  const receivedAt = draft.receivedAt.trim()
  const timestamp = UNIX_SECONDS_RE.test(receivedAt) ? receivedAt : String(nowSec)
  const signed = new Map([
    ['webhook-id', id],
    ['webhook-timestamp', timestamp],
    ['webhook-signature', await signV1(keyBytes, id, timestamp, encodeUtf8(draft.bodyText))],
  ])
  const next: [string, string][] = []
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    const replacement = signed.get(lower)
    if (replacement !== undefined) next.push([name, replacement])
    // Without this, a repeated header would keep its old value, or come twice.
    else if (!SIGNED_HEADERS.has(lower)) next.push([name, value])
    signed.delete(lower)
  }
  return { ...draft, headersText: formatHeadersText([...next, ...signed]) }
}

/** Verifies the draft in the browser, without any request. */
export async function diagnose(draft: PlaygroundDraft): Promise<Diagnosis> {
  if (!draft.headersText.trim()) return { result: null, error: '' }
  const receivedAt = draft.receivedAt.trim()
  if (receivedAt && !UNIX_SECONDS_RE.test(receivedAt)) {
    return {
      result: null,
      error: 'Simulated arrival time must be an integer Unix timestamp in seconds.',
    }
  }
  const receivedAtMs = receivedAt ? Number(receivedAt) * 1000 : Date.now()
  const result = await verifyWebhook({
    headers: parseHeaderLines(draft.headersText),
    rawBody: encodeUtf8(draft.bodyText),
    keys: trimmedKeys(draft),
    receivedAtMs,
    nowMs: receivedAtMs,
  })
  return { result, error: '' }
}
