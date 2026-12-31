import {
  IconAlertTriangle,
  IconCircleCheck,
  IconCircleX,
  type IconProps,
  IconQuestionMark,
} from '@tabler/icons-react'
import { cn } from 'cn'
import { type ComponentType, type ReactNode, type Ref, useState } from 'react'
import { findCause } from '../../src/verify/index.ts'
import type {
  Diagnostic,
  DiagnosticCode,
  Verdict,
  VerificationResult,
} from '../../src/verify/types.ts'
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert.tsx'
import { Badge } from './components/ui/badge.tsx'
import { Button } from './components/ui/button.tsx'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './components/ui/table.tsx'
import { formatJsonPretty } from './format.ts'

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
    <Badge variant="secondary" className={cn('text-xs', TONES[tone])}>
      {children}
    </Badge>
  )
}

const VERDICT_STYLES: Record<
  Verdict,
  { tone: keyof typeof TONES; text: string; label: string; icon: ComponentType<IconProps> }
> = {
  VALID: { tone: 'ok', text: 'text-emerald-400', label: 'VALID', icon: IconCircleCheck },
  VALID_WITH_WARNINGS: {
    tone: 'warn',
    text: 'text-amber-400',
    label: 'VALID + WARNINGS',
    icon: IconAlertTriangle,
  },
  INVALID: { tone: 'bad', text: 'text-destructive', label: 'INVALID', icon: IconCircleX },
  UNVERIFIED_NO_KEYS: {
    tone: 'neutral',
    text: 'text-muted-foreground',
    label: 'UNVERIFIED',
    icon: IconQuestionMark,
  },
}

export const VERDICTS = Object.keys(VERDICT_STYLES) as Verdict[]
export const verdictLabel = (verdict: Verdict) => VERDICT_STYLES[verdict].label

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return <ToneBadge tone={VERDICT_STYLES[verdict].tone}>{verdictLabel(verdict)}</ToneBadge>
}

/** What each diagnostic means in a few words. The feed, the headline and the lists all use it. */
export const DIAGNOSTIC_TITLES: Record<DiagnosticCode, string> = {
  MISSING_WEBHOOK_ID: 'No webhook-id header',
  MISSING_WEBHOOK_TIMESTAMP: 'No webhook-timestamp header',
  MISSING_WEBHOOK_SIGNATURE: 'No webhook-signature header',
  EMPTY_WEBHOOK_ID: 'Empty webhook-id header',
  DUPLICATE_WEBHOOK_ID: 'Repeated webhook-id header',
  DUPLICATE_WEBHOOK_TIMESTAMP: 'Repeated webhook-timestamp header',
  DUPLICATE_WEBHOOK_SIGNATURE: 'Several webhook-signature headers',
  INVALID_TIMESTAMP_FORMAT: 'Timestamp is not in Unix seconds',
  TIMESTAMP_NON_STRICT_FORMAT: 'Timestamp has leading zeros',
  ARRIVAL_TIMESTAMP_EXPIRED: 'Timestamp too old on arrival',
  ARRIVAL_TIMESTAMP_FUTURE: 'Timestamp in the future on arrival',
  REPLAY_STALENESS_WARNING: 'Too old to replay now',
  MALFORMED_SIGNATURE_TOKEN: 'Malformed signature token',
  UNKNOWN_SIGNATURE_VERSION: 'Unsupported signature version',
  INVALID_SIGNATURE_BASE64: 'Signature is not valid Base64',
  NO_V1_SIGNATURE_FOUND: 'No v1 signature',
  INVALID_LOCAL_KEY_FORMAT: 'A local key is unusable',
  NO_LOCAL_KEYS_CONFIGURED: 'No local keys to verify with',
  NO_USABLE_LOCAL_KEYS: 'No usable local key',
  SIGNATURE_VERIFICATION_FAILED: 'Signature matches no local key',
  RETIRING_KEY_ONLY_MATCH: 'Signed only with a retiring key',
  STAGED_KEY_MATCHED: 'Signed only with a staged key',
  TIMESTAMP_MILLISECONDS_DETECTED: 'Timestamp in milliseconds',
  KEY_ENCODING_LITERAL_UTF8_HINT: 'Secret used without Base64-decoding',
  BODY_RESERIALIZED_HINT: 'Signed a re-serialized body',
  SIGNATURE_HEX_ENCODING_HINT: 'Signature sent as hex',
  SIGNED_WITHOUT_METADATA_HINT: 'Signed the body alone',
  SIGNATURE_COMMA_DELIMITED_SUSPECTED: 'Signatures joined with commas',
  LEGACY_SVIX_HEADERS_DETECTED: 'Legacy svix-* headers',
}

