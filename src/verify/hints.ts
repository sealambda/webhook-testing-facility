import {
  bytesEqualConstantTime,
  concatBytes,
  decodeBase64Strict,
  decodeUtf8,
  encodeHex,
  encodeUtf8,
} from './base64.ts'
import type { Diagnostic, LocalKey, ParsedSignatureToken } from './types.ts'

export interface HintContext {
  headers: readonly [string, string][]
  rawBody: Uint8Array
  webhookId: string | null
  webhookTimestamp: string | null
  rawSignatureHeaders: readonly string[]
  tokens: readonly ParsedSignatureToken[]
  keys: readonly LocalKey[]
  decodedKeys: readonly { key: LocalKey; bytes: Uint8Array }[]
}

const COMMA_DELIMITED_SIG_RE = /v\d+[a-z]*,[^,\s]+,v\d+[a-z]*,/

export async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const keyBuf = keyBytes.slice()
  const msgBuf = message.slice()
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, msgBuf)
  return new Uint8Array(sig)
}

async function matchesAnyV1Base64Token(
  digest: Uint8Array,
  v1Tokens: readonly ParsedSignatureToken[],
): Promise<ParsedSignatureToken | null> {
  for (const token of v1Tokens) {
    if (!token.validBase64) continue
    const tokenBytes = decodeBase64Strict(token.value)
    if (!tokenBytes) continue
    if (bytesEqualConstantTime(digest, tokenBytes)) {
      return token
    }
  }
  return null
}

function buildCanonicalBytes(
  webhookId: string,
  webhookTimestamp: string,
  rawBody: Uint8Array,
): Uint8Array {
  return concatBytes([encodeUtf8(`${webhookId}.${webhookTimestamp}.`), rawBody])
}

/**
 * Post-failure read-only heuristic probes.
 * Invoked ONLY when canonical verification produces INVALID.
 * Hints never flip the verification verdict and never expose raw secret values.
 */
