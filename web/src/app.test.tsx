import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EventDetail,
  EventSummary,
  FacilityConfigResponse,
  KeyUpdate,
  RetryChainSummary,
} from '../../src/api.ts'
import { encodeBase64, encodeUtf8, verifyWebhook } from '../../src/verify/index.ts'
import { createQueryClient } from './queries.ts'
import { createAppRouter } from './router.tsx'

const TOKEN = 'read-token-canary'
const XSS = '<img src=x onerror="alert(1)"><script>alert(1)</script>'

const summary = (id: string, seq: number, patch: Partial<EventSummary> = {}): EventSummary => ({
  seq,
  event_id: `evt_${id}`,
  received_at: 1_700_000_000_000,
  http_method: 'POST',
  body_bytes: 1,
  response_status: 200,
  webhook_id: `msg_${id}`,
  webhook_timestamp: '1700000000',
  sig_status: 'INVALID',
  rotation_state: 'NONE',
  arrival_skew_seconds: 0,
  hint_count: 0,
  cause: 'MISSING_WEBHOOK_ID',
  enc_mode: 'none',
  retry: null,
  ...patch,
})

async function detail(id: string, patch: Partial<EventDetail> = {}): Promise<EventDetail> {
  const headers: [string, string][] = patch.headers ?? [['x-hostile', XSS]]
  const rawUtf8 = patch.raw_body_utf8 ?? XSS
  const rawBytes = encodeUtf8(rawUtf8)
  return {
    ...summary(id, 1),
    ephemeral_pub_b64: null,
    iv_b64: null,
    headers,
    raw_body_b64: patch.raw_body_b64 ?? encodeBase64(rawBytes),
    raw_body_utf8: rawUtf8,
    is_valid_utf8: true,
    verification:
      patch.verification ??
      (await verifyWebhook({
        headers,
        rawBody: rawBytes,
        keys: [],
        receivedAtMs: 1_700_000_000_000,
      })),
    retry_chain: null,
    ...patch,
  }
}

const config: FacilityConfigResponse = {
  bin_id: 'default',
  chaos_status: 200,
  response_delay_ms: 0,
  strict_reject: false,
  max_events: 1000,
  retention_days: 14,
  created_at: 0,
  updated_at: 0,
  ingest_token: 'ingest-canary',
  old_ingest_token_expires_at: null,
  configured_keys: [],
}

/**
 * Answers like the Worker, behind Cloudflare Access if `access` is true. `hold` delays the detail of
 * one event until the function that it returns is called.
 */
