import { describe, expect, it } from 'vitest'
import { concatBytes, decodeBase64Strict, encodeBase64, encodeHex, encodeUtf8 } from './base64.ts'
import { findCause } from './cause.ts'
import { verifyWebhook } from './engine.ts'
import type { Diagnostic, DiagnosticCode, LocalKey } from './types.ts'

// Fixed deterministic 32-byte fixture secrets (never real credentials).
const BYTES_ACTIVE = new Uint8Array(32).map((_, i) => (i + 1) & 0xff)
const BYTES_RETIRING = new Uint8Array(32).map((_, i) => (i + 65) & 0xff)
const BYTES_STAGED = new Uint8Array(32).map((_, i) => (i + 129) & 0xff)

const KEY_ACTIVE: LocalKey = {
  id: 'key-active',
  status: 'active',
  secret: `whsec_${encodeBase64(BYTES_ACTIVE)}`,
}
const KEY_RETIRING: LocalKey = {
  id: 'key-retiring',
  status: 'retiring',
  secret: `whsec_${encodeBase64(BYTES_RETIRING)}`,
}
const KEY_STAGED: LocalKey = {
  id: 'key-staged',
  status: 'staged',
  secret: `whsec_${encodeBase64(BYTES_STAGED)}`,
}

const FIXED_ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W'
const FIXED_TS = 1700000000
const FIXED_TS_STR = String(FIXED_TS)
const FIXED_NOW_MS = FIXED_TS * 1000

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

async function signV1(
  keyBytes: Uint8Array,
  id: string,
  ts: string,
  body: Uint8Array,
): Promise<string> {
  const canonical = concatBytes([encodeUtf8(`${id}.${ts}.`), body])
  return `v1,${encodeBase64(await hmacSha256(keyBytes, canonical))}`
}

// The seed of an Ed25519 private key, and its public key.
const ED25519_SEED = new Uint8Array(32).map((_, i) => i + 33)
const ED25519_PUBLIC = '5/FioQvsVZr+oZXk3OhLaVaNXSywlj60RsBoXisX8vA='
const KEY_PUBLIC: LocalKey = {
  id: 'key-public',
  status: 'active',
  secret: `whpk_${ED25519_PUBLIC}`,
}

async function signEd25519(message: Uint8Array): Promise<Uint8Array> {
  const pkcs8 = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    ED25519_SEED,
  ])
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('Ed25519', key, message.slice()))
}

/** Verifies `signature` as it arrived, with the fixed id and timestamp unless `patch` changes them. */
function check(
  signature: string,
  rawBody: Uint8Array,
  keys: LocalKey[],
  { id = FIXED_ID, ts = FIXED_TS_STR } = {},
) {
  return verifyWebhook({
    headers: [
      ['webhook-id', id],
      ['webhook-timestamp', ts],
      ['webhook-signature', signature],
    ],
    rawBody,
    keys,
    receivedAtMs: FIXED_NOW_MS,
  })
}

/** Both schemes, for the probes that do not depend on one. */
const SIGNERS = [
  { scheme: 'v1', key: KEY_ACTIVE, sign: (m: Uint8Array) => hmacSha256(BYTES_ACTIVE, m) },
  { scheme: 'v1a', key: KEY_PUBLIC, sign: signEd25519 },
]

function codes(items: readonly { code: string }[]): string[] {
  return items.map((d) => d.code)
}

