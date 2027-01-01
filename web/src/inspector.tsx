import {
  IconAlertTriangle,
  IconChevronDown,
  IconDotsVertical,
  IconRefresh,
  IconX,
} from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { cn } from 'cn'
import { type ReactNode, type SubmitEvent, useCallback, useEffect, useRef, useState } from 'react'
import {
  ALLOWED_CHAOS_STATUSES,
  type AllowedChaosStatus,
  type EventSummary,
  type FacilityConfig,
  type FacilityConfigResponse,
  type ListEventsResponse,
} from '../../src/api.ts'
import {
  clearEvents,
  deleteBin,
  fetchAuthStatus,
  patchConfig,
  sendTestWebhook,
  setStoredToken,
} from './api.ts'
import { AppHeader } from './app-header.tsx'
import { useAppState } from './app-state.tsx'
import { BinDetails, CreateIngestUrl } from './bin-details.tsx'
import { Alert, AlertAction, AlertDescription, AlertTitle } from './components/ui/alert.tsx'
import { Button, buttonVariants } from './components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './components/ui/card.tsx'
import { Checkbox } from './components/ui/checkbox.tsx'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './components/ui/dropdown-menu.tsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from './components/ui/input-group.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './components/ui/popover.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { EventDetailPane } from './event-detail.tsx'
import { buildFeedItems } from './feed.ts'
import { buildStarterCurl, formatIsoTime, formatRelativeTime, ingestEndpointUrl } from './format.ts'
import {
  authQuery,
  configQuery,
  eventDetailQuery,
  eventsKey,
  eventsQuery,
  facilitiesQuery,
  facilityKey,
  latestSeqQuery,
} from './queries.ts'
import {
  CodeBlock,
  DIAGNOSTIC_TITLES,
  ErrorBanner,
  StatusBanner,
  ToneBadge,
  useTickingNow,
  VERDICTS,
  VerdictBadge,
  verdictLabel,
} from './report.tsx'
import type { InspectorSearch } from './search.ts'

const AUTO_REFRESH_MS = 3000
const SEARCH_DEBOUNCE_MS = 250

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

  if (auth.isLoading) {
    return (
      <>
        <AppHeader />
        <main className="p-5">
          <StatusBanner>Checking credentials…</StatusBanner>
        </main>
      </>
    )
  }
  if (disconnected || !auth.data?.authorized) {
    return <Login key={bin} bin={bin} initialError={disconnected ? null : auth.error} />
  }
  return <Facility key={bin} bin={bin} token={token} />
}

