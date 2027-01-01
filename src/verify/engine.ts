import { concatBytes, decodeBase64Strict, encodeUtf8 } from './base64.ts'
import { type DecodedKey, runFailureHints } from './hints.ts'
import {
  decodeKeyMaterial,
  describeKeyError,
  importVerifyKey,
  isKeyScheme,
  verifyWithKey,
} from './keys.ts'
import type {
  Diagnostic,
  KeyDiagnostic,
  KeyStatus,
  MatrixCell,
  ParsedSignatureToken,
  RotationState,
  SkewEvaluation,
  Verdict,
  VerificationResult,
  VerifyInput,
} from './types.ts'

const DEFAULT_TOLERANCE_SECONDS = 300
const STRICT_INT_RE = /^[0-9]+$/
const LEADING_ZERO_INT_RE = /^0[0-9]+$/
const KNOWN_UNSUPPORTED_VERSIONS = new Set(['v2a'])
const VERSION_TOKEN_RE = /^v[0-9]+[a-z]*$/
/**
 * Between two `webhook-signature` headers that the Workers runtime joined into one value. It needs a
 * complete `<version>,<signature>` before it, so `v1, <signature>` stays one malformed token.
 */
const JOINED_HEADERS_RE = /(?<=,[^,\s]+),\s+/

interface ExtractedHeader {
  values: string[]
  combined: string | null
}

function extractHeader(headers: readonly [string, string][], targetLower: string): ExtractedHeader {
  const values: string[] = []
  for (const [name, value] of headers) {
    if (name.toLowerCase() === targetLower) {
      values.push(value)
    }
  }
  return {
    values,
    combined: values[0] ?? null,
  }
}

function classifyNonStrictTimestamp(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed !== raw) return 'surrounding_whitespace'
  if (/^[+-][0-9]+$/.test(raw)) return 'signed_integer'
  if (/^[0-9]+\.[0-9]+$/.test(raw)) return 'float'
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) return 'iso8601'
  // The Workers runtime joins the values of a repeated header like this.
  if (/^[0-9]+,\s+[0-9]+(?:,\s+[0-9]+)*$/.test(raw)) return 'comma_separated_duplicates'
  return 'non_numeric'
}

function parseSignatureTokens(rawCombined: string): ParsedSignatureToken[] {
  const trimmed = rawCombined.trim()
  if (trimmed.length === 0) return []
  const parts = trimmed.split(/\s+/)
  return parts.map((raw, index) => {
    const commaIdx = raw.indexOf(',')
    if (commaIdx <= 0 || commaIdx === raw.length - 1) {
      return {
        index,
        raw,
        version: commaIdx > 0 ? raw.slice(0, commaIdx) : '',
        value: commaIdx >= 0 ? raw.slice(commaIdx + 1) : '',
        supported: false,
        validBase64: false,
      }
    }
    const version = raw.slice(0, commaIdx)
    const value = raw.slice(commaIdx + 1)
    const supported = isKeyScheme(version)
    const validBase64 = supported ? decodeBase64Strict(value) !== null : false
    return { index, raw, version, value, supported, validBase64 }
  })
}

function roundSkew(diffSeconds: number): number {
  return Math.round(diffSeconds * 1000) / 1000
}

function classifyRotationState(matchedStatuses: ReadonlySet<KeyStatus>): RotationState {
  const hasActive = matchedStatuses.has('active')
  const hasRetiring = matchedStatuses.has('retiring')
  const hasStaged = matchedStatuses.has('staged')

  if (hasActive && (hasRetiring || hasStaged)) return 'DUAL_ROTATION_HEALTHY'
  if (hasActive) return 'SINGLE_ACTIVE'
  if (hasRetiring) return 'RETIRING_ONLY'
  if (hasStaged) return 'STAGED_READY'
  return 'NONE'
}

/**
 * Computes live/replay skew against a new wall clock without altering stored arrival skew.
 */
