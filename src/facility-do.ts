import { DurableObject } from 'cloudflare:workers'
import {
  ALLOWED_CHAOS_STATUSES,
  type AllowedChaosStatus,
  type EventDetail,
  type EventSummary,
  type FacilityConfig,
  type ListEventsResponse,
  type RetryChainAttempt,
  type RetryChainSummary,
  type ReverifyResponse,
} from './api.ts'
import {
  DEFAULT_BIN_ID,
  getEnvDefaults,
  MAX_EVENTS_LIMIT,
  MAX_RESPONSE_DELAY_MS,
  MAX_RETENTION_DAYS,
  type SavedCredentials,
  VALID_KEY_STATUSES,
} from './config.ts'
import { decodeUtf8, encodeBase64 } from './verify/base64.ts'
import { findCause } from './verify/cause.ts'
import { evaluateSkew, verifyWebhook } from './verify/engine.ts'
import { decodeKeyMaterial } from './verify/keys.ts'
import type { KeyStatus, LocalKey, Verdict, VerificationResult } from './verify/types.ts'

const MS_PER_DAY = 86_400_000
const BIN_KEY_PREFIX = 'bin:'
const CREDENTIALS_KEY_PREFIX = 'credentials:'
const MAX_KEYS = 10
const MAX_KEY_ID_LENGTH = 64
// One request verifies at most this much, because the Free plan limits the CPU time of a request.
const REVERIFY_MAX_EVENTS = 50
const REVERIFY_MAX_BYTES = 4 * 1_048_576
// shortcut: bins beyond this are not listed, page the list when somebody has more.
const MAX_LISTED_BINS = 200
const ALLOWED_CHAOS_SET = new Set<number>(ALLOWED_CHAOS_STATUSES)

export interface FacilityConfigPatch {
  chaos_status?: unknown
  response_delay_ms?: unknown
  strict_reject?: unknown
  max_events?: unknown
  retention_days?: unknown
}

export interface IngestEventInput {
  binId: string
  eventId: string
  receivedAt: number
  httpMethod: string
  headers: [string, string][]
  rawBody: Uint8Array
  verification: VerificationResult
}

export interface IngestEventResult {
  event_id: string
  seq: number
  received_at: number
  response_status: number
  response_delay_ms: number
  verdict: Verdict
}

export interface ListEventsQuery {
  binId: string
  sinceSeq: number | undefined
  beforeSeq: number | undefined
  limit: number | undefined
  webhookId: string | undefined
  webhookIdContains: string | undefined
  sigStatus: Verdict | undefined
}

interface FacilityMetaRow {
  bin_id: string
  created_at: number
  updated_at: number
  chaos_status: number
  response_delay_ms: number
  strict_reject: number
  max_events: number
  retention_days: number
}

interface EventRow {
  seq: number
  event_id: string
  received_at: number
  http_method: string
  body_bytes: number
  response_status: number
  headers_json: string
  raw_body: ArrayBuffer | Uint8Array
  verification_json: string
  webhook_id: string | null
  webhook_timestamp: string | null
  sig_status: string
  enc_mode: string
  ephemeral_pub_b64: string | null
  iv_b64: string | null
}

interface EventSummaryRow {
  seq: number
  event_id: string
  received_at: number
  http_method: string
  body_bytes: number
  response_status: number
  verification_json: string
  webhook_id: string | null
  webhook_timestamp: string | null
  sig_status: string
  enc_mode: string
}

interface RetryRow {
  seq: number
  event_id: string
  received_at: number
  webhook_id: string
  webhook_timestamp: string | null
  response_status: number
  sig_status: string
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigValidationError'
  }
}

