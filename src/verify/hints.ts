import {
  bytesEqualConstantTime,
  concatBytes,
  decodeBase64Lenient,
  decodeBase64Strict,
  decodeHexStrict,
  decodeUtf8,
  encodeUtf8,
} from './base64.ts'
import { importVerifyKey, isKeyScheme, verifyWithKey } from './keys.ts'
import type { Diagnostic, KeyScheme, LocalKey, ParsedSignatureToken } from './types.ts'

export interface DecodedKey {
  key: LocalKey
  scheme: KeyScheme
  cryptoKey: CryptoKey
}

export interface HintContext {
  headers: readonly [string, string][]
  rawBody: Uint8Array
  webhookId: string | null
  webhookTimestamp: string | null
  rawSignatureHeaders: readonly string[]
  tokens: readonly ParsedSignatureToken[]
  keys: readonly LocalKey[]
  decodedKeys: readonly DecodedKey[]
  /** The timestamp in seconds, if the header has it in milliseconds. */
  secondsFromMilliseconds: number | null
}

/** Signature bytes to test, from a token that the strict verifier may have refused. */
interface Candidate {
  scheme: KeyScheme
  bytes: Uint8Array
}

const COMMA_DELIMITED_SIG_RE = /v\d+[a-z]*,[^,\s]+,v\d+[a-z]*,/
const EQUALS_PREFIX_RE = /^(v1a?)=(.+)$/
const HEX_SIGNATURES = {
  v1: { digits: 64, name: 'HMAC-SHA256 digest' },
  v1a: { digits: 128, name: 'Ed25519 signature' },
} satisfies Record<KeyScheme, { digits: number; name: string }>

const LF = 0x0a
const CR = 0x0d
const BOM = new Uint8Array([0xef, 0xbb, 0xbf])

/** The first candidate that is a signature of `message`, with the ID of the key that matches. */
async function findMatch<C extends Candidate>(
  keys: readonly { key: Pick<LocalKey, 'id'>; scheme: KeyScheme; cryptoKey: CryptoKey }[],
  candidates: readonly C[],
  message: Uint8Array,
): Promise<{ keyId: string; candidate: C } | null> {
  if (candidates.length === 0) return null
  const buffer = message.slice()
  for (const { key, scheme, cryptoKey } of keys) {
    for (const candidate of candidates) {
      if (candidate.scheme !== scheme) continue
      if (await verifyWithKey(scheme, cryptoKey, candidate.bytes, buffer)) {
        return { keyId: key.id, candidate }
      }
    }
  }
  return null
}

/** The well-formed `v1,<base64>` and `v1a,<base64>` signatures among `texts`. */
function parseCandidates(texts: readonly string[]): Candidate[] {
  return texts.flatMap((text) => {
    const [scheme = '', value = ''] = text.split(/,(.*)/s)
    const bytes = decodeBase64Strict(value)
    return isKeyScheme(scheme) && bytes?.length ? [{ scheme, bytes }] : []
  })
}

/** Signatures after `v1=` or `v1a=`, or without any version. */
function parseWrongPrefix(raw: string): (Candidate & { form: string })[] {
  const [, version = '', value = ''] = EQUALS_PREFIX_RE.exec(raw) ?? []
  const bytes = decodeBase64Strict(value || raw)
  if (!bytes) return []
  if (isKeyScheme(version)) return [{ scheme: version, bytes, form: 'equals_separator' }]
  const form = 'missing_prefix'
  if (bytes.length === 32) return [{ scheme: 'v1', bytes, form }]
  if (bytes.length === 64) return [{ scheme: 'v1a', bytes, form }]
  return []
}

function lfToCrlf(bytes: Uint8Array): Uint8Array {
  const out: Uint8Array[] = []
  let start = 0
  for (let i = bytes.indexOf(LF); i !== -1; i = bytes.indexOf(LF, i + 1)) {
    if (bytes[i - 1] === CR) continue
    out.push(bytes.subarray(start, i), new Uint8Array([CR]))
    start = i
  }
  return concatBytes([...out, bytes.subarray(start)])
}

/**
 * The body as it could have been before something changed its whitespace. A generator, because a
 * body can have several MiB, and one copy at a time is enough.
 */
