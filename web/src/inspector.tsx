import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { type SubmitEvent, useState } from 'react'
import {
  ALLOWED_CHAOS_STATUSES,
  type AllowedChaosStatus,
  type EventSummary,
  type ListEventsResponse,
} from '../../src/api.ts'
import { clearEvents, fetchAuthStatus, patchConfig, setStoredToken } from './api.ts'
import { useAppState } from './app-state.tsx'
import { EventDetailPane } from './event-detail.tsx'
import { formatIsoTime, formatRelativeTime } from './format.ts'
import { authQuery, configQuery, eventsQuery, facilityKey } from './queries.ts'
import { ErrorBanner, VERDICTS, VerdictBadge } from './report.tsx'
import type { InspectorSearch } from './router.tsx'

const AUTO_REFRESH_MS = 3000

/** Changes the search parameters and leaves the scroll position alone. */
function useSetSearch() {
  const navigate = useNavigate()
  return (patch: InspectorSearch) =>
    navigate({
      to: '/',
      search: (prev: InspectorSearch) => ({ ...prev, ...patch }),
      resetScroll: false,
    })
}

export function InspectorPage() {
  const { bin = 'default' } = useSearch({ from: '/' })
  const [{ token, disconnected }] = useAppState()
  const auth = useQuery({ ...authQuery(bin, token), enabled: !disconnected })

  if (auth.isLoading) return <div className="banner banner-info">Checking credentials…</div>
  if (disconnected || !auth.data?.authorized) return <Login key={bin} bin={bin} />
  return <Facility key={bin} bin={bin} token={token} />
}

function Login({ bin }: { bin: string }) {
  const [{ token }, patchState] = useAppState()
  const queryClient = useQueryClient()
  const setSearch = useSetSearch()

  const login = useMutation({
    mutationFn: async (input: { bin: string; token: string }) => {
      const status = await fetchAuthStatus(input.bin, input.token)
      if (!status.authorized) throw new Error('Invalid or missing READ_TOKEN.')
      return status
    },
    onSuccess: (status, input) => {
      const accepted = status.auth_method === 'bearer' ? input.token : ''
      if (accepted) setStoredToken(accepted)
      queryClient.clear()
      queryClient.setQueryData(authQuery(input.bin, accepted).queryKey, status)
      patchState({ token: accepted, disconnected: false })
      return setSearch({
        bin: input.bin === 'default' ? undefined : input.bin,
        ...(input.bin !== bin && { event: undefined }),
      })
    },
  })

  const onSubmit = (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault()
    const form = new FormData(ev.currentTarget)
    login.mutate({
      bin: String(form.get('bin')).trim() || 'default',
      token: String(form.get('token')).trim(),
    })
  }

  return (
    <div className="login-wrapper">
      <form className="login-card" onSubmit={onSubmit}>
        <h2 className="card-title">Connect to Facility</h2>
        <p className="muted">
          Your READ_TOKEN is kept strictly in browser sessionStorage and sent only in the
          Authorization header (never in URLs).
        </p>
        <label className="field-label">
          <span>Facility Bin ID</span>
          <input
            className="input"
            name="bin"
            defaultValue={bin}
            placeholder="default"
            autoComplete="off"
          />
        </label>
        <label className="field-label">
          <span>READ_TOKEN</span>
          <input
            className="input"
            name="token"
            type="password"
            defaultValue={token}
            placeholder="Bearer READ_TOKEN"
            autoComplete="off"
          />
        </label>
        <ErrorBanner error={login.error} />
        {login.isPending && <div className="banner banner-info">Checking credentials…</div>}
        <button type="submit" className="btn btn-primary">
          Connect
        </button>
      </form>
    </div>
  )
}

function Facility({ bin, token }: { bin: string; token: string }) {
  const { event, verdict, webhook_id } = useSearch({ from: '/' })
  const [{ autoRefresh, groupByRetry }] = useAppState()
  const events = useQuery({
    ...eventsQuery(bin, token, { sigStatus: verdict, webhookId: webhook_id }),
    refetchInterval: autoRefresh && AUTO_REFRESH_MS,
  })

  return (
    <div className="inspector-root">
      <ChaosBar bin={bin} token={token} />
      <ErrorBanner error={events.error} />
      {events.isLoading && <div className="banner banner-info">Loading events…</div>}
      <FilterBar bin={bin} token={token} />
      <div className="split-layout">
        <aside className="feed-pane">
          {events.data && (
            <EventFeed
              bin={bin}
              list={events.data}
              grouped={groupByRetry}
              nowMs={events.dataUpdatedAt}
            />
          )}
        </aside>
        <EventDetailPane bin={bin} token={token} eventId={event} />
      </div>
    </div>
  )
}