export function validateConfigPatch(raw: unknown): {
  chaos_status?: AllowedChaosStatus
  response_delay_ms?: number
  strict_reject?: boolean
  max_events?: number
  retention_days?: number
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigValidationError('Config patch must be a JSON object.')
  }
  const obj = raw as FacilityConfigPatch
  const out: {
    chaos_status?: AllowedChaosStatus
    response_delay_ms?: number
    strict_reject?: boolean
    max_events?: number
    retention_days?: number
  } = {}

  if (obj.chaos_status !== undefined) {
    if (
      typeof obj.chaos_status !== 'number' ||
      !Number.isInteger(obj.chaos_status) ||
      !ALLOWED_CHAOS_SET.has(obj.chaos_status)
    ) {
      throw new ConfigValidationError(
        `chaos_status must be one of: ${ALLOWED_CHAOS_STATUSES.join(', ')}.`,
      )
    }
    out.chaos_status = obj.chaos_status as AllowedChaosStatus
  }

  if (obj.response_delay_ms !== undefined) {
    if (
      typeof obj.response_delay_ms !== 'number' ||
      !Number.isInteger(obj.response_delay_ms) ||
      obj.response_delay_ms < 0 ||
      obj.response_delay_ms > MAX_RESPONSE_DELAY_MS
    ) {
      throw new ConfigValidationError(
        `response_delay_ms must be an integer between 0 and ${MAX_RESPONSE_DELAY_MS}.`,
      )
    }
    out.response_delay_ms = obj.response_delay_ms
  }

  if (obj.strict_reject !== undefined) {
    if (typeof obj.strict_reject !== 'boolean') {
      throw new ConfigValidationError('strict_reject must be a boolean.')
    }
    out.strict_reject = obj.strict_reject
  }

  if (obj.max_events !== undefined) {
    if (
      typeof obj.max_events !== 'number' ||
      !Number.isInteger(obj.max_events) ||
      obj.max_events < 1 ||
      obj.max_events > MAX_EVENTS_LIMIT
    ) {
      throw new ConfigValidationError(
        `max_events must be an integer between 1 and ${MAX_EVENTS_LIMIT}.`,
      )
    }
    out.max_events = obj.max_events
  }

  if (obj.retention_days !== undefined) {
    if (
      typeof obj.retention_days !== 'number' ||
      !Number.isInteger(obj.retention_days) ||
      obj.retention_days < 1 ||
      obj.retention_days > MAX_RETENTION_DAYS
    ) {
      throw new ConfigValidationError(
        `retention_days must be an integer between 1 and ${MAX_RETENTION_DAYS}.`,
      )
    }
    out.retention_days = obj.retention_days
  }

  return out
}

/**
 * Checks a whole new list of keys. A key without a `secret` keeps the one that `current` has for its
 * id, unless two keys share the id. No message contains a secret.
 */
export function validateKeys(raw: unknown, current: readonly LocalKey[]): LocalKey[] {
  if (!Array.isArray(raw) || raw.length > MAX_KEYS) {
    throw new ConfigValidationError(`Keys must be a JSON array with at most ${MAX_KEYS} keys.`)
  }
  const ids = new Set<string>()
  return raw.map((item: unknown) => {
    const entry = (item ?? {}) as { id?: unknown; status?: unknown; secret?: unknown }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (id.length === 0 || id.length > MAX_KEY_ID_LENGTH || ids.has(id)) {
      throw new ConfigValidationError(
        `Each key needs its own id of 1 to ${MAX_KEY_ID_LENGTH} characters.`,
      )
    }
    ids.add(id)
    if (!VALID_KEY_STATUSES.has(entry.status as KeyStatus)) {
      throw new ConfigValidationError(
        `The status of key "${id}" must be one of: ${[...VALID_KEY_STATUSES].join(', ')}.`,
      )
    }
    const saved = current.filter((key) => key.id === id)
    const secret = entry.secret ?? (saved.length === 1 ? saved[0]?.secret : undefined)
    const trimmed = typeof secret === 'string' ? secret.trim() : ''
    if (!decodeKeyMaterial(trimmed)) {
      throw new ConfigValidationError(
        `The secret of key "${id}" must be "whsec_" followed by standard Base64, or "whpk_" followed by an Ed25519 public key in standard Base64.`,
      )
    }
    return { id, status: entry.status as KeyStatus, secret: trimmed }
  })
}