describe('Standard Webhooks pure verifier — deterministic 14-vector suite', () => {
  it('TV-01: single active key happy path preserves exact raw bytes and whitespace', async () => {
    const rawBody = encodeUtf8('{ "type": "invoice.paid",   "note": "café 日本語 🚀" }\n')
    const sig = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['Content-Type', 'application/json'],
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS + 2_000,
    })

    expect(result.verdict).toBe('VALID')
    expect(result.rotationState).toBe('SINGLE_ACTIVE')
    expect(result.diagnostics).toHaveLength(0)
    expect(result.hints).toHaveLength(0)
    expect(result.matrix).toHaveLength(1)
    expect(result.matrix[0]?.matched).toBe(true)
    expect(result.skew.arrivalSkewSeconds).toBe(2)
    expect(result.skew.arrivalWithinTolerance).toBe(true)
  })

  it('TV-02: dual rotation healthy evaluates full matrix across retiring + active keys', async () => {
    const rawBody = encodeUtf8('{"event":"key.rotated"}')
    const sigRetiring = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, rawBody)
    const sigActive = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', `${sigRetiring} ${sigActive}`],
      ],
      rawBody,
      keys: [KEY_ACTIVE, KEY_RETIRING, KEY_STAGED],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('VALID')
    expect(result.rotationState).toBe('DUAL_ROTATION_HEALTHY')
    // 2 v1 tokens × 3 local keys = 6 evaluated matrix cells (no short-circuiting).
    expect(result.matrix).toHaveLength(6)
    expect(result.matrix.filter((c) => c.matched)).toHaveLength(2)
    expect(result.hints).toHaveLength(0)
  })

  it('TV-03: retiring key only returns VALID_WITH_WARNINGS and RETIRING_ONLY', async () => {
    const rawBody = encodeUtf8('{"event":"retiring.only"}')
    const sigRetiring = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sigRetiring],
      ],
      rawBody,
      keys: [KEY_ACTIVE, KEY_RETIRING],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('VALID_WITH_WARNINGS')
    expect(result.rotationState).toBe('RETIRING_ONLY')
    expect(codes(result.diagnostics)).toContain('RETIRING_KEY_ONLY_MATCH')
    expect(result.hints).toHaveLength(0)
  })

  it('TV-04: staged key match without active key returns VALID_WITH_WARNINGS and STAGED_READY', async () => {
    const rawBody = encodeUtf8('{"event":"staged.ready"}')
    const sigStaged = await signV1(BYTES_STAGED, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sigStaged],
      ],
      rawBody,
      keys: [KEY_ACTIVE, KEY_STAGED],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('VALID_WITH_WARNINGS')
    expect(result.rotationState).toBe('STAGED_READY')
    expect(codes(result.diagnostics)).toContain('STAGED_KEY_MATCHED')
    expect(result.hints).toHaveLength(0)
  })

  it('TV-05: coexisting v1a / v2a / unknown signature versions do not fail a valid v1 signature', async () => {
    const rawBody = encodeUtf8('{"event":"mixed.versions"}')
    const sigV1 = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)
    const sigV1a = `v1a,${encodeBase64(new Uint8Array(64).fill(7))}`
    const sigV2a = `v2a,${encodeBase64(new Uint8Array(64).fill(9))}`
    const sigV9 = `v9,${encodeBase64(new Uint8Array(32).fill(3))}`

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', `${sigV1a} ${sigV2a} ${sigV9} ${sigV1}`],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('VALID_WITH_WARNINGS')
    expect(result.rotationState).toBe('SINGLE_ACTIVE')
    expect(result.tokens).toHaveLength(4)
    expect(result.diagnostics.every((d) => d.severity !== 'ERROR')).toBe(true)
    expect(result.matrix.some((c) => c.matched && c.keyId === KEY_ACTIVE.id)).toBe(true)
  })

  it('TV-06: missing webhook-* headers with legacy svix-* headers reports INVALID and hint', async () => {
    const rawBody = encodeUtf8('{"event":"legacy.svix"}')
    const sig = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['svix-id', FIXED_ID],
        ['svix-timestamp', FIXED_TS_STR],
        ['svix-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('INVALID')
    expect(codes(result.diagnostics)).toContain('MISSING_WEBHOOK_ID')
    expect(codes(result.diagnostics)).toContain('MISSING_WEBHOOK_TIMESTAMP')
    expect(codes(result.diagnostics)).toContain('MISSING_WEBHOOK_SIGNATURE')
    const svixHint = result.hints.find((h) => h.code === 'LEGACY_SVIX_HEADERS_DETECTED')
    expect(svixHint).toBeDefined()
    expect(svixHint?.details?.['validUnderSvix']).toBe(true)
  })

  it('TV-07: case-insensitive headers pass; conflicting duplicate id fails; duplicate signature warns', async () => {
    const rawBody = encodeUtf8('{"event":"header.casing"}')
    const sigActive = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)
    const sigRetiring = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, rawBody)

    const casingRes = await verifyWebhook({
      headers: [
        ['WEBHOOK-ID', FIXED_ID],
        ['Webhook-Timestamp', FIXED_TS_STR],
        ['WeBhOoK-SiGnAtUrE', sigActive],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(casingRes.verdict).toBe('VALID')

    const dupIdRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['Webhook-Id', 'msg_conflicting'],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sigActive],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(dupIdRes.verdict).toBe('INVALID')
    expect(codes(dupIdRes.diagnostics)).toContain('DUPLICATE_WEBHOOK_ID')

    const dupSigRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sigRetiring],
        ['Webhook-Signature', sigActive],
      ],
      rawBody,
      keys: [KEY_ACTIVE, KEY_RETIRING],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(dupSigRes.verdict).toBe('VALID_WITH_WARNINGS')
    expect(dupSigRes.rotationState).toBe('DUAL_ROTATION_HEALTHY')
    expect(codes(dupSigRes.diagnostics)).toContain('DUPLICATE_WEBHOOK_SIGNATURE')
  })

  it('accepts a signature at any place of repeated headers that the runtime joined with ", "', async () => {
    const rawBody = encodeUtf8('{"event":"header.joined"}')
    const good = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)
    const other = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, rawBody)
    const verifySignature = (signature: string) =>
      verifyWebhook({
        headers: [
          ['webhook-id', FIXED_ID],
          ['webhook-timestamp', FIXED_TS_STR],
          ['webhook-signature', signature],
        ],
        rawBody,
        keys: [KEY_ACTIVE],
        receivedAtMs: FIXED_NOW_MS,
      })

    for (const joined of [
      `${good}, ${other}`,
      `${other}, ${good}`,
      `${other}, ${good}, ${other}`,
      `${other} ${good}, ${other}`,
      `${good}, garbage`,
      `garbage, ${good}`,
    ]) {
      const res = await verifySignature(joined)
      expect(res.verdict, joined).toBe('VALID_WITH_WARNINGS')
      expect(res.rotationState, joined).toBe('SINGLE_ACTIVE')
    }

    const noMatch = await verifySignature(`${other}, ${other}`)
    expect(noMatch.verdict).toBe('INVALID')
    expect(codes(noMatch.diagnostics)).toEqual([
      'DUPLICATE_WEBHOOK_SIGNATURE',
      'SIGNATURE_VERIFICATION_FAILED',
    ])

    // A space inside one signature is a malformed token, not a second header.
    const spaced = await verifySignature(good.replace(',', ', '))
    expect(spaced.verdict).toBe('INVALID')
    expect(codes(spaced.diagnostics)).not.toContain('DUPLICATE_WEBHOOK_SIGNATURE')
  })

  it('TV-08: arrival timestamp expired (>+300s) and future (<-300s) return INVALID', async () => {
    const rawBody = encodeUtf8('{"event":"skew"}')
    const sig = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const expired = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS + 301_000,
    })
    expect(expired.verdict).toBe('INVALID')
    expect(codes(expired.diagnostics)).toContain('ARRIVAL_TIMESTAMP_EXPIRED')
    expect(expired.skew.arrivalWithinTolerance).toBe(false)

    const future = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS - 301_000,
    })
    expect(future.verdict).toBe('INVALID')
    expect(codes(future.diagnostics)).toContain('ARRIVAL_TIMESTAMP_FUTURE')
    expect(future.skew.arrivalWithinTolerance).toBe(false)
  })

  it('TV-09: dual-clock replay staleness warns when arrival was valid but live clock is stale', async () => {
    const rawBody = encodeUtf8('{"event":"replay"}')
    const sig = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS + 5_000,
      nowMs: FIXED_NOW_MS + 900_000,
    })

    expect(result.verdict).toBe('VALID_WITH_WARNINGS')
    expect(result.skew.arrivalSkewSeconds).toBe(5)
    expect(result.skew.arrivalWithinTolerance).toBe(true)
    expect(result.skew.liveSkewSeconds).toBe(900)
    expect(result.skew.liveWithinTolerance).toBe(false)
    expect(codes(result.diagnostics)).toContain('REPLAY_STALENESS_WARNING')
  })

  it('TV-10: detects millisecond timestamps, warns on leading zeros, rejects floats', async () => {
    const rawBody = encodeUtf8('{"event":"ts.format"}')

    const msTs = String(FIXED_TS * 1000)
    const msSig = await signV1(BYTES_ACTIVE, FIXED_ID, msTs, rawBody)
    const msRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', msTs],
        ['webhook-signature', msSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(msRes.verdict).toBe('INVALID')
    expect(codes(msRes.diagnostics)).toContain('INVALID_TIMESTAMP_FORMAT')
    expect(codes(msRes.hints)).toContain('TIMESTAMP_MILLISECONDS_DETECTED')

    const leadingZeroTs = `0${FIXED_TS_STR}`
    const lzSig = await signV1(BYTES_ACTIVE, FIXED_ID, leadingZeroTs, rawBody)
    const lzRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', leadingZeroTs],
        ['webhook-signature', lzSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(lzRes.verdict).toBe('VALID_WITH_WARNINGS')
    expect(codes(lzRes.diagnostics)).toContain('TIMESTAMP_NON_STRICT_FORMAT')

    const floatTs = `${FIXED_TS_STR}.5`
    const floatSig = await signV1(BYTES_ACTIVE, FIXED_ID, floatTs, rawBody)
    const floatRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', floatTs],
        ['webhook-signature', floatSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(floatRes.verdict).toBe('INVALID')
    expect(codes(floatRes.diagnostics)).toContain('INVALID_TIMESTAMP_FORMAT')
  })

  it('TV-11: emits KEY_ENCODING_LITERAL_UTF8_HINT for unstripped and stripped non-decoded keys', async () => {
    const rawBody = encodeUtf8('{"event":"bad.key.encoding"}')

    const unstrippedSig = await signV1(
      encodeUtf8(KEY_ACTIVE.secret),
      FIXED_ID,
      FIXED_TS_STR,
      rawBody,
    )
    const unstrippedRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', unstrippedSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(unstrippedRes.verdict).toBe('INVALID')
    expect(
      unstrippedRes.hints.find((h) => h.code === 'KEY_ENCODING_LITERAL_UTF8_HINT')?.details?.[
        'mode'
      ],
    ).toBe('unstripped_utf8')

    const strippedSig = await signV1(
      encodeUtf8(KEY_ACTIVE.secret.slice(6)),
      FIXED_ID,
      FIXED_TS_STR,
      rawBody,
    )
    const strippedRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', strippedSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(strippedRes.verdict).toBe('INVALID')
    expect(
      strippedRes.hints.find((h) => h.code === 'KEY_ENCODING_LITERAL_UTF8_HINT')?.details?.['mode'],
    ).toBe('stripped_utf8')
  })

  it('TV-12: emits BODY_RESERIALIZED_HINT when sender signed compact JSON instead of raw bytes', async () => {
    const rawBody = encodeUtf8('{\n  "type": "order.created",\n  "amount": 42\n}\n')
    const compactBody = encodeUtf8(JSON.stringify(JSON.parse(new TextDecoder().decode(rawBody))))
    const sig = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, compactBody)

    const result = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })

    expect(result.verdict).toBe('INVALID')
    expect(codes(result.hints)).toContain('BODY_RESERIALIZED_HINT')
  })

  it('TV-13: emits SIGNATURE_HEX_ENCODING_HINT and SIGNED_WITHOUT_METADATA_HINT', async () => {
    const rawBody = encodeUtf8('{"event":"encoding.bug"}')
    const canonical = concatBytes([encodeUtf8(`${FIXED_ID}.${FIXED_TS_STR}.`), rawBody])

    const hexSig = `v1,${encodeHex(await hmacSha256(BYTES_ACTIVE, canonical))}`
    const hexRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', hexSig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(hexRes.verdict).toBe('INVALID')
    const hexHint = hexRes.hints.find((h) => h.code === 'SIGNATURE_HEX_ENCODING_HINT')
    expect(hexHint).toBeDefined()
    expect(hexHint?.details?.['exactMatch']).toBe(true)

    const bodyOnlySig = `v1,${encodeBase64(await hmacSha256(BYTES_ACTIVE, rawBody))}`
    const bodyOnlyRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', bodyOnlySig],
      ],
      rawBody,
      keys: [KEY_ACTIVE],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(bodyOnlyRes.verdict).toBe('INVALID')
    expect(codes(bodyOnlyRes.hints)).toContain('SIGNED_WITHOUT_METADATA_HINT')
  })

  it('TV-14: detects comma-delimited signatures, handles UNVERIFIED_NO_KEYS, and leaks no secrets', async () => {
    const rawBody = encodeUtf8('{"event":"comma.and.invariants"}')
    const sigRetiring = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, rawBody)
    const sigActive = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, rawBody)

    const commaRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', `${sigRetiring},${sigActive}`],
      ],
      rawBody,
      keys: [KEY_ACTIVE, KEY_RETIRING],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(commaRes.verdict).toBe('INVALID')
    const commaHint = commaRes.hints.find((h) => h.code === 'SIGNATURE_COMMA_DELIMITED_SUSPECTED')
    expect(commaHint).toBeDefined()
    expect(commaHint?.details?.['recoveredWithSpaceSplit']).toBe(true)

    // Guarantee secrets never appear in serialized results.
    const serialized = JSON.stringify(commaRes)
    expect(serialized).not.toContain(KEY_ACTIVE.secret)
    expect(serialized).not.toContain(KEY_RETIRING.secret)

    // No keys mode returns UNVERIFIED_NO_KEYS when structural checks pass.
    const noKeysRes = await verifyWebhook({
      headers: [
        ['webhook-id', FIXED_ID],
        ['webhook-timestamp', FIXED_TS_STR],
        ['webhook-signature', sigActive],
      ],
      rawBody,
      keys: [],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(noKeysRes.verdict).toBe('UNVERIFIED_NO_KEYS')
    expect(noKeysRes.hints).toHaveLength(0)
  })
})