function stubApi(
  options: {
    access?: boolean
    events?: EventSummary[]
    retryChains?: RetryChainSummary[]
    detailFor?: (id: string) => Promise<EventDetail | null>
    config?: Partial<FacilityConfigResponse>
    pageSize?: number
    /** The status of `/auth/status` in place of an answer. */
    authFails?: number
  } = {},
) {
  const { access = false } = options
  const requests: string[] = []
  let cleared = false
  let received = 2
  let changes: Partial<FacilityConfigResponse> = { ...options.config }
  const writes: [path: string, body: unknown][] = []
  const held = new Map<string, Promise<void>>()
  let slowList: Promise<void> | undefined
  const fetchStub = vi.fn(async (path: string, init: RequestInit) => {
    requests.push(path)
    const url = new URL(path, 'https://wtf.test')
    const bearer = new Headers(init.headers).get('Authorization') === `Bearer ${TOKEN}`
    const authorized = bearer || access
    if (url.pathname.endsWith('/auth/status')) {
      if (options.authFails) return new Response('', { status: options.authFails })
      const auth_method = bearer ? 'bearer' : access ? 'cf_access' : 'none'
      return Response.json({ authorized, auth_method })
    }
    if (!authorized) return Response.json({ message: 'Unauthorized.' }, { status: 401 })
    if (url.pathname === '/api/facilities') return Response.json({ bins: ['default', 'alpha'] })
    if (url.pathname.endsWith('/config')) {
      if (init.method === 'PATCH') {
        const body = JSON.parse(String(init.body))
        writes.push([url.pathname, body])
        changes = { ...changes, ...body }
      }
      return Response.json({ ...config, ...changes })
    }
    if (init.method === 'DELETE' && !url.pathname.endsWith('/events')) {
      writes.push([path, 'DELETE'])
      return Response.json({ bin_id: 'alpha', deleted: true })
    }
    if (init.method === 'PUT') {
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      writes.push([path, body])
      if (url.pathname.endsWith('/test-webhook')) {
        return Response.json({ event_id: 'evt_a', verdict: 'VALID' })
      }
      if (url.pathname.endsWith('/verification')) {
        const first = url.searchParams.get('after_seq') === '0'
        if (!first) await held.get('verification')
        return Response.json({ checked: 50, changed: 2, next_after_seq: first ? 50 : null })
      }
      const created = url.pathname.split('/api/facilities/')[1]
      if (created) return Response.json({ ...config, bin_id: created })
      if (url.pathname.endsWith('/ingest-token')) changes.ingest_token = 'replaced-canary'
      if (url.pathname.endsWith('/keys')) {
        changes.configured_keys = (body as KeyUpdate[]).map(({ id, status }) => ({
          id,
          status,
          scheme: 'v1',
        }))
      }
      return Response.json({ ...config, ...changes })
    }
    if (url.pathname.endsWith('/events')) {
      if (init.method === 'DELETE') cleared = true
      const all =
        options.events ?? [summary('c', 3), summary('b', 2), summary('a', 1)].slice(3 - received)
      const part = url.searchParams.get('webhook_id_contains') ?? ''
      const before = Number(url.searchParams.get('before_seq') ?? Number.POSITIVE_INFINITY)
      const found = all.filter((ev) => (ev.webhook_id ?? '').includes(part) && ev.seq < before)
      const events = cleared ? [] : found.slice(0, options.pageSize)
      if (!url.searchParams.has('since_seq')) await slowList
      return Response.json({
        events,
        retry_chains: options.retryChains ?? [],
        latest_seq: cleared ? 0 : options.events ? options.events.length : received,
        has_more: !cleared && events.length < found.length,
      })
    }
    const id = url.pathname.split('/evt_')[1] ?? ''
    await held.get(id)
    if (cleared || id === 'gone') {
      return Response.json({ message: `Event "evt_${id}" was not found.` }, { status: 404 })
    }
    if (options.detailFor) {
      const custom = await options.detailFor(id)
      if (custom) return Response.json(custom)
    }
    return Response.json(await detail(id))
  })
  vi.stubGlobal('fetch', fetchStub)
  return {
    requests,
    writes,
    receive() {
      received += 1
    },
    holdList() {
      const { promise, resolve } = Promise.withResolvers<void>()
      slowList = promise
      return resolve
    },
    hold(id: string) {
      const { promise, resolve } = Promise.withResolvers<void>()
      held.set(id, promise)
      return resolve
    },
  }
}

function openApp(url: string) {
  window.history.replaceState(null, '', url)
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={createAppRouter()} />
    </QueryClientProvider>,
  )
}

const shownEvent = () => {
  const id = screen.queryByText(/^evt_/)
  return id && getComputedStyle(id).visibility !== 'hidden' ? id.textContent : null
}
const inFeed = (text: string) =>
  within(document.querySelector('aside') ?? document.body).getByText(text)
const input = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
const chooseAction = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: 'Facility actions' }))
  fireEvent.click(await screen.findByRole('menuitem', { name }))
}

