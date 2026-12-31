import { IconAlertTriangle, IconChevronDown } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { cn } from 'cn'
import { type SubmitEvent, useEffect, useRef, useState } from 'react'
import {
  ALLOWED_CHAOS_STATUSES,
  type AllowedChaosStatus,
  type EventSummary,
  type FacilityConfig,
  type ListEventsResponse,
} from '../../src/api.ts'
import { clearEvents, fetchAuthStatus, patchConfig, setStoredToken } from './api.ts'
import { useAppState } from './app-state.tsx'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './components/ui/alert-dialog.tsx'
import { Button } from './components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/card.tsx'
import { Checkbox } from './components/ui/checkbox.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { EventDetailPane } from './event-detail.tsx'
import { formatIsoTime, formatRelativeTime } from './format.ts'
import { authQuery, configQuery, eventsQuery, facilityKey, latestSeqQuery } from './queries.ts'
import {
  DIAGNOSTIC_TITLES,
  ErrorBanner,
  StatusBanner,
  ToneBadge,
  VERDICTS,
  VerdictBadge,
  verdictLabel,
} from './report.tsx'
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

  if (auth.isLoading) return <StatusBanner>Checking credentials…</StatusBanner>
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
    <Card className="mx-auto mt-12 max-w-sm">
      <CardHeader>
        <CardTitle>
          <h2>Connect to Facility</h2>
        </CardTitle>
        <CardDescription>
          Your READ_TOKEN is kept strictly in browser sessionStorage and sent only in the
          Authorization header (never in URLs).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form className="flex flex-col gap-4" onSubmit={onSubmit}>
          <Label className="flex-col items-start">
            Facility Bin ID
            <Input name="bin" defaultValue={bin} placeholder="default" autoComplete="off" />
          </Label>
          <Label className="flex-col items-start">
            READ_TOKEN
            <Input
              name="token"
              type="password"
              defaultValue={token}
              placeholder="Bearer READ_TOKEN"
              autoComplete="off"
            />
          </Label>
          <ErrorBanner error={login.error} />
          {login.isPending && <StatusBanner>Checking credentials…</StatusBanner>}
          <Button type="submit" size="lg">
            Connect
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}

