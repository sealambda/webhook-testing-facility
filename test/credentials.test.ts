import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { FacilitiesResponse, FacilityConfigResponse, KeyUpdate } from '../src/api.ts'
import { validateKeys } from '../src/facility-do.ts'
import { encodeBase64 } from '../src/verify/base64.ts'
import {
  TEST_BYTES_ACTIVE,
  TEST_BYTES_RETIRING,
  TEST_INGEST_TOKEN,
  TEST_ISOLATED_BIN,
  TEST_ISOLATED_INGEST_TOKEN,
  TEST_ISOLATED_READ_TOKEN,
  TEST_READ_TOKEN,
} from './constants.ts'
import { createSignedRequest } from './helpers.ts'

const NEW_BYTES = new Uint8Array(32).map((_, i) => (i + 199) & 0xff)
const NEW_SECRET = `whsec_${encodeBase64(NEW_BYTES)}`

const api = (method: string, path: string, body?: unknown, token = TEST_READ_TOKEN) =>
  exports.default.fetch(
    new Request(`https://wtf.test/api/facilities${path && `/${path}`}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

async function config(method: string, path: string, body?: unknown, token?: string) {
  const res = await api(method, path, body, token)
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).not.toContain('whsec_')
  return JSON.parse(text) as FacilityConfigResponse
}

async function ingest(bin: string, token: string | null, key = TEST_BYTES_ACTIVE) {
  const res = await exports.default.fetch(
    await createSignedRequest({
      url: `https://wtf.test/in/${bin}/${token}`,
      signingKeys: [key],
    }),
  )
  return { status: res.status, ...((await res.json()) as { verdict?: string }) }
}

const listBins = async () => ((await (await api('GET', '')).json()) as FacilitiesResponse).bins

describe('ingest token', () => {
  it('replaces the token of one bin at once, and of no other bin', async () => {
    expect((await config('GET', 'rotated/config')).ingest_token).toBe(TEST_INGEST_TOKEN)
    const first = (await config('PUT', 'rotated/ingest-token')).ingest_token
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect((await ingest('rotated', TEST_INGEST_TOKEN)).status).toBe(401)
    expect((await ingest('not-rotated', TEST_INGEST_TOKEN)).status).toBe(200)

    // The registration after a webhook must not delete the token.
    expect((await ingest('rotated', first)).status).toBe(200)
    expect((await ingest('rotated', first)).status).toBe(200)

    const second = (await config('PUT', 'rotated/ingest-token')).ingest_token
    expect(second).not.toBe(first)
    expect((await ingest('rotated', first)).status).toBe(401)
    expect((await ingest('rotated', second)).status).toBe(200)
  })
})

describe('creating a bin', () => {
  it('gives a new bin its own token and lists it, and changes nothing the second time', async () => {
    const { ingest_token } = await config('PUT', 'created')
    expect(ingest_token).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await listBins()).toContain('created')
    expect((await ingest('created', TEST_INGEST_TOKEN)).status).toBe(401)
    expect((await ingest('created', ingest_token)).status).toBe(200)
    expect((await config('PUT', 'created')).ingest_token).toBe(ingest_token)
  })

  it('never cuts off the sender of a bin that the shared token or a secret opened', async () => {
    await ingest('opened-by-webhook', TEST_INGEST_TOKEN)
    await expect.poll(listBins).toContain('opened-by-webhook')
    await config('PUT', 'opened-by-webhook')
    expect((await ingest('opened-by-webhook', TEST_INGEST_TOKEN)).status).toBe(200)

    expect((await config('PUT', 'default')).ingest_token).toBe(TEST_INGEST_TOKEN)
    await config('PUT', TEST_ISOLATED_BIN, undefined, TEST_ISOLATED_READ_TOKEN)
    expect((await ingest(TEST_ISOLATED_BIN, TEST_ISOLATED_INGEST_TOKEN)).status).toBe(200)
  })
})

describe('signing keys', () => {
  const put = (bin: string, keys: KeyUpdate[]) => config('PUT', `${bin}/keys`, keys)

  it('rotates a key without sending the old secret again', async () => {
    // `primary` comes from the SIGNING_SECRETS of the Worker.
    const { configured_keys } = await put('keys', [
      { id: 'primary', status: 'retiring' },
      { id: 'new', status: 'active', secret: NEW_SECRET },
    ])
    expect(configured_keys).toEqual([
      { id: 'primary', status: 'retiring' },
      { id: 'new', status: 'active' },
    ])
    const send = (key: Uint8Array<ArrayBuffer>) => ingest('keys', TEST_INGEST_TOKEN, key)
    expect((await send(NEW_BYTES)).verdict).toBe('VALID')
    expect((await send(TEST_BYTES_ACTIVE)).verdict).toBe('VALID_WITH_WARNINGS')
    expect((await send(TEST_BYTES_RETIRING)).verdict).toBe('INVALID')

    // A new token keeps the keys.
    const { ingest_token } = await config('PUT', 'keys/ingest-token')
    await put('keys', [{ id: 'new', status: 'active' }])
    expect((await ingest('keys', ingest_token, NEW_BYTES)).verdict).toBe('VALID')
    expect((await ingest('keys', ingest_token, TEST_BYTES_ACTIVE)).verdict).toBe('INVALID')
  })

  it('does not fall back to the secrets of the Worker after the last key is removed', async () => {
    expect((await put('no-keys', [])).configured_keys).toEqual([])
    expect((await ingest('no-keys', TEST_INGEST_TOKEN)).verdict).toBe('UNVERIFIED_NO_KEYS')
  })

  it('does not guess the secret when two keys of SIGNING_SECRETS share an id', () => {
    const shared = { id: 'same', status: 'active', secret: NEW_SECRET } as const
    const update = [{ id: 'same', status: 'retiring' }]
    expect(validateKeys(update, [shared])).toEqual([{ ...shared, status: 'retiring' }])
    expect(() => validateKeys(update, [shared, { ...shared, secret: 'whsec_AAAA' }])).toThrow()
  })

  const key = { id: 'a', status: 'active', secret: NEW_SECRET }
  it.each([
    ['an object', {}],
    ['a null key', [null]],
    ['no id', [{ ...key, id: ' ' }]],
    ['an id twice', [key, key]],
    ['an unknown status', [{ ...key, status: 'revoked' }]],
    ['no secret for a new key', [{ id: 'a', status: 'active' }]],
    ['a secret without its prefix', [{ ...key, secret: 'c2VjcmV0' }]],
    ['a secret that is not Base64', [{ ...key, secret: 'whsec_not-base64' }]],
    ['an empty secret', [{ ...key, secret: 'whsec_' }]],
    ['too many keys', Array.from({ length: 11 }, (_, i) => ({ ...key, id: `k${i}` }))],
  ])('refuses %s, and repeats no secret', async (_name, body) => {
    const res = await api('PUT', 'refused/keys', body)
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain('INVALID_CONFIG')
    expect(text).not.toContain(NEW_SECRET)
    expect(text).not.toContain('not-base64')
  })
})

it.each(['', '/keys', '/ingest-token'])('PUT %s needs the token of that bin', async (path) => {
  for (const token of ['', TEST_INGEST_TOKEN, TEST_READ_TOKEN]) {
    expect((await api('PUT', `${TEST_ISOLATED_BIN}${path}`, [], token)).status).toBe(401)
  }
  expect((await ingest(TEST_ISOLATED_BIN, TEST_ISOLATED_INGEST_TOKEN)).verdict).toBe('VALID')
})