export async function runFailureHints(ctx: HintContext): Promise<Diagnostic[]> {
  const hints: Diagnostic[] = []
  const v1Tokens = ctx.tokens.filter((t) => t.version === 'v1')
  const { webhookId, webhookTimestamp } = ctx
  const canonicalize =
    webhookId !== null && webhookTimestamp !== null
      ? (body: Uint8Array) => buildCanonicalBytes(webhookId, webhookTimestamp, body)
      : null
  const canonicalBytes = canonicalize?.(ctx.rawBody)

  // 1. KEY_ENCODING_LITERAL_UTF8_HINT:
  // Sender forgot to strip `whsec_` or forgot to base64-decode the secret before HMAC.
  if (canonicalBytes && v1Tokens.length > 0 && ctx.keys.length > 0) {
    let matchedLiteral: { keyId: string; mode: 'unstripped_utf8' | 'stripped_utf8' } | null = null

    for (const key of ctx.keys) {
      if (key.secret.length === 0) continue

      const unstrippedBytes = encodeUtf8(key.secret)
      const unstrippedDigest = await hmacSha256(unstrippedBytes, canonicalBytes)
      if (await matchesAnyV1Base64Token(unstrippedDigest, v1Tokens)) {
        matchedLiteral = { keyId: key.id, mode: 'unstripped_utf8' }
        break
      }

      if (key.secret.startsWith('whsec_') && key.secret.length > 6) {
        const strippedBytes = encodeUtf8(key.secret.slice(6))
        const strippedDigest = await hmacSha256(strippedBytes, canonicalBytes)
        if (await matchesAnyV1Base64Token(strippedDigest, v1Tokens)) {
          matchedLiteral = { keyId: key.id, mode: 'stripped_utf8' }
          break
        }
      }
    }

    if (matchedLiteral) {
      const modeLabel =
        matchedLiteral.mode === 'unstripped_utf8'
          ? 'the full literal "whsec_..." string as UTF-8'
          : 'the secret after stripping "whsec_" as UTF-8 without Base64-decoding'
      hints.push({
        code: 'KEY_ENCODING_LITERAL_UTF8_HINT',
        severity: 'HINT',
        message: `Signature matches key "${matchedLiteral.keyId}" when using ${modeLabel}. Standard Webhooks requires stripping "whsec_" and Base64-decoding the remainder into raw key bytes.`,
        details: { keyId: matchedLiteral.keyId, mode: matchedLiteral.mode },
      })
    }
  }

  // 2. BODY_RESERIALIZED_HINT:
  // Sender signed compact JSON.stringify(...) instead of the exact transmitted raw bytes.
  if (canonicalize && v1Tokens.length > 0 && ctx.decodedKeys.length > 0) {
    const decodedBody = decodeUtf8(ctx.rawBody)
    if (decodedBody.valid) {
      try {
        const parsed: unknown = JSON.parse(decodedBody.text)
        const compactBytes = encodeUtf8(JSON.stringify(parsed))
        if (!bytesEqualConstantTime(compactBytes, ctx.rawBody)) {
          const compactCanonical = canonicalize(compactBytes)
          for (const dk of ctx.decodedKeys) {
            const digest = await hmacSha256(dk.bytes, compactCanonical)
            if (await matchesAnyV1Base64Token(digest, v1Tokens)) {
              hints.push({
                code: 'BODY_RESERIALIZED_HINT',
                severity: 'HINT',
                message: `Signature matches key "${dk.key.id}" over compact JSON re-serialization rather than the exact raw request bytes. Sign the exact byte buffer sent over the wire.`,
                details: {
                  keyId: dk.key.id,
                  rawBytes: ctx.rawBody.length,
                  compactBytes: compactBytes.length,
                },
              })
              break
            }
          }
        }
      } catch {
        // Non-JSON payload; ignore probe.
      }
    }
  }

  // 3. SIGNATURE_HEX_ENCODING_HINT:
  // Sender emitted a 64-char hex HMAC-SHA256 digest instead of standard Base64.
  if (canonicalBytes && v1Tokens.length > 0 && ctx.decodedKeys.length > 0) {
    const hexCandidates = v1Tokens.filter((t) => /^[0-9a-fA-F]{64}$/.test(t.value))
    if (hexCandidates.length > 0) {
      let matchedKeyId: string | null = null
      for (const dk of ctx.decodedKeys) {
        const expectedHex = encodeHex(await hmacSha256(dk.bytes, canonicalBytes))
        if (hexCandidates.some((t) => t.value.toLowerCase() === expectedHex)) {
          matchedKeyId = dk.key.id
          break
        }
      }
      if (matchedKeyId) {
        hints.push({
          code: 'SIGNATURE_HEX_ENCODING_HINT',
          severity: 'HINT',
          message: `Signature matches key "${matchedKeyId}" as a 64-character hex-encoded HMAC-SHA256 digest. Standard Webhooks requires Base64 encoding.`,
          details: { keyId: matchedKeyId, exactMatch: true },
        })
      } else {
        hints.push({
          code: 'SIGNATURE_HEX_ENCODING_HINT',
          severity: 'HINT',
          message:
            'A v1 signature value is 64 hexadecimal characters. Standard Webhooks requires Base64-encoded HMAC-SHA256 digests.',
          details: { exactMatch: false },
        })
      }
    }
  }

  // 4. SIGNED_WITHOUT_METADATA_HINT:
  // Sender computed HMAC-SHA256 over the raw body only, omitting `${id}.${timestamp}.`.
  if (v1Tokens.length > 0 && ctx.decodedKeys.length > 0) {
    for (const dk of ctx.decodedKeys) {
      const digest = await hmacSha256(dk.bytes, ctx.rawBody)
      if (await matchesAnyV1Base64Token(digest, v1Tokens)) {
        hints.push({
          code: 'SIGNED_WITHOUT_METADATA_HINT',
          severity: 'HINT',
          message: `Signature matches key "${dk.key.id}" when signing the raw body alone. Standard Webhooks requires signing "<webhook-id>.<webhook-timestamp>.<raw-body>".`,
          details: { keyId: dk.key.id },
        })
        break
      }
    }
  }

  // 5. SIGNATURE_COMMA_DELIMITED_SUSPECTED:
  // Sender separated multiple signature tokens with commas instead of spaces.
  const commaHeader = ctx.rawSignatureHeaders.find((h) => COMMA_DELIMITED_SIG_RE.test(h))
  if (commaHeader !== undefined) {
    let recoveredWithSpaceSplit = false
    if (canonicalBytes && ctx.decodedKeys.length > 0) {
      const candidateParts = commaHeader
        .split(/,(?=v\d+[a-z]*,)/)
        .map((p) => p.trim())
        .filter((p) => p.startsWith('v1,'))
        .map((p) => decodeBase64Strict(p.slice(3)))
        .filter((b): b is Uint8Array => b !== null)

      outer: for (const dk of ctx.decodedKeys) {
        const digest = await hmacSha256(dk.bytes, canonicalBytes)
        for (const candidate of candidateParts) {
          if (bytesEqualConstantTime(digest, candidate)) {
            recoveredWithSpaceSplit = true
            break outer
          }
        }
      }
    }
    hints.push({
      code: 'SIGNATURE_COMMA_DELIMITED_SUSPECTED',
      severity: 'HINT',
      message: recoveredWithSpaceSplit
        ? 'Multiple signature tokens appear comma-delimited instead of space-delimited, and splitting on ",v1," recovers a valid signature. Separate tokens with a single ASCII space.'
        : 'Multiple signature tokens appear comma-delimited instead of space-delimited. Standard Webhooks separates multiple signatures with spaces.',
      details: { recoveredWithSpaceSplit },
    })
  }

  // 6. LEGACY_SVIX_HEADERS_DETECTED:
  // Sender sent legacy `svix-id` / `svix-timestamp` / `svix-signature` headers.
  const svixIds: string[] = []
  const svixTimestamps: string[] = []
  const svixSignatures: string[] = []
  const presentSvixHeaders: string[] = []

  for (const [name, value] of ctx.headers) {
    const lower = name.toLowerCase()
    if (lower === 'svix-id') {
      svixIds.push(value)
      if (!presentSvixHeaders.includes('svix-id')) presentSvixHeaders.push('svix-id')
    } else if (lower === 'svix-timestamp') {
      svixTimestamps.push(value)
      if (!presentSvixHeaders.includes('svix-timestamp')) presentSvixHeaders.push('svix-timestamp')
    } else if (lower === 'svix-signature') {
      svixSignatures.push(value)
      if (!presentSvixHeaders.includes('svix-signature')) presentSvixHeaders.push('svix-signature')
    }
  }

  if (presentSvixHeaders.length > 0) {
    let validUnderSvix = false
    const [svixId] = svixIds
    const [svixTimestamp] = svixTimestamps
    if (
      svixId !== undefined &&
      svixTimestamp !== undefined &&
      svixIds.length === 1 &&
      svixTimestamps.length === 1 &&
      svixSignatures.length >= 1 &&
      ctx.decodedKeys.length > 0
    ) {
      const svixCanonical = buildCanonicalBytes(svixId, svixTimestamp, ctx.rawBody)
      const svixV1Bytes = svixSignatures
        .join(' ')
        .trim()
        .split(/\s+/)
        .filter((t) => t.startsWith('v1,'))
        .map((t) => decodeBase64Strict(t.slice(3)))
        .filter((b): b is Uint8Array => b !== null)

      svixLoop: for (const dk of ctx.decodedKeys) {
        const digest = await hmacSha256(dk.bytes, svixCanonical)
        for (const sigBytes of svixV1Bytes) {
          if (bytesEqualConstantTime(digest, sigBytes)) {
            validUnderSvix = true
            break svixLoop
          }
        }
      }
    }

    hints.push({
      code: 'LEGACY_SVIX_HEADERS_DETECTED',
      severity: 'HINT',
      message: validUnderSvix
        ? `Legacy Svix headers detected (${presentSvixHeaders.join(', ')}), and the signature verifies cleanly under them. Standard Webhooks renamed these headers to webhook-id, webhook-timestamp, and webhook-signature.`
        : `Legacy Svix headers detected (${presentSvixHeaders.join(', ')}). Standard Webhooks uses webhook-id, webhook-timestamp, and webhook-signature.`,
      details: {
        headers: presentSvixHeaders.join(','),
        validUnderSvix,
      },
    })
  }

  return hints
}
