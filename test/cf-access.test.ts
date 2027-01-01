import { createExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AuthStatus, FacilitiesResponse } from '../src/api.ts'
import { verifyCfAccessJwt } from '../src/cf-access.ts'
import worker from '../src/index.ts'
import { encodeBase64, encodeUtf8 } from '../src/verify/base64.ts'
import { TEST_ISOLATED_BIN } from './constants.ts'

const AUD = 'aud-tag-of-the-inspector'
const NOW = 1_800_000_000
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }

let first: CryptoKeyPair
let second: CryptoKeyPair
beforeAll(async () => {
  const generate = async () =>
    (await crypto.subtle.generateKey(
      { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
  first = await generate()
  second = await generate()
})

const base64Url = (bytes: Uint8Array) =>
  encodeBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const jsonPart = (value: unknown) => base64Url(encodeUtf8(JSON.stringify(value)))

// The cache of keys lives as long as the isolate, so each test has its own team.
let team = 0
function nextConfig() {
  team += 1
  return { teamDomain: `team-${team}.cloudflareaccess.com`, audiences: ['other-aud', AUD] }
}

async function signJwt(
  config: { teamDomain: string },
  options: { claims?: object; header?: object; key?: CryptoKeyPair; now?: number } = {},
): Promise<string> {
  const now = options.now ?? NOW
  const header = jsonPart({ alg: 'RS256', kid: 'first', typ: 'JWT', ...options.header })
  const claims = jsonPart({
    iss: `https://${config.teamDomain}`,
    aud: [AUD],
    email: 'user@example.com',
    iat: now,
    nbf: now,
    exp: now + 3_600,
    ...options.claims,
  })
  const signature = await crypto.subtle.sign(
    RS256,
    (options.key ?? first).privateKey,
    encodeUtf8(`${header}.${claims}`).slice(),
  )
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`
}

/** Serves the public keys of `keys`, which a test can change to rotate them. */
function stubCerts(keys: Record<string, CryptoKeyPair>) {
  const stub = vi.fn(async (_url: string) =>
    Response.json({
      keys: await Promise.all(
        Object.entries(keys).map(async ([kid, { publicKey }]) => ({
          ...((await crypto.subtle.exportKey('jwk', publicKey)) as JsonWebKey),
          kid,
        })),
      ),
    }),
  )
  vi.stubGlobal('fetch', stub)
  return stub
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('verifyCfAccessJwt', () => {
  it('accepts a valid JWT, and loads the keys of the team once', async () => {
    const config = nextConfig()
    const certs = stubCerts({ first })
    expect(await verifyCfAccessJwt(await signJwt(config), config, NOW)).toBe(true)
    const single = await signJwt(config, { claims: { aud: AUD, nbf: undefined } })
    expect(await verifyCfAccessJwt(single, config, NOW)).toBe(true)
    expect(certs).toHaveBeenCalledTimes(1)
    expect(certs.mock.calls[0]?.[0]).toBe(`https://${config.teamDomain}/cdn-cgi/access/certs`)
  })

  it.each([
    ['is for another application', { aud: ['another'] }],
    ['has no audience', { aud: undefined }],
    ['has an audience that is not text', { aud: [[AUD]] }],
    ['comes from another team', { iss: 'https://evil.cloudflareaccess.com' }],
    ['has an issuer without https', { iss: 'team.cloudflareaccess.com' }],
    ['is expired', { exp: NOW - 60 }],
    ['never expires', { exp: undefined }],
    ['has an expiry that is not a number', { exp: '9999999999' }],
    ['is not valid yet', { nbf: NOW + 61 }],
    ['has a start that is not a number', { nbf: 'now' }],
  ])('refuses a JWT that %s, without any request', async (_name, claims) => {
    const config = nextConfig()
    const certs = stubCerts({ first })
    expect(await verifyCfAccessJwt(await signJwt(config, { claims }), config, NOW)).toBe(false)
    expect(certs).not.toHaveBeenCalled()
  })

  it('allows 60 seconds of clock difference', async () => {
    const config = nextConfig()
    stubCerts({ first })
    const claims = { exp: NOW - 59, nbf: NOW + 60 }
    expect(await verifyCfAccessJwt(await signJwt(config, { claims }), config, NOW)).toBe(true)
  })

  it('refuses every other algorithm and a token without a key ID', async () => {
    const config = nextConfig()
    const certs = stubCerts({ first })
    for (const header of [
      { alg: 'none' },
      { alg: 'HS256' },
      { alg: 'rs256' },
      { alg: undefined },
      { kid: '' },
      { kid: 1 },
      { kid: undefined },
    ]) {
      const token = await signJwt(config, { header })
      expect(await verifyCfAccessJwt(token, config, NOW), JSON.stringify(header)).toBe(false)
    }
    const [, claims] = (await signJwt(config)).split('.')
    const unsigned = `${jsonPart({ alg: 'none', kid: 'first' })}.${claims}.`
    expect(await verifyCfAccessJwt(unsigned, config, NOW)).toBe(false)
    expect(certs).not.toHaveBeenCalled()
  })

  it('refuses a changed payload, a signature of another key, and text that is no JWT', async () => {
    const config = nextConfig()
    stubCerts({ first })
    const [header, , signature] = (await signJwt(config)).split('.')
    const claims = (await signJwt(config, { claims: { email: 'admin@example.com' } })).split('.')[1]
    for (const token of [
      `${header}.${claims}.${signature}`,
      `${header}.${claims}.`,
      await signJwt(config, { key: second }),
      '',
      'a.b',
      'a.b.c.d',
      '!.!.!',
      `${jsonPart(null)}.${jsonPart([])}.AAAA`,
    ]) {
      expect(await verifyCfAccessJwt(token, config, NOW), token).toBe(false)
    }
  })

  it('finds a rotated key, and limits the requests that an unknown key causes', async () => {
    const config = nextConfig()
    const keys: Record<string, CryptoKeyPair> = { first }
    const certs = stubCerts(keys)
    expect(await verifyCfAccessJwt(await signJwt(config), config, NOW)).toBe(true)

    delete keys['first']
    keys['second'] = second
    const rotated = await signJwt(config, { key: second, header: { kid: 'second' } })
    expect(await verifyCfAccessJwt(rotated, config, NOW + 59)).toBe(false)
    expect(certs).toHaveBeenCalledTimes(1)
    expect(await verifyCfAccessJwt(rotated, config, NOW + 60)).toBe(true)
    expect(certs).toHaveBeenCalledTimes(2)
    // The old key is gone.
    expect(await verifyCfAccessJwt(await signJwt(config), config, NOW + 61)).toBe(false)
    expect(certs).toHaveBeenCalledTimes(2)
    expect(await verifyCfAccessJwt(rotated, config, NOW + 660)).toBe(true)
    expect(certs).toHaveBeenCalledTimes(3)
  })

  it('refuses everything while the keys cannot be loaded, and recovers', async () => {
    const config = nextConfig()
    const token = await signJwt(config)
    for (const answer of [
      async () => Promise.reject(new Error('offline')),
      async () => new Response('', { status: 500 }),
      async () => new Response(null, { status: 302, headers: { Location: 'https://evil.test' } }),
      async () => new Response('<html>'),
      async () => Response.json({}),
    ]) {
      vi.stubGlobal('fetch', vi.fn(answer))
      expect(await verifyCfAccessJwt(token, config, NOW)).toBe(false)
    }
    stubCerts({ first })
    expect(await verifyCfAccessJwt(token, config, NOW)).toBe(true)
  })
})