describe('asymmetric v1a signatures', () => {
  const body = encodeUtf8('{"event":"asymmetric"}')
  const canonical = concatBytes([encodeUtf8(`${FIXED_ID}.${FIXED_TS_STR}.`), body])

  it('accepts a raw and a DER SPKI public key', async () => {
    const signature = `v1a,${encodeBase64(await signEd25519(canonical))}`
    const spki = concatBytes([
      new Uint8Array(Buffer.from('302a300506032b6570032100', 'hex')),
      decodeBase64Strict(ED25519_PUBLIC) ?? new Uint8Array(),
    ])
    for (const secret of [KEY_PUBLIC.secret, `whpk_${encodeBase64(spki)}`]) {
      const result = await check(signature, body, [{ ...KEY_PUBLIC, secret }])
      expect(result.verdict).toBe('VALID')
      expect(result.rotationState).toBe('SINGLE_ACTIVE')
      expect(result.keys).toEqual([
        { id: 'key-public', status: 'active', valid: true, scheme: 'v1a', byteLength: 32 },
      ])
    }
    const changed = await check(signature, encodeUtf8('{}'), [KEY_PUBLIC])
    expect(codes(changed.diagnostics)).toEqual(['SIGNATURE_VERIFICATION_FAILED'])
  })

  it('checks each signature only with the keys of its scheme', async () => {
    const v1 = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, body)
    const v1a = `v1a,${encodeBase64(await signEd25519(canonical))}`
    const result = await check(`${v1} ${v1a}`, body, [KEY_ACTIVE, KEY_RETIRING, KEY_PUBLIC])
    expect(result.verdict).toBe('VALID')
    expect(result.matrix.map((c) => [c.tokenVersion, c.keyId, c.matched])).toEqual([
      ['v1', 'key-active', true],
      ['v1', 'key-retiring', false],
      ['v1a', 'key-public', true],
    ])
  })

  it('says when no key has the scheme of the signature', async () => {
    const v1a = `v1a,${encodeBase64(await signEd25519(canonical))}`
    const noPublicKey = await check(v1a, body, [KEY_ACTIVE])
    expect(noPublicKey.matrix).toEqual([])
    expect(noPublicKey.diagnostics).toMatchObject([
      {
        code: 'SIGNATURE_VERIFICATION_FAILED',
        message:
          'No signature could be checked. A v1a signature needs a "whpk_" key, and there is no usable one.',
      },
    ])
    const v1 = await signV1(BYTES_RETIRING, FIXED_ID, FIXED_TS_STR, body)
    const noSecret = await check(v1, body, [KEY_PUBLIC])
    expect(noSecret.diagnostics[0]?.message).toContain('A v1 signature needs a "whsec_" key')
    const partly = await check(`${v1} ${v1a}`, body, [KEY_ACTIVE])
    expect(partly.diagnostics[0]?.message).toMatch(
      /^Checked 2 v1 and v1a signatures against 1 usable local key: no match\. A v1a signature needs/,
    )
  })

  it('skips a key that is no Ed25519 public key, and does not repeat it', async () => {
    const wrongPrefix = new Uint8Array(44).fill(0x30)
    for (const material of ['', 'AAAA', 'not base64', encodeBase64(wrongPrefix)]) {
      const result = await check('v1a,AAAA', body, [{ ...KEY_PUBLIC, secret: `whpk_${material}` }])
      expect(codes(result.diagnostics)).toEqual([
        'INVALID_LOCAL_KEY_FORMAT',
        'NO_USABLE_LOCAL_KEYS',
      ])
      if (material) expect(JSON.stringify(result.diagnostics)).not.toContain(material)
    }
  })

  it('refuses a v1a signature of the wrong length without an exception', async () => {
    const result = await check('v1a,AAAA', body, [KEY_PUBLIC])
    expect(result.matrix).toMatchObject([{ matched: false }])
  })
})