function buildRetryChainSummary(
  webhookId: string,
  rowsAsc: readonly RetryRow[],
): RetryChainSummary {
  const seenTimestamps = new Set<string>()
  let hasStaleReuse = false
  const attempts: RetryChainAttempt[] = []

  for (const [i, row] of rowsAsc.entries()) {
    const prev = rowsAsc[i - 1]
    const backoffDeltaMs = prev ? row.received_at - prev.received_at : null
    const ts = row.webhook_timestamp
    const staleReused = i > 0 && ts !== null && seenTimestamps.has(ts)
    if (staleReused) hasStaleReuse = true
    if (ts !== null) seenTimestamps.add(ts)

    attempts.push({
      event_id: row.event_id,
      seq: row.seq,
      attempt_number: i + 1,
      received_at: row.received_at,
      backoff_delta_ms: backoffDeltaMs,
      webhook_timestamp: ts,
      stale_timestamp_reused: staleReused,
      response_status: row.response_status,
      verdict: row.sig_status as Verdict,
    })
  }

  return {
    webhook_id: webhookId,
    total_attempts: attempts.length,
    first_received_at: attempts[0]?.received_at ?? 0,
    latest_received_at: attempts[attempts.length - 1]?.received_at ?? 0,
    has_stale_timestamp_reuse: hasStaleReuse,
    attempts,
  }
}

