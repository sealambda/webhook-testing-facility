export type Verdict = 'VALID' | 'VALID_WITH_WARNINGS' | 'INVALID' | 'UNVERIFIED_NO_KEYS'

export type Severity = 'ERROR' | 'WARN' | 'HINT'

export type KeyStatus = 'active' | 'retiring' | 'staged'

/** The signature version that a key checks: HMAC-SHA256 is `v1`, and Ed25519 is `v1a`. */
export type KeyScheme = 'v1' | 'v1a'

export type RotationState =
  'NONE' | 'SINGLE_ACTIVE' | 'DUAL_ROTATION_HEALTHY' | 'RETIRING_ONLY' | 'STAGED_READY'

export interface LocalKey {
  id: string
  secret: string
  status: KeyStatus
}

export interface VerifyInput {
  headers: readonly [string, string][]
  rawBody: Uint8Array
  keys: readonly LocalKey[]
  receivedAtMs?: number
  nowMs?: number
  toleranceSeconds?: number
}

export type DiagnosticCode =
  // Header extraction
  | 'MISSING_WEBHOOK_ID'
  | 'MISSING_WEBHOOK_TIMESTAMP'
  | 'MISSING_WEBHOOK_SIGNATURE'
  | 'EMPTY_WEBHOOK_ID'
  | 'DUPLICATE_WEBHOOK_ID'
  | 'DUPLICATE_WEBHOOK_TIMESTAMP'
  | 'DUPLICATE_WEBHOOK_SIGNATURE'
  // Timestamp & skew
  | 'INVALID_TIMESTAMP_FORMAT'
  | 'TIMESTAMP_NON_STRICT_FORMAT'
  | 'ARRIVAL_TIMESTAMP_EXPIRED'
  | 'ARRIVAL_TIMESTAMP_FUTURE'
  | 'REPLAY_STALENESS_WARNING'
  // Signature tokens & keys
  | 'MALFORMED_SIGNATURE_TOKEN'
  | 'UNKNOWN_SIGNATURE_VERSION'
  | 'INVALID_SIGNATURE_BASE64'
  | 'NO_V1_SIGNATURE_FOUND'
  | 'INVALID_LOCAL_KEY_FORMAT'
  | 'NO_LOCAL_KEYS_CONFIGURED'
  | 'NO_USABLE_LOCAL_KEYS'
  | 'SIGNATURE_VERIFICATION_FAILED'
  // Rotation state warnings
  | 'RETIRING_KEY_ONLY_MATCH'
  | 'STAGED_KEY_MATCHED'
  // Post-failure read-only hints (never flip verdict)
  | 'TIMESTAMP_MILLISECONDS_DETECTED'
  | 'KEY_ENCODING_LITERAL_UTF8_HINT'
  | 'BODY_RESERIALIZED_HINT'
  | 'BODY_WHITESPACE_MISMATCH_HINT'
  | 'SIGNATURE_HEX_ENCODING_HINT'
  | 'SIGNATURE_BASE64URL_OR_UNPADDED_HINT'
  | 'SIGNATURE_WRONG_PREFIX_HINT'
  | 'SIGNED_WITHOUT_METADATA_HINT'
  | 'SIGNED_CONTENT_FORMAT_HINT'
  | 'SIGNATURE_COMMA_DELIMITED_SUSPECTED'
  | 'LEGACY_SVIX_HEADERS_DETECTED'

export interface Diagnostic {
  code: DiagnosticCode
  severity: Severity
  message: string
  details?: Record<string, string | number | boolean>
}

export interface ParsedSignatureToken {
  index: number
  raw: string
  version: string
  value: string
  supported: boolean
  validBase64: boolean
}

export interface MatrixCell {
  tokenIndex: number
  tokenVersion: string
  keyId: string
  keyStatus: KeyStatus
  matched: boolean
  reason?: string
}

export interface SkewEvaluation {
  timestampSeconds: number | null
  toleranceSeconds: number
  arrivalSkewSeconds: number | null
  arrivalWithinTolerance: boolean | null
  liveSkewSeconds: number | null
  liveWithinTolerance: boolean | null
}

export interface KeyDiagnostic {
  id: string
  status: KeyStatus
  valid: boolean
  /** Absent for a key that is not valid. */
  scheme?: KeyScheme
  byteLength?: number
  error?: string
}

export interface VerificationResult {
  verdict: Verdict
  rotationState: RotationState
  extracted: {
    webhookId: string | null
    webhookTimestamp: string | null
    webhookSignature: string | null
  }
  tokens: ParsedSignatureToken[]
  keys: KeyDiagnostic[]
  matrix: MatrixCell[]
  skew: SkewEvaluation
  diagnostics: Diagnostic[]
  hints: Diagnostic[]
}