describe('signature header and timestamp', () => {
  const body = encodeUtf8('{}')

  it('needs a v1 or v1a signature, and calls a token without a version an error', async () => {
    const unsupported = await check('v2a,AAAA', body, [KEY_ACTIVE])
    expect(unsupported.diagnostics).toMatchObject([
      { code: 'UNKNOWN_SIGNATURE_VERSION', severity: 'WARN' },
      { code: 'NO_V1_SIGNATURE_FOUND', severity: 'ERROR' },
    ])
    const malformed = await check('sha256,AAAA', body, [KEY_ACTIVE])
    expect(malformed.diagnostics[0]).toMatchObject({
      code: 'MALFORMED_SIGNATURE_TOKEN',
      severity: 'ERROR',
    })
    const good = await signV1(BYTES_ACTIVE, FIXED_ID, FIXED_TS_STR, body)
    const both = await check(`sha256,AAAA ${good}`, body, [KEY_ACTIVE])
    expect(both.verdict).toBe('VALID_WITH_WARNINGS')
  })

  it('recognizes a repeated timestamp that the runtime joined', async () => {
    const form = async (ts: string) =>
      (await check('v1,AAAA', body, [KEY_ACTIVE], { ts })).diagnostics.find(
        (d) => d.code === 'INVALID_TIMESTAMP_FORMAT',
      )?.details?.['form']
    expect(await form('1700000000, 1700000000')).toBe('comma_separated_duplicates')
    expect(await form('1700000000, 1700000001, 1700000002')).toBe('comma_separated_duplicates')
    expect(await form('1700000000,')).toBe('non_numeric')
    expect(await form('1700000000, soon')).toBe('non_numeric')
  })
})