const confirm = async (name: string) => {
  const dialog = await screen.findByRole('alertdialog')
  fireEvent.click(within(dialog).getByRole('button', { name }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
}

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn())
  window.sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Live Inspector', () => {
  it('logs in, strips a Bearer prefix, and keeps the token out of the URL and request paths', async () => {
    const { requests } = stubApi()
    openApp('/')
    fireEvent.change(await screen.findByLabelText('READ_TOKEN'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByText('Connect'))
    expect((await screen.findByRole('alert')).textContent).toBe('Invalid or missing READ_TOKEN.')

    fireEvent.change(input('READ_TOKEN'), { target: { value: `Bearer ${TOKEN}` } })
    fireEvent.click(screen.getByText('Connect'))
    fireEvent.click(await screen.findByText('msg_a'))
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    expect(window.location.search).toBe('?event=evt_a')
    expect(requests.join() + window.location.href).not.toContain(TOKEN)
  })

  it('keeps unfinished input through an automatic refresh', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests, receive } = stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Response: 200' }))
    fireEvent.change(await screen.findByLabelText('Delay (ms)'), { target: { value: '125' } })
    const autoRefresh = await screen.findByRole('checkbox', { name: 'Auto-refresh', checked: true })
    fireEvent.click(autoRefresh)
    // A click outside closes the popover. Its focus handling needs real timers to finish.
    await waitFor(() => expect(screen.queryByText('Apply Chaos')).toBeNull())
    vi.useFakeTimers()
    fireEvent.click(autoRefresh)
    const filter = input('webhook-id')
    act(() => filter.focus())
    fireEvent.change(filter, { target: { value: 'half-typed' } })

    // Let the 250ms search debounce settle before measuring idle polls.
    await act(() => vi.advanceTimersByTimeAsync(350))
    const before = requests.length
    await act(() => vi.advanceTimersByTimeAsync(6_500))
    const polls = requests.slice(before)
    expect(polls.length).toBeGreaterThanOrEqual(2)
    // Without a new event, only the cheap request.
    expect(new Set(polls)).toEqual(new Set(['/api/events?limit=1&since_seq=2']))

    receive()
    await act(() => vi.advanceTimersByTimeAsync(3_500))
    expect(input('webhook-id')).toBe(filter)
    expect(filter.value).toBe('half-typed')
    expect(document.activeElement).toBe(filter)
    // Closing the popover must not lose the delay.
    fireEvent.click(screen.getByRole('button', { name: 'Response: 200' }))
    await act(() => vi.advanceTimersByTimeAsync(50))
    expect(input('Delay (ms)').value).toBe('125')
  })

  it('shows a new webhook without any click', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { receive } = stubApi()
    openApp('/')
    await screen.findByText('msg_b')
    expect(screen.queryByText('msg_c')).toBeNull()
    receive()
    await screen.findByText('msg_c', {}, { timeout: 4_000 })
  })

  it('lets a reload finish that is slower than the polls', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests, receive, holdList } = stubApi()
    openApp('/')
    const autoRefresh = await screen.findByRole('checkbox', { name: 'Auto-refresh' })
    await screen.findByText('msg_b')
    fireEvent.click(autoRefresh)
    vi.useFakeTimers()
    fireEvent.click(autoRefresh)
    const release = holdList()
    receive()
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(requests.filter((path) => path === '/api/events?limit=100')).toHaveLength(2)
    release()
    await act(() => vi.advanceTimersByTimeAsync(10))
    inFeed('msg_c')
  })

  it('reloads only the list for a new event, and the open event only for a retry', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const retry = (total_attempts: number) => ({
      attempt_number: 1,
      total_attempts,
      backoff_delta_ms: null,
      stale_timestamp_reused: false,
    })
    const events = [summary('a', 1, { retry: retry(1) })]
    const { requests } = stubApi({
      events,
      detailFor: (id) =>
        detail(id, {
          retry_chain: {
            webhook_id: 'msg_a',
            total_attempts: events.at(-1)?.retry?.total_attempts ?? 0,
            first_received_at: 0,
            latest_received_at: 0,
            has_stale_timestamp_reuse: false,
            attempts: [],
          },
        }),
    })
    openApp('/?event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    const reloads = (from: number) =>
      requests.slice(from).filter((path) => !path.includes('since_seq'))

    let before = requests.length
    events.unshift(summary('b', 2))
    await screen.findByText('msg_b', {}, { timeout: 4_000 })
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(reloads(before)).toEqual(['/api/events?limit=100'])

    before = requests.length
    events.splice(0, 2, summary('c', 3), summary('b', 2), summary('a', 1, { retry: retry(2) }))
    await waitFor(
      () => expect(reloads(before)).toEqual(['/api/events?limit=100', '/api/events/evt_a']),
      { timeout: 4_000 },
    )

    // The button reloads everything.
    before = requests.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
      expect(reloads(before).sort()).toEqual([
        '/api/config',
        '/api/events/evt_a',
        '/api/events?limit=100',
        '/api/facilities',
      ]),
    )
  }, 10_000)

  it('loads older events on request', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests } = stubApi({
      events: [summary('c', 3), summary('b', 2), summary('a', 1)],
      pageSize: 2,
    })
    openApp('/')
    await screen.findByText('msg_b')
    expect(screen.queryByText('msg_a')).toBeNull()
    screen.getByText('Latest 2 events · seq #3')
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await screen.findByText('msg_a')
    expect(requests).toContain('/api/events?limit=100&before_seq=2')
    screen.getByText('3 events · seq #3')
    expect(screen.queryByRole('button', { name: 'Load older events' })).toBeNull()
  })

  it('moves with the keys in the order of the grouped rows, and leaves the search with Escape', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({
      events: [
        summary('r2', 3, { webhook_id: 'msg_retry' }),
        summary('solo', 2),
        summary('r1', 1, { webhook_id: 'msg_retry' }),
      ],
    })
    openApp('/?event=evt_r2')
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Group retries' }))
    fireEvent.keyDown(document.body, { key: '/' })
    const search = input('webhook-id')
    expect(document.activeElement).toBe(search)
    fireEvent.keyDown(search, { key: 'j' })
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(document.activeElement).not.toBe(search)
    for (const [key, next] of [
      ['j', 'evt_r1'],
      ['ArrowDown', 'evt_solo'],
      ['k', 'evt_r1'],
    ] as const) {
      fireEvent.keyDown(document.body, { key })
      await waitFor(() => expect(window.location.search).toBe(`?event=${next}`))
    }
  })

  it('says on the login page why the stored token could not be checked', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({ authFails: 503 })
    openApp('/')
    expect((await screen.findByRole('alert')).textContent).toBe('HTTP 503')
    screen.getByText('Connect to Facility')
  })

  it('tells a filter without a match from an empty bin', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/?webhook_id=zzz')
    await screen.findByText('No events match the filters.')
    expect(screen.queryByText('No webhook events captured yet.')).toBeNull()
    fireEvent.click(inFeed('Show all events'))
    await screen.findByText('msg_a')
    expect(window.location.search).toBe('')
    expect(screen.queryByText('Show all events')).toBeNull()
  })

  it('warns while chaos is active, and resets it', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Response: 200' }))
    expect(screen.queryByText('Chaos active.')).toBeNull()
    fireEvent.change(input('HTTP'), { target: { value: '503' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Strict 401 on invalid' }))
    fireEvent.click(screen.getByText('Apply Chaos'))
    await screen.findByText('Chaos active.')
    screen.getByText('Senders get HTTP 503, or 401 if the signature is invalid.')
    expect(screen.queryByText('Apply Chaos')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    // The strict mode stays, because it can be the default of the facility.
    await screen.findByRole('button', { name: 'Response: 200 · 401' })
    expect(screen.queryByText('Chaos active.')).toBeNull()
  })

  it('never shows the details of another event than the selected one', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const release = stubApi().hold('a')
    openApp('/')
    fireEvent.click(await screen.findByText('msg_b'))
    await waitFor(() => expect(shownEvent()).toBe('evt_b'))
    fireEvent.click(inFeed('msg_a'))
    await screen.findByText('Loading event…')
    expect(shownEvent()).toBeNull()
    fireEvent.click(inFeed('msg_b'))
    await waitFor(() => expect(shownEvent()).toBe('evt_b'))
    release()
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(shownEvent()).toBe('evt_b')
    expect(document.querySelector('aside [aria-current=page]')?.textContent).toContain('msg_b')
  })

  it('opens a link to a facility, an event and filters, and keeps them on the other page', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests } = stubApi()
    // An id that the default parser of the router would turn into a number.
    const link = '/?bin=alpha&event=evt_a&verdict=INVALID&webhook_id=0123'
    openApp(link)
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    expect(requests).toContain('/api/facilities/alpha/events/evt_a')
    expect(requests).toContain(
      '/api/facilities/alpha/events?limit=100&webhook_id_contains=0123&sig_status=INVALID',
    )
    expect(input('webhook-id').value).toBe('0123')

    fireEvent.click(screen.getByRole('link', { name: 'Playground' }))
    await screen.findByLabelText('Load example preset')
    fireEvent.click(screen.getByRole('link', { name: 'Inspector' }))
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    expect(window.location.pathname + window.location.search).toBe(link)
  })

  it('switches the bin with the selector, and creates one only on request', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests, writes } = stubApi()
    openApp('/?event=evt_a&verdict=INVALID')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    const options = () =>
      Array.from(screen.getByLabelText<HTMLSelectElement>('Bin').options, (option) => option.value)
    await waitFor(() => expect(options()).toEqual(['default', 'alpha']))

    fireEvent.change(input('Bin'), { target: { value: 'alpha' } })
    // The event belongs to the old bin, but the filter still makes sense.
    await waitFor(() => expect(window.location.search).toBe('?verdict=INVALID&bin=alpha'))
    await waitFor(() => expect(requests).toContain('/api/facilities/alpha/config'))

    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    fireEvent.change(await screen.findByLabelText('Another bin'), {
      target: { value: ' new-bin ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(options()).toEqual(['default', 'alpha', 'new-bin']))
    expect(input('Bin').value).toBe('new-bin')
    // A created bin refuses the shared ingest token, so a look at a bin must not create it.
    expect(writes).toEqual([])

    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    fireEvent.change(await screen.findByLabelText('Another bin'), { target: { value: 'created' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(window.location.search).toBe('?verdict=INVALID&bin=created'))
    expect(writes).toEqual([['/api/facilities/created', undefined]])
  })

  it('replaces the ingest URL only after a confirmation', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    await screen.findByText(`${window.location.origin}/in/ingest-canary`)
    fireEvent.click(screen.getByRole('button', { name: 'Replace URL' }))
    expect(writes).toEqual([])
    await confirm('Replace URL')
    await waitFor(() => expect(writes).toEqual([['/api/ingest-token?keep_old=true', undefined]]))
    await screen.findByText(`${window.location.origin}/in/replaced-canary`)

    fireEvent.click(screen.getByRole('button', { name: 'Replace URL' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: /^Keep the old URL/ }))
    expect(screen.queryByText(/^The URL from before the last replacement/)).toBeNull()
    await confirm('Replace URL')
    await waitFor(() => expect(writes[1]).toEqual(['/api/ingest-token?keep_old=false', undefined]))
  })

  it('warns that a second replacement ends the overlap of the first', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({ config: { old_ingest_token_expires_at: 1_800_000_000_000 } })
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    await screen.findByText(/^The old URL also works until/)
    fireEvent.click(screen.getByRole('button', { name: 'Replace URL' }))
    await screen.findByText(/^The URL from before the last replacement/)
  })

  it('sends a test webhook from an empty bin and from the menu, and opens it', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi({
      events: [],
      config: { configured_keys: [{ id: 'a', status: 'active', scheme: 'v1' }] },
    })
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Send test webhook' }))
    await waitFor(() => expect(window.location.search).toBe('?event=evt_a'))
    await chooseAction('Send Test Webhook')
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes[1]).toEqual(['/api/test-webhook', undefined])
  })

  it('offers no test webhook with only a public key, and shows its scheme', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({
      events: [],
      config: { configured_keys: [{ id: 'a', status: 'active', scheme: 'v1a' }] },
    })
    openApp('/')
    await screen.findByText(/^To send a signed test webhook from here, add a whsec_ signing key/)
    expect(screen.queryByRole('button', { name: 'Send test webhook' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    await screen.findByText('v1a')
  })

  it('verifies every batch of stored events again, and counts them meanwhile', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests, writes, hold } = stubApi()
    const release = hold('verification')
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Verify stored events again' }))
    const before = requests.length
    await confirm('Verify again')
    await screen.findByRole('button', { name: 'Verifying… (50 checked)' })
    release()
    await screen.findByText('Events verified: 100. Verdicts changed: 4.')
    expect(writes.map(([path]) => path)).toEqual([
      '/api/events/verification?after_seq=0',
      '/api/events/verification?after_seq=50',
    ])
    await waitFor(() => expect(requests.slice(before)).toContain('/api/events?limit=100'))
  })

  it('asks before a lower limit deletes events, and not before a higher one', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save limits' })
    expect(save.disabled).toBe(true)
    fireEvent.change(input('Max events'), { target: { value: '2000' } })
    fireEvent.click(save)
    await waitFor(() =>
      expect(writes).toEqual([['/api/config', { max_events: 2000, retention_days: 14 }]]),
    )
    await waitFor(() => expect(save.disabled).toBe(true))

    fireEvent.change(input('Retention (days)'), { target: { value: '7' } })
    fireEvent.click(save)
    await screen.findByRole('alertdialog')
    expect(writes).toHaveLength(1)
    await confirm('Save limits')
    await waitFor(() =>
      expect(writes[1]).toEqual(['/api/config', { max_events: 2000, retention_days: 7 }]),
    )
  })

  it('sends limits that are not valid to the server, and does not ask about them', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save limits' })
    fireEvent.change(input('Max events'), { target: { value: '' } })
    fireEvent.click(save)
    await waitFor(() =>
      expect(writes).toEqual([['/api/config', { max_events: 0, retention_days: 14 }]]),
    )
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('refuses a bin ID that the Worker would refuse, without a request', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi()
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
    const other = await screen.findByLabelText<HTMLInputElement>('Another bin')
    fireEvent.change(other, { target: { value: 'bad bin!' } })
    screen.getByText('A bin ID has 1 to 64 letters, digits, "_" or "-".')
    expect(other.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(window.location.search).toBe('')
    expect(writes).toEqual([])
  })

  it('deletes a bin and goes to the default one, which has no such action', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi()
    openApp('/?bin=alpha&event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    await chooseAction('Delete Bin')
    expect(writes).toEqual([])
    await confirm('Delete bin')
    await waitFor(() => expect(window.location.search).toBe(''))
    expect(writes).toEqual([['/api/facilities/alpha', 'DELETE']])
    await waitFor(() => expect(input('Bin').value).toBe('default'))
    fireEvent.click(await screen.findByRole('button', { name: 'Facility actions' }))
    await screen.findByRole('menuitem', { name: 'Clear Events' })
    expect(screen.queryByRole('menuitem', { name: 'Delete Bin' })).toBeNull()
  })

  it('offers to create the ingest URL of an empty bin, then shows it in the test command', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({ events: [], config: { ingest_token: null } })
    openApp('/')
    fireEvent.click(await screen.findByRole('button', { name: 'Create ingest URL' }))
    await screen.findByText(/^curl .*\/in\/replaced-canary'/)
  })

  it('rotates keys, and keeps an unsaved secret when the popover closes', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { writes } = stubApi({ config: { configured_keys: [{ id: 'old', status: 'active' }] } })
    openApp('/')
    const details = await screen.findByRole('button', { name: 'Details' })
    fireEvent.click(details)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit keys' }))
    fireEvent.change(screen.getByLabelText('Key status'), { target: { value: 'retiring' } })
    // The secret of a saved key is not known here, so there is no field for it.
    expect(screen.queryByLabelText('Signing secret')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Generate key' }))
    const { value: secret } = input('Signing secret')
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/)

    fireEvent.click(details)
    await waitFor(() => expect(screen.queryByLabelText('Signing secret')).toBeNull())
    fireEvent.click(details)
    expect((await screen.findByLabelText<HTMLInputElement>('Signing secret')).value).toBe(secret)

    fireEvent.click(screen.getByRole('button', { name: 'Save keys' }))
    await screen.findByRole('button', { name: 'Edit keys' })
    expect(writes).toEqual([
      [
        '/api/keys',
        [
          { id: 'old', status: 'retiring' },
          { id: 'key-1', status: 'active', secret },
        ],
      ],
    ])
    expect(document.body.innerHTML + JSON.stringify(window.sessionStorage)).not.toContain(secret)
  })

  it('leaves the arrow keys to an open menu', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/')
    await screen.findByText('msg_b')
    fireEvent.click(screen.getByRole('button', { name: 'Facility actions' }))
    const item = await screen.findByRole('menuitem', { name: 'Disconnect' })
    item.focus()
    fireEvent.keyDown(item, { key: 'ArrowDown' })
    fireEvent.keyDown(item, { key: 'j' })
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(window.location.search).toBe('')
  })

  it('opens a link after the login, when the recipient has no token yet', async () => {
    stubApi()
    const link = '/?bin=alpha&event=evt_a&verdict=INVALID'
    openApp(link)
    expect((await screen.findByLabelText<HTMLInputElement>('Facility Bin ID')).value).toBe('alpha')
    fireEvent.change(input('READ_TOKEN'), { target: { value: TOKEN } })
    fireEvent.click(screen.getByText('Connect'))
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    expect(window.location.pathname + window.location.search).toBe(link)
  })

  it('does not show a deleted event again on Back', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/?event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    await chooseAction('Clear Events')
    fireEvent.click(await screen.findByRole('button', { name: 'Delete events' }))
    await screen.findByText('No webhook events captured yet.')
    expect(window.location.search).toBe('')
    window.history.back()
    expect((await screen.findByRole('alert')).textContent).toBe('Event "evt_a" was not found.')
    expect(shownEvent()).toBeNull()
  })

  it('says so when the linked event no longer exists', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/?event=evt_gone')
    expect((await screen.findByRole('alert')).textContent).toBe('Event "evt_gone" was not found.')
  })

  it('forgets the token and the events on Disconnect', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests } = stubApi()
    openApp('/?event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    await chooseAction('Disconnect')
    await screen.findByText('Connect to Facility')
    const count = requests.length
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(requests.length).toBe(count)
    expect(input('READ_TOKEN').value).toBe('')
    expect(window.sessionStorage.length).toBe(0)
    expect(document.body.textContent).not.toContain('msg_a')
    expect(window.location.search).toBe('')
  })

  it('stays disconnected behind Cloudflare Access until the next login', async () => {
    stubApi({ access: true })
    openApp('/')
    await chooseAction('Disconnect')
    await screen.findByText('Connect to Facility')
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByRole('button', { name: 'Facility actions' })
  })

  it('shows a hostile payload and header as text only', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi()
    openApp('/?event=evt_a')
    await waitFor(() => expect(document.querySelector('pre')?.textContent).toBe(XSS))
    fireEvent.click(screen.getByText('Headers (1)'))
    expect(screen.getByText(XSS).tagName).toBe('TD')
    expect(document.querySelector('img, script')).toBeNull()
  })

  it('transfers an event to Playground without extra API requests', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const { requests } = stubApi({
      detailFor: async (id) =>
        detail(id, {
          headers: [
            ['webhook-id', 'msg_transfer'],
            ['webhook-timestamp', '1700000000'],
            ['webhook-signature', 'v1,AAAA'],
          ],
          raw_body_utf8: '{"hello":"world"}',
          raw_body_b64: encodeBase64(encodeUtf8('{"hello":"world"}')),
        }),
    })
    openApp('/?event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    const before = requests.length
    fireEvent.click(screen.getByRole('button', { name: 'Open in Playground' }))
    await screen.findByLabelText('Raw headers')
    expect(input('Raw headers').value).toContain('webhook-id: msg_transfer')
    expect(input('Raw body').value).toBe('{"hello":"world"}')
    expect(input('Simulated arrival Unix sec').value).toBe('1700000000')
    expect(requests.length).toBe(before)
  })

  it('shows unified verification details and signed content on the Verification tab', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    stubApi({
      detailFor: async (id) =>
        detail(id, {
          headers: [
            ['webhook-id', 'msg_verify'],
            ['webhook-timestamp', '1700000000'],
            ['webhook-signature', 'v1,AAAA'],
          ],
          raw_body_utf8: '{"ok":true}',
          raw_body_b64: encodeBase64(encodeUtf8('{"ok":true}')),
        }),
    })
    openApp('/?event=evt_a')
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    fireEvent.click(screen.getByRole('tab', { name: 'Verification' }))
    await screen.findByText('Signature Tokens & Key Matches')
    screen.getByText('Signed Content')
    expect(document.querySelector('pre')?.textContent).toBe('msg_verify.1700000000.{"ok":true}')
  })

  it('groups only multi-attempt chains and links Retry Timeline rows', async () => {
    window.sessionStorage.setItem('wtf_read_token', TOKEN)
    const chain: RetryChainSummary = {
      webhook_id: 'msg_retry',
      total_attempts: 2,
      first_received_at: 1_700_000_000_000,
      latest_received_at: 1_700_000_005_000,
      has_stale_timestamp_reuse: false,
      attempts: [
        {
          event_id: 'evt_r1',
          seq: 1,
          attempt_number: 1,
          received_at: 1_700_000_000_000,
          backoff_delta_ms: null,
          webhook_timestamp: '1700000000',
          stale_timestamp_reused: false,
          response_status: 500,
          verdict: 'INVALID',
        },
        {
          event_id: 'evt_r2',
          seq: 2,
          attempt_number: 2,
          received_at: 1_700_000_005_000,
          backoff_delta_ms: 5000,
          webhook_timestamp: '1700000005',
          stale_timestamp_reused: false,
          response_status: 200,
          verdict: 'INVALID',
        },
      ],
    }
    const events: EventSummary[] = [
      summary('r2', 3, {
        webhook_id: 'msg_retry',
        retry: {
          attempt_number: 2,
          total_attempts: 2,
          backoff_delta_ms: 5000,
          stale_timestamp_reused: false,
        },
      }),
      summary('null', 2, { webhook_id: null }),
      summary('r1', 1, {
        webhook_id: 'msg_retry',
        response_status: 500,
        retry: {
          attempt_number: 1,
          total_attempts: 2,
          backoff_delta_ms: null,
          stale_timestamp_reused: false,
        },
      }),
      summary('solo', 0, { webhook_id: 'msg_solo' }),
    ]
    stubApi({
      events,
      retryChains: [chain],
      detailFor: async (id) =>
        detail(id, {
          retry_chain: id === 'r1' || id === 'r2' ? chain : null,
        }),
    })
    openApp('/?event=evt_r1')
    await waitFor(() => expect(shownEvent()).toBe('evt_r1'))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Group retries' }))
    await within(document.querySelector('aside') ?? document.body).findByText('2 attempts')
    expect(screen.queryByText('1 attempts')).toBeNull()
    expect(screen.queryByText('1 attempt')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Retries (2)' }))
    fireEvent.click(await screen.findByRole('link', { name: '#2' }))
    await waitFor(() => expect(shownEvent()).toBe('evt_r2'))
  })
})