function matchedKeys({ matrix }: VerificationResult): string {
  const ids = matrix.filter((cell) => cell.matched).map((cell) => cell.keyId)
  return [...new Set(ids)].join(' and ')
}

/** The verdict and its cause in one line, such as "INVALID: Signature sent as hex". */
export function verdictSummary(result: VerificationResult): string {
  const cause = findCause(result)
  const reason = cause ? DIAGNOSTIC_TITLES[cause.code] : `Signature matches ${matchedKeys(result)}`
  return `${verdictLabel(result.verdict)}: ${reason}`
}

export function VerdictHeadline(props: {
  result: VerificationResult
  ref?: Ref<HTMLHeadingElement>
}) {
  const { result, ref } = props
  const { text, icon: Icon } = VERDICT_STYLES[result.verdict]
  const cause = findCause(result)
  const matched = matchedKeys(result)
  return (
    <div className="flex flex-col gap-2">
      <h2
        ref={ref}
        // Focusable, so the inspector can move the focus here when the event replaces the feed.
        tabIndex={-1}
        className="flex items-start gap-2 rounded-sm text-xl font-semibold text-balance outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon aria-hidden className={cn('mt-0.5 size-6 shrink-0', text)} />
        {verdictSummary(result)}
      </h2>
      {result.verdict === 'INVALID' && matched && (
        <p className="text-sm">{`The signature itself is correct: it matches ${matched}.`}</p>
      )}
      {cause && (
        <>
          <p className="max-w-[52ch] text-pretty text-sm">{cause.message}</p>
          <DiagnosticFacts diag={cause} />
        </>
      )}
    </div>
  )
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

export function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="max-h-115 overflow-y-auto rounded-md border bg-background p-3 font-mono wrap-anywhere whitespace-pre-wrap">
      {children}
    </pre>
  )
}

export function CopyButton({ label, text }: { label: string; text: () => string }) {
  const [outcome, setOutcome] = useState('')
  const copy = async () => {
    try {
      // The clipboard is absent on a plain HTTP origin other than localhost.
      await navigator.clipboard.writeText(text())
      setOutcome('Copied!')
    } catch {
      setOutcome('Copy failed')
    }
    window.setTimeout(() => setOutcome(''), 1500)
  }
  return (
    <Button variant="outline" onClick={() => void copy()}>
      {outcome || label}
    </Button>
  )
}

const SEVERITY_TONES: Record<Diagnostic['severity'], string> = {
  ERROR: TONES.bad,
  WARN: TONES.warn,
  HINT: TONES.hint,
}

function DiagnosticFacts({ diag }: { diag: Diagnostic }) {
  return (
    <div className="flex flex-wrap gap-1.5 text-muted-foreground">
      <code className="break-all">{diag.code}</code>
      {Object.entries(diag.details ?? {}).map(([key, value]) => (
        <code key={key} className="rounded-sm bg-background/60 px-1.5 break-all">
          {`${key}=${String(value)}`}
        </code>
      ))}
    </div>
  )
}

