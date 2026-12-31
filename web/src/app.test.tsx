import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventDetail, EventSummary, FacilityConfigResponse } from '../../src/api.ts'
import { encodeUtf8, verifyWebhook } from '../../src/verify/index.ts'
import { createQueryClient } from './queries.ts'
import { createAppRouter } from './router.tsx'

const TOKEN = 'read-token-canary'
const XSS = '<img src=x onerror="alert(1)"><script>alert(1)</script>'

const summary = (id: string, seq: number): EventSummary => ({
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
})

async function detail(id: string): Promise<EventDetail> {
  const headers: [string, string][] = [['x-hostile', XSS]]
  return {
    ...summary(id, 1),
    ephemeral_pub_b64: null,
    iv_b64: null,
    headers,
    raw_body_b64: '',
    raw_body_utf8: XSS,
    is_valid_utf8: true,
    verification: await verifyWebhook({ headers, rawBody: encodeUtf8(XSS), keys: [] }),
    retry_chain: null,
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
  configured_keys: [],
}

/**
 * Answers like the Worker, behind Cloudflare Access if `access` is true. `hold` delays the detail of
 * one event until the function that it returns is called.
 */
function stubApi({ access = false } = {}) {
  const requests: string[] = []
  let cleared = false
  let received = 2
  let chaos = {}
  const held = new Map<string, Promise<void>>()
  let slowList: Promise<void> | undefined
  const fetchStub = vi.fn(async (path: string, init: RequestInit) => {
    requests.push(path)
    const url = new URL(path, 'https://wtf.test')
    const bearer = new Headers(init.headers).get('Authorization') === `Bearer ${TOKEN}`
    const authorized = bearer || access
    if (url.pathname.endsWith('/auth/status')) {
      const auth_method = bearer ? 'bearer' : access ? 'cf_access' : 'none'
      return Response.json({ authorized, auth_method })
    }
    if (!authorized) return Response.json({ message: 'Unauthorized.' }, { status: 401 })
    if (url.pathname.endsWith('/config')) {
      if (init.method === 'PATCH') chaos = { ...chaos, ...JSON.parse(String(init.body)) }
      return Response.json({ ...config, ...chaos })
    }
    if (url.pathname.endsWith('/events')) {
      if (init.method === 'DELETE') cleared = true
      const all = [summary('c', 3), summary('b', 2), summary('a', 1)].slice(3 - received)
      const part = url.searchParams.get('webhook_id_contains') ?? ''
      const events = cleared ? [] : all.filter((ev) => ev.webhook_id?.includes(part))
      if (!url.searchParams.has('since_seq')) await slowList
      return Response.json({ events, retry_chains: [], latest_seq: cleared ? 0 : received })
    }
    const id = url.pathname.split('/evt_')[1] ?? ''
    await held.get(id)
    if (cleared || id === 'gone') {
      return Response.json({ message: `Event "evt_${id}" was not found.` }, { status: 404 })
    }
    return Response.json(await detail(id))
  })
  vi.stubGlobal('fetch', fetchStub)
  return {
    requests,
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
  it('logs in, and keeps the token out of the URL and of every request path', async () => {
    const { requests } = stubApi()
    openApp('/')
    fireEvent.change(await screen.findByLabelText('READ_TOKEN'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByText('Connect'))
    expect((await screen.findByRole('alert')).textContent).toBe('Invalid or missing READ_TOKEN.')

    fireEvent.change(input('READ_TOKEN'), { target: { value: TOKEN } })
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
    fireEvent.click(await screen.findByText('Chaos Controls'))
    const autoRefresh = await screen.findByRole('checkbox', { name: 'Auto-refresh', checked: true })
    fireEvent.click(autoRefresh)
    vi.useFakeTimers()
    fireEvent.click(autoRefresh)
    const filter = input('webhook-id')
    filter.focus()
    fireEvent.change(filter, { target: { value: 'half-typed' } })
    fireEvent.change(input('Delay (ms)'), { target: { value: '125' } })

    const before = requests.length
    await act(() => vi.advanceTimersByTimeAsync(6_500))
    const polls = requests.slice(before)
    expect(polls.length).toBeGreaterThanOrEqual(2)
    // Without a new event, only the cheap request.
    expect(new Set(polls)).toEqual(new Set(['/api/events?limit=1&since_seq=2']))

    receive()
    await act(() => vi.advanceTimersByTimeAsync(3_500))
    inFeed('msg_c')
    expect(input('webhook-id')).toBe(filter)
    expect(filter.value).toBe('half-typed')
    expect(document.activeElement).toBe(filter)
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
    fireEvent.click(await screen.findByText('Chaos Controls'))
    expect(screen.queryByText('Chaos active.')).toBeNull()
    fireEvent.change(input('HTTP'), { target: { value: '503' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Strict 401 on invalid' }))
    fireEvent.click(screen.getByText('Apply Chaos'))
    await screen.findByText('Chaos active.')
    screen.getByText('Senders get HTTP 503, or 401 if the signature is invalid.')
    expect(screen.queryByText('Apply Chaos')).toBeNull()
    fireEvent.click(screen.getByText('Reset'))
    // The strict mode stays, because it can be the default of the facility.
    await screen.findByText('Senders get HTTP 200, or 401 if the signature is invalid.')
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

    fireEvent.click(screen.getByText('Paste & Diagnose (Offline)'))
    await screen.findByText('Demo presets:')
    fireEvent.click(screen.getByText('Live Inspector'))
    await waitFor(() => expect(shownEvent()).toBe('evt_a'))
    expect(window.location.pathname + window.location.search).toBe(link)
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
    fireEvent.click(screen.getByText('Clear Events'))
    fireEvent.click(await screen.findByText('Delete events'))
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
    fireEvent.click(screen.getByText('Disconnect'))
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
    fireEvent.click(await screen.findByText('Disconnect'))
    await screen.findByText('Connect to Facility')
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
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
})

describe('Paste & Diagnose', () => {
  it('accepts a webhook that was signed now, and follows every edit', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.click(await screen.findByText('Valid v1'))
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

  it('blames the key and not the age of an old webhook, and claims no probe that did not run', async () => {
    stubApi()
    openApp('/playground')
    fireEvent.click(await screen.findByText('Valid v1'))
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
    fireEvent.click(await screen.findByText('Valid v1'))
    await screen.findByRole('heading', { name: /^VALID/ })
    fireEvent.change(input('Simulated arrival Unix sec'), { target: { value: '1700000000' } })
    await screen.findByRole('heading', { name: 'INVALID: Timestamp in the future on arrival' })
    screen.getByText('The signature itself is correct: it matches primary.')
    expect(screen.queryByText('What to Check')).toBeNull()
  })

  it('works without a request, and keeps the draft while the other page is open', async () => {
    const { requests } = stubApi()
    openApp('/playground')
    fireEvent.click(await screen.findByText('Hex Signature Bug'))
    await screen.findByText('SIGNATURE_HEX_ENCODING_HINT')
    fireEvent.change(input('Signing secret'), { target: { value: 'whsec_typed' } })
    // The old result must not stay next to the new key.
    await screen.findByRole('heading', { name: 'INVALID: No usable local key' })
    expect(screen.queryByText('SIGNATURE_HEX_ENCODING_HINT')).toBeNull()
    expect(requests).toEqual([])

    fireEvent.click(screen.getByText('Live Inspector'))
    await screen.findByText('Connect to Facility')
    fireEvent.click(screen.getByText('Paste & Diagnose (Offline)'))
    await screen.findByRole('heading', { name: 'INVALID: No usable local key' })
    expect(input('Signing secret').value).toBe('whsec_typed')
    expect(window.location.href + JSON.stringify({ ...window.sessionStorage })).not.toContain(
      'whsec_',
    )
  })
})