function metaToConfig(row: FacilityMetaRow): FacilityConfig {
  return {
    bin_id: row.bin_id,
    chaos_status: (ALLOWED_CHAOS_SET.has(row.chaos_status)
      ? row.chaos_status
      : 200) as AllowedChaosStatus,
    response_delay_ms: row.response_delay_ms,
    strict_reject: row.strict_reject === 1,
    max_events: row.max_events,
    retention_days: row.retention_days,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function toUint8Array(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value)
}

export class FacilityDO extends DurableObject {
  private readonly sql: SqlStorage
  private schemaReady = false

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
  }

  /**
   * Not in the constructor, because the registry needs no tables. Call it outside a transaction: a
   * rollback would take the tables away again.
   */
  private ensureSchema(): void {
    if (this.schemaReady) return
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS facility_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        bin_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        chaos_status INTEGER NOT NULL DEFAULT 200,
        response_delay_ms INTEGER NOT NULL DEFAULT 0,
        strict_reject INTEGER NOT NULL DEFAULT 0,
        max_events INTEGER NOT NULL DEFAULT 1000,
        retention_days INTEGER NOT NULL DEFAULT 14
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        received_at INTEGER NOT NULL,
        http_method TEXT NOT NULL,
        body_bytes INTEGER NOT NULL,
        response_status INTEGER NOT NULL,
        headers_json TEXT NOT NULL,
        raw_body BLOB NOT NULL,
        verification_json TEXT NOT NULL,
        webhook_id TEXT,
        webhook_timestamp TEXT,
        sig_status TEXT NOT NULL,
        enc_mode TEXT NOT NULL DEFAULT 'plaintext',
        ephemeral_pub_b64 TEXT,
        iv_b64 TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_events_received_at ON events(received_at);
      CREATE INDEX IF NOT EXISTS idx_events_webhook_id ON events(webhook_id);
      CREATE INDEX IF NOT EXISTS idx_events_sig_status ON events(sig_status);
    `)
    this.schemaReady = true
  }

  private getOrInitMeta(binId: string): FacilityMetaRow {
    this.ensureSchema()
    const existing = this.sql
      .exec('SELECT * FROM facility_meta WHERE id = 1')
      .toArray() as unknown as FacilityMetaRow[]
    if (existing.length > 0 && existing[0]) {
      return existing[0]
    }
    const defaults = getEnvDefaults(this.env)
    const now = Date.now()
    this.sql.exec(
      `INSERT INTO facility_meta (
         id, bin_id, created_at, updated_at,
         chaos_status, response_delay_ms, strict_reject,
         max_events, retention_days
       ) VALUES (1, ?, ?, ?, 200, 0, ?, ?, ?)`,
      binId || DEFAULT_BIN_ID,
      now,
      now,
      defaults.strictReject ? 1 : 0,
      defaults.defaultMaxEvents,
      defaults.defaultRetentionDays,
    )
    return {
      bin_id: binId || DEFAULT_BIN_ID,
      created_at: now,
      updated_at: now,
      chaos_status: 200,
      response_delay_ms: 0,
      strict_reject: defaults.strictReject ? 1 : 0,
      max_events: defaults.defaultMaxEvents,
      retention_days: defaults.defaultRetentionDays,
    }
  }

  private pruneRingBuffer(maxEvents: number): void {
    // A range on the primary key: `NOT IN` would read every kept row on each ingest, and the Free
    // Tier limits the rows read per day.
    this.sql.exec('DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events) - ?', maxEvents)
  }

  private async syncRetentionAlarm(retentionDays: number): Promise<void> {
    const rows = this.sql
      .exec('SELECT MIN(received_at) AS oldest FROM events')
      .toArray() as unknown as { oldest: number | null }[]
    const oldest = rows[0]?.oldest ?? null
    if (oldest === null) {
      await this.ctx.storage.deleteAlarm()
      return
    }
    const nextRun = Math.max(Date.now() + 1_000, oldest + retentionDays * MS_PER_DAY)
    const existing = await this.ctx.storage.getAlarm()
    if (existing === null || nextRun < existing) {
      await this.ctx.storage.setAlarm(nextRun)
    }
  }

  private async rescheduleRetentionAlarmExact(retentionDays: number): Promise<void> {
    const rows = this.sql
      .exec('SELECT MIN(received_at) AS oldest FROM events')
      .toArray() as unknown as { oldest: number | null }[]
    const oldest = rows[0]?.oldest ?? null
    if (oldest === null) {
      await this.ctx.storage.deleteAlarm()
      return
    }
    const nextRun = Math.max(Date.now() + 1_000, oldest + retentionDays * MS_PER_DAY)
    await this.ctx.storage.setAlarm(nextRun)
  }

  // Only the registry object of src/index.ts uses the methods from here to `removeBin`.

  async registerBin(binId: string): Promise<void> {
    await this.ctx.storage.put(BIN_KEY_PREFIX + binId, true)
  }

  async listBins(): Promise<string[]> {
    const bins = await this.ctx.storage.list({ prefix: BIN_KEY_PREFIX, limit: MAX_LISTED_BINS })
    return [...bins.keys()].map((key) => key.slice(BIN_KEY_PREFIX.length))
  }

  /** A bin that exists keeps its ingest token, or its sender would get 401. */
  async createBin(binId: string, ingestToken: string): Promise<void> {
    if (await this.ctx.storage.get(BIN_KEY_PREFIX + binId)) return
    await this.saveCredentials(binId, { ingestToken })
  }

  async getBin(binId: string): Promise<{ registered: boolean; credentials: SavedCredentials }> {
    const credentialsKey = CREDENTIALS_KEY_PREFIX + binId
    const saved = await this.ctx.storage.get<unknown>([BIN_KEY_PREFIX + binId, credentialsKey])
    return {
      registered: saved.has(BIN_KEY_PREFIX + binId),
      credentials: (saved.get(credentialsKey) as SavedCredentials | undefined) ?? {},
    }
  }

  /** Without `register`, the bin is not listed. */
  async saveCredentials(binId: string, patch: SavedCredentials, register = true): Promise<void> {
    const { credentials } = await this.getBin(binId)
    await this.ctx.storage.put({
      ...(register && { [BIN_KEY_PREFIX + binId]: true }),
      [CREDENTIALS_KEY_PREFIX + binId]: { ...credentials, ...patch },
    })
  }

  async removeBin(binId: string): Promise<void> {
    await this.ctx.storage.delete([BIN_KEY_PREFIX + binId, CREDENTIALS_KEY_PREFIX + binId])
  }

  async ingestEvent(input: IngestEventInput): Promise<IngestEventResult> {
    this.ensureSchema()
    const rawBodyCopy = input.rawBody.slice()
    const txResult = this.ctx.storage.transactionSync(() => {
      const meta = this.getOrInitMeta(input.binId)
      const responseStatus =
        meta.strict_reject === 1 && input.verification.verdict === 'INVALID'
          ? 401
          : meta.chaos_status

      const inserted = this.sql
        .exec(
          `INSERT INTO events (
             event_id, received_at, http_method, body_bytes,
             response_status, headers_json, raw_body, verification_json,
             webhook_id, webhook_timestamp, sig_status, enc_mode
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plaintext')
           RETURNING seq`,
          input.eventId,
          input.receivedAt,
          input.httpMethod,
          rawBodyCopy.byteLength,
          responseStatus,
          JSON.stringify(input.headers),
          rawBodyCopy,
          JSON.stringify(input.verification),
          input.verification.extracted.webhookId,
          input.verification.extracted.webhookTimestamp,
          input.verification.verdict,
        )
        .toArray() as unknown as { seq: number }[]

      const seq = inserted[0]?.seq ?? 0
      this.pruneRingBuffer(meta.max_events)

      return {
        seq,
        responseStatus,
        responseDelayMs: meta.response_delay_ms,
        retentionDays: meta.retention_days,
      }
    })

    await this.syncRetentionAlarm(txResult.retentionDays)

    return {
      event_id: input.eventId,
      seq: txResult.seq,
      received_at: input.receivedAt,
      response_status: txResult.responseStatus,
      response_delay_ms: txResult.responseDelayMs,
      verdict: input.verification.verdict,
    }
  }

  async listEvents(query: ListEventsQuery): Promise<ListEventsResponse> {
    this.ensureSchema()
    const meta = this.getOrInitMeta(query.binId)
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)

    const conditions: string[] = []
    const params: (string | number)[] = []

    if (query.sinceSeq !== undefined && Number.isFinite(query.sinceSeq)) {
      conditions.push('seq > ?')
      params.push(query.sinceSeq)
    }
    if (query.beforeSeq !== undefined) {
      conditions.push('seq < ?')
      params.push(query.beforeSeq)
    }
    if (query.webhookId !== undefined && query.webhookId.length > 0) {
      conditions.push('webhook_id = ?')
      params.push(query.webhookId)
    }
    if (query.webhookIdContains) {
      // Not LIKE: `_` is one of its wildcards, and every `msg_...` id has it.
      conditions.push('instr(webhook_id, ?) > 0')
      params.push(query.webhookIdContains)
    }
    if (query.sigStatus !== undefined) {
      conditions.push('sig_status = ?')
      params.push(query.sigStatus)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const orderDirection = query.sinceSeq !== undefined ? 'ASC' : 'DESC'

    const rows = this.sql
      .exec(
        `SELECT seq, event_id, received_at, http_method, body_bytes,
                response_status, verification_json, webhook_id,
                webhook_timestamp, sig_status, enc_mode
         FROM events
         ${whereClause}
         ORDER BY seq ${orderDirection}
         LIMIT ?`,
        ...params,
        // One more than asked for, which only says whether another page exists.
        limit + 1,
      )
      .toArray() as unknown as EventSummaryRow[]
    const hasMore = rows.length > limit
    if (hasMore) rows.pop()

    const latestRow = this.sql
      .exec('SELECT MAX(seq) AS latest_seq FROM events')
      .toArray() as unknown as { latest_seq: number | null }[]
    const latestSeq = latestRow[0]?.latest_seq ?? 0

    // Correlate retry chains for all webhook_ids appearing in this page.
    const webhookIds = Array.from(
      new Set(rows.map((r) => r.webhook_id).filter((id): id is string => id !== null)),
    )
    const retryChainsMap = new Map<string, RetryChainSummary>()
    const attemptLookup = new Map<string, RetryChainAttempt>()

    if (webhookIds.length > 0) {
      const retryRows = this.sql
        .exec(
          `SELECT seq, event_id, received_at, webhook_id, webhook_timestamp,
                  response_status, sig_status
           FROM events
           WHERE webhook_id IN (SELECT value FROM json_each(?))
           ORDER BY received_at ASC, seq ASC`,
          // One JSON parameter, because a query binds at most 100 and a page has up to 200 ids.
          JSON.stringify(webhookIds),
        )
        .toArray() as unknown as RetryRow[]

      const grouped = new Map<string, RetryRow[]>()
      for (const rr of retryRows) {
        const list = grouped.get(rr.webhook_id)
        if (list) list.push(rr)
        else grouped.set(rr.webhook_id, [rr])
      }

      for (const [wid, groupRows] of grouped.entries()) {
        const summary = buildRetryChainSummary(wid, groupRows)
        retryChainsMap.set(wid, summary)
        for (const attempt of summary.attempts) {
          attemptLookup.set(attempt.event_id, attempt)
        }
      }
    }

    const events: EventSummary[] = rows.map((row) => {
      const verification = JSON.parse(row.verification_json) as VerificationResult
      const chain = row.webhook_id ? retryChainsMap.get(row.webhook_id) : undefined
      const attempt = attemptLookup.get(row.event_id)

      return {
        seq: row.seq,
        event_id: row.event_id,
        received_at: row.received_at,
        http_method: row.http_method,
        body_bytes: row.body_bytes,
        response_status: row.response_status,
        webhook_id: row.webhook_id,
        webhook_timestamp: row.webhook_timestamp,
        sig_status: row.sig_status as Verdict,
        rotation_state: verification.rotationState,
        arrival_skew_seconds: verification.skew.arrivalSkewSeconds,
        hint_count: verification.hints.length,
        cause: findCause(verification)?.code ?? null,
        enc_mode: row.enc_mode,
        retry:
          chain && attempt
            ? {
                attempt_number: attempt.attempt_number,
                total_attempts: chain.total_attempts,
                backoff_delta_ms: attempt.backoff_delta_ms,
                stale_timestamp_reused: attempt.stale_timestamp_reused,
              }
            : null,
      }
    })

    return {
      bin_id: meta.bin_id,
      events,
      retry_chains: Array.from(retryChainsMap.values()),
      latest_seq: latestSeq,
      has_more: hasMore,
    }
  }

  async getEvent(eventId: string, nowMs: number): Promise<EventDetail | null> {
    this.ensureSchema()
    const rows = this.sql
      .exec('SELECT * FROM events WHERE event_id = ? LIMIT 1', eventId)
      .toArray() as unknown as EventRow[]
    const row = rows[0]
    if (!row) return null

    const rawBytes = toUint8Array(row.raw_body)
    const decoded = decodeUtf8(rawBytes)
    const headers = JSON.parse(row.headers_json) as [string, string][]
    const verification = JSON.parse(row.verification_json) as VerificationResult

    // Refresh live/replay skew against current wall clock while preserving arrival skew.
    verification.skew = evaluateSkew(
      verification.skew.timestampSeconds,
      row.received_at,
      nowMs,
      verification.skew.toleranceSeconds,
    )

    let retryChain: RetryChainSummary | null = null
    if (row.webhook_id !== null) {
      const retryRows = this.sql
        .exec(
          `SELECT seq, event_id, received_at, webhook_id, webhook_timestamp,
                  response_status, sig_status
           FROM events
           WHERE webhook_id = ?
           ORDER BY received_at ASC, seq ASC`,
          row.webhook_id,
        )
        .toArray() as unknown as RetryRow[]
      retryChain = buildRetryChainSummary(row.webhook_id, retryRows)
    }

    return {
      seq: row.seq,
      event_id: row.event_id,
      received_at: row.received_at,
      http_method: row.http_method,
      body_bytes: row.body_bytes,
      response_status: row.response_status,
      webhook_id: row.webhook_id,
      webhook_timestamp: row.webhook_timestamp,
      sig_status: row.sig_status as Verdict,
      enc_mode: row.enc_mode,
      ephemeral_pub_b64: row.ephemeral_pub_b64,
      iv_b64: row.iv_b64,
      headers,
      raw_body_b64: encodeBase64(rawBytes),
      raw_body_utf8: decoded.text,
      is_valid_utf8: decoded.valid,
      verification,
      retry_chain: retryChain,
    }
  }

  async getConfig(binId: string = DEFAULT_BIN_ID): Promise<FacilityConfig> {
    return metaToConfig(this.getOrInitMeta(binId))
  }

  async updateConfig(
    patch: FacilityConfigPatch,
    binId: string = DEFAULT_BIN_ID,
  ): Promise<FacilityConfig> {
    this.ensureSchema()
    const validated = validateConfigPatch(patch)
    const updated = this.ctx.storage.transactionSync(() => {
      const meta = this.getOrInitMeta(binId)
      const nextChaos = validated.chaos_status ?? meta.chaos_status
      const nextDelay = validated.response_delay_ms ?? meta.response_delay_ms
      const nextStrict =
        validated.strict_reject !== undefined
          ? validated.strict_reject
            ? 1
            : 0
          : meta.strict_reject
      const nextMaxEvents = validated.max_events ?? meta.max_events
      const nextRetention = validated.retention_days ?? meta.retention_days
      const now = Date.now()

      this.sql.exec(
        `UPDATE facility_meta
         SET chaos_status = ?, response_delay_ms = ?, strict_reject = ?,
             max_events = ?, retention_days = ?, updated_at = ?
         WHERE id = 1`,
        nextChaos,
        nextDelay,
        nextStrict,
        nextMaxEvents,
        nextRetention,
        now,
      )

      if (nextMaxEvents < meta.max_events) {
        this.pruneRingBuffer(nextMaxEvents)
      }

      if (nextRetention < meta.retention_days) {
        const cutoff = now - nextRetention * MS_PER_DAY
        this.sql.exec('DELETE FROM events WHERE received_at <= ?', cutoff)
      }

      return {
        bin_id: meta.bin_id,
        created_at: meta.created_at,
        updated_at: now,
        chaos_status: nextChaos,
        response_delay_ms: nextDelay,
        strict_reject: nextStrict,
        max_events: nextMaxEvents,
        retention_days: nextRetention,
      } satisfies FacilityMetaRow
    })

    if (validated.retention_days !== undefined) {
      await this.rescheduleRetentionAlarmExact(updated.retention_days)
    }

    return metaToConfig(updated)
  }

  async clearEvents(): Promise<{ deleted: number }> {
    this.ensureSchema()
    const deleted = this.ctx.storage.transactionSync(() => {
      const countRows = this.sql
        .exec('SELECT COUNT(*) AS cnt FROM events')
        .toArray() as unknown as { cnt: number }[]
      const count = countRows[0]?.cnt ?? 0
      this.sql.exec('DELETE FROM events')
      return count
    })
    await this.ctx.storage.deleteAlarm()
    return { deleted }
  }

  /** Deletes the events, the settings and the alarm of this bin. */
  async deleteBin(): Promise<void> {
    await this.ctx.storage.deleteAll()
    // This object stays in memory, and the next webhook needs the tables again.
    this.schemaReady = false
  }

  /**
   * Replaces the verdicts of one batch of events with those of `keys`. The response status stays,
   * because it is what the sender got.
   */
  async reverifyEvents(afterSeq: number, keys: LocalKey[]): Promise<ReverifyResponse> {
    this.ensureSchema()
    const batch = this.sql
      .exec(
        'SELECT seq, body_bytes FROM events WHERE seq > ? ORDER BY seq LIMIT ?',
        afterSeq,
        REVERIFY_MAX_EVENTS,
      )
      .toArray() as unknown as { seq: number; body_bytes: number }[]
    let checked = 0
    let changed = 0
    let bytes = 0
    let lastSeq = afterSeq

    for (const { seq, body_bytes } of batch) {
      bytes += body_bytes
      if (checked > 0 && bytes > REVERIFY_MAX_BYTES) break
      checked += 1
      lastSeq = seq
      const [row] = this.sql
        .exec('SELECT * FROM events WHERE seq = ?', seq)
        .toArray() as unknown as EventRow[]
      // Deleted while the event before it was verified.
      if (!row) continue

      const verification = await verifyWebhook({
        headers: JSON.parse(row.headers_json) as [string, string][],
        rawBody: toUint8Array(row.raw_body),
        keys,
        // Both clocks as on arrival, or every old event would be expired.
        receivedAtMs: row.received_at,
        nowMs: row.received_at,
      })
      const report = JSON.stringify(verification)
      // The Free plan also limits the rows written per day.
      if (report === row.verification_json) continue
      if (verification.verdict !== row.sig_status) changed += 1
      this.sql.exec(
        'UPDATE events SET verification_json = ?, sig_status = ? WHERE seq = ?',
        report,
        verification.verdict,
        seq,
      )
    }

    const isLast = checked === batch.length && batch.length < REVERIFY_MAX_EVENTS
    return { checked, changed, next_after_seq: isLast ? null : lastSeq }
  }

  override async alarm(): Promise<void> {
    this.ensureSchema()
    const meta = this.getOrInitMeta(DEFAULT_BIN_ID)
    const cutoff = Date.now() - meta.retention_days * MS_PER_DAY
    this.sql.exec('DELETE FROM events WHERE received_at <= ?', cutoff)

    const oldestRows = this.sql
      .exec('SELECT MIN(received_at) AS oldest FROM events')
      .toArray() as unknown as { oldest: number | null }[]
    const oldest = oldestRows[0]?.oldest ?? null
    if (oldest !== null) {
      const nextRun = Math.max(Date.now() + 1_000, oldest + meta.retention_days * MS_PER_DAY)
      await this.ctx.storage.setAlarm(nextRun)
    }
  }
}