describe.each(SIGNERS)('proven sender bugs with a $scheme key', ({ scheme, key, sign }) => {
  const pretty = encodeUtf8('{ "amount": 42 }')
  const signText = (prefix: string, body = pretty) => sign(concatBytes([encodeUtf8(prefix), body]))
  const canonicalPrefix = `${FIXED_ID}.${FIXED_TS_STR}.`
  const hint = async (
    code: DiagnosticCode,
    signature: string,
    body = pretty,
    patch: { id?: string; ts?: string } = {},
  ) => {
    const result = await check(signature, body, [key], patch)
    expect(result.verdict).toBe('INVALID')
    return result.hints.find((h) => h.code === code)?.details
  }

  it('keeps every earlier probe working', async () => {
    const compact = encodeBase64(await signText(canonicalPrefix, encodeUtf8('{"amount":42}')))
    expect(await hint('BODY_RESERIALIZED_HINT', `${scheme},${compact}`)).toBeDefined()
    const good = await signText(canonicalPrefix)
    const hex = `${scheme},${encodeHex(good)}`
    expect(await hint('SIGNATURE_HEX_ENCODING_HINT', hex)).toMatchObject({ exactMatch: true })
    expect(await hint('SIGNATURE_HEX_ENCODING_HINT', hex, encodeUtf8('x'))).toEqual({
      exactMatch: false,
    })
    const bodyOnly = `${scheme},${encodeBase64(await sign(pretty))}`
    expect(await hint('SIGNED_WITHOUT_METADATA_HINT', bodyOnly)).toBeDefined()
    const token = `${scheme},${encodeBase64(good)}`
    expect(
      await hint('SIGNATURE_COMMA_DELIMITED_SUSPECTED', `v1,${encodeBase64(pretty)},${token}`),
    ).toEqual({ recoveredWithSpaceSplit: true })
    const svix = await verifyWebhook({
      headers: [
        ['svix-id', FIXED_ID],
        ['svix-timestamp', FIXED_TS_STR],
        ['svix-signature', token],
      ],
      rawBody: pretty,
      keys: [key],
      receivedAtMs: FIXED_NOW_MS,
    })
    expect(svix.hints[0]?.details).toMatchObject({ validUnderSvix: true })
  })

  it('SIGNATURE_BASE64URL_OR_UNPADDED_HINT', async () => {
    const code = 'SIGNATURE_BASE64URL_OR_UNPADDED_HINT'
    // An id whose signature has a character that differs between the two alphabets.
    let id = ''
    let good = ''
    for (let i = 0; !/[+/]/.test(good); i += 1) {
      id = `msg_${i}`
      good = encodeBase64(await signText(`${id}.${FIXED_TS_STR}.`))
    }
    const urlSafe = good.replaceAll('+', '-').replaceAll('/', '_')
    const strip = (text: string) => text.replace(/=+$/, '')
    for (const [value, details] of [
      [urlSafe, { urlSafe: true, unpadded: false }],
      [strip(good), { urlSafe: false, unpadded: true }],
      [strip(urlSafe), { urlSafe: true, unpadded: true }],
    ] as const) {
      const token = `${scheme},${value}`
      expect(await hint(code, token, pretty, { id })).toEqual({ keyId: key.id, ...details })
      expect(await hint(code, token, encodeUtf8('changed'), { id })).toBeUndefined()
    }
  })

  it('SIGNATURE_WRONG_PREFIX_HINT', async () => {
    const code = 'SIGNATURE_WRONG_PREFIX_HINT'
    const good = encodeBase64(await signText(canonicalPrefix))
    for (const [signature, form] of [
      [`${scheme}=${good}`, 'equals_separator'],
      [good, 'missing_prefix'],
    ] as const) {
      const result = await check(signature, pretty, [key])
      expect(findCause(result)).toMatchObject({ code, details: { keyId: key.id, form } })
      expect(findCause(result)?.message).toContain(`requires "${scheme},<base64>"`)
      expect(await hint(code, signature, encodeUtf8('changed'))).toBeUndefined()
    }
  })

  it('SIGNED_CONTENT_FORMAT_HINT', async () => {
    const code = 'SIGNED_CONTENT_FORMAT_HINT'
    for (const [prefix, format] of [
      [`${FIXED_TS_STR}.`, '<webhook-timestamp>.<raw-body>'],
      [`${FIXED_ID}.${FIXED_TS_STR}`, '<webhook-id>.<webhook-timestamp><raw-body>'],
      [`${FIXED_TS_STR}.${FIXED_ID}.`, '<webhook-timestamp>.<webhook-id>.<raw-body>'],
    ] as const) {
      const signature = `${scheme},${encodeBase64(await signText(prefix))}`
      expect(await hint(code, signature)).toEqual({ keyId: key.id, format })
      expect(await hint(code, signature, encodeUtf8('changed'))).toBeUndefined()
    }
    // Signed seconds, but sent milliseconds.
    const signature = `${scheme},${encodeBase64(await signText(canonicalPrefix))}`
    expect(await hint(code, signature, pretty, { ts: `${FIXED_TS_STR}123` })).toMatchObject({
      format: '<webhook-id>.<webhook-timestamp in seconds>.<raw-body>',
    })
  })

  it('BODY_WHITESPACE_MISMATCH_HINT', async () => {
    const code = 'BODY_WHITESPACE_MISMATCH_HINT'
    for (const [signed, sent, change] of [
      ['a b', 'a b\n', 'trailing_newline_stripped'],
      ['a b', 'a b\r\n', 'trailing_newline_stripped'],
      ['a b\n', 'a b', 'trailing_lf_added'],
      ['a b\r\n', 'a b', 'trailing_crlf_added'],
      ['a\nb\n', 'a\r\nb\r\n', 'crlf_to_lf'],
      ['a\r\nb\r\n', 'a\nb\r\n', 'lf_to_crlf'],
      ['a b', '\ufeffa b', 'bom_stripped'],
    ] as const) {
      const signature = `${scheme},${encodeBase64(await signText(canonicalPrefix, encodeUtf8(signed)))}`
      expect(await hint(code, signature, encodeUtf8(sent)), change).toEqual({
        keyId: key.id,
        change,
      })
      expect(await hint(code, signature, encodeUtf8('a  b'))).toBeUndefined()
    }
    // The compact form of a JSON body explains more than its missing line break.
    const compact = encodeUtf8('{"amount":42}')
    const signature = `${scheme},${encodeBase64(await signText(canonicalPrefix, compact))}`
    const withNewline = concatBytes([compact, encodeUtf8('\n')])
    expect(await hint('BODY_RESERIALIZED_HINT', signature, withNewline)).toBeDefined()
    expect(await hint(code, signature, withNewline)).toBeUndefined()
  })
})