function* whitespaceVariants(
  body: Uint8Array,
): Generator<{ change: string; description: string; bytes: Uint8Array }> {
  if (body.at(-1) === LF) {
    yield {
      change: 'trailing_newline_stripped',
      description: 'the body without its trailing line break',
      bytes: body.subarray(0, body.at(-2) === CR ? -2 : -1),
    }
  }
  yield {
    change: 'trailing_lf_added',
    description: 'the body with one more "\\n" at the end',
    bytes: concatBytes([body, new Uint8Array([LF])]),
  }
  yield {
    change: 'trailing_crlf_added',
    description: 'the body with one more "\\r\\n" at the end',
    bytes: concatBytes([body, new Uint8Array([CR, LF])]),
  }
  if (body.includes(CR)) {
    yield {
      change: 'crlf_to_lf',
      description: 'the body with "\\n" line breaks in place of "\\r\\n"',
      bytes: body.filter((byte, i) => byte !== CR || body[i + 1] !== LF),
    }
  }
  if (body.includes(LF)) {
    yield {
      change: 'lf_to_crlf',
      description: 'the body with "\\r\\n" line breaks in place of "\\n"',
      bytes: lfToCrlf(body),
    }
  }
  if (bytesEqualConstantTime(body.subarray(0, BOM.length), BOM)) {
    yield {
      change: 'bom_stripped',
      description: 'the body without its UTF-8 byte order mark',
      bytes: body.subarray(BOM.length),
    }
  }
}

function buildCanonicalBytes(
  webhookId: string,
  webhookTimestamp: string,
  rawBody: Uint8Array,
): Uint8Array {
  return concatBytes([encodeUtf8(`${webhookId}.${webhookTimestamp}.`), rawBody])
}

/** The compact form of a JSON body, or null if the body is not JSON or already compact. */
function reserializeJson(rawBody: Uint8Array): Uint8Array | null {
  const decoded = decodeUtf8(rawBody)
  if (!decoded.valid) return null
  try {
    const compact = encodeUtf8(JSON.stringify(JSON.parse(decoded.text)))
    return bytesEqualConstantTime(compact, rawBody) ? null : compact
  } catch {
    return null
  }
}

/**
 * Post-failure read-only heuristic probes.
 * Invoked ONLY when canonical verification produces INVALID.
 * Hints never flip the verification verdict and never expose raw secret values.
 */
