import { runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type {
  EventDetail,
  FacilitiesResponse,
  FacilityConfigResponse,
  KeyUpdate,
  ListEventsResponse,
  ReverifyResponse,
  TestWebhookResponse,
} from '../src/api.ts'
import { validateKeys } from '../src/facility-do.ts'
import { encodeBase64, encodeUtf8 } from '../src/verify/base64.ts'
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

describe('keeping the old ingest token', () => {
  it('accepts both tokens, and never returns the old one', async () => {
    // The shared token of the Worker counts as the old one of a bin that used it.
    const before = Date.now()
    const replaced = await config('PUT', 'overlap/ingest-token?keep_old=true')
    const hours = ((replaced.old_ingest_token_expires_at ?? 0) - before) / 3_600_000
    expect(hours).toBeCloseTo(24, 1)
    expect(JSON.stringify(replaced)).not.toContain(TEST_INGEST_TOKEN)
    expect((await ingest('overlap', TEST_INGEST_TOKEN)).status).toBe(200)
    expect((await ingest('overlap', replaced.ingest_token)).status).toBe(200)
    expect((await ingest('overlap', '')).status).not.toBe(200)
  })

  it('stops the old token when its time is over', async () => {
    await config('PUT', 'overlap-over/ingest-token?keep_old=true')
    await runInDurableObject(env.FACILITY_DO.getByName(':registry'), (registry) =>
      registry.saveCredentials('overlap-over', {
        oldIngestToken: { token: TEST_INGEST_TOKEN, expiresAt: Date.now() - 1 },
      }),
    )
    expect((await ingest('overlap-over', TEST_INGEST_TOKEN)).status).toBe(401)
    expect((await config('GET', 'overlap-over/config')).old_ingest_token_expires_at).toBeNull()
  })

  it('stops every older token at once without `keep_old`, for a URL that leaked', async () => {
    const second = await config('PUT', 'leaked/ingest-token?keep_old=true')
    const third = await config('PUT', 'leaked/ingest-token')
    expect(third.old_ingest_token_expires_at).toBeNull()
    expect((await ingest('leaked', TEST_INGEST_TOKEN)).status).toBe(401)
    expect((await ingest('leaked', second.ingest_token)).status).toBe(401)
    expect((await ingest('leaked', third.ingest_token)).status).toBe(200)
  })
})

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await api(method, path, body)
  expect(res.status).toBe(200)
  return (await res.json()) as T
}

describe('test webhook', () => {
  it('stores a valid webhook, whatever the sender would get as an answer', async () => {
    for (const chaos_status of [503, 204]) {
      await json('PATCH', 'test-webhook/config', { chaos_status, response_delay_ms: 5_000 })
      const start = Date.now()
      const sent = await json<TestWebhookResponse>('PUT', 'test-webhook/test-webhook')
      expect(Date.now() - start).toBeLessThan(4_000)
      expect(sent.verdict).toBe('VALID')
      const detail = await json<EventDetail>('GET', `test-webhook/events/${sent.event_id}`)
      expect(detail.response_status).toBe(chaos_status)
    }
    await expect.poll(listBins).toContain('test-webhook')
  })

  it('needs a key', async () => {
    await config('PUT', 'test-no-key/keys', [])
    const res = await api('PUT', 'test-no-key/test-webhook')
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'NO_SIGNING_KEY' })
  })
})

