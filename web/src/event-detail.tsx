import { IconArrowLeft, IconFlask } from '@tabler/icons-react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'
import type { EventDetail, RetryChainSummary } from '../../src/api.ts'
import { useAppState } from './app-state.tsx'
import { Button, buttonVariants } from './components/ui/button.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { TableCell, TableRow } from './components/ui/table.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs.tsx'
import {
  buildCurlCommand,
  formatHeadersText,
  formatIsoTime,
  formatJsonPretty,
  inspectBodyBytes,
  isExactText,
} from './format.ts'
import { eventDetailQuery } from './queries.ts'
import {
  BodyCues,
  CodeBlock,
  CopyButton,
  DataTable,
  DiagnosticFactsStrip,
  ErrorBanner,
  SecondaryDiagnostics,
  ToneBadge,
  useTickingNow,
  VerdictBadge,
  VerdictHeadline,
  VerificationReport,
  verdictDotClass,
  verdictLabel,
  verdictSummary,
} from './report.tsx'
import type { InspectorSearch } from './search.ts'

type DetailTab = 'payload' | 'headers' | 'verification' | 'retries'
type PayloadFormat = 'json' | 'raw' | 'base64'

const SPEC_HEADER = /^(?:webhook|svix)-(?:id|timestamp|signature)$/i