/** `initialError` says why the stored credentials could not be checked. */
function Login({ bin, initialError }: { bin: string; initialError: Error | null }) {
  const [{ token }, patchState] = useAppState()
  const queryClient = useQueryClient()
  const setSearch = useSetSearch()

  useEffect(() => {
    document.title = 'Connect · WTF'
  }, [])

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
    const rawToken = String(form.get('token'))
    login.mutate({
      bin: String(form.get('bin')).trim() || 'default',
      token: rawToken.replace(/^Bearer\s+/i, '').trim(),
    })
  }

  return (
    <>
      <AppHeader />
      <main className="flex flex-1 items-center justify-center p-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>
              <h2>Connect to Facility</h2>
            </CardTitle>
            <CardDescription>
              The READ_TOKEN is the password to the stored webhooks. It stays in this browser tab,
              and is sent only in the Authorization header, never in a URL.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form className="flex flex-col gap-4" onSubmit={onSubmit}>
              <Label className="flex-col items-start">
                Facility Bin ID
                <Input
                  name="bin"
                  defaultValue={bin}
                  placeholder="default"
                  autoComplete="off"
                  autoCapitalize="none"
                />
              </Label>
              <Label className="flex-col items-start">
                READ_TOKEN
                <Input
                  name="token"
                  type="password"
                  defaultValue={token}
                  placeholder="Paste READ_TOKEN"
                  autoComplete="current-password"
                />
              </Label>
              <p className="text-muted-foreground">
                Lost it? Nobody can read it back, but whoever runs the Worker can set a new one:{' '}
                <code className="font-mono text-foreground">READ_TOKEN</code>, or the{' '}
                <code className="font-mono text-foreground">read_token</code> in{' '}
                <code className="font-mono text-foreground">FACILITIES_JSON</code> if this bin has
                its own. No event is lost.
              </p>
              <ErrorBanner error={login.isIdle ? initialError : login.error} />
              {login.isPending && <StatusBanner>Checking credentials…</StatusBanner>}
              <Button type="submit" size="lg">
                Connect
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    </>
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

function Facility({ bin, token }: { bin: string; token: string }) {
  const { event, verdict, webhook_id } = useSearch({ from: '/' })
  const [{ autoRefresh, groupByRetry }, patchState] = useAppState()
  const queryClient = useQueryClient()
  const setSearch = useSetSearch()
  const navigate = useNavigate()
  const tickingNow = useTickingNow()

  const [chaosOpen, setChaosOpen] = useState(false)
  const [confirming, setConfirming] = useState<'clear' | 'delete' | null>(null)
  const [chaosDraft, setChaosDraft] = useState<ChaosDraft>({})
  const [webhookIdInput, setWebhookIdInput] = useState<string | null>(null)

  const searchInputRef = useRef<HTMLInputElement>(null)

  const events = useInfiniteQuery(
    eventsQuery(bin, token, { sigStatus: verdict, webhookIdContains: webhook_id }),
  )
  const config = useQuery(configQuery(bin, token))
  const facilities = useQuery(facilitiesQuery(token))

  const refreshAll = useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: facilityKey(bin) }),
        queryClient.invalidateQueries({ queryKey: facilitiesQuery(token).queryKey }),
      ]),
    [queryClient, bin, token],
  )

  const applyChaos = useMutation({
    mutationFn: (patch: Parameters<typeof patchConfig>[2]) => patchConfig(bin, token, patch),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: configQuery(bin, token).queryKey })
      setChaosDraft({})
      setChaosOpen(false)
    },
  })

  const clear = useMutation({
    mutationFn: () => clearEvents(bin, token),
    onSuccess: async () => {
      // First, or the refresh would ask for the event that no longer exists.
      await setSearch({ event: undefined })
      queryClient.removeQueries({ queryKey: [...facilityKey(bin), 'event'] })
      await queryClient.invalidateQueries({ queryKey: facilityKey(bin) })
    },
  })

  const remove = useMutation({
    mutationFn: () => deleteBin(bin, token),
    onSuccess: async () => {
      // First, or this page would load the bin that no longer exists.
      await setSearch({ bin: undefined, event: undefined })
      queryClient.removeQueries({ queryKey: facilityKey(bin) })
      queryClient.removeQueries({ queryKey: ['latest-seq', bin] })
      await queryClient.invalidateQueries({ queryKey: facilitiesQuery(token).queryKey })
    },
  })

  const sendTest = useMutation({
    mutationFn: () => sendTestWebhook(bin, token),
    onSuccess: async (sent) => {
      await refreshAll()
      await setSearch({ event: sent.event_id })
    },
  })

  const openBin = (next: string) =>
    void setSearch({
      bin: next === 'default' ? undefined : next,
      ...(next !== bin && { event: undefined }),
    })

  const disconnect = () => {
    setStoredToken('')
    patchState({ token: '', disconnected: true })
    queryClient.clear()
    void setSearch({ event: undefined })
  }

  // Only poll against real data, never stale placeholder data from a previous filter.
  const shownSeq = events.isPlaceholderData ? undefined : events.data?.latest_seq
  const latest = useQuery({
    ...latestSeqQuery(bin, token, shownSeq ?? 0),
    enabled: autoRefresh && shownSeq !== undefined,
    refetchInterval: AUTO_REFRESH_MS,
  })
  const latestSeq = latest.data
  // biome-ignore lint/correctness/useExhaustiveDependencies: the time makes every poll retry a failed reload
  useEffect(() => {
    if (latestSeq === undefined || shownSeq === undefined || latestSeq === shownSeq) return
    // Let a slow reload finish. Every poll would cancel it, and it would never arrive.
    const options = { cancelRefetch: false }
    void queryClient.invalidateQueries({ queryKey: eventsKey(bin) }, options)
    // The number falls when somebody clears the events, so the open event can be gone too.
    if (latestSeq < shownSeq) {
      void queryClient.invalidateQueries({ queryKey: [...facilityKey(bin), 'event'] }, options)
    }
  }, [latestSeq, shownSeq, latest.dataUpdatedAt, queryClient, bin])

  // A stored event never changes, but a retry adds an attempt to its chain. The body can have
  // several MiB, so nothing else reloads the open event.
  const selectedAttempts = events.data?.events.find((ev) => ev.event_id === event)?.retry
    ?.total_attempts
  useEffect(() => {
    if (event === undefined || selectedAttempts === undefined) return
    const { queryKey } = eventDetailQuery(bin, token, event)
    const shown = queryClient.getQueryData(queryKey)
    if (shown && shown.retry_chain?.total_attempts !== selectedAttempts) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }, [selectedAttempts, event, queryClient, bin, token])

  // Debounced live webhook-id filter while typing.
  useEffect(() => {
    if (webhookIdInput === null) return
    const next = webhookIdInput.trim() || undefined
    if (next === webhook_id) return
    const id = window.setTimeout(() => {
      void navigate({
        to: '/',
        search: (prev: InspectorSearch) => ({ ...prev, webhook_id: next }),
        resetScroll: false,
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [webhookIdInput, webhook_id, navigate])

  // Return focus to the row when backing out of the mobile detail view, and keep active row in view.
  const previousEvent = useRef(event)
  useEffect(() => {
    if (!event && previousEvent.current && document.activeElement === document.body) {
      document.getElementById(previousEvent.current)?.focus()
    } else if (event) {
      document.getElementById(event)?.scrollIntoView?.({ block: 'nearest' })
    }
    previousEvent.current = event
  }, [event])

  // Keyboard shortcuts: j/k (or arrows) to move in the feed, / to search, r to refresh.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      // A closed menu opens on an arrow key, and prevents the default.
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return
      const active = document.activeElement as HTMLElement | null
      const tag = active?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) {
        return
      }
      // An open menu or dialog uses the arrows and letters itself.
      if (active?.closest('[role=menu], [role=dialog], [role=alertdialog]')) return
      if (ev.key === '/') {
        ev.preventDefault()
        searchInputRef.current?.focus()
        return
      }
      if (ev.key === 'r') {
        void refreshAll()
        return
      }
      if (ev.key === 'j' || ev.key === 'k' || ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        const list = buildFeedItems(events.data?.events ?? [], groupByRetry).flat()
        if (list.length === 0) return
        ev.preventDefault()
        const down = ev.key === 'j' || ev.key === 'ArrowDown'
        const idx = list.findIndex((item) => item.event_id === event)
        const nextIdx =
          idx === -1 ? 0 : down ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1)
        const target = list[nextIdx]
        if (target && target.event_id !== event) {
          void navigate({
            to: '/',
            search: (prev: InspectorSearch) => ({ ...prev, event: target.event_id }),
            resetScroll: false,
          })
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [event, events.data, groupByRetry, navigate, refreshAll])

  const cfg = config.data
  const chaosActive = cfg !== undefined && (cfg.chaos_status >= 400 || cfg.response_delay_ms > 0)
  const chaosStatusValue = chaosDraft.status ?? String(cfg?.chaos_status ?? 200)
  const chaosDelayValue = chaosDraft.delay ?? String(cfg?.response_delay_ms ?? 0)
  const chaosStrictValue = chaosDraft.strict ?? cfg?.strict_reject ?? false
  const editChaos = (patch: ChaosDraft) => {
    applyChaos.reset()
    setChaosDraft((prev) => ({ ...prev, ...patch }))
  }

  const topError =
    events.error ??
    latest.error ??
    config.error ??
    facilities.error ??
    clear.error ??
    remove.error ??
    sendTest.error ??
    applyChaos.error
  const nowMs = Math.max(tickingNow, events.dataUpdatedAt, latest.dataUpdatedAt)
  const hasFilters = Boolean(verdict || webhook_id)
  const feedOnly = cn(event && 'max-lg:hidden')
  const knownBins = facilities.data?.bins ?? []
  // A bin that has received nothing yet is not in the list.
  const bins = knownBins.includes(bin) ? knownBins : [...knownBins, bin]

  const headerControls = (
    <>
      <span aria-hidden className="text-muted-foreground max-sm:hidden">
        Bin
      </span>
      <NativeSelect
        aria-label="Bin"
        size="sm"
        className="min-w-24 font-mono max-sm:flex-1 sm:max-w-56"
        value={bin}
        onChange={(ev) => openBin(ev.target.value)}
      >
        {bins.map((id) => (
          <NativeSelectOption key={id}>{id}</NativeSelectOption>
        ))}
      </NativeSelect>

      <BinDetails bin={bin} token={token} config={cfg} onOpen={openBin} />

      <Popover open={chaosOpen} onOpenChange={setChaosOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className={cn(
                'font-mono tabular-nums',
                chaosActive &&
                  'border-amber-400/40 bg-amber-400/10 text-amber-400 hover:bg-amber-400/15',
              )}
            />
          }
        >
          {chaosActive
            ? `Chaos: ${cfg.chaos_status}`
            : cfg
              ? `Response: ${cfg.chaos_status}${cfg.strict_reject ? ' · 401' : ''}`
              : 'Response'}
          <IconChevronDown data-icon="inline-end" />
        </PopoverTrigger>
        <PopoverContent align="end">
          {cfg ? (
            <form
              className="flex flex-col gap-3"
              // The server validates. The browser would also refuse a delay between two steps of 50 ms.
              noValidate
              onSubmit={(ev) => {
                ev.preventDefault()
                applyChaos.mutate({
                  chaos_status: Number(chaosStatusValue) as AllowedChaosStatus,
                  response_delay_ms: Number(chaosDelayValue),
                  strict_reject: chaosStrictValue,
                })
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <PopoverTitle className="text-xs">Chaos Controls</PopoverTitle>
                {chaosActive && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => applyChaos.mutate({ chaos_status: 200, response_delay_ms: 0 })}
                  >
                    Reset
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Label className="flex-col items-start gap-1">
                  HTTP
                  <NativeSelect
                    className="w-full"
                    value={chaosStatusValue}
                    onChange={(ev) => editChaos({ status: ev.target.value })}
                  >
                    {ALLOWED_CHAOS_STATUSES.map((code) => (
                      <NativeSelectOption key={code}>{code}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Label>
                <Label className="flex-col items-start gap-1">
                  Delay (ms)
                  <Input
                    className="w-full font-mono tabular-nums"
                    type="number"
                    min={0}
                    max={5000}
                    step={50}
                    value={chaosDelayValue}
                    onChange={(ev) => editChaos({ delay: ev.target.value })}
                  />
                </Label>
              </div>
              <div className="flex flex-col gap-1">
                <Label>
                  <Checkbox
                    checked={chaosStrictValue}
                    onCheckedChange={(checked) => editChaos({ strict: checked })}
                  />
                  Strict 401 on invalid
                </Label>
                <p className="pl-6 text-[11px] text-muted-foreground">
                  Overrides the response with 401 when the signature is invalid.
                </p>
              </div>
              <ErrorBanner error={applyChaos.error} />
              <Button type="submit" size="sm">
                Apply Chaos
              </Button>
            </form>
          ) : (
            <p className="text-xs text-muted-foreground">Loading facility config…</p>
          )}
        </PopoverContent>
      </Popover>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="icon-sm" aria-label="Facility actions" />}
        >
          <IconDotsVertical />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem disabled={sendTest.isPending} onClick={() => sendTest.mutate()}>
            Send Test Webhook
          </DropdownMenuItem>
          <DropdownMenuItem onClick={disconnect}>Disconnect</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => setConfirming('clear')}>
            Clear Events
          </DropdownMenuItem>
          {bin !== 'default' && (
            <DropdownMenuItem variant="destructive" onClick={() => setConfirming('delete')}>
              Delete Bin
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )

  return (
    <>
      <AppHeader right={headerControls} />

      <ConfirmDialog
        open={confirming === 'clear'}
        onOpenChange={(open) => setConfirming(open ? 'clear' : null)}
        title={`Delete all stored events in bin "${bin}"?`}
        description="This permanently deletes every event in this bin, including events hidden by active filters. This cannot be undone."
        action="Delete events"
        onConfirm={() => clear.mutate()}
      />
      <ConfirmDialog
        open={confirming === 'delete'}
        onOpenChange={(open) => setConfirming(open ? 'delete' : null)}
        title={`Delete bin "${bin}"?`}
        description="This permanently deletes its events, settings, signing keys and its own ingest URL. This cannot be undone. If the Worker has a shared INGEST_TOKEN, a webhook with it creates the bin again."
        action="Delete bin"
        onConfirm={() => remove.mutate()}
      />

      {/* Amber banner only when chaos is actively altering responses */}
      {chaosActive && cfg && (
        <Alert
          role="status"
          className="shrink-0 rounded-none border-x-0 border-t-0 border-amber-400/30 bg-amber-400/10 px-4 text-amber-400"
        >
          <IconAlertTriangle aria-hidden />
          <AlertTitle>Chaos active.</AlertTitle>
          <AlertDescription className="text-foreground">{describeResponses(cfg)}</AlertDescription>
          <AlertAction>
            <Button
              variant="outline"
              size="xs"
              className="text-foreground"
              onClick={() => applyChaos.mutate({ chaos_status: 200, response_delay_ms: 0 })}
            >
              Reset
            </Button>
          </AlertAction>
        </Alert>
      )}

      {topError && (
        <div className="shrink-0 border-b px-4 py-2">
          <ErrorBanner error={topError} />
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[21rem_minmax(0,1fr)] xl:grid-cols-[23rem_minmax(0,1fr)]">
        <aside className={cn('flex min-h-0 flex-col border-r bg-card/30', feedOnly)}>
          {/* Attached feed toolbar */}
          <div className="flex shrink-0 flex-col gap-2 border-b bg-card/60 p-3">
            <form
              onSubmit={(ev) => {
                ev.preventDefault()
                const next = (webhookIdInput ?? webhook_id ?? '').trim() || undefined
                void setSearch({ webhook_id: next })
                setWebhookIdInput(null)
              }}
            >
              <InputGroup>
                <InputGroupInput
                  ref={searchInputRef}
                  aria-label="webhook-id"
                  placeholder="Search webhook-id… (/)"
                  autoCapitalize="none"
                  className="font-mono"
                  value={webhookIdInput ?? webhook_id ?? ''}
                  onChange={(ev) => setWebhookIdInput(ev.target.value)}
                  onKeyDown={(ev) => {
                    if (ev.key === 'Escape') ev.currentTarget.blur()
                  }}
                />
                {(webhookIdInput ?? webhook_id) && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      aria-label="Clear search"
                      onClick={() => {
                        setWebhookIdInput(null)
                        void setSearch({ webhook_id: undefined })
                      }}
                    >
                      <IconX />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect
                aria-label="Verdict"
                size="sm"
                className="min-w-28 flex-1"
                value={verdict ?? ''}
                onChange={(ev) =>
                  void setSearch({
                    verdict: VERDICTS.find((value) => value === ev.target.value),
                  })
                }
              >
                <NativeSelectOption value="">All verdicts</NativeSelectOption>
                {VERDICTS.map((value) => (
                  <NativeSelectOption key={value} value={value}>
                    {verdictLabel(value)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Label className="gap-1.5 text-[11px] font-normal text-muted-foreground">
                <Checkbox
                  checked={groupByRetry}
                  onCheckedChange={(checked) => patchState({ groupByRetry: checked })}
                />
                Group retries
              </Label>
              <Label className="gap-1.5 text-[11px] font-normal text-muted-foreground">
                <Checkbox
                  checked={autoRefresh}
                  onCheckedChange={(checked) => patchState({ autoRefresh: checked })}
                />
                <span className="inline-flex items-center gap-1">
                  {autoRefresh && (
                    <span aria-hidden className="size-1.5 rounded-full bg-emerald-400" />
                  )}
                  Auto-refresh
                </span>
              </Label>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="Refresh"
                title="Refresh (r)"
                onClick={() => void refreshAll()}
              >
                <IconRefresh className={cn(events.isFetching && 'animate-spin')} />
              </Button>
            </div>

            {hasFilters && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>Filters active</span>
                <ShowAllButton
                  onClear={() => {
                    setWebhookIdInput(null)
                    void setSearch({ verdict: undefined, webhook_id: undefined })
                  }}
                />
              </div>
            )}
          </div>

          {/* Scrollable event feed */}
          <div
            className={cn(
              'min-h-0 flex-1 overflow-y-auto',
              events.isPlaceholderData && 'opacity-60 transition-opacity',
            )}
          >
            {events.isLoading && (
              <div className="p-3">
                <StatusBanner>Loading events…</StatusBanner>
              </div>
            )}
            {events.data && (
              <EventFeed
                list={events.data}
                grouped={groupByRetry}
                nowMs={nowMs}
                starter={
                  cfg && (
                    <>
                      <StarterUrl bin={bin} token={token} config={cfg} />
                      {cfg.configured_keys.some((key) => key.scheme === 'v1') ? (
                        <Button
                          size="sm"
                          className="self-start"
                          disabled={sendTest.isPending}
                          onClick={() => sendTest.mutate()}
                        >
                          Send test webhook
                        </Button>
                      ) : (
                        <EmptyDescription>
                          To send a signed test webhook from here, add a whsec_ signing key under
                          Details.
                        </EmptyDescription>
                      )}
                    </>
                  )
                }
              />
            )}
            {events.hasNextPage && (
              <div className="flex justify-center border-t border-border/60 p-3">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={events.isFetchingNextPage}
                  onClick={() => void events.fetchNextPage()}
                >
                  {events.isFetchingNextPage ? 'Loading…' : 'Load older events'}
                </Button>
              </div>
            )}
          </div>

          {events.data && events.data.events.length > 0 && (
            <div className="shrink-0 border-t bg-card/40 px-3 py-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
              {`${events.data.has_more ? 'Latest ' : ''}${events.data.events.length} events · seq #${events.data.latest_seq}`}
            </div>
          )}
        </aside>

        <EventDetailPane bin={bin} token={token} eventId={event} />
      </div>
    </>
  )
}

/** Not "Clear", because "Clear Events" deletes them. */
function ShowAllButton({ onClear }: { onClear: () => void }) {
  return (
    <Button variant="outline" size="xs" onClick={onClear}>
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
      className="block space-y-1 border-l-2 border-l-transparent px-3 py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-l-primary aria-[current=page]:bg-muted/80"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <VerdictBadge verdict={ev.sig_status} />
        {ev.response_status >= 400 ? (
          <ToneBadge tone="warn">{ev.response_status}</ToneBadge>
        ) : (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {ev.response_status}
          </span>
        )}
        {ev.retry && ev.retry.total_attempts > 1 && (
          <ToneBadge tone={ev.retry.stale_timestamp_reused ? 'warn' : 'neutral'}>
            {`${ev.retry.attempt_number}/${ev.retry.total_attempts}${ev.retry.stale_timestamp_reused ? ' stale' : ''}`}
          </ToneBadge>
        )}
        <time
          className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums"
          dateTime={formatIsoTime(ev.received_at)}
          title={formatIsoTime(ev.received_at)}
        >
          {formatRelativeTime(ev.received_at, nowMs)}
        </time>
      </div>
      <div className="truncate font-mono text-[13px] font-medium">
        {ev.webhook_id ?? '(no webhook-id)'}
      </div>
      <div className="flex flex-wrap gap-x-2 text-[11px] text-muted-foreground tabular-nums">
        <span className="font-mono">{`#${ev.seq}`}</span>
        {ev.cause ? (
          <span className="truncate text-foreground/90">{DIAGNOSTIC_TITLES[ev.cause]}</span>
        ) : (
          <>
            <span className="font-mono">
              {`skew ${skew === null ? 'n/a' : `${skew >= 0 ? '+' : ''}${skew.toFixed(1)}s`}`}
            </span>
            <span className="font-mono">{`${ev.body_bytes} B`}</span>
            {ev.rotation_state === 'DUAL_ROTATION_HEALTHY' && (
              <span className="text-emerald-400">Dual rotation</span>
            )}
          </>
        )}
      </div>
    </Link>
  )
}

/** The ingest URL in an empty bin. */
function StarterUrl(props: { bin: string; token: string; config: FacilityConfigResponse }) {
  const { bin, token, config } = props
  if (config.ingest_token === null) {
    return (
      <>
        <EmptyDescription>Create the URL that your sender calls.</EmptyDescription>
        <CreateIngestUrl bin={bin} token={token} />
      </>
    )
  }
  const url = ingestEndpointUrl(window.location.origin, bin, config.ingest_token)
  return (
    <>
      <EmptyDescription>Send a Standard Webhooks POST request to this bin:</EmptyDescription>
      <CodeBlock copyLabel="Copy test curl">{buildStarterCurl(url)}</CodeBlock>
    </>
  )
}

function EventFeed(props: {
  list: ListEventsResponse
  grouped: boolean
  /** The time of the last refresh or tick. Passing it makes relative times advance. */
  nowMs: number
  starter: ReactNode
}) {
  const { list, grouped, nowMs, starter } = props
  const row = (ev: EventSummary) => <EventRow key={ev.event_id} ev={ev} nowMs={nowMs} />
  const { verdict, webhook_id } = useSearch({ from: '/' })

  if (list.events.length === 0 && list.latest_seq > 0) {
    const filters = [
      verdict && `the verdict ${verdictLabel(verdict)}`,
      webhook_id && `"${webhook_id}" in the webhook-id`,
    ]
    return (
      <Empty className="p-6">
        <EmptyHeader>
          <EmptyTitle>No events match the filters.</EmptyTitle>
          <EmptyDescription>
            {`This bin has events, but none with ${filters.filter(Boolean).join(' and ')}.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  if (list.events.length === 0) {
    return (
      <Empty className="items-stretch p-5 text-left">
        <EmptyHeader className="items-start text-left">
          <EmptyTitle>No webhook events captured yet.</EmptyTitle>
        </EmptyHeader>
        {starter}
        <Link
          to="/playground"
          search={(prev: InspectorSearch) => prev}
          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'self-start' })}
        >
          Open Playground
        </Link>
      </Empty>
    )
  }

  return (
    <ul className="divide-y divide-border/60">
      {buildFeedItems(list.events, grouped).map((events) => {
        const [first] = events
        if (!first) return null
        if (events.length === 1) return <li key={first.event_id}>{row(first)}</li>
        const chain = list.retry_chains.find((entry) => entry.webhook_id === first.webhook_id)
        const total = chain?.total_attempts ?? events.length
        const label =
          total > events.length ? `${events.length} of ${total} shown` : `${events.length} attempts`
        return (
          <li key={`group:${first.webhook_id}`} className="bg-card/20">
            <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-background/70 px-3 py-1.5">
              <code className="truncate font-mono text-[11px] font-medium text-muted-foreground">
                {first.webhook_id}
              </code>
              <ToneBadge tone={chain?.has_stale_timestamp_reuse ? 'warn' : 'neutral'}>
                {`${label}${chain?.has_stale_timestamp_reuse ? ' · stale ts' : ''}`}
              </ToneBadge>
            </div>
            <ul className="divide-y divide-border/40">
              {events.map((ev) => (
                <li key={ev.event_id}>{row(ev)}</li>
              ))}
            </ul>
          </li>
        )
      })}
    </ul>
  )
}
