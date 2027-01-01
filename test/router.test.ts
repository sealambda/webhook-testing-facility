import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import type { FacilitiesResponse, ListEventsResponse } from '../src/api.ts'
import {
  TEST_BYTES_ACTIVE,
  TEST_INGEST_TOKEN,
  TEST_ISOLATED_BIN,
  TEST_ISOLATED_INGEST_TOKEN,
  TEST_ISOLATED_READ_TOKEN,
  TEST_READ_TOKEN,
} from './constants.ts'
import { createSignedRequest } from './helpers.ts'

const ORIGIN = 'https://wtf.test'

function send(method: string, path: string, token?: string, body?: string): Promise<Response> {
  const headers = new Headers()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) }),
  )
}

async function expectError(res: Response, status: number, error: string): Promise<void> {
  expect(res.status).toBe(status)
  expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(res.headers.get('Cache-Control')).toBe('no-store')
  expect(await res.json()).toMatchObject({ error })
}

const PROTECTED: [method: string, subPath: string][] = [
  ['GET', '/events'],
  ['DELETE', '/events'],
  ['GET', '/events/evt_missing'],
  ['GET', '/config'],
  ['PATCH', '/config'],
]

describe('read authorization', () => {
  it.each(PROTECTED)('%s %s needs the token of the facility in the path', async (method, sub) => {
    const isolated = `/api/facilities/${TEST_ISOLATED_BIN}${sub}`
    await expectError(await send(method, `/api${sub}`), 401, 'UNAUTHORIZED')
    await expectError(await send(method, isolated), 401, 'UNAUTHORIZED')
    // The token of one facility opens no other facility.
    await expectError(await send(method, isolated, TEST_READ_TOKEN), 401, 'UNAUTHORIZED')
    await expectError(
      await send(method, `/api${sub}`, TEST_ISOLATED_READ_TOKEN),
      401,
      'UNAUTHORIZED',
    )
    const allowed = await send(method, isolated, TEST_ISOLATED_READ_TOKEN)
    expect(allowed.status).not.toBe(401)
  })

  it('accepts the ingest token of the facility in the path only', async () => {
    const sign = (token: string) =>
      createSignedRequest({
        url: `${ORIGIN}/in/${TEST_ISOLATED_BIN}/${token}`,
        signingKeys: [TEST_BYTES_ACTIVE],
      })
    await expectError(
      await exports.default.fetch(await sign(TEST_INGEST_TOKEN)),
      401,
      'UNAUTHORIZED',
    )
    const ok = await exports.default.fetch(await sign(TEST_ISOLATED_INGEST_TOKEN))
    expect(ok.status).toBe(200)
  })

  it('reports the auth status without a token, for the inspector login', async () => {
    for (const [prefix, bin] of [
      ['/api', 'default'],
      [`/api/facilities/${TEST_ISOLATED_BIN}`, TEST_ISOLATED_BIN],
    ] as const) {
      const res = await send('GET', `${prefix}/auth/status`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        bin_id: bin,
        authorized: false,
        auth_method: 'none',
        cf_access_enabled: false,
        read_token_configured: true,
      })
    }
  })
})