describe('the API behind Cloudflare Access', () => {
  const request = (
    config: { teamDomain: string },
    path: string,
    headers: Record<string, string>,
    vars: Partial<Cloudflare.Env> = {},
  ) =>
    worker.fetch(
      new Request(`https://wtf.test/api${path}`, { headers }),
      {
        ...env,
        ALLOW_CF_ACCESS_AUTH: 'true',
        CF_ACCESS_TEAM_DOMAIN: config.teamDomain,
        CF_ACCESS_AUD: AUD,
        ...vars,
      },
      createExecutionContext(),
    )
  const jwtHeader = async (config: { teamDomain: string }) => ({
    'Cf-Access-Jwt-Assertion': await signJwt(config, { now: Math.floor(Date.now() / 1000) }),
  })

  it('opens every bin with one verification of the JWT', async () => {
    const config = nextConfig()
    stubCerts({ first })
    const headers = await jwtHeader(config)
    const verify = vi.spyOn(crypto.subtle, 'verify')
    const res = await request(config, '/facilities', headers)
    expect(verify).toHaveBeenCalledTimes(1)
    verify.mockRestore()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const { bins } = (await res.json()) as FacilitiesResponse
    expect(bins).toEqual(expect.arrayContaining(['default', TEST_ISOLATED_BIN]))

    expect((await request(config, '/events', headers)).status).toBe(200)
    expect(await (await request(config, '/auth/status', headers)).json()).toMatchObject({
      authorized: true,
      auth_method: 'cf_access',
      cf_access_enabled: true,
    } satisfies Partial<AuthStatus>)
  })

  it('does not trust the email header, which anyone can send', async () => {
    const config = nextConfig()
    const certs = stubCerts({ first })
    const spoofed = { 'Cf-Access-Authenticated-User-Email': 'admin@example.com' }
    for (const path of ['/events', '/config', '/facilities']) {
      const res = await request(config, path, spoofed)
      expect(res.status, path).toBe(401)
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    }
    expect(certs).not.toHaveBeenCalled()
  })

  it.each([
    ['the flag', { ALLOW_CF_ACCESS_AUTH: 'false' }],
    ['the team domain', { CF_ACCESS_TEAM_DOMAIN: '' }],
    ['the audience', { CF_ACCESS_AUD: ' , ' }],
  ])('stays closed without %s, also for a valid JWT', async (_name, vars) => {
    const config = nextConfig()
    const certs = stubCerts({ first })
    const headers = {
      ...(await jwtHeader(config)),
      'Cf-Access-Authenticated-User-Email': 'admin@example.com',
    }
    expect((await request(config, '/events', headers, vars)).status).toBe(401)
    expect(await (await request(config, '/auth/status', headers, vars)).json()).toMatchObject({
      authorized: false,
      cf_access_enabled: false,
    })
    expect(certs).not.toHaveBeenCalled()
  })
})