describe('Playground', () => {
  it('accepts a webhook that was signed now, and follows every edit', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.change(await screen.findByLabelText('Load example preset'), {
      target: { value: 'valid' },
    })
    await screen.findByRole('heading', { name: 'VALID: Signature matches primary' })
    // A preset must leave the form ready for the own webhook of the user.
    expect(input('Simulated arrival Unix sec').value).toBe('')

    fireEvent.change(input('Raw body'), { target: { value: '{"amount":1}' } })
    await screen.findByRole('heading', { name: 'INVALID: Signature matches no local key' })
    screen.getByText('What to Check')
    expect(document.querySelector('pre')?.textContent).toMatch(/^msg_\w+\.\d+\.\{"amount":1\}$/)

    fireEvent.change(input('Simulated arrival Unix sec'), { target: { value: 'soon' } })
    await screen.findByRole('alert')
    expect(screen.queryByRole('heading', { name: /INVALID/ })).toBeNull()
  })

  it('fills the form from a pasted curl command, and signs it again', async () => {
    const { requests } = stubApi()
    openApp('/playground')
    const headers = await screen.findByLabelText<HTMLTextAreaElement>('Raw headers')
    const paste = (text: string) =>
      fireEvent.paste(headers, { clipboardData: { getData: () => text } })
    // Single lines go into the field as they are.
    expect(paste(`-H 'webhook-id: msg_1'`)).toBe(true)
    const command = `curl -X POST 'https://a.test' \\\n  -H 'webhook-id: msg_curl' \\\n  -H "x-other: 1" \\\n  --data-raw '{"a": 1}\n'`
    expect(paste(command)).toBe(false)
    expect(headers.value).toBe('webhook-id: msg_curl\nx-other: 1')
    expect(input('Raw body').value).toBe('{"a": 1}\n')
    screen.getAllByText('Body: Trailing \\n')

    fireEvent.click(screen.getByRole('button', { name: 'Sign with active key' }))
    await screen.findByRole('heading', { name: 'VALID: Signature matches primary' })
    expect(headers.value).toMatch(
      /^webhook-id: msg_curl\nx-other: 1\nwebhook-timestamp: \d+\nwebhook-signature: v1,/,
    )

    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy as curl' }))
    await screen.findByRole('button', { name: 'Copied!' })
    expect(writeText.mock.calls[0]?.[0]).toContain(`--data-raw '{"a": 1}\n'`)
    expect(requests).toEqual([])
  })

  it('verifies v1a, and says so when only keys of the other scheme are there', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.change(await screen.findByLabelText('Load example preset'), {
      target: { value: 'v1a' },
    })
    await screen.findByRole('heading', { name: 'VALID: Signature matches public' })
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Sign with active key' }).disabled,
    ).toBe(true)
    fireEvent.change(input('Signing secret'), { target: { value: 'whsec_c2VjcmV0' } })
    await screen.findByText('No v1a key (needs whpk_...)')
    // Nothing was checked, so nothing is ruled out.
    expect(screen.queryByText('What to Check')).toBeNull()
  })

  it('blames the key and not the age of an old webhook, and claims no probe that did not run', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.change(await screen.findByLabelText('Load example preset'), {
      target: { value: 'valid' },
    })
    await screen.findByRole('heading', { name: /^VALID/ })
    const headers = input('Raw headers')
    const valid = headers.value
    fireEvent.change(headers, {
      target: { value: valid.replace(/(timestamp: ).*/, '$11700000000') },
    })
    await screen.findByRole('heading', { name: 'INVALID: Signature matches no local key' })
    screen.getByText('What to Check')
    screen.getByText('ERROR: Timestamp too old on arrival')

    fireEvent.change(headers, { target: { value: valid.replace(/(signature: ).*/, '$1v1,abc') } })
    await screen.findByRole('heading', { name: 'INVALID: Signature is not valid Base64' })
    expect(screen.queryByText('What to Check')).toBeNull()
  })

  it('says that the signature is correct when only the time is wrong', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.change(await screen.findByLabelText('Load example preset'), {
      target: { value: 'valid' },
    })
    await screen.findByRole('heading', { name: /^VALID/ })
    fireEvent.change(input('Simulated arrival Unix sec'), { target: { value: '1700000000' } })
    await screen.findByRole('heading', { name: 'INVALID: Timestamp in the future on arrival' })
    screen.getByText('The signature itself is correct: it matches primary.')
    expect(screen.queryByText('What to Check')).toBeNull()
  })

  it('works without a request, and keeps the draft while the other page is open', async () => {
    const { requests } = stubApi()
    openApp('/playground')
    fireEvent.change(await screen.findByLabelText('Load example preset'), {
      target: { value: 'hex_sig' },
    })
    await screen.findByText('SIGNATURE_HEX_ENCODING_HINT')
    fireEvent.change(input('Signing secret'), { target: { value: 'whsec_typed' } })
    // The old result must not stay next to the new key.
    await screen.findByRole('heading', { name: 'INVALID: No usable local key' })
    expect(screen.queryByText('SIGNATURE_HEX_ENCODING_HINT')).toBeNull()
    expect(requests).toEqual([])

    fireEvent.click(screen.getByRole('link', { name: 'Inspector' }))
    await screen.findByText('Connect to Facility')
    fireEvent.click(screen.getByRole('link', { name: 'Playground' }))
    await screen.findByRole('heading', { name: 'INVALID: No usable local key' })
    expect(input('Signing secret').value).toBe('whsec_typed')
    expect(window.location.href + JSON.stringify({ ...window.sessionStorage })).not.toContain(
      'whsec_',
    )
  })
})