describe('findCause', () => {
  const diag = (
    code: DiagnosticCode,
    severity: Diagnostic['severity'],
    details = {},
  ): Diagnostic => ({ code, severity, message: '', details })
  const failed = diag('SIGNATURE_VERIFICATION_FAILED', 'ERROR')
  const warning = diag('DUPLICATE_WEBHOOK_SIGNATURE', 'WARN')

  it('prefers a proven sender bug, then an error, then a warning', () => {
    const proven = diag('LEGACY_SVIX_HEADERS_DETECTED', 'HINT', { validUnderSvix: true })
    expect(findCause({ hints: [proven], diagnostics: [warning, failed] })).toBe(proven)
    expect(findCause({ hints: [], diagnostics: [warning, failed] })).toBe(failed)
    expect(findCause({ hints: [], diagnostics: [warning] })).toBe(warning)
    expect(findCause({ hints: [], diagnostics: [] })).toBeUndefined()
  })

  it('does not let an old timestamp hide a signature that matches no key', () => {
    const expired = diag('ARRIVAL_TIMESTAMP_EXPIRED', 'ERROR')
    expect(findCause({ hints: [], diagnostics: [expired, failed] })).toBe(failed)
    expect(findCause({ hints: [], diagnostics: [warning, expired] })).toBe(expired)
  })

  it('does not blame a symptom that could not reproduce the signature', () => {
    for (const hint of [
      diag('SIGNATURE_HEX_ENCODING_HINT', 'HINT', { exactMatch: false }),
      diag('SIGNATURE_COMMA_DELIMITED_SUSPECTED', 'HINT', { recoveredWithSpaceSplit: false }),
      diag('LEGACY_SVIX_HEADERS_DETECTED', 'HINT', { validUnderSvix: false }),
    ]) {
      expect(findCause({ hints: [hint], diagnostics: [failed] })).toBe(failed)
    }
  })
})
