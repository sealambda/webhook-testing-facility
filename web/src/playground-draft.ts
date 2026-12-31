import { encodeBase64, encodeHex, encodeUtf8, verifyWebhook } from '../../src/verify/index.ts'
import type { LocalKey, VerificationResult } from '../../src/verify/types.ts'
import { parseHeaderLines } from './format.ts'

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
const DEMO_ID = 'msg_playground_demo_001'
const DEMO_BODY = '{\n  "type": "invoice.paid",\n  "amount": 4200\n}'

let nextRowId = 0
export function draftKey(key: LocalKey): DraftKey {
  nextRowId += 1
  return { ...key, rowId: nextRowId }
}

const primaryKey = () => draftKey({ id: 'primary', status: 'active', secret: DEMO_KEY_PRIMARY })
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
  ['literal_key', 'Literal whsec_ Bug'],
  ['reserialized', 'Re-serialized JSON Bug'],
  ['hex_sig', 'Hex Signature Bug'],
  ['body_only', 'Body-Only HMAC Bug'],
  ['comma_sig', 'Comma-Delimited Bug'],
  ['svix', 'Legacy svix-* Headers'],
] as const

type PresetId = (typeof PRESETS)[number][0]

async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.slice(),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message.slice()))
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
        : [primaryKey()],
    headersText: `${prefix}-id: ${DEMO_ID}\n${prefix}-timestamp: ${timestamp}\n${prefix}-signature: ${signature}`,
  }
}

/** Verifies the draft in the browser, without any request. */
export async function diagnose(draft: PlaygroundDraft): Promise<Diagnosis> {
  if (!draft.headersText.trim()) return { result: null, error: '' }
  const receivedAt = draft.receivedAt.trim()
  if (receivedAt && !/^[0-9]+$/.test(receivedAt)) {
    return {
      result: null,
      error: 'Simulated arrival time must be an integer Unix timestamp in seconds.',
    }
  }
  const receivedAtMs = receivedAt ? Number(receivedAt) * 1000 : Date.now()
  const result = await verifyWebhook({
    headers: parseHeaderLines(draft.headersText),
    rawBody: encodeUtf8(draft.bodyText),
    keys: draft.keys
      .map(({ id, status, secret }) => ({ id: id.trim() || 'key', status, secret: secret.trim() }))
      .filter((key) => key.secret.length > 0),
    receivedAtMs,
    nowMs: receivedAtMs,
  })
  return { result, error: '' }
}