export async function runFailureHints(ctx: HintContext): Promise<Diagnostic[]> {
  const hints: Diagnostic[] = []
  const { webhookId, webhookTimestamp, rawBody, decodedKeys } = ctx
  const candidates = parseCandidates(ctx.tokens.map((t) => t.raw))
  const canonicalize =
    webhookId !== null && webhookTimestamp !== null
      ? (body: Uint8Array) => buildCanonicalBytes(webhookId, webhookTimestamp, body)
      : null
  const canonicalBytes = canonicalize?.(rawBody)

  // 1. KEY_ENCODING_LITERAL_UTF8_HINT:
  // Sender forgot to strip `whsec_` or forgot to base64-decode the secret before HMAC.
  if (canonicalBytes) {
    const literalKeys = ctx.keys.flatMap(({ id, secret }) => {
      if (secret.startsWith('whpk_')) return []
      const texts = [{ id, mode: 'unstripped_utf8', text: secret }]
      if (secret.startsWith('whsec_')) {
        texts.push({ id, mode: 'stripped_utf8', text: secret.slice(6) })
      }
      return texts.filter(({ text }) => text.length > 0)
    })
    for (const { id, mode, text } of literalKeys) {
      const cryptoKey = await importVerifyKey({ scheme: 'v1', bytes: encodeUtf8(text) })
      const key = { key: { id }, scheme: 'v1' as const, cryptoKey }
      if (!(await findMatch([key], candidates, canonicalBytes))) continue
      const modeLabel =
        mode === 'unstripped_utf8'
          ? 'the full literal "whsec_..." string as UTF-8'
          : 'the secret after stripping "whsec_" as UTF-8 without Base64-decoding'
      hints.push({
        code: 'KEY_ENCODING_LITERAL_UTF8_HINT',
        severity: 'HINT',
        message: `Signature matches key "${id}" when using ${modeLabel}. Standard Webhooks requires stripping "whsec_" and Base64-decoding the remainder into raw key bytes.`,
        details: { keyId: id, mode },
      })
      break
    }
  }

  if (canonicalize && candidates.length > 0 && decodedKeys.length > 0) {
    // 2. BODY_RESERIALIZED_HINT:
    // Sender signed compact JSON.stringify(...) instead of the exact transmitted raw bytes.
    const compactBytes = reserializeJson(rawBody)
    const reserialized =
      compactBytes && (await findMatch(decodedKeys, candidates, canonicalize(compactBytes)))
    if (reserialized) {
      hints.push({
        code: 'BODY_RESERIALIZED_HINT',
        severity: 'HINT',
        message: `Signature matches key "${reserialized.keyId}" over compact JSON re-serialization rather than the exact raw request bytes. Sign the exact byte buffer sent over the wire.`,
        details: {
          keyId: reserialized.keyId,
          rawBytes: rawBody.length,
          compactBytes: compactBytes.length,
        },
      })
    } else {
      // 3. BODY_WHITESPACE_MISMATCH_HINT:
      // Line breaks or a byte order mark changed between signing and sending.
      for (const { change, description, bytes } of whitespaceVariants(rawBody)) {
        const match = await findMatch(decodedKeys, candidates, canonicalize(bytes))
        if (!match) continue
        hints.push({
          code: 'BODY_WHITESPACE_MISMATCH_HINT',
          severity: 'HINT',
          message: `Signature matches key "${match.keyId}" over ${description}. Sign the exact byte buffer sent over the wire.`,
          details: { keyId: match.keyId, change },
        })
        break
      }
    }
  }

  // 4. SIGNATURE_HEX_ENCODING_HINT:
  // Sender emitted the signature as hex instead of standard Base64.
  if (canonicalBytes && decodedKeys.length > 0) {
    const hexCandidates = ctx.tokens.flatMap(({ version, value }) => {
      if (!isKeyScheme(version) || value.length !== HEX_SIGNATURES[version].digits) return []
      const bytes = decodeHexStrict(value)
      return bytes ? [{ scheme: version, bytes }] : []
    })
    const [first] = hexCandidates
    if (first) {
      const match = await findMatch(decodedKeys, hexCandidates, canonicalBytes)
      const scheme = match?.candidate.scheme ?? first.scheme
      const { digits, name } = HEX_SIGNATURES[scheme]
      hints.push({
        code: 'SIGNATURE_HEX_ENCODING_HINT',
        severity: 'HINT',
        message: match
          ? `Signature matches key "${match.keyId}" as a ${digits}-character hex-encoded ${name}. Standard Webhooks requires Base64 encoding.`
          : `A ${scheme} signature value is ${digits} hexadecimal characters. Standard Webhooks requires a Base64-encoded ${name}.`,
        details: match ? { keyId: match.keyId, exactMatch: true } : { exactMatch: false },
      })
    }
  }

  // 5. SIGNATURE_BASE64URL_OR_UNPADDED_HINT:
  // Sender used the URL-safe alphabet or left out the `=` padding.
  if (canonicalBytes) {
    const lenient = ctx.tokens.flatMap(({ version, value, validBase64 }) => {
      const decoded = isKeyScheme(version) && !validBase64 ? decodeBase64Lenient(value) : null
      return decoded ? [{ scheme: version as KeyScheme, ...decoded }] : []
    })
    const match = await findMatch(decodedKeys, lenient, canonicalBytes)
    if (match) {
      const { urlSafe, unpadded } = match.candidate
      const problem = [urlSafe && 'the URL-safe alphabet', unpadded && 'no "=" padding']
        .filter(Boolean)
        .join(' and ')
      hints.push({
        code: 'SIGNATURE_BASE64URL_OR_UNPADDED_HINT',
        severity: 'HINT',
        message: `Signature matches key "${match.keyId}", but its Base64 has ${problem}. Standard Webhooks requires standard Base64 ("+" and "/") with padding.`,
        details: { keyId: match.keyId, urlSafe, unpadded },
      })
    }
  }

  // 6. SIGNATURE_WRONG_PREFIX_HINT:
  // Sender wrote `v1=<base64>`, or sent the signature without its version.
  if (canonicalBytes) {
    const wrongPrefix = ctx.tokens.flatMap(({ raw }) => parseWrongPrefix(raw))
    const match = await findMatch(decodedKeys, wrongPrefix, canonicalBytes)
    if (match) {
      const { scheme, form } = match.candidate
      const problem =
        form === 'equals_separator' ? `it follows "${scheme}=" and not` : 'it does not follow'
      hints.push({
        code: 'SIGNATURE_WRONG_PREFIX_HINT',
        severity: 'HINT',
        message: `Signature matches key "${match.keyId}", but ${problem} "${scheme},". Standard Webhooks requires "${scheme},<base64>".`,
        details: { keyId: match.keyId, form },
      })
    }
  }

  // 7. SIGNED_WITHOUT_METADATA_HINT:
  // Sender signed the raw body only, omitting `${id}.${timestamp}.`.
  const bodyOnly = await findMatch(decodedKeys, candidates, rawBody)
  if (bodyOnly) {
    hints.push({
      code: 'SIGNED_WITHOUT_METADATA_HINT',
      severity: 'HINT',
      message: `Signature matches key "${bodyOnly.keyId}" when signing the raw body alone. Standard Webhooks requires signing "<webhook-id>.<webhook-timestamp>.<raw-body>".`,
      details: { keyId: bodyOnly.keyId },
    })
  }

  // 8. SIGNED_CONTENT_FORMAT_HINT:
  // Sender joined the three parts in another way, or signed seconds and sent milliseconds.
  if (webhookId !== null && webhookTimestamp !== null) {
    const formats: [prefix: string, format: string][] = [
      [`${webhookTimestamp}.`, '<webhook-timestamp>.<raw-body>'],
      [`${webhookId}.${webhookTimestamp}`, '<webhook-id>.<webhook-timestamp><raw-body>'],
      [`${webhookTimestamp}.${webhookId}.`, '<webhook-timestamp>.<webhook-id>.<raw-body>'],
    ]
    if (ctx.secondsFromMilliseconds !== null) {
      formats.push([
        `${webhookId}.${ctx.secondsFromMilliseconds}.`,
        '<webhook-id>.<webhook-timestamp in seconds>.<raw-body>',
      ])
    }
    for (const [prefix, format] of formats) {
      const content = concatBytes([encodeUtf8(prefix), rawBody])
      const match = await findMatch(decodedKeys, candidates, content)
      if (!match) continue
      hints.push({
        code: 'SIGNED_CONTENT_FORMAT_HINT',
        severity: 'HINT',
        message: `Signature matches key "${match.keyId}" over "${format}". Standard Webhooks requires signing "<webhook-id>.<webhook-timestamp>.<raw-body>", with the same timestamp as in the header.`,
        details: { keyId: match.keyId, format },
      })
      break
    }
  }

  // 9. SIGNATURE_COMMA_DELIMITED_SUSPECTED:
  // Sender separated multiple signature tokens with commas instead of spaces.
  const commaHeader = ctx.rawSignatureHeaders.find((h) => COMMA_DELIMITED_SIG_RE.test(h))
  if (commaHeader !== undefined) {
    const parts = commaHeader.split(/,(?=v\d+[a-z]*,)/).map((p) => p.trim())
    const recoveredWithSpaceSplit =
      canonicalBytes !== undefined &&
      (await findMatch(decodedKeys, parseCandidates(parts), canonicalBytes)) !== null
    hints.push({
      code: 'SIGNATURE_COMMA_DELIMITED_SUSPECTED',
      severity: 'HINT',
      message: recoveredWithSpaceSplit
        ? 'Multiple signature tokens appear comma-delimited instead of space-delimited, and splitting before each version recovers a valid signature. Separate tokens with a single ASCII space.'
        : 'Multiple signature tokens appear comma-delimited instead of space-delimited. Standard Webhooks separates multiple signatures with spaces.',
      details: { recoveredWithSpaceSplit },
    })
  }

  // 10. LEGACY_SVIX_HEADERS_DETECTED:
  // Sender sent legacy `svix-id` / `svix-timestamp` / `svix-signature` headers.
  const svixValues = (target: string) =>
    ctx.headers.filter(([name]) => name.toLowerCase() === target).map(([, value]) => value)
  const svixIds = svixValues('svix-id')
  const svixTimestamps = svixValues('svix-timestamp')
  const svixSignatures = svixValues('svix-signature')
  const presentSvixHeaders = [
    svixIds.length > 0 && 'svix-id',
    svixTimestamps.length > 0 && 'svix-timestamp',
    svixSignatures.length > 0 && 'svix-signature',
  ].filter((name) => name !== false)

  if (presentSvixHeaders.length > 0) {
    const [svixId] = svixIds
    const [svixTimestamp] = svixTimestamps
    const validUnderSvix =
      svixId !== undefined &&
      svixTimestamp !== undefined &&
      svixIds.length === 1 &&
      svixTimestamps.length === 1 &&
      (await findMatch(
        decodedKeys,
        parseCandidates(svixSignatures.join(' ').trim().split(/\s+/)),
        buildCanonicalBytes(svixId, svixTimestamp, rawBody),
      )) !== null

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