interface ChaosDraft {
  status?: string
  delay?: string
  strict?: boolean
}

function ChaosBar({ bin, token }: { bin: string; token: string }) {
  const queryClient = useQueryClient()
  const [{ autoRefresh }] = useAppState()
  const { data: config, error } = useQuery({
    ...configQuery(bin, token),
    refetchInterval: autoRefresh && AUTO_REFRESH_MS,
  })
  // Only what the user changed. The rest follows the server, so a refresh never undoes an edit.
  const [draft, setDraft] = useState<ChaosDraft>({})
  const apply = useMutation({
    mutationFn: (patch: Parameters<typeof patchConfig>[2]) => patchConfig(bin, token, patch),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: configQuery(bin, token).queryKey })
      setDraft({})
    },
  })
  if (!config) return <ErrorBanner error={error} />

  const status = draft.status ?? String(config.chaos_status)
  const delay = draft.delay ?? String(config.response_delay_ms)
  const strict = draft.strict ?? config.strict_reject
  const edit = (patch: ChaosDraft) => {
    apply.reset()
    setDraft((prev) => ({ ...prev, ...patch }))
  }

  return (
    <>
      <form
        className="chaos-bar"
        // The server validates. The browser would also refuse a delay between two steps of 50 ms.
        noValidate
        onSubmit={(ev) => {
          ev.preventDefault()
          apply.mutate({
            chaos_status: Number(status) as AllowedChaosStatus,
            response_delay_ms: Number(delay),
            strict_reject: strict,
          })
        }}
      >
        <span className="chaos-label">Chaos Controls</span>
        <label className="inline-field">
          <span>HTTP</span>
          <select
            className="input input-sm"
            value={status}
            onChange={(ev) => edit({ status: ev.target.value })}
          >
            {ALLOWED_CHAOS_STATUSES.map((code) => (
              <option key={code}>{code}</option>
            ))}
          </select>
        </label>
        <label className="inline-field">
          <span>Delay (ms)</span>
          <input
            className="input input-sm input-num"
            type="number"
            min={0}
            max={5000}
            step={50}
            value={delay}
            onChange={(ev) => edit({ delay: ev.target.value })}
          />
        </label>
        <label className="inline-field checkbox-label">
          <input
            type="checkbox"
            checked={strict}
            onChange={(ev) => edit({ strict: ev.target.checked })}
          />
          <span>Strict 401 on invalid</span>
        </label>
        <button type="submit" className="btn btn-sm btn-primary">
          Apply Chaos
        </button>
        <span className="muted small ml-auto">
          {`Bin: ${config.bin_id} · Ring buffer: ${config.max_events} · TTL: ${config.retention_days}d · Keys: ${config.configured_keys.length}`}
        </span>
      </form>
      <ErrorBanner error={apply.error ?? error} />
      {apply.isSuccess && (
        <div className="banner banner-info" role="status">
          Updated chaos settings.
        </div>
      )}
    </>
  )
}

function FilterBar({ bin, token }: { bin: string; token: string }) {
  const { verdict, webhook_id } = useSearch({ from: '/' })
  const [{ autoRefresh, groupByRetry }, patchState] = useAppState()
  const queryClient = useQueryClient()
  const setSearch = useSetSearch()
  // Null while the user is not typing: the input then follows the URL.
  const [webhookId, setWebhookId] = useState<string | null>(null)
  const clear = useMutation({
    mutationFn: () => clearEvents(bin, token),
    onSuccess: async () => {
      // First, or the refresh would ask for the event that no longer exists.
      await setSearch({ event: undefined })
      queryClient.removeQueries({ queryKey: [...facilityKey(bin), 'event'] })
      await queryClient.invalidateQueries({ queryKey: facilityKey(bin) })
    },
  })

  const disconnect = () => {
    setStoredToken('')
    patchState({ token: '', disconnected: true })
    queryClient.clear()
    void setSearch({ event: undefined })
  }

  return (
    <>
      <ErrorBanner error={clear.error} />
      <form
        className="filter-bar"
        onSubmit={(ev) => {
          ev.preventDefault()
          if (webhookId !== null) void setSearch({ webhook_id: webhookId.trim() || undefined })
          setWebhookId(null)
        }}
      >
        <select
          className="input input-sm"
          aria-label="Verdict"
          value={verdict ?? ''}
          onChange={(ev) =>
            void setSearch({ verdict: VERDICTS.find((value) => value === ev.target.value) })
          }
        >
          <option value="">All verdicts</option>
          {VERDICTS.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <input
          className="input input-sm"
          aria-label="webhook-id"
          placeholder="Filter webhook-id…"
          value={webhookId ?? webhook_id ?? ''}
          onChange={(ev) => setWebhookId(ev.target.value)}
        />
        <button type="submit" className="btn btn-sm">
          Filter
        </button>
        <label className="inline-field checkbox-label">
          <input
            type="checkbox"
            checked={groupByRetry}
            onChange={(ev) => patchState({ groupByRetry: ev.target.checked })}
          />
          <span>Group retries</span>
        </label>
        <label className="inline-field checkbox-label">
          <input
            type="checkbox"
            checked={autoRefresh}
            onChange={(ev) => patchState({ autoRefresh: ev.target.checked })}
          />
          <span>Auto-refresh</span>
        </label>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void queryClient.invalidateQueries({ queryKey: facilityKey(bin) })}
        >
          Refresh
        </button>
        <button
          type="button"
          className="btn btn-sm btn-danger"
          onClick={() => {
            if (window.confirm(`Delete all stored events in bin "${bin}"?`)) clear.mutate()
          }}
        >
          Clear Events
        </button>
        <button type="button" className="btn btn-sm ml-auto" onClick={disconnect}>
          Disconnect
        </button>
      </form>
    </>
  )
}

