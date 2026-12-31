import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { EventDetail, RetryChainSummary } from '../../src/api.ts'
import { buildCurlCommand, formatIsoTime, formatJsonPretty } from './format.ts'
import { eventDetailQuery } from './queries.ts'
import { DataTable, ErrorBanner, Section, VerdictBadge, VerificationReport } from './report.tsx'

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
      <div className="detail-pane">
        <div className="empty-state">
          <p>Select an event to inspect diagnostics, retry history, and raw payload.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="detail-pane">
      {(isPlaceholderData || (!data && !error)) && (
        <div className="empty-state">Loading event…</div>
      )}
      <ErrorBanner error={error} />
      {data && (
        // The previous event keeps its space, but not its text, until the next one is here. Without
        // it the page gets shorter for a moment, and the browser jumps to the top.
        <div style={{ visibility: isPlaceholderData ? 'hidden' : 'visible' }}>
          <div className="detail-header">
            <div>
              <div className="mono detail-id">{data.event_id}</div>
              <div className="muted small">
                {`seq #${data.seq} · ${formatIsoTime(data.received_at)} · HTTP ${data.response_status} · ${data.body_bytes} bytes · enc_mode=${data.enc_mode}`}
              </div>
            </div>
            <CopyCurlButton key={data.event_id} bin={bin} detail={data} />
          </div>
          <VerificationReport result={data.verification} />
          {data.retry_chain && data.retry_chain.total_attempts > 1 && (
            <RetryTimeline chain={data.retry_chain} eventId={data.event_id} />
          )}
          <Payload detail={data} tab={tab} onTab={setTab} />
        </div>
      )}
    </div>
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
    <button type="button" className="btn btn-sm" onClick={() => void copy()}>
      {copied ? 'Copied!' : 'Copy as curl'}
    </button>
  )
}

function RetryTimeline({ chain, eventId }: { chain: RetryChainSummary; eventId: string }) {
  return (
    <Section title={`Retry Timeline (${chain.total_attempts} attempts for ${chain.webhook_id})`}>
      <DataTable
        head={['Attempt', 'Received', 'Backoff Δ', 'webhook-timestamp', 'HTTP', 'Verdict']}
      >
        {chain.attempts.map((attempt) => (
          <tr
            key={attempt.event_id}
            className={attempt.event_id === eventId ? 'row-highlight' : undefined}
          >
            <td>{`#${attempt.attempt_number}`}</td>
            <td className="mono small">{formatIsoTime(attempt.received_at)}</td>
            <td className="mono">
              {attempt.backoff_delta_ms === null
                ? '—'
                : `+${(attempt.backoff_delta_ms / 1000).toFixed(2)}s`}
            </td>
            <td className="mono">
              {attempt.webhook_timestamp ?? 'n/a'}
              {attempt.stale_timestamp_reused && (
                <span className="badge badge-warn ml-sm">STALE REUSE</span>
              )}
            </td>
            <td>{attempt.response_status}</td>
            <td>
              <VerdictBadge verdict={attempt.verdict} />
            </td>
          </tr>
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
      <div className="subtab-bar">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'subtab subtab-active' : 'subtab'}
            aria-pressed={tab === id}
            onClick={() => onTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <PayloadContent detail={detail} tab={tab} />
    </Section>
  )
}

// The payload comes from the sender. React renders it as text, never as HTML or SVG.
function PayloadContent({ detail, tab }: { detail: EventDetail; tab: PayloadTab }) {
  if (tab === 'headers') {
    return (
      <DataTable head={['Name', 'Value']}>
        {detail.headers.map(([name, value], index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a header can occur twice, and the order is fixed
          <tr key={index}>
            <td className="mono">{name}</td>
            <td className="mono break-all">{value}</td>
          </tr>
        ))}
      </DataTable>
    )
  }
  if (tab === 'base64') return <pre className="code-block break-all">{detail.raw_body_b64}</pre>

  const json = formatJsonPretty(detail.raw_body_utf8)
  const note =
    tab === 'json'
      ? !json.isJson && 'Body is not valid JSON; showing raw UTF-8 text.'
      : !detail.is_valid_utf8 &&
        'Body contains non-UTF-8 bytes; use Base64 Bytes for exact inspection.'
  return (
    <>
      {note && <p className="muted small">{note}</p>}
      <pre className="code-block">{tab === 'json' ? json.formatted : detail.raw_body_utf8}</pre>
    </>
  )
}
