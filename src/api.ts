import type {
  DiagnosticCode,
  KeyScheme,
  KeyStatus,
  Verdict,
  VerificationResult,
} from './verify/types.ts'

/** The JSON contract of `/api/*`, shared by the Worker and the inspector page. */

export const BIN_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

export const ALLOWED_CHAOS_STATUSES = [200, 202, 204, 400, 401, 429, 500, 503] as const

export type AllowedChaosStatus = (typeof ALLOWED_CHAOS_STATUSES)[number]

export interface FacilityConfig {
  bin_id: string
  chaos_status: AllowedChaosStatus
  response_delay_ms: number
  strict_reject: boolean
  max_events: number
  retention_days: number
  created_at: number
  updated_at: number
}

export interface RetryChainAttempt {
  event_id: string
  seq: number
  attempt_number: number
  received_at: number
  backoff_delta_ms: number | null
  webhook_timestamp: string | null
  stale_timestamp_reused: boolean
  response_status: number
  verdict: Verdict
}

export interface RetryChainSummary {
  webhook_id: string
  total_attempts: number
  first_received_at: number
  latest_received_at: number
  has_stale_timestamp_reuse: boolean
  attempts: RetryChainAttempt[]
}

export interface EventSummary {
  seq: number
  event_id: string
  received_at: number
  http_method: string
  body_bytes: number
  response_status: number
  webhook_id: string | null
  webhook_timestamp: string | null
  sig_status: Verdict
  rotation_state: VerificationResult['rotationState']
  arrival_skew_seconds: number | null
  hint_count: number
  /** The diagnostic that explains the verdict best, or null for `VALID`. */
  cause: DiagnosticCode | null
  enc_mode: string
  retry: {
    attempt_number: number
    total_attempts: number
    backoff_delta_ms: number | null
    stale_timestamp_reused: boolean
  } | null
}

export interface EventDetail {
  seq: number
  event_id: string
  received_at: number
  http_method: string
  body_bytes: number
  response_status: number
  webhook_id: string | null
  webhook_timestamp: string | null
  sig_status: Verdict
  enc_mode: string
  ephemeral_pub_b64: string | null
  iv_b64: string | null
  headers: [string, string][]
  raw_body_b64: string
  raw_body_utf8: string
  is_valid_utf8: boolean
  verification: VerificationResult
  retry_chain: RetryChainSummary | null
}

export interface ListEventsResponse {
  bin_id: string
  events: EventSummary[]
  retry_chains: RetryChainSummary[]
  /** The highest `seq` of the facility, whatever the filters are. */
  latest_seq: number
  /** Whether more events match in the direction of this page. */
  has_more: boolean
}

export interface FacilityConfigResponse extends FacilityConfig {
  /** Null until somebody creates one. Whoever can read the events may also see it. */
  ingest_token: string | null
  /** While the ingest token before this one still works. Nobody can read that token. */
  old_ingest_token_expires_at: number | null
  /** `scheme` is absent for a key that cannot verify anything. */
  configured_keys: { id: string; status: KeyStatus; scheme?: KeyScheme }[]
}

/** One entry of `PUT /api/keys`. */
export interface KeyUpdate {
  id: string
  status: KeyStatus
  /** Without it, the key with this id keeps its secret, because the API never returns one. */
  secret?: string
}

export interface TestWebhookResponse {
  event_id: string
  verdict: Verdict
}

/** One batch of `PUT /api/events/verification`. */
export interface ReverifyResponse {
  checked: number
  /** How many of them have another verdict than before. */
  changed: number
  /** The `after_seq` of the next batch, or null after the last one. */
  next_after_seq: number | null
}

export interface FacilitiesResponse {
  /** Only the bins that the token of the request can read. */
  bins: string[]
}

export type AuthMethod = 'bearer' | 'cf_access' | 'none'

export interface AuthStatus {
  bin_id: string
  authorized: boolean
  auth_method: AuthMethod
  cf_access_enabled: boolean
  read_token_configured: boolean
}