describe('verifying stored events again', () => {
  const reverify = (bin: string, afterSeq = 0) =>
    json<ReverifyResponse>('PUT', `${bin}/events/verification?after_seq=${afterSeq}`)

  it('uses the keys of now and the time of the arrival', async () => {
    const { ingest_token } = await config('PUT', 'again')
    await json('PATCH', 'again/config', { strict_reject: true })
    expect(await ingest('again', ingest_token, NEW_BYTES)).toMatchObject({
      status: 401,
      verdict: 'INVALID',
    })
    // As if it arrived a day ago, in time.
    const aDay = 86_400
    await runInDurableObject(env.FACILITY_DO.getByName('again'), async (_bin, { storage }) => {
      const [row] = storage.sql.exec('SELECT * FROM events').toArray()
      const old = await createSignedRequest({
        url: 'https://wtf.test',
        timestampSeconds: Math.floor(Number(row?.['received_at']) / 1000) - aDay,
        signingKeys: [NEW_BYTES],
      })
      storage.sql.exec(
        'UPDATE events SET received_at = received_at - ?, headers_json = ?, raw_body = ?',
        aDay * 1000,
        JSON.stringify([...old.headers]),
        await old.arrayBuffer(),
      )
    })

    await config('PUT', 'again/keys', [{ id: 'new', status: 'active', secret: NEW_SECRET }])
    expect(await reverify('again')).toEqual({ checked: 1, changed: 1, next_after_seq: null })
    const { events } = await json<ListEventsResponse>('GET', 'again/events?sig_status=VALID')
    // The sender got a 401, and that does not change.
    expect(events).toMatchObject([{ sig_status: 'VALID', cause: null, response_status: 401 }])
    expect(await reverify('again')).toEqual({ checked: 1, changed: 0, next_after_seq: null })
  })

  it('continues after a full batch', async () => {
    await config('PUT', 'batches')
    for (let i = 0; i < 51; i += 1) await json('PUT', 'batches/test-webhook')
    await config('PUT', 'batches/keys', [])
    const first = await reverify('batches')
    expect(first).toEqual({ checked: 50, changed: 50, next_after_seq: 50 })
    expect(await reverify('batches', 50)).toEqual({ checked: 1, changed: 1, next_after_seq: null })
  })
})

describe('bins that the configuration names', () => {
  it('saves credentials without using a place in the list of bins', async () => {
    const registry = env.FACILITY_DO.getByName(':registry')
    await config(
      'PUT',
      `${TEST_ISOLATED_BIN}/keys`,
      [{ id: 'key-1', status: 'active' }],
      TEST_ISOLATED_READ_TOKEN,
    )
    expect((await ingest(TEST_ISOLATED_BIN, TEST_ISOLATED_INGEST_TOKEN)).verdict).toBe('VALID')
    await config('PUT', 'default/keys', [{ id: 'primary', status: 'active' }])
    await config('PUT', 'saved-and-listed/keys', [])

    await expect.poll(() => registry.listBins()).toContain('saved-and-listed')
    const listed = await registry.listBins()
    expect(listed).not.toContain('default')
    expect(listed).not.toContain(TEST_ISOLATED_BIN)
    expect((await registry.getBin(TEST_ISOLATED_BIN)).credentials.keys).toHaveLength(1)
  })
})