function DiagnosticList({ title, items }: { title: string; items: Diagnostic[] }) {
  if (items.length === 0) return null
  return (
    <Section title={title}>
      {items.map((diag, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a code can occur twice, and the order is fixed
        <Alert key={index} role="note" className={SEVERITY_TONES[diag.severity]}>
          <AlertTitle>{`${diag.severity}: ${DIAGNOSTIC_TITLES[diag.code]}`}</AlertTitle>
          <AlertDescription className="flex flex-col gap-1 text-foreground">
            {diag.message}
            <DiagnosticFacts diag={diag} />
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
      <dd className="text-sm font-medium tabular-nums">{props.value}</dd>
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

/** The sender bugs that src/verify/hints.ts tests whenever a signature matches no key. */
const PROBED_BUGS: [DiagnosticCode, string][] = [
  ['KEY_ENCODING_LITERAL_UTF8_HINT', 'the secret used without Base64-decoding'],
  ['BODY_RESERIALIZED_HINT', 'compact JSON signed instead of the sent bytes'],
  ['SIGNATURE_HEX_ENCODING_HINT', 'a signature sent as hex'],
  ['SIGNED_WITHOUT_METADATA_HINT', 'the body signed without its id and timestamp'],
  ['SIGNATURE_COMMA_DELIMITED_SUSPECTED', 'signatures joined with commas'],
  ['LEGACY_SVIX_HEADERS_DETECTED', 'legacy svix-* headers'],
]

/** What is left to check when no probe could explain why the signature matches no key. */
function NoMatchGuide({ result, body }: { result: VerificationResult; body: string | null }) {
  const isJson = body !== null && formatJsonPretty(body).isJson
  const ruledOut = PROBED_BUGS.filter(
    ([code]) =>
      !result.hints.some((hint) => hint.code === code) &&
      // That probe needs a JSON body.
      (isJson || code !== 'BODY_RESERIALIZED_HINT'),
  )
  const keys = result.keys.filter((key) => key.valid).map((key) => `${key.id} (${key.status})`)
  return (
    <Section title="What to Check">
      <ul className="flex max-w-[52ch] text-pretty list-disc flex-col gap-1 pl-4 text-sm">
        <li>{`The secret: the sender may sign with another one than ${keys.join(' or ')}.`}</li>
        <li>
          The body: a proxy or a middleware may have changed it after signing. Compare it with the
          signed content below.
        </li>
        <li className="text-muted-foreground">
          {`Already ruled out: ${ruledOut.map(([, bug]) => bug).join('; ')}.`}
        </li>
      </ul>
    </Section>
  )
}

function SignedContent(props: {
  extracted: VerificationResult['extracted']
  body: string | null
  open: boolean
}) {
  const { webhookId, webhookTimestamp } = props.extracted
  if (webhookId === null || webhookTimestamp === null) return null
  const prefix = `${webhookId}.${webhookTimestamp}.`
  const content = props.body === null ? null : prefix + props.body
  return (
    <details open={props.open}>
      <summary className="w-fit cursor-pointer py-1 text-sm font-medium">Signed Content</summary>
      <div className="mt-2 flex flex-col items-start gap-2">
        <p className="max-w-[52ch] text-pretty text-muted-foreground">
          {content === null
            ? 'The sender must sign this prefix, followed by the raw body bytes. They are not plain UTF-8 text, so see Base64 Bytes.'
            : 'The sender must sign exactly this: webhook-id, webhook-timestamp and the raw body, joined with dots.'}
        </p>
        <div className="w-full">
          <CodeBlock>{content ?? prefix}</CodeBlock>
        </div>
        {content !== null && <CopyButton label="Copy signed content" text={() => content} />}
      </div>
    </details>
  )
}

/** Everything below the `VerdictHeadline`. `body` is null if text cannot show the exact bytes. */
export function VerificationReport(props: { result: VerificationResult; body: string | null }) {
  const { result, body } = props
  const cause = findCause(result)
  const matched = result.matrix.some((cell) => cell.matched)
  // Not whenever that error is present: the probes skip a signature that is not even Base64.
  const unexplained = cause?.code === 'SIGNATURE_VERIFICATION_FAILED'
  return (
    <div className="flex flex-col gap-6">
      {unexplained && <NoMatchGuide result={result} body={body} />}
      <DiagnosticList
        title="Also Reported"
        items={[...result.hints, ...result.diagnostics].filter((diag) => diag !== cause)}
      />
      <SignedContent extracted={result.extracted} body={body} open={unexplained} />
      <SkewSection skew={result.skew} />

      <Section title="Signature × Key Verification Matrix">
        <p className="text-muted-foreground">
          {`Rotation: ${result.rotationState} · Tokens: ${result.tokens.length} · Usable keys: ${result.keys.filter((key) => key.valid).length}/${result.keys.length}`}
        </p>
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
                  {/* One match is enough, so the other pairs are then no failure. */}
                  <ToneBadge tone={cell.matched ? 'ok' : matched ? 'neutral' : 'bad'}>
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
