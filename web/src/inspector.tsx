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
import { Badge } from './components/ui/badge.tsx'
import { Button } from './components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/card.tsx'
import { Checkbox } from './components/ui/checkbox.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { EventDetailPane } from './event-detail.tsx'
import { formatIsoTime, formatRelativeTime } from './format.ts'
import { authQuery, configQuery, eventsQuery, facilityKey } from './queries.ts'
import { ErrorBanner, StatusBanner, ToneBadge, VERDICTS, VerdictBadge } from './report.tsx'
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
  const events = useQuery({
    ...eventsQuery(bin, token, { sigStatus: verdict, webhookId: webhook_id }),
    refetchInterval: autoRefresh && AUTO_REFRESH_MS,
  })

  return (
    <div className="flex flex-col gap-4">
      <ChaosBar bin={bin} token={token} />
      <ErrorBanner error={events.error} />
      {events.isLoading && <StatusBanner>Loading events…</StatusBanner>}
      <FilterBar bin={bin} token={token} />
      <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <aside>
          <Card className="max-h-[75vh] gap-0 divide-y overflow-y-auto py-0">
            {events.data && (
              <EventFeed
                bin={bin}
                list={events.data}
                grouped={groupByRetry}
                nowMs={events.dataUpdatedAt}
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
        <span className="font-medium text-amber-400">Chaos Controls</span>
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
        <span className="ml-auto text-muted-foreground">
          {`Bin: ${config.bin_id} · Ring buffer: ${config.max_events} · TTL: ${config.retention_days}d · Keys: ${config.configured_keys.length}`}
        </span>
      </form>
      <ErrorBanner error={apply.error ?? error} />
      {apply.isSuccess && <StatusBanner>Updated chaos settings.</StatusBanner>}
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
            <NativeSelectOption key={value}>{value}</NativeSelectOption>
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

function EventRow({ ev, nowMs }: { ev: EventSummary; nowMs: number }) {
  const skew = ev.arrival_skew_seconds
  return (
    <Link
      to="/"
      search={(prev: InspectorSearch) => ({ ...prev, event: ev.event_id })}
      resetScroll={false}
      className="block space-y-1 px-3 py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:bg-muted"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <VerdictBadge verdict={ev.sig_status} />
        <Badge variant="outline">{ev.response_status}</Badge>
        {ev.retry && ev.retry.total_attempts > 1 && (
          <ToneBadge tone={ev.retry.stale_timestamp_reused ? 'warn' : 'neutral'}>
            {`retry ${ev.retry.attempt_number}/${ev.retry.total_attempts}${ev.retry.stale_timestamp_reused ? ' (stale ts)' : ''}`}
          </ToneBadge>
        )}
        {ev.hint_count > 0 && <ToneBadge tone="hint">{`${ev.hint_count} hint`}</ToneBadge>}
        <span className="ml-auto text-muted-foreground" title={formatIsoTime(ev.received_at)}>
          {formatRelativeTime(ev.received_at, nowMs)}
        </span>
      </div>
      <div className="truncate font-mono">{ev.webhook_id ?? '(no webhook-id)'}</div>
      <div className="flex flex-wrap gap-x-2 text-muted-foreground tabular-nums">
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