describe('deleting a bin', () => {
  it('forgets the events, settings, token and keys, and the bin can come back', async () => {
    const { ingest_token } = await config('PUT', 'deleted')
    await config('PUT', 'deleted/keys', [{ id: 'new', status: 'active', secret: NEW_SECRET }])
    await json('PATCH', 'deleted/config', { chaos_status: 202 })
    expect((await ingest('deleted', ingest_token, NEW_BYTES)).status).toBe(202)

    await json('DELETE', 'deleted')
    expect(await listBins()).not.toContain('deleted')
    expect((await ingest('deleted', ingest_token)).status).toBe(401)
    expect((await json<ListEventsResponse>('GET', 'deleted/events')).events).toEqual([])
    expect(await config('GET', 'deleted/config')).toMatchObject({
      chaos_status: 200,
      ingest_token: TEST_INGEST_TOKEN,
      configured_keys: [{ id: 'primary' }, { id: 'previous' }, { id: 'next' }],
    })
    await json('DELETE', 'deleted')

    // Listed again, or its events would be stored where nobody sees them.
    expect((await ingest('deleted', TEST_INGEST_TOKEN)).status).toBe(200)
    await expect.poll(listBins).toContain('deleted')
  })

  it('refuses a bin that the configuration of the Worker names', async () => {
    for (const [bin, token] of [
      ['default', TEST_READ_TOKEN],
      [TEST_ISOLATED_BIN, TEST_ISOLATED_READ_TOKEN],
    ] as const) {
      const res = await api('DELETE', bin, undefined, token)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ error: 'BIN_NOT_DELETABLE' })
    }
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
      { id: 'primary', status: 'retiring', scheme: 'v1' },
      { id: 'new', status: 'active', scheme: 'v1' },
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

  it('verifies v1a with a public key, which can sign no test webhook', async () => {
    const { privateKey, publicKey } = (await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const raw = new Uint8Array((await crypto.subtle.exportKey('raw', publicKey)) as ArrayBuffer)
    const secret = `whpk_${encodeBase64(raw)}`
    const saved = await put('asymmetric', [{ id: 'public', status: 'active', secret }])
    expect(saved.configured_keys).toEqual([{ id: 'public', status: 'active', scheme: 'v1a' }])
    expect(JSON.stringify(saved)).not.toContain('whpk_')

    const timestamp = String(Math.floor(Date.now() / 1000))
    const content = encodeUtf8(`msg_1.${timestamp}.{}`).slice()
    const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, content))
    const send = async (bytes: Uint8Array) => {
      const res = await exports.default.fetch(
        new Request(`https://wtf.test/in/asymmetric/${TEST_INGEST_TOKEN}`, {
          method: 'POST',
          headers: {
            'webhook-id': 'msg_1',
            'webhook-timestamp': timestamp,
            'webhook-signature': `v1a,${encodeBase64(bytes)}`,
          },
          body: '{}',
        }),
      )
      return ((await res.json()) as { verdict: string }).verdict
    }
    expect(await send(signature)).toBe('VALID')
    expect(await send(new Uint8Array(64))).toBe('INVALID')
    // A wrong length must not become an exception of the runtime.
    expect(await send(signature.slice(0, 32))).toBe('INVALID')

    const test = await api('PUT', 'asymmetric/test-webhook')
    expect(test.status).toBe(409)
    expect(await test.json()).toMatchObject({
      error: 'NO_SIGNING_KEY',
      message: expect.stringContaining('only public'),
    })
  })

  const shortPublic = `whpk_${encodeBase64(NEW_BYTES.slice(0, 16))}`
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
    ['a public key of the wrong length', [{ ...key, secret: shortPublic }]],
    ['a private key', [{ ...key, secret: NEW_SECRET.replace('whsec_', 'whsk_') }]],
    ['too many keys', Array.from({ length: 11 }, (_, i) => ({ ...key, id: `k${i}` }))],
  ])('refuses %s, and repeats no secret', async (_name, body) => {
    const res = await api('PUT', 'refused/keys', body)
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain('INVALID_CONFIG')
    expect(text).not.toContain(NEW_SECRET)
    expect(text).not.toContain('not-base64')
    expect(text).not.toContain(shortPublic.slice(5))
    expect(text).not.toContain(NEW_SECRET.slice(6))
  })
})

it.each([
  ['PUT', ''],
  ['DELETE', ''],
  ['PUT', '/keys'],
  ['PUT', '/ingest-token'],
  ['PUT', '/test-webhook'],
  ['PUT', '/events/verification'],
])('%s %s needs the token of that bin', async (method, path) => {
  for (const token of ['', TEST_INGEST_TOKEN, TEST_READ_TOKEN]) {
    expect((await api(method, `${TEST_ISOLATED_BIN}${path}`, [], token)).status).toBe(401)
  }
  expect((await ingest(TEST_ISOLATED_BIN, TEST_ISOLATED_INGEST_TOKEN)).verdict).toBe('VALID')
})
