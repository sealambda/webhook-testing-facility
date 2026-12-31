import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { ListEventsResponse } from '../src/api.ts'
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

describe('routing errors', () => {
  it.each([
    ['GET', '/api/unknown'],
    ['GET', '/api/facilities/some-bin'],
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
    ['GET', '/api/events?since_seq=-1', undefined, 'INVALID_QUERY'],
    ['GET', '/api/events?sig_status=MAYBE', undefined, 'INVALID_QUERY'],
    ['PATCH', '/api/config', '{', 'INVALID_JSON'],
    ['PATCH', '/api/config', '{"max_events":0}', 'INVALID_CONFIG'],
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
})
