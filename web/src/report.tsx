import type { ReactNode } from 'react'
import type { Diagnostic, Verdict, VerificationResult } from '../../src/verify/types.ts'

const VERDICT_BADGES: Record<Verdict, { className: string; label: string }> = {
  VALID: { className: 'badge badge-valid', label: 'VALID' },
  VALID_WITH_WARNINGS: { className: 'badge badge-warn', label: 'WARN' },
  INVALID: { className: 'badge badge-invalid', label: 'INVALID' },
  UNVERIFIED_NO_KEYS: { className: 'badge badge-neutral', label: 'UNVERIFIED' },
}

export const VERDICTS = Object.keys(VERDICT_BADGES) as Verdict[]

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { className, label } = VERDICT_BADGES[verdict]
  return <span className={className}>{label}</span>
}

export function ErrorBanner({ error }: { error: Error | null }) {
  return error ? (
    <div className="banner banner-error" role="alert">
      {error.message}
    </div>
  ) : null
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="panel-section">
      <h4 className="section-title">{title}</h4>
      {children}
    </section>
  )
}

export function DataTable({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <table className="data-table">
      <thead>
        <tr>
          {head.map((name) => (
            <th key={name}>{name}</th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  )
}

const SEVERITY_CLASSES: Record<Diagnostic['severity'], string> = {
  ERROR: 'diag-item diag-error',
  WARN: 'diag-item diag-warn',
  HINT: 'diag-item diag-hint',
}

function DiagnosticList({ title, items }: { title: string; items: Diagnostic[] }) {
  if (items.length === 0) return null
  return (
    <Section title={title}>
      <div className="diag-list">
        {items.map((diag, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a code can occur twice, and the order is fixed
          <div key={index} className={SEVERITY_CLASSES[diag.severity]}>
            <div className="diag-header">
              <span className="diag-severity">{diag.severity}</span>
              <code className="diag-code">{diag.code}</code>
            </div>
            <p className="diag-message">{diag.message}</p>
            {diag.details && Object.keys(diag.details).length > 0 && (
              <div className="diag-meta">
                {Object.entries(diag.details).map(([key, value]) => (
                  <span key={key} className="meta-chip">
                    {`${key}=${String(value)}`}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Section>
  )
}

function formatSkew(seconds: number | null): string {
  if (seconds === null) return 'n/a'
  return `${seconds > 0 ? '+' : ''}${seconds.toFixed(1)}s`
}

function SkewCard(props: {
  label: string
  value: string
  status: string
  statusClass?: string
  mono?: boolean
}) {
  return (
    <div className="skew-card">
      <div className="skew-label">{props.label}</div>
      <div className={props.mono ? 'skew-value mono' : 'skew-value'}>{props.value}</div>
      <div className={`skew-status ${props.statusClass ?? ''}`}>{props.status}</div>
    </div>
  )
}

function SkewSection({ skew }: { skew: VerificationResult['skew'] }) {
  const { arrivalWithinTolerance: arrival, liveWithinTolerance: live, toleranceSeconds } = skew
  return (
    <Section title="Dual-Clock Timestamp Skew">
      <div className="skew-grid">
        <SkewCard
          label="Arrival Skew (Authoritative)"
          value={formatSkew(skew.arrivalSkewSeconds)}
          status={
            arrival === null
              ? 'No valid timestamp'
              : `${arrival ? 'Within' : 'Outside'} ±${toleranceSeconds}s`
          }
          statusClass={arrival === null ? '' : arrival ? 'status-ok' : 'status-bad'}
        />
        <SkewCard
          label="Live / Replay Skew"
          value={formatSkew(skew.liveSkewSeconds)}
          status={
            live === null
              ? 'No valid timestamp'
              : live
                ? `Fresh for replay (±${toleranceSeconds}s)`
                : 'Stale for strict replay receivers'
          }
          statusClass={live === null ? '' : live ? 'status-ok' : 'status-warn'}
        />
        <SkewCard
          label="Parsed Unix Seconds"
          value={skew.timestampSeconds === null ? 'invalid' : String(skew.timestampSeconds)}
          status={
            skew.timestampSeconds === null
              ? 'Header missing or non-integer'
              : new Date(skew.timestampSeconds * 1000).toISOString()
          }
          mono
        />
      </div>
    </Section>
  )
}

export function VerificationReport({ result }: { result: VerificationResult }) {
  return (
    <div className="report-stack">
      <div className="report-summary">
        <span className={VERDICT_BADGES[result.verdict].className}>{result.verdict}</span>
        <span className="badge badge-outline">{`Rotation: ${result.rotationState}`}</span>
        <span className="badge badge-outline">{`Tokens: ${result.tokens.length}`}</span>
        <span className="badge badge-outline">
          {`Usable keys: ${result.keys.filter((key) => key.valid).length}/${result.keys.length}`}
        </span>
      </div>

      <DiagnosticList title="Root-Cause Diagnostic Hints" items={result.hints} />
      <DiagnosticList title="Verification Diagnostics" items={result.diagnostics} />
      <SkewSection skew={result.skew} />

      <Section title="Signature × Key Verification Matrix">
        {result.matrix.length === 0 ? (
          <p className="muted">No (v1 token × valid local key) pairs were evaluated.</p>
        ) : (
          <DataTable head={['Token', 'Local Key', 'Key Status', 'Result']}>
            {result.matrix.map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two keys can share an id, and the order is fixed
              <tr key={index}>
                <td className="mono">{`#${cell.tokenIndex} (${cell.tokenVersion})`}</td>
                <td className="mono">{cell.keyId}</td>
                <td>{cell.keyStatus}</td>
                <td>
                  <span className={cell.matched ? 'badge badge-valid' : 'badge badge-invalid'}>
                    {cell.matched ? 'MATCH' : cell.reason ? `NO (${cell.reason})` : 'NO MATCH'}
                  </span>
                </td>
              </tr>
            ))}
          </DataTable>
        )}
      </Section>

      {result.tokens.length > 0 && (
        <Section title="Parsed Signature Tokens">
          <DataTable head={['#', 'Version', 'Supported', 'Base64', 'Value']}>
            {result.tokens.map((token) => (
              <tr key={token.index}>
                <td>{token.index}</td>
                <td className="mono">{token.version || '(none)'}</td>
                <td>{token.supported ? 'yes' : 'skipped'}</td>
                <td>{token.supported ? (token.validBase64 ? 'valid' : 'invalid') : 'n/a'}</td>
                <td className="mono break-all">{token.value || token.raw}</td>
              </tr>
            ))}
          </DataTable>
        </Section>
      )}
    </div>
  )
}
