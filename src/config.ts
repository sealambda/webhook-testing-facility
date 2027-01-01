import { BIN_ID_RE } from './api.ts'
import type { KeyStatus, LocalKey } from './verify/types.ts'

export const DEFAULT_BIN_ID = 'default'
const DEFAULT_MAX_BODY_BYTES = 1_048_576 // 1 MiB
// A Durable Object row holds at most 8 MB: the body, the headers and the verification report.
const MAX_BODY_BYTES_LIMIT = 7 * 1_048_576
const DEFAULT_MAX_EVENTS = 1_000
const DEFAULT_RETENTION_DAYS = 14
export const MAX_RESPONSE_DELAY_MS = 5_000
export const MAX_EVENTS_LIMIT = 10_000
export const MAX_RETENTION_DAYS = 90

/** A team name of Cloudflare Access is one DNS label, so this never names another host. */
const CF_ACCESS_TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/
export const VALID_KEY_STATUSES = new Set<KeyStatus>(['active', 'retiring', 'staged'])

type Env = Cloudflare.Env

interface RawFacilityEntry {
  ingest_token?: string
  read_token?: string
  signing_secrets?: unknown
}

export interface CfAccessConfig {
  /** `<team>.cloudflareaccess.com`, without a scheme. */
  teamDomain: string
  audiences: string[]
}

export interface FacilityCredentials {
  binId: string
  ingestToken: string
  /** The token before the last replacement, if the operator chose to keep it for a while. */
  oldIngestToken: { token: string; expiresAt: number } | null
  readToken: string
  keys: LocalKey[]
}

/** What the inspector saved for a bin. Each value wins over the secret of the Worker. */
export type SavedCredentials = Partial<
  Pick<FacilityCredentials, 'ingestToken' | 'oldIngestToken' | 'keys'>
>

export function isValidBinId(binId: string): boolean {
  return BIN_ID_RE.test(binId)
}

function parseBooleanFlag(raw?: string, fallback = false): boolean {
  if (!raw) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  return fallback
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (!/^[0-9]+$/.test(trimmed)) return fallback
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback
  return value
}

function normalizeKeyStatus(raw: unknown): KeyStatus {
  if (typeof raw === 'string' && VALID_KEY_STATUSES.has(raw as KeyStatus)) {
    return raw as KeyStatus
  }
  return 'active'
}

function parseKeysArray(items: readonly unknown[]): LocalKey[] {
  const keys: LocalKey[] = []
  items.forEach((item, index) => {
    if (typeof item === 'string') {
      const secret = item.trim()
      if (secret.length > 0) {
        keys.push({
          id: `key-${index + 1}`,
          status: index === 0 ? 'active' : 'retiring',
          secret,
        })
      }
      return
    }
    if (typeof item === 'object' && item !== null) {
      const obj = item as { id?: unknown; status?: unknown; secret?: unknown }
      const secret = typeof obj.secret === 'string' ? obj.secret.trim() : ''
      if (secret.length === 0) return
      const id =
        typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : `key-${index + 1}`
      keys.push({
        id,
        status: normalizeKeyStatus(obj.status),
        secret,
      })
    }
  })
  return keys
}

/**
 * Parses SIGNING_SECRETS from:
 * - JSON array of LocalKey objects (`[{ id, status, secret }]`)
 * - JSON array of `whsec_...` strings
 * - Comma-separated list (`whsec_...` or `active:whsec_...` / `retiring:whsec_...` / `staged:whsec_...`)
 *
 * Never throws and never exposes raw secrets in error messages.
 */
function parseSigningSecrets(raw?: string | unknown): LocalKey[] {
  if (raw === undefined || raw === null) return []
  if (Array.isArray(raw)) return parseKeysArray(raw)
  if (typeof raw !== 'string') return []

  const trimmed = raw.trim()
  if (trimmed.length === 0) return []

  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parseKeysArray(parsed)
      return []
    } catch {
      return []
    }
  }

  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  return parts.map((part, index) => {
    const colonIdx = part.indexOf(':')
    if (colonIdx > 0) {
      const prefix = part.slice(0, colonIdx).trim().toLowerCase()
      if (VALID_KEY_STATUSES.has(prefix as KeyStatus)) {
        const secret = part.slice(colonIdx + 1).trim()
        return {
          id: `key-${index + 1}`,
          status: prefix as KeyStatus,
          secret,
        }
      }
    }
    return {
      id: `key-${index + 1}`,
      status: index === 0 ? 'active' : 'retiring',
      secret: part,
    }
  })
}

function parseFacilitiesMap(raw?: string): Record<string, RawFacilityEntry> | null {
  if (!raw || raw.trim().length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, RawFacilityEntry>
  } catch {
    return null
  }
}

/** The facilities that FACILITIES_JSON names. */
export function listConfiguredBins(env: Env): string[] {
  return Object.keys(parseFacilitiesMap(env.FACILITIES_JSON) ?? {}).filter(isValidBinId)
}

export function resolveFacilityCredentials(env: Env, binId: string): FacilityCredentials {
  const facilities = parseFacilitiesMap(env.FACILITIES_JSON)
  if (facilities && Object.hasOwn(facilities, binId)) {
    const entry = facilities[binId]
    return {
      binId,
      ingestToken: typeof entry?.ingest_token === 'string' ? entry.ingest_token : '',
      oldIngestToken: null,
      readToken: typeof entry?.read_token === 'string' ? entry.read_token : '',
      keys: parseSigningSecrets(entry?.signing_secrets),
    }
  }

  return {
    binId,
    ingestToken: typeof env.INGEST_TOKEN === 'string' ? env.INGEST_TOKEN : '',
    oldIngestToken: null,
    readToken: typeof env.READ_TOKEN === 'string' ? env.READ_TOKEN : '',
    keys: parseSigningSecrets(env.SIGNING_SECRETS),
  }
}

/** Null unless every part is valid, so an incomplete configuration never lets anybody in. */
function parseCfAccess(env: Env): CfAccessConfig | null {
  if (!parseBooleanFlag(env.ALLOW_CF_ACCESS_AUTH)) return null
  const teamDomain = (env.CF_ACCESS_TEAM_DOMAIN ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '')
  const audiences = (env.CF_ACCESS_AUD ?? '')
    .split(',')
    .map((aud) => aud.trim())
    .filter((aud) => aud.length > 0)
  return CF_ACCESS_TEAM_DOMAIN_RE.test(teamDomain) && audiences.length > 0
    ? { teamDomain, audiences }
    : null
}

export function getEnvDefaults(env: Env): {
  maxBodyBytes: number
  strictReject: boolean
  defaultMaxEvents: number
  defaultRetentionDays: number
  cfAccess: CfAccessConfig | null
  allowCfAccessAuth: boolean
} {
  const cfAccess = parseCfAccess(env)
  return {
    maxBodyBytes: parsePositiveInt(
      env.MAX_BODY_BYTES,
      DEFAULT_MAX_BODY_BYTES,
      1024,
      MAX_BODY_BYTES_LIMIT,
    ),
    strictReject: parseBooleanFlag(env.STRICT_REJECT, false),
    defaultMaxEvents: parsePositiveInt(
      env.DEFAULT_MAX_EVENTS,
      DEFAULT_MAX_EVENTS,
      1,
      MAX_EVENTS_LIMIT,
    ),
    defaultRetentionDays: parsePositiveInt(
      env.DEFAULT_RETENTION_DAYS,
      DEFAULT_RETENTION_DAYS,
      1,
      MAX_RETENTION_DAYS,
    ),
    cfAccess,
    allowCfAccessAuth: cfAccess !== null,
  }
}