describe('list of facilities', () => {
  const ingest = async (path: string) => {
    const res = await exports.default.fetch(
      await createSignedRequest({
        url: `${ORIGIN}/in/${path}`,
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )
    expect(res.status).toBe(200)
  }
  const list = async (token: string) => {
    const res = await send('GET', '/api/facilities', token)
    expect(res.status).toBe(200)
    return ((await res.json()) as FacilitiesResponse).bins
  }

  it('names a bin after its first webhook, and only to a token that can read it', async () => {
    await ingest(`listed-after-ingest/${TEST_INGEST_TOKEN}`)
    await ingest(`${TEST_ISOLATED_BIN}/${TEST_ISOLATED_INGEST_TOKEN}`)
    // A read must not add a bin, or every typo would stay in the list.
    await send('GET', '/api/facilities/only-read/events', TEST_READ_TOKEN)

    await vi.waitFor(async () =>
      expect(await list(TEST_READ_TOKEN)).toContain('listed-after-ingest'),
    )
    const shared = await list(TEST_READ_TOKEN)
    expect(shared[0]).toBe('default')
    expect(shared).not.toContain(TEST_ISOLATED_BIN)
    expect(shared).not.toContain('only-read')
    expect(await list(TEST_ISOLATED_READ_TOKEN)).toEqual([TEST_ISOLATED_BIN])
  })

  it('needs a token', async () => {
    await expectError(await send('GET', '/api/facilities'), 401, 'UNAUTHORIZED')
    await expectError(await send('GET', '/api/facilities', 'wrong'), 401, 'UNAUTHORIZED')
  })
})

describe('routing errors', () => {
  it.each([
    ['GET', '/api/unknown'],
    ['GET', '/api/facilities/some-bin/unknown'],
    ['POST', '/in/'],
    ['POST', '/in/a/b/c'],
  ])('%s %s is a JSON 404, not the inspector page', async (method, path) => {
    await expectError(await send(method, path, TEST_READ_TOKEN), 404, 'NOT_FOUND')
  })

  it.each([
    ['POST', '/health'],
    ['POST', '/api/events'],
    ['DELETE', '/api/events/evt_1'],
    ['DELETE', '/api/config'],
    ['PUT', '/api/facilities/some-bin/config'],
    ['GET', '/api/facilities/some-bin'],
    ['POST', '/api/ingest-token'],
  ])('%s %s is a 405', async (method, path) => {
    await expectError(await send(method, path, TEST_READ_TOKEN), 405, 'METHOD_NOT_ALLOWED')
  })

  it('names POST as the allowed method of an ingest URL', async () => {
    const res = await send('GET', `/in/${TEST_INGEST_TOKEN}`)
    expect(res.headers.get('Allow')).toBe('POST')
    await expectError(res, 405, 'METHOD_NOT_ALLOWED')
  })

  it.each([
    ['GET', '/api/events?limit=ten', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?limit=0', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?limit=9007199254740992', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?since_seq=-1', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?since_seq=9007199254740992', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?before_seq=0', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?before_seq=1.5', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?since_seq=0&before_seq=5', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?sig_status=MAYBE', undefined, 'INVALID_QUERY'],
    ['PATCH', '/api/config', '{', 'INVALID_JSON'],
    ['PATCH', '/api/config', '{"max_events":0}', 'INVALID_CONFIG'],
    ['PUT', '/api/keys', '{', 'INVALID_JSON'],
    ['PUT', '/api/ingest-token?keep_old=yes', undefined, 'INVALID_QUERY'],
    ['PUT', '/api/events/verification?after_seq=x', undefined, 'INVALID_QUERY'],
    ['PUT', '/api/events/verification?after_seq=9007199254740992', undefined, 'INVALID_QUERY'],
    ['PUT', '/api/facilities/bad!bin', undefined, 'INVALID_BIN_ID'],
    ['GET', '/api/facilities/bad!bin/auth/status', undefined, 'INVALID_BIN_ID'],
  ])('%s %s with body %s is a 400', async (method, path, body, error) => {
    await expectError(await send(method, path, TEST_READ_TOKEN, body), 400, error)
  })
})

it('lists a full page of events that all have different webhook ids', async () => {
  // SQLite in a Durable Object binds at most 100 parameters per query.
  const count = 101
  for (let i = 0; i < count; i += 1) {
    await exports.default.fetch(
      await createSignedRequest({
        url: `${ORIGIN}/in/page-bin/${TEST_INGEST_TOKEN}`,
        webhookId: `msg_${i}`,
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )
  }
  const res = await send('GET', '/api/facilities/page-bin/events?limit=200', TEST_READ_TOKEN)
  expect(res.status).toBe(200)
  const list = (await res.json()) as ListEventsResponse
  expect(list.events).toHaveLength(count)
  expect(list.retry_chains).toHaveLength(count)
  expect(list.has_more).toBe(false)

  // Backward in pages of 50, until nothing is left.
  const page = async (query: string) => {
    const pageRes = await send('GET', `/api/facilities/page-bin/events?${query}`, TEST_READ_TOKEN)
    expect(pageRes.status).toBe(200)
    const { events, has_more } = (await pageRes.json()) as ListEventsResponse
    return { seqs: events.map((ev) => ev.seq), has_more }
  }
  const first = await page('limit=50&since_seq=')
  expect([first.seqs.at(0), first.seqs.at(-1), first.has_more]).toEqual([101, 52, true])
  const second = await page('limit=50&before_seq=52')
  expect([second.seqs.at(0), second.seqs.at(-1), second.has_more]).toEqual([51, 2, true])
  expect(await page('limit=50&before_seq=2')).toEqual({ seqs: [1], has_more: false })
  // A full last page has no next one.
  expect((await page('limit=1&before_seq=2')).has_more).toBe(false)
  expect(await page('before_seq=1')).toEqual({ seqs: [], has_more: false })
  expect(await page('limit=2&since_seq=0')).toEqual({ seqs: [1, 2], has_more: true })
})
