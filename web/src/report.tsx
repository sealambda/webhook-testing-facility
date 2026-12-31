import type { ReactNode } from 'react'
import type { Diagnostic, Verdict, VerificationResult } from '../../src/verify/types.ts'
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert.tsx'
import { Badge } from './components/ui/badge.tsx'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './components/ui/table.tsx'

/** The preset has a token for errors only, so the other states use the palette of Tailwind. */
const TONES = {
  ok: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-400',
  warn: 'border-amber-400/30 bg-amber-400/10 text-amber-400',
  bad: 'border-destructive/30 bg-destructive/10 text-destructive',
  hint: 'border-sky-400/30 bg-sky-400/10 text-sky-400',
  neutral: '',
}

export function ToneBadge({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <Badge variant="secondary" className={TONES[tone]}>
      {children}
    </Badge>
  )
}

const VERDICT_BADGES: Record<Verdict, { tone: keyof typeof TONES; label: string }> = {
  VALID: { tone: 'ok', label: 'VALID' },
  VALID_WITH_WARNINGS: { tone: 'warn', label: 'WARN' },
  INVALID: { tone: 'bad', label: 'INVALID' },
  UNVERIFIED_NO_KEYS: { tone: 'neutral', label: 'UNVERIFIED' },
}

export const VERDICTS = Object.keys(VERDICT_BADGES) as Verdict[]

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { tone, label } = VERDICT_BADGES[verdict]
  return <ToneBadge tone={tone}>{label}</ToneBadge>
}

export function ErrorBanner({ error }: { error: Error | null }) {
  return error ? (
    <Alert variant="destructive">
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  ) : null
}

export function StatusBanner({ children }: { children: ReactNode }) {
  return (
    <Alert role="status">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  )
}

export function DataTable({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {head.map((name) => (
            <TableHead key={name} className="h-8 text-muted-foreground">
              {name}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  )
}

const SEVERITY_TONES: Record<Diagnostic['severity'], string> = {
  ERROR: TONES.bad,
  WARN: TONES.warn,
  HINT: TONES.hint,
}

function DiagnosticList({ title, items }: { title: string; items: Diagnostic[] }) {
  if (items.length === 0) return null
  return (
    <Section title={title}>
      {items.map((diag, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a code can occur twice, and the order is fixed
        <Alert key={index} role="note" className={SEVERITY_TONES[diag.severity]}>
          <AlertTitle className="flex flex-wrap gap-x-2">
            {diag.severity}
            <code className="break-all">{diag.code}</code>
          </AlertTitle>
          <AlertDescription className="text-foreground">
            {diag.message}
            {diag.details && Object.keys(diag.details).length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {Object.entries(diag.details).map(([key, value]) => (
                  <code key={key} className="rounded-sm bg-background/60 px-1.5 break-all">
                    {`${key}=${String(value)}`}
                  </code>
                ))}
              </div>
            )}
          </AlertDescription>
        </Alert>
      ))}
    </Section>
  )
}

function formatSkew(seconds: number | null): string {
  if (seconds === null) return 'n/a'
  return `${seconds > 0 ? '+' : ''}${seconds.toFixed(1)}s`
}

function Skew(props: { label: string; value: string; status: string; tone?: string | undefined }) {
  return (
    <div>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="text-lg font-medium tabular-nums">{props.value}</dd>
      <dd className={props.tone ?? 'text-muted-foreground'}>{props.status}</dd>
    </div>
  )
}

function SkewSection({ skew }: { skew: VerificationResult['skew'] }) {
  const { arrivalWithinTolerance: arrival, liveWithinTolerance: live, toleranceSeconds } = skew
  return (
    <Section title="Dual-Clock Timestamp Skew">
      <dl className="grid gap-4 sm:grid-cols-3">
        <Skew
          label="Arrival Skew (Authoritative)"
          value={formatSkew(skew.arrivalSkewSeconds)}
          status={
            arrival === null
              ? 'No valid timestamp'
              : `${arrival ? 'Within' : 'Outside'} ±${toleranceSeconds}s`
          }
          tone={arrival === null ? undefined : arrival ? 'text-emerald-400' : 'text-destructive'}
        />
        <Skew
          label="Live / Replay Skew"
          value={formatSkew(skew.liveSkewSeconds)}
          status={
            live === null
              ? 'No valid timestamp'
              : live
                ? `Fresh for replay (±${toleranceSeconds}s)`
                : 'Stale for strict replay receivers'
          }
          tone={live === null ? undefined : live ? 'text-emerald-400' : 'text-amber-400'}
        />
        <Skew
          label="Parsed Unix Seconds"
          value={skew.timestampSeconds === null ? 'invalid' : String(skew.timestampSeconds)}
          status={
            skew.timestampSeconds === null
              ? 'Header missing or non-integer'
              : new Date(skew.timestampSeconds * 1000).toISOString()
          }
        />
      </dl>
    </Section>
  )
}

export function VerificationReport({ result }: { result: VerificationResult }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap gap-1.5">
        <ToneBadge tone={VERDICT_BADGES[result.verdict].tone}>{result.verdict}</ToneBadge>
        <Badge variant="outline">{`Rotation: ${result.rotationState}`}</Badge>
        <Badge variant="outline">{`Tokens: ${result.tokens.length}`}</Badge>
        <Badge variant="outline">
          {`Usable keys: ${result.keys.filter((key) => key.valid).length}/${result.keys.length}`}
        </Badge>
      </div>

      <DiagnosticList title="Root-Cause Diagnostic Hints" items={result.hints} />
      <DiagnosticList title="Verification Diagnostics" items={result.diagnostics} />
      <SkewSection skew={result.skew} />

      <Section title="Signature × Key Verification Matrix">
        {result.matrix.length === 0 ? (
          <p className="text-muted-foreground">
            No (v1 token × valid local key) pairs were evaluated.
          </p>
        ) : (
          <DataTable head={['Token', 'Local Key', 'Key Status', 'Result']}>
            {result.matrix.map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two keys can share an id, and the order is fixed
              <TableRow key={index}>
                <TableCell className="font-mono">{`#${cell.tokenIndex} (${cell.tokenVersion})`}</TableCell>
                <TableCell className="font-mono">{cell.keyId}</TableCell>
                <TableCell>{cell.keyStatus}</TableCell>
                <TableCell>
                  <ToneBadge tone={cell.matched ? 'ok' : 'bad'}>
                    {cell.matched ? 'MATCH' : cell.reason ? `NO (${cell.reason})` : 'NO MATCH'}
                  </ToneBadge>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </Section>

      {result.tokens.length > 0 && (
        <Section title="Parsed Signature Tokens">
          <DataTable head={['#', 'Version', 'Supported', 'Base64', 'Value']}>
            {result.tokens.map((token) => (
              <TableRow key={token.index}>
                <TableCell>{token.index}</TableCell>
                <TableCell className="font-mono">{token.version || '(none)'}</TableCell>
                <TableCell>{token.supported ? 'yes' : 'skipped'}</TableCell>
                <TableCell>
                  {token.supported ? (token.validBase64 ? 'valid' : 'invalid') : 'n/a'}
                </TableCell>
                <TableCell className="min-w-24 font-mono break-all whitespace-normal">
                  {token.value || token.raw}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </Section>
      )}
    </div>
  )
}
