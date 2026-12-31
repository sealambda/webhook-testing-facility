import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { EventDetail, RetryChainSummary } from '../../src/api.ts'
import { Button } from './components/ui/button.tsx'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from './components/ui/card.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { TableCell, TableRow } from './components/ui/table.tsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs.tsx'
import { buildCurlCommand, formatIsoTime, formatJsonPretty } from './format.ts'
import { eventDetailQuery } from './queries.ts'
import {
  DataTable,
  ErrorBanner,
  Section,
  ToneBadge,
  VerdictBadge,
  VerificationReport,
} from './report.tsx'

type PayloadTab = 'json' | 'raw' | 'base64' | 'headers'

export function EventDetailPane(props: {
  bin: string
  token: string
  eventId?: string | undefined
}) {
  const { bin, token, eventId } = props
  // Here and not in the payload viewer, so the tab stays the same from event to event.
  const [tab, setTab] = useState<PayloadTab>('json')
  const { data, error, isPlaceholderData } = useQuery({
    ...eventDetailQuery(bin, token, eventId ?? ''),
    enabled: eventId !== undefined,
    placeholderData: keepPreviousData,
  })
  if (eventId === undefined) {
    return (
      <Card>
        <Empty>
          <EmptyDescription>
            Select an event to inspect diagnostics, retry history, and raw payload.
          </EmptyDescription>
        </Empty>
      </Card>
    )
  }

  return (
    <Card>
      {(isPlaceholderData || (!data && !error)) && (
        <Empty>
          <EmptyDescription>Loading event…</EmptyDescription>
        </Empty>
      )}
      {error && (
        <CardContent>
          <ErrorBanner error={error} />
        </CardContent>
      )}
      {data && (
        // The previous event keeps its space, but not its text, until the next one is here. Without
        // it the page gets shorter for a moment, and the browser jumps to the top.
        <div
          className="flex flex-col gap-4"
          style={{ visibility: isPlaceholderData ? 'hidden' : 'visible' }}
        >
          <CardHeader>
            <CardTitle className="font-mono break-all">{data.event_id}</CardTitle>
            <CardDescription>
              {`seq #${data.seq} · ${formatIsoTime(data.received_at)} · HTTP ${data.response_status} · ${data.body_bytes} bytes · enc_mode=${data.enc_mode}`}
            </CardDescription>
            <CardAction>
              <CopyCurlButton key={data.event_id} bin={bin} detail={data} />
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <VerificationReport result={data.verification} />
            {data.retry_chain && data.retry_chain.total_attempts > 1 && (
              <RetryTimeline chain={data.retry_chain} eventId={data.event_id} />
            )}
            <Payload detail={data} tab={tab} onTab={setTab} />
          </CardContent>
        </div>
      )}
    </Card>
  )
}

function CopyCurlButton({ bin, detail }: { bin: string; detail: EventDetail }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    // Absent on a plain HTTP origin other than localhost.
    if (!navigator.clipboard) return
    const path = bin === 'default' ? '' : `${encodeURIComponent(bin)}/`
    await navigator.clipboard.writeText(
      buildCurlCommand(
        `${window.location.origin}/in/${path}<INGEST_TOKEN>`,
        detail.http_method,
        detail.headers,
        detail.raw_body_utf8,
      ),
    )
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <Button variant="outline" onClick={() => void copy()}>
      {copied ? 'Copied!' : 'Copy as curl'}
    </Button>
  )
}

function RetryTimeline({ chain, eventId }: { chain: RetryChainSummary; eventId: string }) {
  return (
    <Section title={`Retry Timeline (${chain.total_attempts} attempts for ${chain.webhook_id})`}>
      <DataTable
        head={['Attempt', 'Received', 'Backoff Δ', 'webhook-timestamp', 'HTTP', 'Verdict']}
      >
        {chain.attempts.map((attempt) => (
          <TableRow
            key={attempt.event_id}
            data-state={attempt.event_id === eventId ? 'selected' : undefined}
          >
            <TableCell>{`#${attempt.attempt_number}`}</TableCell>
            <TableCell className="font-mono">{formatIsoTime(attempt.received_at)}</TableCell>
            <TableCell className="font-mono">
              {attempt.backoff_delta_ms === null
                ? '—'
                : `+${(attempt.backoff_delta_ms / 1000).toFixed(2)}s`}
            </TableCell>
            <TableCell className="font-mono">
              {attempt.webhook_timestamp ?? 'n/a'}
              {attempt.stale_timestamp_reused && (
                <>
                  {' '}
                  <ToneBadge tone="warn">STALE REUSE</ToneBadge>
                </>
              )}
            </TableCell>
            <TableCell>{attempt.response_status}</TableCell>
            <TableCell>
              <VerdictBadge verdict={attempt.verdict} />
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
    </Section>
  )
}

function Payload(props: {
  detail: EventDetail
  tab: PayloadTab
  onTab: (tab: PayloadTab) => void
}) {
  const { detail, tab, onTab } = props
  const tabs: [PayloadTab, string][] = [
    ['json', 'Formatted JSON'],
    ['raw', 'Raw Text'],
    ['base64', 'Base64 Bytes'],
    ['headers', `Headers (${detail.headers.length})`],
  ]
  return (
    <Section title="Payload & Ordered Headers">
      <Tabs value={tab} onValueChange={onTab}>
        <TabsList className="max-sm:h-auto! max-sm:flex-wrap">
          {tabs.map(([id, label]) => (
            <TabsTrigger key={id} value={id}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {tabs.map(([id]) => (
          <TabsContent key={id} value={id}>
            <PayloadContent detail={detail} tab={id} />
          </TabsContent>
        ))}
      </Tabs>
    </Section>
  )
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="max-h-115 overflow-y-auto rounded-md border bg-background p-3 font-mono wrap-anywhere whitespace-pre-wrap">
      {children}
    </pre>
  )
}

// The payload comes from the sender. React renders it as text, never as HTML or SVG.
function PayloadContent({ detail, tab }: { detail: EventDetail; tab: PayloadTab }) {
  if (tab === 'headers') {
    return (
      <DataTable head={['Name', 'Value']}>
        {detail.headers.map(([name, value], index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a header can occur twice, and the order is fixed
          <TableRow key={index}>
            <TableCell className="font-mono">{name}</TableCell>
            <TableCell className="min-w-24 font-mono break-all whitespace-normal">
              {value}
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
    )
  }
  if (tab === 'base64') return <CodeBlock>{detail.raw_body_b64}</CodeBlock>

  const json = formatJsonPretty(detail.raw_body_utf8)
  const note =
    tab === 'json'
      ? !json.isJson && 'Body is not valid JSON; showing raw UTF-8 text.'
      : !detail.is_valid_utf8 &&
        'Body contains non-UTF-8 bytes; use Base64 Bytes for exact inspection.'
  return (
    <>
      {note && <p className="mb-2 text-muted-foreground">{note}</p>}
      <CodeBlock>{tab === 'json' ? json.formatted : detail.raw_body_utf8}</CodeBlock>
    </>
  )
}