export function EventDetailPane(props: {
  bin: string
  token: string
  eventId?: string | undefined
}) {
  const { bin, token, eventId } = props
  const [, patchState] = useAppState()
  const navigate = useNavigate()
  // Kept here so the chosen tab and payload format persist across events.
  const [tab, setTab] = useState<DetailTab>('payload')
  const [payloadFormat, setPayloadFormat] = useState<PayloadFormat>('json')
  const nowMs = useTickingNow()
  const { data, error, isPlaceholderData } = useQuery({
    ...eventDetailQuery(bin, token, eventId ?? ''),
    enabled: eventId !== undefined,
    placeholderData: keepPreviousData,
  })
  const heading = useRef<HTMLHeadingElement>(null)
  const back = useRef<HTMLAnchorElement>(null)
  const shownId = isPlaceholderData ? undefined : data?.event_id

  useEffect(() => {
    // On a wide screen the link is hidden, and the focus stays in the feed next to the event.
    if (!shownId || !back.current?.offsetParent) return
    window.scrollTo(0, 0)
    heading.current?.focus({ preventScroll: true })
  }, [shownId])

  useEffect(() => {
    if (data && !isPlaceholderData) {
      document.title = `${verdictLabel(data.verification.verdict)} · ${data.webhook_id ?? data.event_id} · WTF`
    } else {
      document.title = `${bin} · WTF`
    }
  }, [bin, data, isPlaceholderData])

  if (eventId === undefined) {
    return (
      <section className="hidden min-h-0 flex-1 items-center justify-center p-8 lg:flex">
        <Empty>
          <EmptyDescription>
            Select an event to inspect payload, headers, and verification.
          </EmptyDescription>
          <p className="font-mono text-[11px] text-muted-foreground">
            j / k navigate · / search · r refresh
          </p>
        </Empty>
      </section>
    )
  }

  const hasRetries = Boolean(data?.retry_chain && data.retry_chain.total_attempts > 1)
  const effectiveTab: DetailTab = tab === 'retries' && !hasRetries ? 'payload' : tab
  const exactText = data ? isExactText(data.raw_body_utf8, data.raw_body_b64) : false

  const bodyCues = data
    ? inspectBodyBytes(data.raw_body_b64, data.raw_body_utf8, data.is_valid_utf8)
    : []

  const openInPlayground = (detail: EventDetail) => {
    patchState((state) => ({
      draft: {
        ...state.draft,
        headersText: formatHeadersText(detail.headers),
        bodyText: detail.raw_body_utf8,
        receivedAt: String(Math.floor(detail.received_at / 1000)),
      },
    }))
    void navigate({ to: '/playground', search: true })
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col lg:overflow-y-auto">
      <div className="shrink-0 p-3 pb-0 lg:hidden">
        <Link
          ref={back}
          to="/"
          search={(prev: InspectorSearch) => ({ ...prev, event: undefined })}
          resetScroll={false}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <IconArrowLeft data-icon="inline-start" />
          Back to events
        </Link>
      </div>

      {/* On a narrow screen the focus moves to the heading, which already announces the event. */}
      <p role="status" className="sr-only max-lg:hidden">
        {data && shownId && `${verdictSummary(data.verification)}. ${data.webhook_id ?? ''}`}
      </p>

      {(isPlaceholderData || (!data && !error)) && (
        <div className="p-6">
          <Empty>
            <EmptyDescription>Loading event…</EmptyDescription>
          </Empty>
        </div>
      )}

      {error && (
        <div className="p-5">
          <ErrorBanner error={error} />
        </div>
      )}

      {data && (
        // The previous event keeps its space, but not its text, until the next one is here. Without
        // it the page gets shorter for a moment, and the browser jumps to the top.
        <div
          className="flex min-w-0 flex-1 flex-col"
          style={{ visibility: isPlaceholderData ? 'hidden' : 'visible' }}
        >
          {/* Request identity header */}
          <div className="border-b bg-card/30 px-5 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono text-sm font-semibold break-all text-foreground">
                  {data.webhook_id ?? '(no webhook-id)'}
                </span>
                {data.webhook_id && (
                  <CopyButton
                    label="Copy webhook-id"
                    text={() => data.webhook_id ?? ''}
                    iconOnly
                    variant="ghost"
                  />
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!exactText}
                  title={
                    exactText
                      ? 'Open headers and body in the offline Playground'
                      : 'Body contains non-UTF-8 bytes that cannot be edited as text'
                  }
                  onClick={() => openInPlayground(data)}
                >
                  <IconFlask data-icon="inline-start" />
                  Open in Playground
                </Button>
                <CopyButton
                  key={data.event_id}
                  label="Copy as curl"
                  text={() => curlCommand(bin, data)}
                />
              </div>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground/90">{data.http_method}</span>
              <span className={cn(data.response_status >= 400 && 'text-amber-400')}>
                {`HTTP ${data.response_status}`}
              </span>
              <span>{`#${data.seq}`}</span>
              <span>{`${data.body_bytes} B`}</span>
              <time dateTime={formatIsoTime(data.received_at)}>
                {formatIsoTime(data.received_at)}
              </time>
              <span className="inline-flex items-center gap-1">
                <span>id:</span>
                <span className="break-all">{data.event_id}</span>
                <CopyButton
                  label="Copy event id"
                  text={() => data.event_id}
                  iconOnly
                  variant="ghost"
                />
              </span>
            </div>
          </div>

          {/* Pinned Verdict & Facts band */}
          <div className="flex flex-col gap-3 border-b px-5 py-4">
            <VerdictHeadline ref={heading} result={data.verification} />
            <SecondaryDiagnostics result={data.verification} />
            <DiagnosticFactsStrip result={data.verification} liveNowMs={nowMs} />
            {data.verification.verdict !== 'VALID' && effectiveTab !== 'verification' && (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() => setTab('verification')}
              >
                Inspect verification &amp; signed content
              </Button>
            )}
          </div>

          {/* Top-level tabbed detail content */}
          <div className="flex min-w-0 flex-1 flex-col px-5 py-4">
            <Tabs value={effectiveTab} onValueChange={(value) => setTab(value as DetailTab)}>
              <TabsList
                variant="line"
                className="w-full flex-wrap justify-start border-b pb-1 group-data-horizontal/tabs:h-auto *:h-auto max-sm:*:px-1.5"
              >
                <TabsTrigger value="payload" className="flex-none px-2.5">
                  Payload
                </TabsTrigger>
                <TabsTrigger value="headers" className="flex-none px-2.5">
                  {`Headers (${data.headers.length})`}
                </TabsTrigger>
                <TabsTrigger value="verification" className="flex-none px-2.5">
                  <span>Verification</span>
                  <span
                    aria-hidden
                    className={cn(
                      'size-1.5 rounded-full',
                      verdictDotClass(data.verification.verdict),
                    )}
                  />
                </TabsTrigger>
                {hasRetries && data.retry_chain && (
                  <TabsTrigger value="retries" className="flex-none px-2.5">
                    <span>{`Retries (${data.retry_chain.total_attempts})`}</span>
                    {data.retry_chain.has_stale_timestamp_reuse && (
                      <span aria-hidden className="size-1.5 rounded-full bg-amber-400" />
                    )}
                  </TabsTrigger>
                )}
              </TabsList>

              <TabsContent value="payload" className="pt-3">
                <PayloadView
                  detail={data}
                  bodyCues={bodyCues}
                  format={payloadFormat}
                  onFormat={setPayloadFormat}
                />
              </TabsContent>

              <TabsContent value="headers" className="pt-3">
                <HeadersView headers={data.headers} />
              </TabsContent>

              <TabsContent value="verification" className="pt-3">
                <VerificationReport
                  result={data.verification}
                  body={exactText ? data.raw_body_utf8 : null}
                  bodyCues={bodyCues}
                  liveNowMs={nowMs}
                />
              </TabsContent>

              {hasRetries && data.retry_chain && (
                <TabsContent value="retries" className="pt-3">
                  <RetryTimeline chain={data.retry_chain} eventId={data.event_id} />
                </TabsContent>
              )}
            </Tabs>
          </div>
        </div>
      )}
    </section>
  )
}

function curlCommand(bin: string, detail: EventDetail): string {
  const path = bin === 'default' ? '' : `${encodeURIComponent(bin)}/`
  return buildCurlCommand(
    `${window.location.origin}/in/${path}<INGEST_TOKEN>`,
    detail.http_method,
    detail.headers,
    detail.raw_body_utf8,
    detail.raw_body_b64,
  )
}

