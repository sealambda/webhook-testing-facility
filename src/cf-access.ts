import type { CfAccessConfig } from './config.ts'
import { decodeBase64Url, decodeUtf8, encodeUtf8 } from './verify/base64.ts'

const CLOCK_LEEWAY_SECONDS = 60
const JWKS_TTL_SECONDS = 600
/** How often an unknown key ID may reload the keys, so that made-up IDs cannot cause many requests. */
const JWKS_MIN_REFRESH_SECONDS = 60
const JWKS_TIMEOUT_MS = 5_000
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }

/** The signing keys of each team domain, for as long as this isolate lives. */
const jwksCache = new Map<string, { fetchedAt: number; keys: Map<string, CryptoKey> }>()

function decodeJsonObject(part: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(part)
  if (!bytes) return null
  try {
    const value: unknown = JSON.parse(decodeUtf8(bytes).text)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function fetchKeys(teamDomain: string): Promise<Map<string, CryptoKey> | null> {
  try {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      // A redirect could lead to another host.
      redirect: 'manual',
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const jwks = (await res.json()) as { keys: { kid?: unknown; kty?: unknown }[] }
    const keys = new Map<string, CryptoKey>()
    for (const jwk of jwks.keys) {
      if (typeof jwk.kid !== 'string' || jwk.kty !== 'RSA') continue
      keys.set(
        jwk.kid,
        await crypto.subtle.importKey('jwk', jwk as JsonWebKey, RS256, false, ['verify']),
      )
    }
    return keys
  } catch {
    return null
  }
}

async function findKey(teamDomain: string, kid: string, nowSec: number): Promise<CryptoKey | null> {
  const cached = jwksCache.get(teamDomain)
  const age = cached ? nowSec - cached.fetchedAt : Number.POSITIVE_INFINITY
  if (cached && age < JWKS_TTL_SECONDS) {
    const key = cached.keys.get(kid)
    if (key || age < JWKS_MIN_REFRESH_SECONDS) return key ?? null
  }
  const keys = await fetchKeys(teamDomain)
  if (!keys) return null
  jwksCache.set(teamDomain, { fetchedAt: nowSec, keys })
  return keys.get(kid) ?? null
}

function areClaimsValid(
  claims: Record<string, unknown>,
  { teamDomain, audiences }: CfAccessConfig,
  nowSec: number,
): boolean {
  const { iss, aud, exp, nbf } = claims
  const tokenAudiences: unknown[] = Array.isArray(aud) ? aud : [aud]
  return (
    iss === `https://${teamDomain}` &&
    tokenAudiences.some((value) => typeof value === 'string' && audiences.includes(value)) &&
    typeof exp === 'number' &&
    nowSec < exp + CLOCK_LEEWAY_SECONDS &&
    (nbf === undefined || (typeof nbf === 'number' && nowSec + CLOCK_LEEWAY_SECONDS >= nbf))
  )
}

/**
 * Whether Cloudflare Access issued this JWT for one of the configured applications. Any problem,
 * also one with loading the keys, makes it false.
 */
export async function verifyCfAccessJwt(
  token: string,
  config: CfAccessConfig,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parts = token.split('.')
  const [headerPart = '', payloadPart = '', signaturePart = ''] = parts
  if (parts.length !== 3) return false
  const header = decodeJsonObject(headerPart)
  const claims = decodeJsonObject(payloadPart)
  const signature = decodeBase64Url(signaturePart)
  if (!header || !claims || !signature) return false

  // The algorithm comes from here and never from the token, which could ask for `none` or HMAC.
  const { alg, kid } = header
  if (alg !== 'RS256' || typeof kid !== 'string' || kid.length === 0) return false
  // Before the keys, so that a token for another application causes no request.
  if (!areClaimsValid(claims, config, nowSec)) return false

  const key = await findKey(config.teamDomain, kid, nowSec)
  if (!key) return false
  const content = encodeUtf8(`${headerPart}.${payloadPart}`)
  return crypto.subtle.verify(RS256, key, signature.slice(), content.slice())
}