function EventRow({ ev, nowMs }: { ev: EventSummary; nowMs: number }) {
  const skew = ev.arrival_skew_seconds
  return (
    <Link
      to="/"
      search={(prev: InspectorSearch) => ({ ...prev, event: ev.event_id })}
      resetScroll={false}
      className="event-row"
      activeProps={{ className: 'event-row-selected' }}
    >
      <div className="event-row-top">
        <VerdictBadge verdict={ev.sig_status} />
        <span className="status-pill mono">{ev.response_status}</span>
        {ev.retry && ev.retry.total_attempts > 1 && (
          <span
            className={ev.retry.stale_timestamp_reused ? 'badge badge-warn' : 'badge badge-outline'}
          >
            {`retry ${ev.retry.attempt_number}/${ev.retry.total_attempts}${ev.retry.stale_timestamp_reused ? ' (stale ts)' : ''}`}
          </span>
        )}
        {ev.hint_count > 0 && <span className="badge badge-hint">{`${ev.hint_count} hint`}</span>}
        <span className="muted small ml-auto" title={formatIsoTime(ev.received_at)}>
          {formatRelativeTime(ev.received_at, nowMs)}
        </span>
      </div>
      <div className="event-row-mid mono">{ev.webhook_id ?? '(no webhook-id)'}</div>
      <div className="event-row-bot muted small">
        <span>{`#${ev.seq}`}</span>
        <span>{`skew ${skew === null ? 'n/a' : `${skew >= 0 ? '+' : ''}${skew.toFixed(1)}s`}`}</span>
        <span>{`${ev.body_bytes} B`}</span>
        {ev.rotation_state !== 'NONE' && <span>{ev.rotation_state}</span>}
      </div>
    </Link>
  )
}

function EventFeed(props: {
  bin: string
  list: ListEventsResponse
  grouped: boolean
  /** The time of the last refresh. Passing it makes the relative times advance on every one. */
  nowMs: number
}) {
  const { bin, list, grouped, nowMs } = props
  const row = (ev: EventSummary) => <EventRow key={ev.event_id} ev={ev} nowMs={nowMs} />

  if (list.events.length === 0) {
    return (
      <div className="event-list">
        <div className="empty-state">
          <p>No webhook events captured yet.</p>
          <p className="muted small">
            {`POST a Standard Webhooks event to /in/${bin === 'default' ? '' : `${bin}/`}<INGEST_TOKEN>.`}
          </p>
        </div>
      </div>
    )
  }
  if (!grouped) return <div className="event-list">{list.events.map(row)}</div>

  const groups = Map.groupBy(list.events, (ev) => ev.webhook_id)
  const ungrouped = groups.get(null) ?? []
  groups.delete(null)
  return (
    <div className="event-list">
      {[...groups].map(([webhookId, events]) => {
        const stale = list.retry_chains.find(
          (chain) => chain.webhook_id === webhookId,
        )?.has_stale_timestamp_reuse
        return (
          <div key={webhookId} className="retry-group">
            <div className="retry-group-header">
              <code className="mono small">{webhookId}</code>
              <span className={stale ? 'badge badge-warn' : 'badge badge-outline'}>
                {`${events.length} attempt${events.length === 1 ? '' : 's'}${stale ? ' · stale ts reused' : ''}`}
              </span>
            </div>
            {events.map(row)}
          </div>
        )
      })}
      {ungrouped.map(row)}
    </div>
  )
}