function PayloadView(props: {
  detail: EventDetail
  bodyCues: readonly string[]
  format: PayloadFormat
  onFormat: (format: PayloadFormat) => void
}) {
  const { detail, bodyCues, format, onFormat } = props
  const json = formatJsonPretty(detail.raw_body_utf8)
  const content =
    format === 'base64'
      ? detail.raw_body_b64
      : format === 'json'
        ? json.formatted
        : detail.raw_body_utf8

  const note =
    format === 'base64'
      ? null
      : !detail.is_valid_utf8
        ? 'Body contains non-UTF-8 bytes; use Base64 Bytes for exact inspection.'
        : format === 'json' && !json.isJson
          ? 'Body is not valid JSON; showing raw UTF-8 text.'
          : null

  const formats: [PayloadFormat, string][] = [
    ['json', 'Formatted JSON'],
    ['raw', 'Raw Text'],
    ['base64', 'Base64 Bytes'],
  ]

  return (
    <Tabs value={format} onValueChange={(value) => onFormat(value as PayloadFormat)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList aria-label="Payload format">
          {formats.map(([id, label]) => (
            <TabsTrigger key={id} value={id} className="px-2">
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <CopyButton label="Copy" text={() => content} />
      </div>
      <TabsContent value={format} className="flex flex-col gap-2">
        {note && <p className="text-muted-foreground">{note}</p>}
        <BodyCues cues={bodyCues} />
        <CodeBlock>{content}</CodeBlock>
      </TabsContent>
    </Tabs>
  )
}

// The headers come from the sender. React renders them as text, never as HTML or SVG.
function HeadersView({ headers }: { headers: readonly [string, string][] }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end">
        <CopyButton label="Copy all" text={() => formatHeadersText(headers)} />
      </div>
      <DataTable head={['#', 'Name', 'Value']}>
        {headers.map(([name, value], index) => {
          const isSpec = SPEC_HEADER.test(name)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a header can occur twice, and the order is fixed
            <TableRow key={index} className={cn(isSpec && 'bg-primary/5')}>
              <TableCell className="w-8 font-mono text-muted-foreground tabular-nums">
                {index + 1}
              </TableCell>
              <TableCell className="font-mono whitespace-nowrap">
                <div className="flex items-center gap-1.5">
                  <span className={cn(isSpec && 'font-medium text-foreground')}>{name}</span>
                  {isSpec && <ToneBadge tone="hint">spec</ToneBadge>}
                </div>
              </TableCell>
              <TableCell className="min-w-24 font-mono break-all whitespace-normal">
                {value}
              </TableCell>
            </TableRow>
          )
        })}
      </DataTable>
    </div>
  )
}

function RetryTimeline({ chain, eventId }: { chain: RetryChainSummary; eventId: string }) {
  const navigate = useNavigate()
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        {`${chain.total_attempts} attempts correlated by webhook-id `}
        <code className="font-mono text-foreground">{chain.webhook_id}</code>
      </p>
      <DataTable
        head={['Attempt', 'Received', 'Backoff Δ', 'webhook-timestamp', 'HTTP', 'Verdict']}
      >
        {chain.attempts.map((attempt) => {
          const selected = attempt.event_id === eventId
          return (
            <TableRow
              key={attempt.event_id}
              data-state={selected ? 'selected' : undefined}
              className="cursor-pointer"
              onClick={() =>
                void navigate({
                  to: '/',
                  search: (prev: InspectorSearch) => ({ ...prev, event: attempt.event_id }),
                  resetScroll: false,
                })
              }
            >
              <TableCell>
                <Link
                  to="/"
                  search={(prev: InspectorSearch) => ({ ...prev, event: attempt.event_id })}
                  resetScroll={false}
                  className="font-mono font-medium underline-offset-4 hover:underline"
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {`#${attempt.attempt_number}`}
                </Link>
              </TableCell>
              <TableCell className="font-mono tabular-nums">
                {formatIsoTime(attempt.received_at)}
              </TableCell>
              <TableCell className="font-mono tabular-nums">
                {attempt.backoff_delta_ms === null
                  ? '—'
                  : `+${(attempt.backoff_delta_ms / 1000).toFixed(2)}s`}
              </TableCell>
              <TableCell className="font-mono tabular-nums">
                {attempt.webhook_timestamp ?? 'n/a'}
                {attempt.stale_timestamp_reused && (
                  <>
                    {' '}
                    <ToneBadge tone="warn">STALE REUSE</ToneBadge>
                  </>
                )}
              </TableCell>
              <TableCell
                className={cn(
                  'font-mono tabular-nums',
                  attempt.response_status >= 400 && 'text-amber-400',
                )}
              >
                {attempt.response_status}
              </TableCell>
              <TableCell>
                <VerdictBadge verdict={attempt.verdict} />
              </TableCell>
            </TableRow>
          )
        })}
      </DataTable>
    </div>
  )
}