export function evaluateSkew(
  timestampSeconds: number | null,
  receivedAtMs: number,
  nowMs: number,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): SkewEvaluation {
  if (timestampSeconds === null) {
    return {
      timestampSeconds: null,
      toleranceSeconds,
      arrivalSkewSeconds: null,
      arrivalWithinTolerance: null,
      liveSkewSeconds: null,
      liveWithinTolerance: null,
    }
  }
  const arrivalDiff = (receivedAtMs - timestampSeconds * 1000) / 1000
  const liveDiff = (nowMs - timestampSeconds * 1000) / 1000
  return {
    timestampSeconds,
    toleranceSeconds,
    arrivalSkewSeconds: roundSkew(arrivalDiff),
    arrivalWithinTolerance: Math.abs(arrivalDiff) <= toleranceSeconds,
    liveSkewSeconds: roundSkew(liveDiff),
    liveWithinTolerance: Math.abs(liveDiff) <= toleranceSeconds,
  }
}

/**
 * Pure, zero-dependency Standard Webhooks diagnostic verifier using Web Crypto only.
 */
export async function verifyWebhook(input: VerifyInput): Promise<VerificationResult> {
  const receivedAtMs = input.receivedAtMs ?? Date.now()
  const nowMs = input.nowMs ?? receivedAtMs
  const toleranceSeconds = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS

  const diagnostics: Diagnostic[] = []
  let hints: Diagnostic[] = []

  // 1. Case-insensitive, duplicate-aware extraction of Standard Webhooks headers.
  const idHeader = extractHeader(input.headers, 'webhook-id')
  const tsHeader = extractHeader(input.headers, 'webhook-timestamp')
  const sigHeader = extractHeader(input.headers, 'webhook-signature')

  let webhookId: string | null = idHeader.combined
  if (idHeader.values.length === 0) {
    diagnostics.push({
      code: 'MISSING_WEBHOOK_ID',
      severity: 'ERROR',
      message: 'Missing required "webhook-id" header.',
    })
  } else if (idHeader.values.length > 1) {
    const distinct = new Set(idHeader.values)
    if (distinct.size > 1) {
      webhookId = null
      diagnostics.push({
        code: 'DUPLICATE_WEBHOOK_ID',
        severity: 'ERROR',
        message: `Conflicting duplicate "webhook-id" headers (${idHeader.values.length} entries with ${distinct.size} distinct values).`,
        details: { count: idHeader.values.length, distinctCount: distinct.size },
      })
    } else {
      diagnostics.push({
        code: 'DUPLICATE_WEBHOOK_ID',
        severity: 'WARN',
        message: `Duplicate identical "webhook-id" header (${idHeader.values.length} occurrences).`,
        details: { count: idHeader.values.length, distinctCount: 1 },
      })
    }
  }
  if (webhookId !== null && webhookId.trim().length === 0) {
    diagnostics.push({
      code: 'EMPTY_WEBHOOK_ID',
      severity: 'ERROR',
      message: 'The "webhook-id" header is present but empty.',
    })
    webhookId = null
  }

  let webhookTimestamp: string | null = tsHeader.combined
  if (tsHeader.values.length === 0) {
    diagnostics.push({
      code: 'MISSING_WEBHOOK_TIMESTAMP',
      severity: 'ERROR',
      message: 'Missing required "webhook-timestamp" header.',
    })
  } else if (tsHeader.values.length > 1) {
    const distinct = new Set(tsHeader.values)
    if (distinct.size > 1) {
      webhookTimestamp = null
      diagnostics.push({
        code: 'DUPLICATE_WEBHOOK_TIMESTAMP',
        severity: 'ERROR',
        message: `Conflicting duplicate "webhook-timestamp" headers (${tsHeader.values.length} entries with ${distinct.size} distinct values).`,
        details: { count: tsHeader.values.length, distinctCount: distinct.size },
      })
    } else {
      diagnostics.push({
        code: 'DUPLICATE_WEBHOOK_TIMESTAMP',
        severity: 'WARN',
        message: `Duplicate identical "webhook-timestamp" header (${tsHeader.values.length} occurrences).`,
        details: { count: tsHeader.values.length, distinctCount: 1 },
      })
    }
  }

  const signatureValues = sigHeader.values.flatMap((value) => value.split(JOINED_HEADERS_RE))
  const combinedSignature = signatureValues.length > 0 ? signatureValues.join(' ') : null
  if (signatureValues.length === 0) {
    diagnostics.push({
      code: 'MISSING_WEBHOOK_SIGNATURE',
      severity: 'ERROR',
      message: 'Missing required "webhook-signature" header.',
    })
  } else if (signatureValues.length > 1) {
    diagnostics.push({
      code: 'DUPLICATE_WEBHOOK_SIGNATURE',
      severity: 'WARN',
      message: `The signatures came in ${signatureValues.length} "webhook-signature" headers, or were joined with ", ". A receiver that splits only on spaces can reject this. Send one header with a space between the signatures.`,
      details: { count: signatureValues.length },
    })
  }

  // 2. Strict integer timestamp parsing & dual-clock skew evaluation.
  let timestampSeconds: number | null = null
  const pendingHints: Diagnostic[] = []
  let secondsFromMilliseconds: number | null = null

  if (webhookTimestamp !== null) {
    if (STRICT_INT_RE.test(webhookTimestamp)) {
      const parsed = Number(webhookTimestamp)
      const isMilliseconds =
        (webhookTimestamp.length === 13 && parsed >= 1_000_000_000_000) ||
        (webhookTimestamp.length >= 12 && parsed >= 100_000_000_000)

      if (!Number.isSafeInteger(parsed)) {
        diagnostics.push({
          code: 'INVALID_TIMESTAMP_FORMAT',
          severity: 'ERROR',
          message: 'The "webhook-timestamp" integer exceeds safe JavaScript range.',
        })
      } else if (isMilliseconds) {
        const suspectedSeconds = Math.floor(parsed / 1000)
        secondsFromMilliseconds = suspectedSeconds
        diagnostics.push({
          code: 'INVALID_TIMESTAMP_FORMAT',
          severity: 'ERROR',
          message: `The "webhook-timestamp" header appears to be in milliseconds (${webhookTimestamp.length} digits) rather than Unix seconds.`,
          details: { digitLength: webhookTimestamp.length, suspectedSeconds },
        })
        pendingHints.push({
          code: 'TIMESTAMP_MILLISECONDS_DETECTED',
          severity: 'HINT',
          message: `Timestamp looks like Unix milliseconds; divide by 1000 to send Unix seconds (e.g. ${suspectedSeconds}).`,
          details: { suspectedSeconds, digitLength: webhookTimestamp.length },
        })
      } else {
        timestampSeconds = parsed
        if (LEADING_ZERO_INT_RE.test(webhookTimestamp)) {
          diagnostics.push({
            code: 'TIMESTAMP_NON_STRICT_FORMAT',
            severity: 'WARN',
            message:
              'The "webhook-timestamp" header has leading zeros; some strict Standard Webhooks SDKs may reject it.',
            details: { form: 'leading_zeros' },
          })
        }
      }
    } else {
      const form = classifyNonStrictTimestamp(webhookTimestamp)
      diagnostics.push({
        code: 'INVALID_TIMESTAMP_FORMAT',
        severity: 'ERROR',
        message: `The "webhook-timestamp" header must be a strict base-10 integer Unix timestamp in seconds (detected: ${form}).`,
        details: { form },
      })
    }
  }

  const skew = evaluateSkew(timestampSeconds, receivedAtMs, nowMs, toleranceSeconds)
  if (skew.arrivalSkewSeconds !== null && skew.arrivalWithinTolerance === false) {
    if (skew.arrivalSkewSeconds > toleranceSeconds) {
      diagnostics.push({
        code: 'ARRIVAL_TIMESTAMP_EXPIRED',
        severity: 'ERROR',
        message: `Webhook timestamp was ${Math.abs(skew.arrivalSkewSeconds).toFixed(1)}s old at arrival, exceeding the ±${toleranceSeconds}s tolerance.`,
        details: {
          arrivalSkewSeconds: skew.arrivalSkewSeconds,
          toleranceSeconds,
        },
      })
    } else {
      diagnostics.push({
        code: 'ARRIVAL_TIMESTAMP_FUTURE',
        severity: 'ERROR',
        message: `Webhook timestamp was ${Math.abs(skew.arrivalSkewSeconds).toFixed(1)}s in the future at arrival, exceeding the ±${toleranceSeconds}s tolerance.`,
        details: {
          arrivalSkewSeconds: skew.arrivalSkewSeconds,
          toleranceSeconds,
        },
      })
    }
  } else if (
    skew.arrivalWithinTolerance === true &&
    skew.liveSkewSeconds !== null &&
    skew.liveWithinTolerance === false
  ) {
    diagnostics.push({
      code: 'REPLAY_STALENESS_WARNING',
      severity: 'WARN',
      message: `Webhook arrived within tolerance (${skew.arrivalSkewSeconds?.toFixed(1)}s skew), but is now ${Math.abs(skew.liveSkewSeconds).toFixed(1)}s skewed relative to live verification time. Re-sign or expect rejection when replaying to strict receivers.`,
      details: {
        arrivalSkewSeconds: skew.arrivalSkewSeconds ?? 0,
        liveSkewSeconds: skew.liveSkewSeconds,
        toleranceSeconds,
      },
    })
  }

  // 3. Signature tokenization (tolerating v2a / unknown versions alongside v1 and v1a).
  const tokens = combinedSignature !== null ? parseSignatureTokens(combinedSignature) : []
  const supportedTokens = tokens.filter((t) => isKeyScheme(t.version))
  const hasValidSupportedToken = supportedTokens.some((t) => t.validBase64)

  if (combinedSignature !== null) {
    for (const token of tokens) {
      if (token.version === '' || token.value === '') {
        diagnostics.push({
          code: 'MALFORMED_SIGNATURE_TOKEN',
          severity: hasValidSupportedToken ? 'WARN' : 'ERROR',
          message: `Malformed signature token at index ${token.index} (expected "<version>,<signature>").`,
          details: { tokenIndex: token.index },
        })
      } else if (isKeyScheme(token.version)) {
        if (!token.validBase64) {
          diagnostics.push({
            code: 'INVALID_SIGNATURE_BASE64',
            severity: hasValidSupportedToken ? 'WARN' : 'ERROR',
            message: `Signature token ${token.version} at index ${token.index} is not valid standard Base64.`,
            details: { tokenIndex: token.index },
          })
        }
      } else {
        const looksLikeVersion = VERSION_TOKEN_RE.test(token.version)
        diagnostics.push({
          code: looksLikeVersion ? 'UNKNOWN_SIGNATURE_VERSION' : 'MALFORMED_SIGNATURE_TOKEN',
          severity: looksLikeVersion || hasValidSupportedToken ? 'WARN' : 'ERROR',
          message: KNOWN_UNSUPPORTED_VERSIONS.has(token.version)
            ? `Signature scheme "${token.version}" at index ${token.index} was skipped (this verifier checks v1 HMAC-SHA256 and v1a Ed25519).`
            : `Unsupported signature version "${token.version}" at index ${token.index} was skipped.`,
          details: { tokenIndex: token.index, version: token.version },
        })
      }
    }

    if (supportedTokens.length === 0) {
      diagnostics.push({
        code: 'NO_V1_SIGNATURE_FOUND',
        severity: 'ERROR',
        message:
          'No "v1,<base64>" or "v1a,<base64>" signature token was found in "webhook-signature".',
      })
    }
  }

  // 4. Local key decoding (never include raw secrets in diagnostics or KeyDiagnostic!).
  const keyDiagnostics: KeyDiagnostic[] = []
  const decodedKeys: DecodedKey[] = []

  for (const key of input.keys) {
    const material = decodeKeyMaterial(key.secret)
    // A runtime without Ed25519 throws here, and the other keys must still work.
    const cryptoKey = material && (await importVerifyKey(material).catch(() => null))
    if (!cryptoKey) {
      const error = material
        ? `This runtime cannot import a ${material.scheme} key.`
        : describeKeyError(key.secret)
      keyDiagnostics.push({ id: key.id, status: key.status, valid: false, error })
      diagnostics.push({
        code: 'INVALID_LOCAL_KEY_FORMAT',
        severity: 'WARN',
        message: `Local key "${key.id}" was skipped. ${error}`,
        details: { keyId: key.id },
      })
      continue
    }
    keyDiagnostics.push({
      id: key.id,
      status: key.status,
      valid: true,
      scheme: material.scheme,
      byteLength: material.bytes.length,
    })
    decodedKeys.push({ key, scheme: material.scheme, cryptoKey })
  }

  // 5. Canonical byte assembly and the full matrix of (signature × local key of the same scheme).
  const matrix: MatrixCell[] = []
  const matchedStatuses = new Set<KeyStatus>()
  let anyMatch = false

  const canVerifyCrypto =
    webhookId !== null &&
    webhookTimestamp !== null &&
    supportedTokens.length > 0 &&
    decodedKeys.length > 0

  if (canVerifyCrypto) {
    const canonicalBytes = concatBytes([
      encodeUtf8(`${webhookId}.${webhookTimestamp}.`),
      input.rawBody,
    ])
    const canonicalBuf = canonicalBytes.slice()

    for (const token of supportedTokens) {
      const sigBytes = token.validBase64 ? decodeBase64Strict(token.value) : null

      for (const dk of decodedKeys) {
        if (dk.scheme !== token.version) continue
        if (!sigBytes) {
          matrix.push({
            tokenIndex: token.index,
            tokenVersion: token.version,
            keyId: dk.key.id,
            keyStatus: dk.key.status,
            matched: false,
            reason: 'invalid_base64',
          })
          continue
        }
        const matched = await verifyWithKey(dk.scheme, dk.cryptoKey, sigBytes, canonicalBuf)
        if (matched) {
          anyMatch = true
          matchedStatuses.add(dk.key.status)
        }
        matrix.push({
          tokenIndex: token.index,
          tokenVersion: token.version,
          keyId: dk.key.id,
          keyStatus: dk.key.status,
          matched,
        })
      }
    }
  }

  const rotationState = classifyRotationState(matchedStatuses)

  if (input.keys.length === 0) {
    diagnostics.push({
      code: 'NO_LOCAL_KEYS_CONFIGURED',
      severity: 'WARN',
      message: 'No local signing keys were provided; signature cryptography was not verified.',
    })
  } else if (decodedKeys.length === 0) {
    diagnostics.push({
      code: 'NO_USABLE_LOCAL_KEYS',
      severity: 'ERROR',
      message: 'All configured local keys were invalid; cannot verify signature.',
    })
  } else if (canVerifyCrypto && !anyMatch) {
    const schemes = [...new Set(supportedTokens.map((t) => t.version))]
    const withoutKey = schemes.filter((version) => !decodedKeys.some((dk) => dk.scheme === version))
    const checked =
      withoutKey.length === schemes.length
        ? 'No signature could be checked.'
        : `Checked ${supportedTokens.length} ${schemes.join(' and ')} signature${supportedTokens.length === 1 ? '' : 's'} against ${decodedKeys.length} usable local key${decodedKeys.length === 1 ? '' : 's'}: no match.`
    const missing = withoutKey.map(
      (version) =>
        ` A ${version} signature needs a "${version === 'v1a' ? 'whpk_' : 'whsec_'}" key, and there is no usable one.`,
    )
    diagnostics.push({
      code: 'SIGNATURE_VERIFICATION_FAILED',
      severity: 'ERROR',
      message: checked + missing.join(''),
      details: {
        v1TokenCount: supportedTokens.filter((t) => t.version === 'v1').length,
        v1aTokenCount: supportedTokens.filter((t) => t.version === 'v1a').length,
        usableKeyCount: decodedKeys.length,
      },
    })
  }

  if (rotationState === 'RETIRING_ONLY') {
    diagnostics.push({
      code: 'RETIRING_KEY_ONLY_MATCH',
      severity: 'WARN',
      message:
        'Webhook matched only a "retiring" key. Sender has not yet started signing with the active key.',
    })
  } else if (rotationState === 'STAGED_READY') {
    diagnostics.push({
      code: 'STAGED_KEY_MATCHED',
      severity: 'WARN',
      message:
        'Webhook matched a "staged" key without matching an "active" key. Promote the staged key if rotation is complete.',
    })
  }

  // 6. Verdict determination.
  const hasError = diagnostics.some((d) => d.severity === 'ERROR')
  const hasWarn = diagnostics.some((d) => d.severity === 'WARN')

  let verdict: Verdict
  if (hasError) {
    verdict = 'INVALID'
  } else if (input.keys.length === 0) {
    verdict = 'UNVERIFIED_NO_KEYS'
  } else if (hasWarn) {
    verdict = 'VALID_WITH_WARNINGS'
  } else {
    verdict = 'VALID'
  }

  // 7. Post-failure read-only heuristic hints (ONLY when INVALID; never alter verdict).
  if (verdict === 'INVALID') {
    const probeHints = await runFailureHints({
      headers: input.headers,
      rawBody: input.rawBody,
      webhookId,
      webhookTimestamp,
      rawSignatureHeaders: signatureValues,
      tokens,
      keys: input.keys,
      decodedKeys,
      secondsFromMilliseconds,
    })
    hints = [...pendingHints, ...probeHints]
  }

  return {
    verdict,
    rotationState,
    extracted: {
      webhookId,
      webhookTimestamp,
      webhookSignature: combinedSignature,
    },
    tokens,
    keys: keyDiagnostics,
    matrix,
    skew,
    diagnostics,
    hints,
  }
}