function Facility({ bin, token }: { bin: string; token: string }) {
  const { event, verdict, webhook_id } = useSearch({ from: '/' })
  const [{ autoRefresh, groupByRetry }] = useAppState()
  const queryClient = useQueryClient()
  const events = useQuery(
    eventsQuery(bin, token, { sigStatus: verdict, webhookIdContains: webhook_id }),
  )

  const shownSeq = events.data?.latest_seq
  const latest = useQuery({
    ...latestSeqQuery(bin, token, shownSeq ?? 0),
    enabled: autoRefresh && shownSeq !== undefined,
    refetchInterval: AUTO_REFRESH_MS,
  })
  // Not "greater than", because the number falls when somebody clears the events.
  const outdated = latest.data !== undefined && latest.data !== shownSeq
  // biome-ignore lint/correctness/useExhaustiveDependencies: the time makes every poll retry a failed reload
  useEffect(() => {
    if (!outdated) return
    // Let a slow reload finish. Every poll would cancel it, and it would never arrive.
    void queryClient.invalidateQueries({ queryKey: facilityKey(bin) }, { cancelRefetch: false })
  }, [outdated, latest.dataUpdatedAt, queryClient, bin])

  const previous = useRef(event)
  useEffect(() => {
    // Back from an event that replaced the feed: the focus was in it, so return it to its row.
    if (!event && previous.current && document.activeElement === document.body) {
      document.getElementById(previous.current)?.focus()
    }
    previous.current = event
  }, [event])

  // Below `lg` there is room for the feed or for the event, not for both.
  const feedOnly = cn(event && 'max-lg:hidden')
  return (
    <div className="flex flex-col gap-4">
      <ErrorBanner error={events.error ?? latest.error} />
      {events.isLoading && <StatusBanner>Loading events…</StatusBanner>}
      <div className={cn('flex flex-col gap-4', feedOnly)}>
        <ChaosBar bin={bin} token={token} />
        <FilterBar bin={bin} token={token} />
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <aside className={feedOnly}>
          <Card className="gap-0 divide-y py-0 lg:max-h-[75vh] lg:overflow-y-auto">
            {events.data && (
              <EventFeed
                bin={bin}
                list={events.data}
                grouped={groupByRetry}
                nowMs={Math.max(events.dataUpdatedAt, latest.dataUpdatedAt)}
              />
            )}
          </Card>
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

function describeResponses(config: FacilityConfig): string {
  const delay = config.response_delay_ms > 0 ? ` after ${config.response_delay_ms} ms` : ''
  const strict = config.strict_reject ? ', or 401 if the signature is invalid' : ''
  return `Senders get HTTP ${config.chaos_status}${delay}${strict}.`
}

function ChaosBar({ bin, token }: { bin: string; token: string }) {
  const queryClient = useQueryClient()
  const { data: config, error } = useQuery(configQuery(bin, token))
  const [open, setOpen] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  // Only what the user changed. The rest follows the server, so a refresh never undoes an edit.
  const [draft, setDraft] = useState<ChaosDraft>({})
  const apply = useMutation({
    mutationFn: (patch: Parameters<typeof patchConfig>[2]) => patchConfig(bin, token, patch),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: configQuery(bin, token).queryKey })
      setDraft({})
      setOpen(false)
      // Both buttons that can apply a change are gone now.
      toggle.current?.focus()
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

  // `strict_reject` is no chaos here: STRICT_REJECT can make it the normal state of a facility.
  const active = config.chaos_status >= 400 || config.response_delay_ms > 0
  return (
    <>
      <div
        className={cn(
          'flex flex-wrap items-center gap-x-3 gap-y-2',
          active && 'rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2',
        )}
      >
        <p role="status" className="flex items-center gap-1.5">
          {active && (
            <>
              <IconAlertTriangle aria-hidden className="size-4 shrink-0 text-amber-400" />
              <strong className="font-medium text-amber-400">Chaos active.</strong>
            </>
          )}
          <span>{describeResponses(config)}</span>
        </p>
        <div className="flex gap-2">
          {active && (
            <Button
              variant="outline"
              onClick={() => apply.mutate({ chaos_status: 200, response_delay_ms: 0 })}
            >
              Reset
            </Button>
          )}
          <Button
            ref={toggle}
            variant="outline"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            Chaos Controls
            <IconChevronDown data-icon="inline-end" className={cn(open && 'rotate-180')} />
          </Button>
        </div>
        <span className="text-muted-foreground sm:ml-auto">
          {`Bin: ${config.bin_id} · Ring buffer: ${config.max_events} · TTL: ${config.retention_days}d · Keys: ${config.configured_keys.length}`}
        </span>
      </div>
      {open && (
        <form
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-card p-3 ring-1 ring-foreground/10"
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
          <Label>
            HTTP
            <NativeSelect value={status} onChange={(ev) => edit({ status: ev.target.value })}>
              {ALLOWED_CHAOS_STATUSES.map((code) => (
                <NativeSelectOption key={code}>{code}</NativeSelectOption>
              ))}
            </NativeSelect>
          </Label>
          <Label>
            Delay (ms)
            <Input
              className="w-20 tabular-nums"
              type="number"
              min={0}
              max={5000}
              step={50}
              value={delay}
              onChange={(ev) => edit({ delay: ev.target.value })}
            />
          </Label>
          <Label>
            <Checkbox checked={strict} onCheckedChange={(checked) => edit({ strict: checked })} />
            Strict 401 on invalid
          </Label>
          <Button type="submit">Apply Chaos</Button>
        </form>
      )}
      <ErrorBanner error={apply.error ?? error} />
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
  const [confirming, setConfirming] = useState(false)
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
        className="flex flex-wrap items-center gap-x-4 gap-y-2"
        onSubmit={(ev) => {
          ev.preventDefault()
          if (webhookId !== null) void setSearch({ webhook_id: webhookId.trim() || undefined })
          setWebhookId(null)
        }}
      >
        <NativeSelect
          aria-label="Verdict"
          value={verdict ?? ''}
          onChange={(ev) =>
            void setSearch({ verdict: VERDICTS.find((value) => value === ev.target.value) })
          }
        >
          <NativeSelectOption value="">All verdicts</NativeSelectOption>
          {VERDICTS.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {verdictLabel(value)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <div className="flex gap-2">
          <Input
            className="w-52"
            aria-label="webhook-id"
            placeholder="Filter webhook-id…"
            value={webhookId ?? webhook_id ?? ''}
            onChange={(ev) => setWebhookId(ev.target.value)}
          />
          <Button type="submit" variant="outline">
            Filter
          </Button>
          {(verdict || webhook_id) && <ShowAllButton />}
        </div>
        <Label>
          <Checkbox
            checked={groupByRetry}
            onCheckedChange={(checked) => patchState({ groupByRetry: checked })}
          />
          Group retries
        </Label>
        <Label>
          <Checkbox
            checked={autoRefresh}
            onCheckedChange={(checked) => patchState({ autoRefresh: checked })}
          />
          Auto-refresh
        </Label>
        <div className="flex flex-1 gap-2">
          <Button
            variant="outline"
            onClick={() => void queryClient.invalidateQueries({ queryKey: facilityKey(bin) })}
          >
            Refresh
          </Button>
          <AlertDialog open={confirming} onOpenChange={setConfirming}>
            <AlertDialogTrigger render={<Button variant="destructive" />}>
              Clear Events
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{`Delete all stored events in bin "${bin}"?`}</AlertDialogTitle>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => {
                    setConfirming(false)
                    clear.mutate()
                  }}
                >
                  Delete events
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <Button variant="outline" className="ml-auto" onClick={disconnect}>
            Disconnect
          </Button>
        </div>
      </form>
    </>
  )
}

/** Not "Clear", because "Clear Events" deletes them. */
function ShowAllButton() {
  const setSearch = useSetSearch()
  return (
    <Button
      variant="outline"
      onClick={() => void setSearch({ verdict: undefined, webhook_id: undefined })}
    >
      Show all events
    </Button>
  )
}

function EventRow({ ev, nowMs }: { ev: EventSummary; nowMs: number }) {
  const skew = ev.arrival_skew_seconds
  return (
    <Link
      id={ev.event_id}
      to="/"
      search={(prev: InspectorSearch) => ({ ...prev, event: ev.event_id })}
      resetScroll={false}
      className="block space-y-1 px-3 py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-muted"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <VerdictBadge verdict={ev.sig_status} />
        <ToneBadge tone={ev.response_status >= 400 ? 'warn' : 'neutral'}>
          {ev.response_status}
        </ToneBadge>
        {ev.retry && ev.retry.total_attempts > 1 && (
          <ToneBadge tone={ev.retry.stale_timestamp_reused ? 'warn' : 'neutral'}>
            {`retry ${ev.retry.attempt_number}/${ev.retry.total_attempts}${ev.retry.stale_timestamp_reused ? ' (stale ts)' : ''}`}
          </ToneBadge>
        )}
        <span className="ml-auto text-muted-foreground" title={formatIsoTime(ev.received_at)}>
          {formatRelativeTime(ev.received_at, nowMs)}
        </span>
      </div>
      <div className="truncate font-mono">{ev.webhook_id ?? '(no webhook-id)'}</div>
      <div className="flex flex-wrap gap-x-2 text-muted-foreground tabular-nums">
        <span>{`#${ev.seq}`}</span>
        {ev.cause ? (
          <span className="text-foreground">{DIAGNOSTIC_TITLES[ev.cause]}</span>
        ) : (
          <>
            <span>{`skew ${skew === null ? 'n/a' : `${skew >= 0 ? '+' : ''}${skew.toFixed(1)}s`}`}</span>
            <span>{`${ev.body_bytes} B`}</span>
            <span>{ev.rotation_state}</span>
          </>
        )}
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
  const { verdict, webhook_id } = useSearch({ from: '/' })

  if (list.events.length === 0 && list.latest_seq > 0) {
    const filters = [
      verdict && `the verdict ${verdictLabel(verdict)}`,
      webhook_id && `"${webhook_id}" in the webhook-id`,
    ]
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No events match the filters.</EmptyTitle>
          <EmptyDescription>
            {`This bin has events, but none with ${filters.filter(Boolean).join(' and ')}.`}
          </EmptyDescription>
        </EmptyHeader>
        <ShowAllButton />
      </Empty>
    )
  }
  if (list.events.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No webhook events captured yet.</EmptyTitle>
          <EmptyDescription>
            {`POST a Standard Webhooks event to /in/${bin === 'default' ? '' : `${bin}/`}<INGEST_TOKEN>.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  if (!grouped) return list.events.map(row)

  const groups = Map.groupBy(list.events, (ev) => ev.webhook_id)
  const ungrouped = groups.get(null) ?? []
  groups.delete(null)
  return (
    <>
      {[...groups].map(([webhookId, events]) => {
        const stale = list.retry_chains.find(
          (chain) => chain.webhook_id === webhookId,
        )?.has_stale_timestamp_reuse
        return (
          <div key={webhookId} className="divide-y">
            <div className="flex items-center justify-between gap-2 bg-background px-3 py-1.5">
              <code className="truncate">{webhookId}</code>
              <ToneBadge tone={stale ? 'warn' : 'neutral'}>
                {`${events.length} attempt${events.length === 1 ? '' : 's'}${stale ? ' · stale ts reused' : ''}`}
              </ToneBadge>
            </div>
            {events.map(row)}
          </div>
        )
      })}
      {ungrouped.map(row)}
    </>
  )
}
