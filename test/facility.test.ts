import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import type { EventDetail, FacilityConfig, ListEventsResponse } from '../src/api.ts'
import { encodeUtf8 } from '../src/verify/base64.ts'
import {
  TEST_BYTES_ACTIVE,
  TEST_BYTES_RETIRING,
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
  TEST_SECRET_ACTIVE,
  TEST_SECRET_RETIRING,
  TEST_SECRET_STAGED,
} from './constants.ts'
import { createSignedRequest } from './helpers.ts'

const worker = exports.default

function authHeaders(token = TEST_READ_TOKEN): HeadersInit {
  return { Authorization: `Bearer ${token}` }
}

function assertSecurityHeaders(res: Response): void {
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(res.headers.get('Cache-Control')).toBe('no-store')
}

describe('Webhook Testing Facility — Worker & SQLite FacilityDO integration', () => {
  it('ingests valid, rotated, corrupted, and literal-key events while preserving exact raw bytes', async () => {
    const rawPayload = '{  "type": "invoice.paid", "note": "café 🚀"  }\n'

    // 1. Single active key
    const req1 = await createSignedRequest({
      url: `https://wtf.test/in/${TEST_INGEST_TOKEN}`,
      webhookId: 'msg_single_1',
      body: rawPayload,
      signingKeys: [TEST_BYTES_ACTIVE],
    })
    const res1 = await worker.fetch(req1)
    expect(res1.status).toBe(200)
    assertSecurityHeaders(res1)
    const body1 = (await res1.json()) as {
      event_id: string
      verdict: string
      rotation_state: string
    }
    expect(body1.verdict).toBe('VALID')
    expect(body1.rotation_state).toBe('SINGLE_ACTIVE')

    const detailRes = await worker.fetch(
      new Request(`https://wtf.test/api/events/${body1.event_id}`, { headers: authHeaders() }),
    )
    expect(detailRes.status).toBe(200)
    assertSecurityHeaders(detailRes)
    const detail = (await detailRes.json()) as EventDetail
    expect(detail.raw_body_utf8).toBe(rawPayload)
    expect(detail.enc_mode).toBe('plaintext')
    expect(detail.verification.verdict).toBe('VALID')

    // 2. Dual rotation
    const req2 = await createSignedRequest({
      url: `https://wtf.test/in/${TEST_INGEST_TOKEN}`,
      webhookId: 'msg_dual_2',
      signingKeys: [TEST_BYTES_RETIRING, TEST_BYTES_ACTIVE],
    })
    const res2 = await worker.fetch(req2)
    expect(res2.status).toBe(200)
    const body2 = (await res2.json()) as { verdict: string; rotation_state: string }
    expect(body2.verdict).toBe('VALID')
    expect(body2.rotation_state).toBe('DUAL_ROTATION_HEALTHY')

    // 3. Buggy sender using literal UTF-8 `whsec_...` string (default strict_reject=false returns 200)
    const req3 = await createSignedRequest({
      url: `https://wtf.test/in/${TEST_INGEST_TOKEN}`,
      webhookId: 'msg_literal_3',
      signingKeys: [encodeUtf8(TEST_SECRET_ACTIVE)],
    })
    const res3 = await worker.fetch(req3)
    expect(res3.status).toBe(200)
    const body3 = (await res3.json()) as { event_id: string; verdict: string }
    expect(body3.verdict).toBe('INVALID')

    const badDetailRes = await worker.fetch(
      new Request(`https://wtf.test/api/events/${body3.event_id}`, { headers: authHeaders() }),
    )
    const badDetail = (await badDetailRes.json()) as EventDetail
    expect(badDetail.verification.hints.map((h) => h.code)).toContain(
      'KEY_ENCODING_LITERAL_UTF8_HINT',
    )
    expect(JSON.stringify(badDetail)).not.toContain(TEST_SECRET_ACTIVE)
  })

  it('verifies repeated webhook-signature headers in any order', async () => {
    for (const [first, second] of [
      [TEST_BYTES_ACTIVE, encodeUtf8('unknown key')],
      [encodeUtf8('unknown key'), TEST_BYTES_ACTIVE],
    ] as const) {
      const options = {
        url: `https://wtf.test/in/${TEST_INGEST_TOKEN}`,
        webhookId: 'msg_repeated_signature',
        timestampSeconds: Math.floor(Date.now() / 1000),
      }
      const other = await createSignedRequest({ ...options, signingKeys: [second] })
      const req = await createSignedRequest({
        ...options,
        signingKeys: [first],
        extraHeaders: [['webhook-signature', other.headers.get('webhook-signature') ?? '']],
      })
      const res = await worker.fetch(req)
      expect(await res.json()).toMatchObject({
        verdict: 'VALID_WITH_WARNINGS',
        rotation_state: 'SINGLE_ACTIVE',
      })
    }
  })

  it('enforces constant-time auth, method checks, body cap, and never leaks whsec_ secrets', async () => {
    // Bad ingest token -> 401
    const badIngest = await worker.fetch(
      new Request('https://wtf.test/in/wrong-token', { method: 'POST', body: '{}' }),
    )
    expect(badIngest.status).toBe(401)
    assertSecurityHeaders(badIngest)

    // Non-POST on ingest -> 405
    const getIngest = await worker.fetch(
      new Request(`https://wtf.test/in/${TEST_INGEST_TOKEN}`, { method: 'GET' }),
    )
    expect(getIngest.status).toBe(405)
    assertSecurityHeaders(getIngest)

    // Missing / bad Bearer token on /api/events -> 401
    const noAuth = await worker.fetch(new Request('https://wtf.test/api/events'))
    expect(noAuth.status).toBe(401)
    assertSecurityHeaders(noAuth)

    const badAuth = await worker.fetch(
      new Request('https://wtf.test/api/events', { headers: authHeaders('nope') }),
    )
    expect(badAuth.status).toBe(401)

    // Oversized body (> 65536 test cap) -> 413
    const hugeBody = new Uint8Array(70_000).fill(65)
    const tooLarge = await worker.fetch(
      new Request(`https://wtf.test/in/${TEST_INGEST_TOKEN}`, {
        method: 'POST',
        body: hugeBody,
      }),
    )
    expect(tooLarge.status).toBe(413)
    assertSecurityHeaders(tooLarge)

    // GET /api/config returns key metadata only — never raw secrets.
    const cfgRes = await worker.fetch(
      new Request('https://wtf.test/api/config', { headers: authHeaders() }),
    )
    expect(cfgRes.status).toBe(200)
    assertSecurityHeaders(cfgRes)
    const cfgText = await cfgRes.text()
    expect(cfgText).not.toContain(TEST_SECRET_ACTIVE)
    expect(cfgText).not.toContain(TEST_SECRET_RETIRING)
    expect(cfgText).not.toContain(TEST_SECRET_STAGED)
    const cfgJson = JSON.parse(cfgText) as FacilityConfig & {
      configured_keys: { id: string; status: string }[]
    }
    expect(cfgJson.configured_keys).toEqual([
      { id: 'primary', status: 'active', scheme: 'v1' },
      { id: 'previous', status: 'retiring', scheme: 'v1' },
      { id: 'next', status: 'staged', scheme: 'v1' },
    ])
  })

  it('supports chaos status, capped delay, strict_reject 401, and config validation', async () => {
    const bin = 'chaos-bin'

    // Invalid chaos status -> 400
    const badStatus = await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/config`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaos_status: 418 }),
      }),
    )
    expect(badStatus.status).toBe(400)

    // Delay > 5000ms -> 400
    const badDelay = await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/config`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ response_delay_ms: 5001 }),
      }),
    )
    expect(badDelay.status).toBe(400)

    // Apply 500 chaos + 50ms delay
    const patchRes = await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/config`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaos_status: 500, response_delay_ms: 50, strict_reject: true }),
      }),
    )
    expect(patchRes.status).toBe(200)

    // Valid event receives configured 500 after delay
    const start = Date.now()
    const validReq = await createSignedRequest({
      url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
      signingKeys: [TEST_BYTES_ACTIVE],
    })
    const validRes = await worker.fetch(validReq)
    expect(validRes.status).toBe(500)
    expect(Date.now() - start).toBeGreaterThanOrEqual(40)

    // Invalid event with strict_reject=true receives 401 instead of 500
    const invalidReq = await createSignedRequest({
      url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
      signingKeys: [encodeUtf8('wrong-key-material-32-bytes-long')],
    })
    const invalidRes = await worker.fetch(invalidReq)
    expect(invalidRes.status).toBe(401)

    // Chaos 204 returns empty body
    await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/config`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaos_status: 204, response_delay_ms: 0 }),
      }),
    )
    const req204 = await createSignedRequest({
      url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
      signingKeys: [TEST_BYTES_ACTIVE],
    })
    const res204 = await worker.fetch(req204)
    expect(res204.status).toBe(204)
    expect(await res204.text()).toBe('')
  })

  it('correlates retry chains by webhook-id and flags stale timestamp reuse', async () => {
    const bin = 'retry-bin'
    const wid = 'msg_retry_chain_01'
    const baseTs = Math.floor(Date.now() / 1000)

    // Attempt 1
    await worker.fetch(
      await createSignedRequest({
        url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
        webhookId: wid,
        timestampSeconds: baseTs,
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )
    // Attempt 2: reused exact same timestamp (stale reuse warning!)
    await worker.fetch(
      await createSignedRequest({
        url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
        webhookId: wid,
        timestampSeconds: baseTs,
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )
    // Attempt 3: refreshed timestamp
    await worker.fetch(
      await createSignedRequest({
        url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
        webhookId: wid,
        timestampSeconds: baseTs + 1,
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )

    const listRes = await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/events?webhook_id=${wid}`, {
        headers: authHeaders(),
      }),
    )
    const list = (await listRes.json()) as ListEventsResponse
    expect(list.events).toHaveLength(3)
    expect(list.retry_chains).toHaveLength(1)
    const [chain] = list.retry_chains
    expect(chain?.total_attempts).toBe(3)
    expect(chain?.has_stale_timestamp_reuse).toBe(true)
    expect(chain?.attempts[0]?.stale_timestamp_reused).toBe(false)
    expect(chain?.attempts[1]?.stale_timestamp_reused).toBe(true)
    expect(chain?.attempts[2]?.stale_timestamp_reused).toBe(false)
    expect(chain?.attempts[1]?.backoff_delta_ms).toBeGreaterThanOrEqual(0)
  })

  it('finds a part of a webhook-id, and still matches `webhook_id` exactly', async () => {
    const bin = 'contains-bin'
    for (const webhookId of ['msg_1', 'msg_10', 'msgx1']) {
      await worker.fetch(
        await createSignedRequest({
          url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
          webhookId,
          signingKeys: [TEST_BYTES_ACTIVE],
        }),
      )
    }
    const find = async (query: string) => {
      const res = await worker.fetch(
        new Request(`https://wtf.test/api/facilities/${bin}/events?${query}`, {
          headers: authHeaders(),
        }),
      )
      const { events } = (await res.json()) as ListEventsResponse
      return events.map((ev) => ev.webhook_id).sort()
    }
    expect(await find('webhook_id=msg_1')).toEqual(['msg_1'])
    // `_` is a wildcard of LIKE, which would find `msgx1` too.
    expect(await find('webhook_id_contains=g_1')).toEqual(['msg_1', 'msg_10'])
    expect(await find('webhook_id_contains=')).toHaveLength(3)
  })

  it('isolates multi-facility bins and rejects invalid bin IDs', async () => {
    await worker.fetch(
      await createSignedRequest({
        url: `https://wtf.test/in/bin-alpha/${TEST_INGEST_TOKEN}`,
        webhookId: 'msg_alpha',
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )
    await worker.fetch(
      await createSignedRequest({
        url: `https://wtf.test/in/bin-beta/${TEST_INGEST_TOKEN}`,
        webhookId: 'msg_beta',
        signingKeys: [TEST_BYTES_ACTIVE],
      }),
    )

    const alphaList = (await (
      await worker.fetch(
        new Request('https://wtf.test/api/facilities/bin-alpha/events', {
          headers: authHeaders(),
        }),
      )
    ).json()) as ListEventsResponse
    expect(alphaList.events).toHaveLength(1)
    expect(alphaList.events[0]?.webhook_id).toBe('msg_alpha')

    const badBin = await worker.fetch(
      new Request('https://wtf.test/api/facilities/bad!bin/events', {
        headers: authHeaders(),
      }),
    )
    expect(badBin.status).toBe(400)
  })

  it('prunes ring buffer atomically inside SQLite write transaction', async () => {
    const bin = 'ring-bin'
    await worker.fetch(
      new Request(`https://wtf.test/api/facilities/${bin}/config`, {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_events: 3 }),
      }),
    )

    for (let i = 1; i <= 5; i += 1) {
      await worker.fetch(
        await createSignedRequest({
          url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
          webhookId: `msg_ring_${i}`,
          signingKeys: [TEST_BYTES_ACTIVE],
        }),
      )
    }

    const list = (await (
      await worker.fetch(
        new Request(`https://wtf.test/api/facilities/${bin}/events`, {
          headers: authHeaders(),
        }),
      )
    ).json()) as ListEventsResponse

    expect(list.events).toHaveLength(3)
    expect(list.events.map((e) => e.webhook_id)).toEqual(['msg_ring_5', 'msg_ring_4', 'msg_ring_3'])
    expect(list.latest_seq).toBe(5)
  })

  it('prunes the ring buffer without scanning the events that it keeps', async () => {
    const stub = env.FACILITY_DO.getByName('ring-cost-bin')
    await stub.getConfig('ring-cost-bin')

    await runInDurableObject(stub, async (instance, { storage: { sql } }) => {
      sql.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
        INSERT INTO events (event_id, received_at, http_method, body_bytes, response_status,
                            headers_json, raw_body, verification_json, sig_status)
        SELECT 'evt_' || i, i, 'POST', 0, 200, '[]', x'', '{}', 'VALID' FROM n`)

      const exec = vi.spyOn(sql, 'exec')
      await instance.updateConfig({ max_events: 299 }, 'ring-cost-bin')
      const rowsRead = exec.mock.results.reduce((sum, { value }) => sum + value.rowsRead, 0)
      exec.mockRestore()

      expect(sql.exec('SELECT MIN(seq) AS min, COUNT(*) AS n FROM events').one()).toEqual({
        min: 2,
        n: 299,
      })
      expect(rowsRead).toBeGreaterThan(0)
      expect(rowsRead).toBeLessThan(20)
    })
  })

  it('deletes expired events and keeps fresh events when DO retention alarm fires', async () => {
    const bin = 'ttl-bin'

    const oldRes = (await (
      await worker.fetch(
        await createSignedRequest({
          url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
          webhookId: 'msg_expired',
          signingKeys: [TEST_BYTES_ACTIVE],
        }),
      )
    ).json()) as { event_id: string }

    const freshRes = (await (
      await worker.fetch(
        await createSignedRequest({
          url: `https://wtf.test/in/${bin}/${TEST_INGEST_TOKEN}`,
          webhookId: 'msg_fresh',
          signingKeys: [TEST_BYTES_ACTIVE],
        }),
      )
    ).json()) as { event_id: string }

    const stub = env.FACILITY_DO.get(env.FACILITY_DO.idFromName(bin))
    const fifteenDaysAgo = Date.now() - 15 * 86_400_000

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        'UPDATE events SET received_at = ? WHERE event_id = ?',
        fifteenDaysAgo,
        oldRes.event_id,
      )
      await state.storage.setAlarm(Date.now() + 1_000)
    })

    const ran = await runDurableObjectAlarm(stub)
    expect(ran).toBe(true)

    const list = (await (
      await worker.fetch(
        new Request(`https://wtf.test/api/facilities/${bin}/events`, {
          headers: authHeaders(),
        }),
      )
    ).json()) as ListEventsResponse

    expect(list.events).toHaveLength(1)
    expect(list.events[0]?.event_id).toBe(freshRes.event_id)
  })

  it('creates the tables only in an object that stores events', async () => {
    const tables = (name: string) =>
      runInDurableObject(env.FACILITY_DO.getByName(name), (_instance, { storage: { sql } }) =>
        sql
          .exec("SELECT name FROM sqlite_master WHERE name IN ('events', 'facility_meta')")
          .toArray()
          .map((row) => row['name'])
          .sort(),
      )
    const registry = env.FACILITY_DO.getByName(':registry')
    await registry.registerBin('lazy-bin')
    await registry.getBin('lazy-bin')
    expect(await tables(':registry')).toEqual([])

    const bin = env.FACILITY_DO.getByName('lazy-bin')
    expect(await tables('lazy-bin')).toEqual([])
    expect(await bin.getEvent('evt_missing', Date.now())).toBeNull()
    expect(await tables('lazy-bin')).toEqual(['events', 'facility_meta'])

    await bin.deleteBin()
    expect(await tables('lazy-bin')).toEqual([])
    // The object is still in memory, and every method must work again.
    expect(await bin.clearEvents()).toEqual({ deleted: 0 })
    await bin.deleteBin()
    expect(await bin.reverifyEvents(0, [])).toMatchObject({ checked: 0 })
    await bin.deleteBin()
    expect((await bin.updateConfig({ max_events: 5 }, 'lazy-bin')).max_events).toBe(5)
  })

  it('serves static Inspector SPA from Worker Assets without interfering with /api or /in', async () => {
    const res = await worker.fetch(new Request('https://wtf.test/'))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Webhook Testing Facility (WTF)')

    const health = await worker.fetch(new Request('https://wtf.test/health'))
    expect(health.status).toBe(200)
    assertSecurityHeaders(health)
  })
})
