import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconCircleCheck,
  IconCircleX,
  IconCopy,
  type IconProps,
  IconQuestionMark,
} from '@tabler/icons-react'
import { cn } from 'cn'
import { type ComponentType, type ReactNode, type Ref, useEffect, useState } from 'react'
import { findCause } from '../../src/verify/index.ts'
import type {
  Diagnostic,
  DiagnosticCode,
  MatrixCell,
  Verdict,
  VerificationResult,
} from '../../src/verify/types.ts'
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert.tsx'
import { Badge } from './components/ui/badge.tsx'
import { Button } from './components/ui/button.tsx'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from './components/ui/collapsible.tsx'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './components/ui/table.tsx'
import { formatJsonPretty, formatRotationState } from './format.ts'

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
    <Badge variant="secondary" className={cn('font-mono tracking-tight', TONES[tone])}>
      {children}
    </Badge>
  )
}

const VERDICT_STYLES: Record<
  Verdict,
  {
    tone: keyof typeof TONES
    text: string
    dot: string
    label: string
    icon: ComponentType<IconProps>
  }
> = {
  VALID: {
    tone: 'ok',
    text: 'text-emerald-400',
    dot: 'bg-emerald-400',
    label: 'VALID',
    icon: IconCircleCheck,
  },
  VALID_WITH_WARNINGS: {
    tone: 'warn',
    text: 'text-amber-400',
    dot: 'bg-amber-400',
    label: 'VALID + WARNINGS',
    icon: IconAlertTriangle,
  },
  INVALID: {
    tone: 'bad',
    text: 'text-destructive',
    dot: 'bg-destructive',
    label: 'INVALID',
    icon: IconCircleX,
  },
  UNVERIFIED_NO_KEYS: {
    tone: 'neutral',
    text: 'text-muted-foreground',
    dot: 'bg-muted-foreground',
    label: 'UNVERIFIED',
    icon: IconQuestionMark,
  },
}

export const VERDICTS = Object.keys(VERDICT_STYLES) as Verdict[]
export const verdictLabel = (verdict: Verdict) => VERDICT_STYLES[verdict].label
export const verdictDotClass = (verdict: Verdict) => VERDICT_STYLES[verdict].dot

export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return <ToneBadge tone={VERDICT_STYLES[verdict].tone}>{verdictLabel(verdict)}</ToneBadge>
}

/** Keeps relative timestamps and live replay skew advancing even when auto-refresh is paused. */
export function useTickingNow(intervalMs = 15_000): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), intervalMs)
    return () => window.clearInterval(id)
  }, [intervalMs])
  return nowMs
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
  NO_V1_SIGNATURE_FOUND: 'No v1 or v1a signature',
  INVALID_LOCAL_KEY_FORMAT: 'A local key is unusable',
  NO_LOCAL_KEYS_CONFIGURED: 'No local keys to verify with',
  NO_USABLE_LOCAL_KEYS: 'No usable local key',
  SIGNATURE_VERIFICATION_FAILED: 'Signature matches no local key',
  RETIRING_KEY_ONLY_MATCH: 'Signed only with a retiring key',
  STAGED_KEY_MATCHED: 'Signed only with a staged key',
  TIMESTAMP_MILLISECONDS_DETECTED: 'Timestamp in milliseconds',
  KEY_ENCODING_LITERAL_UTF8_HINT: 'Secret used without Base64-decoding',
  BODY_RESERIALIZED_HINT: 'Signed a re-serialized body',
  BODY_WHITESPACE_MISMATCH_HINT: 'Signed other line breaks or no BOM',
  SIGNATURE_HEX_ENCODING_HINT: 'Signature sent as hex',
  SIGNATURE_BASE64URL_OR_UNPADDED_HINT: 'Signature is not in standard Base64',
  SIGNATURE_WRONG_PREFIX_HINT: 'Signature without "v1," before it',
  SIGNED_WITHOUT_METADATA_HINT: 'Signed the body alone',
  SIGNED_CONTENT_FORMAT_HINT: 'Signed content in the wrong format',
  SIGNATURE_COMMA_DELIMITED_SUSPECTED: 'Signatures joined with commas',
  LEGACY_SVIX_HEADERS_DETECTED: 'Legacy svix-* headers',
}

function matchedKeyLabels({ matrix }: VerificationResult): string[] {
  const seen = new Set<string>()
  const labels: string[] = []
  for (const cell of matrix) {
    if (!cell.matched) continue
    const key = `${cell.keyId}\0${cell.keyStatus}`
    if (seen.has(key)) continue
    seen.add(key)
    labels.push(`${cell.keyId} (${cell.keyStatus})`)
  }
  return labels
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
    <div className="flex flex-col gap-1.5">
      <h2
        ref={ref}
        // Focusable, so the inspector can move the focus here when the event replaces the feed.
        tabIndex={-1}
        className="flex items-start gap-2 rounded-sm text-base font-semibold text-balance outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon aria-hidden className={cn('mt-0.5 size-5 shrink-0', text)} />
        {verdictSummary(result)}
      </h2>
      {result.verdict === 'INVALID' && matched && (
        <p className="text-[13px]">{`The signature itself is correct: it matches ${matched}.`}</p>
      )}
      {cause && (
        <>
          <p className="max-w-prose text-[13px] leading-relaxed text-foreground/90">
            {cause.message}
          </p>
          <code className="w-fit rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px] break-all text-muted-foreground">
            {cause.code}
          </code>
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
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
      </h3>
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

export function CodeBlock({
  children,
  copyLabel,
}: {
  children: string
  copyLabel?: string | undefined
}) {
  return (
    <div className="relative">
      {copyLabel && (
        <div className="mb-1.5 flex justify-end">
          <CopyButton label={copyLabel} size="xs" text={() => children} />
        </div>
      )}
      <pre className="max-h-120 overflow-auto rounded-md border bg-background p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap">
        {children}
      </pre>
    </div>
  )
}

export function CopyButton(props: {
  label: string
  text: () => string
  size?: 'default' | 'sm' | 'xs'
  variant?: 'outline' | 'ghost'
  iconOnly?: boolean
}) {
  const { label, text, size = 'sm', variant = 'outline', iconOnly = false } = props
  const [outcome, setOutcome] = useState<'ok' | 'err' | ''>('')
  const copy = async () => {
    try {
      // The clipboard is absent on a plain HTTP origin other than localhost.
      await navigator.clipboard.writeText(text())
      setOutcome('ok')
    } catch {
      setOutcome('err')
    }
    window.setTimeout(() => setOutcome(''), 1500)
  }
  if (iconOnly) {
    return (
      <Button
        variant={variant}
        size="icon-xs"
        aria-label={outcome === 'ok' ? 'Copied' : outcome === 'err' ? 'Copy failed' : label}
        title={outcome === 'ok' ? 'Copied!' : outcome === 'err' ? 'Copy failed' : label}
        onClick={() => void copy()}
      >
        {outcome === 'ok' ? <IconCheck /> : <IconCopy />}
      </Button>
    )
  }
  return (
    <Button variant={variant} size={size} onClick={() => void copy()}>
      {outcome === 'ok' ? 'Copied!' : outcome === 'err' ? 'Copy failed' : label}
    </Button>
  )
}

const SEVERITY_TONES: Record<Diagnostic['severity'], string> = {
  ERROR: TONES.bad,
  WARN: TONES.warn,
  HINT: TONES.hint,
}

export function SecondaryDiagnostics({ result }: { result: VerificationResult }) {
  const cause = findCause(result)
  const items = [...result.hints, ...result.diagnostics].filter((diag) => diag !== cause)
  if (items.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      {items.map((diag, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a code can occur twice, and the order is fixed
        <Alert key={index} role="note" className={SEVERITY_TONES[diag.severity]}>
          <AlertTitle className="text-xs">{`${diag.severity}: ${DIAGNOSTIC_TITLES[diag.code]}`}</AlertTitle>
          <AlertDescription className="flex flex-col gap-1 text-foreground/90">
            <span>{diag.message}</span>
            <code className="w-fit font-mono text-[11px] break-all text-muted-foreground">
              {diag.code}
            </code>
          </AlertDescription>
        </Alert>
      ))}
    </div>
  )
}

function formatSkew(seconds: number | null): string {
  if (seconds === null) return 'n/a'
  return `${seconds > 0 ? '+' : ''}${seconds.toFixed(1)}s`
}

function liveSkewStatus(
  timestampSeconds: number | null,
  toleranceSeconds: number,
  liveNowMs: number,
): { value: string; status: string; tone: string } {
  if (timestampSeconds === null) {
    return { value: 'n/a', status: 'no timestamp', tone: 'text-muted-foreground' }
  }
  const skewSeconds = liveNowMs / 1000 - timestampSeconds
  const value = formatSkew(skewSeconds)
  if (Math.abs(skewSeconds) <= toleranceSeconds) {
    return { value, status: 'fresh', tone: 'text-emerald-400' }
  }
  if (skewSeconds > toleranceSeconds) {
    return { value, status: 'stale', tone: 'text-amber-400' }
  }
  return { value, status: 'in future', tone: 'text-amber-400' }
}

function Fact(props: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[11px] text-muted-foreground">{props.label}</dt>
      <dd className="flex flex-wrap items-center gap-1.5 font-mono text-xs font-medium tabular-nums">
        {props.children}
      </dd>
    </div>
  )
}

export function DiagnosticFactsStrip(props: {
  result: VerificationResult
  liveNowMs?: number | undefined
}) {
  const { result, liveNowMs } = props
  const { skew } = result
  const matched = matchedKeyLabels(result)
  const live =
    liveNowMs !== undefined
      ? liveSkewStatus(skew.timestampSeconds, skew.toleranceSeconds, liveNowMs)
      : null

  return (
    <dl className="grid grid-cols-2 gap-3 rounded-md border bg-background/60 px-3 py-2 sm:flex sm:flex-wrap sm:items-center sm:gap-x-6 sm:gap-y-2">
      <Fact label="Matched key">
        {matched.length > 0 ? (
          <span className="text-emerald-400">{matched.join(', ')}</span>
        ) : result.verdict === 'UNVERIFIED_NO_KEYS' ? (
          <span className="text-muted-foreground">None</span>
        ) : (
          <span className="text-destructive">None</span>
        )}
      </Fact>
      <Fact label="Rotation">
        <span>{formatRotationState(result.rotationState)}</span>
      </Fact>
      <Fact label="Arrival skew">
        <span>{formatSkew(skew.arrivalSkewSeconds)}</span>
        {skew.arrivalWithinTolerance !== null && (
          <span
            className={cn(
              'text-[11px] font-normal',
              skew.arrivalWithinTolerance ? 'text-emerald-400' : 'text-destructive',
            )}
          >
            {skew.arrivalWithinTolerance ? 'ok' : `outside ±${skew.toleranceSeconds}s`}
          </span>
        )}
      </Fact>
      {live && (
        <Fact label="Replay now">
          <span>{live.value}</span>
          <span className={cn('text-[11px] font-normal', live.tone)}>{live.status}</span>
        </Fact>
      )}
    </dl>
  )
}

/** The sender bugs that src/verify/hints.ts tests whenever a signature matches no key. */
const PROBED_BUGS: [DiagnosticCode, string][] = [
  ['KEY_ENCODING_LITERAL_UTF8_HINT', 'the secret used without Base64-decoding'],
  ['BODY_RESERIALIZED_HINT', 'compact JSON signed instead of the sent bytes'],
  ['BODY_WHITESPACE_MISMATCH_HINT', 'other line breaks or a byte order mark'],
  ['SIGNATURE_HEX_ENCODING_HINT', 'a signature sent as hex'],
  ['SIGNATURE_BASE64URL_OR_UNPADDED_HINT', 'Base64 that is URL-safe or has no padding'],
  ['SIGNATURE_WRONG_PREFIX_HINT', 'a signature without "v1," before it'],
  ['SIGNED_WITHOUT_METADATA_HINT', 'the body signed without its id and timestamp'],
  ['SIGNED_CONTENT_FORMAT_HINT', 'the id, timestamp and body joined in another way'],
  ['SIGNATURE_COMMA_DELIMITED_SUSPECTED', 'signatures joined with commas'],
  ['LEGACY_SVIX_HEADERS_DETECTED', 'legacy svix-* headers'],
]

/** What is left to check when no probe could explain why the signature matches no key. */
function NoMatchGuide({ result, body }: { result: VerificationResult; body: string | null }) {
  const isJson = body !== null && formatJsonPretty(body).isJson
  const checkedKeys = new Set(result.matrix.map((cell) => `${cell.keyId} (${cell.keyStatus})`))
  const ruledOut = PROBED_BUGS.filter(
    ([code]) =>
      !result.hints.some((hint) => hint.code === code) &&
      // That probe needs a JSON body.
      (isJson || code !== 'BODY_RESERIALIZED_HINT') &&
      // And that one needs an HMAC signature.
      (code !== 'KEY_ENCODING_LITERAL_UTF8_HINT' ||
        result.matrix.some((cell) => cell.tokenVersion === 'v1')),
  )
  return (
    <Section title="What to Check">
      <ul className="flex max-w-prose list-disc flex-col gap-1 pl-4 text-[13px] text-pretty">
        <li>{`The secret: the sender may sign with another one than ${[...checkedKeys].join(' or ')}.`}</li>
        <li>
          The body: a proxy or middleware may have changed it after signing. Compare it with the
          signed content below.
        </li>
        <li className="text-muted-foreground">
          {`Already ruled out: ${ruledOut.map(([, bug]) => bug).join('; ')}.`}
        </li>
      </ul>
    </Section>
  )
}

/** The result of `inspectBodyBytes`. */
export function BodyCues({ cues }: { cues: readonly string[] }) {
  if (cues.length === 0) return null
  return (
    <p className="font-mono text-[11px] text-muted-foreground">{`Body: ${cues.join(' · ')}`}</p>
  )
}

function SignedContent(props: {
  extracted: VerificationResult['extracted']
  body: string | null
  bodyCues: readonly string[]
  open: boolean
}) {
  const { webhookId, webhookTimestamp } = props.extracted
  if (webhookId === null || webhookTimestamp === null) return null
  const prefix = `${webhookId}.${webhookTimestamp}.`
  const content = props.body === null ? null : prefix + props.body
  return (
    // The key applies a new default when the verdict changes, and keeps the choice of the user until then.
    <Collapsible key={String(props.open)} defaultOpen={props.open}>
      <CollapsibleTrigger render={<Button variant="outline" size="sm" />}>
        Signed Content
        <IconChevronDown data-icon="inline-end" />
      </CollapsibleTrigger>
      <CollapsibleContent hiddenUntilFound className="mt-2">
        <div className="flex flex-col gap-2">
          <p className="max-w-prose text-xs text-muted-foreground text-pretty">
            {content === null
              ? 'The sender must sign this prefix, followed by the raw body bytes. They are not plain UTF-8 text, so inspect them under Base64 Bytes.'
              : 'The sender must sign exactly this string: webhook-id, webhook-timestamp, and raw body joined with dots.'}
          </p>
          <BodyCues cues={props.bodyCues} />
          <CodeBlock copyLabel={content !== null ? 'Copy signed content' : undefined}>
            {content ?? prefix}
          </CodeBlock>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function TokenKeyMatches(props: {
  cells: MatrixCell[]
  anyMatched: boolean
  supported: boolean
  validBase64: boolean
  version: string
  usableKeys: number
  /** How many of the usable keys can check this version. */
  compatibleKeys: number
}) {
  const { cells, anyMatched, supported, validBase64, version, usableKeys, compatibleKeys } = props
  if (cells.length === 0) {
    const label = !supported
      ? 'Skipped (unsupported version)'
      : !validBase64
        ? 'Skipped (invalid Base64)'
        : usableKeys === 0
          ? 'No usable keys'
          : compatibleKeys === 0
            ? `No ${version} key (needs ${version === 'v1a' ? 'whpk_' : 'whsec_'}...)`
            : 'Not evaluated'
    return <span className="text-muted-foreground">{label}</span>
  }
  return (
    <div className="flex flex-col gap-1">
      {cells.map((cell, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two keys can share an id, and the order is fixed
        <div key={index} className="flex flex-wrap items-center gap-1.5">
          <ToneBadge tone={cell.matched ? 'ok' : anyMatched ? 'neutral' : 'bad'}>
            {cell.matched ? 'MATCH' : cell.reason ? `NO (${cell.reason})` : 'NO MATCH'}
          </ToneBadge>
          <span className="font-mono text-foreground">{cell.keyId}</span>
          <span className="text-muted-foreground">{`(${cell.keyStatus})`}</span>
        </div>
      ))}
    </div>
  )
}

/** Deep cryptographic verification details. Placed in the Verification tab / Playground right pane. */
export function VerificationReport(props: {
  result: VerificationResult
  body: string | null
  bodyCues: readonly string[]
  liveNowMs?: number | undefined
}) {
  const { result, body, bodyCues, liveNowMs } = props
  const cause = findCause(result)
  const anyMatched = result.matrix.some((cell) => cell.matched)
  // Not whenever that error is present: the probes skip a signature that is not even Base64.
  // Without a key of the right scheme nothing was checked, so nothing is ruled out either.
  const unexplained = cause?.code === 'SIGNATURE_VERIFICATION_FAILED' && result.matrix.length > 0
  const validKeys = result.keys.filter((key) => key.valid)
  const usableKeys = validKeys.length
  const invalidKeys = result.keys.filter((key) => !key.valid)
  const live =
    liveNowMs !== undefined
      ? liveSkewStatus(result.skew.timestampSeconds, result.skew.toleranceSeconds, liveNowMs)
      : null

  return (
    <div className="flex flex-col gap-6">
      {unexplained && <NoMatchGuide result={result} body={body} />}
      <SignedContent
        extracted={result.extracted}
        body={body}
        bodyCues={bodyCues}
        open={unexplained || result.verdict === 'INVALID'}
      />

      <Section title="Signature Tokens & Key Matches">
        <p className="text-muted-foreground">
          {`Tokens: ${result.tokens.length} · Usable keys: ${usableKeys}/${result.keys.length} · Rotation: ${formatRotationState(result.rotationState)}`}
        </p>
        {invalidKeys.length > 0 && (
          <Alert role="note" className={TONES.warn}>
            <AlertTitle className="text-xs">Unusable local keys</AlertTitle>
            <AlertDescription className="flex flex-col gap-0.5 text-foreground/90">
              {invalidKeys.map((key, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two keys can share an id
                <div key={index} className="font-mono text-[11px]">
                  {`${key.id}: ${key.error ?? 'invalid format'}`}
                </div>
              ))}
            </AlertDescription>
          </Alert>
        )}
        {result.tokens.length === 0 ? (
          <p className="text-muted-foreground">
            No signature tokens were found in webhook-signature.
          </p>
        ) : (
          <DataTable head={['Token', 'Encoding', 'Signature', 'Key Matches']}>
            {result.tokens.map((token) => {
              const cells = result.matrix.filter((cell) => cell.tokenIndex === token.index)
              const encoding = !token.supported
                ? 'unsupported'
                : token.validBase64
                  ? 'Base64'
                  : 'invalid Base64'
              const sigText = token.value || token.raw
              return (
                <TableRow key={token.index} className="align-top">
                  <TableCell className="font-mono whitespace-nowrap">
                    {`#${token.index} (${token.version || 'none'})`}
                  </TableCell>
                  <TableCell
                    className={cn(
                      'whitespace-nowrap',
                      token.supported && !token.validBase64 && 'text-destructive',
                    )}
                  >
                    {encoding}
                  </TableCell>
                  <TableCell className="min-w-28 max-w-xs font-mono break-all whitespace-normal">
                    <div className="flex items-start gap-1">
                      <span className="min-w-0 flex-1">{sigText}</span>
                      <CopyButton
                        label="Copy signature"
                        text={() => sigText}
                        iconOnly
                        variant="ghost"
                      />
                    </div>
                  </TableCell>
                  <TableCell className="min-w-40 whitespace-normal">
                    <TokenKeyMatches
                      cells={cells}
                      anyMatched={anyMatched}
                      supported={token.supported}
                      validBase64={token.validBase64}
                      version={token.version}
                      usableKeys={usableKeys}
                      // A report from before v1a has no scheme, and all its keys are v1.
                      compatibleKeys={
                        validKeys.filter((key) => (key.scheme ?? 'v1') === token.version).length
                      }
                    />
                  </TableCell>
                </TableRow>
              )
            })}
          </DataTable>
        )}
      </Section>

      <Section title="Timestamp Details">
        <dl className="grid gap-3 rounded-md border bg-background/40 p-3 sm:grid-cols-3">
          <div>
            <dt className="text-[11px] text-muted-foreground">Header Unix Seconds</dt>
            <dd className="font-mono text-sm font-medium tabular-nums">
              {result.skew.timestampSeconds === null
                ? 'invalid'
                : String(result.skew.timestampSeconds)}
            </dd>
            <dd className="font-mono text-[11px] text-muted-foreground">
              {result.skew.timestampSeconds === null
                ? 'Header missing or non-integer'
                : new Date(result.skew.timestampSeconds * 1000).toISOString()}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-muted-foreground">
              {`Arrival Skew (±${result.skew.toleranceSeconds}s)`}
            </dt>
            <dd className="font-mono text-sm font-medium tabular-nums">
              {formatSkew(result.skew.arrivalSkewSeconds)}
            </dd>
            <dd
              className={cn(
                'text-[11px]',
                result.skew.arrivalWithinTolerance === null
                  ? 'text-muted-foreground'
                  : result.skew.arrivalWithinTolerance
                    ? 'text-emerald-400'
                    : 'text-destructive',
              )}
            >
              {result.skew.arrivalWithinTolerance === null
                ? 'No valid timestamp'
                : result.skew.arrivalWithinTolerance
                  ? 'Within tolerance on arrival'
                  : 'Outside tolerance on arrival'}
            </dd>
          </div>
          {live && (
            <div>
              <dt className="text-[11px] text-muted-foreground">Live Replay Skew</dt>
              <dd className="font-mono text-sm font-medium tabular-nums">{live.value}</dd>
              <dd className={cn('text-[11px]', live.tone)}>
                {live.status === 'fresh'
                  ? `Fresh for replay (±${result.skew.toleranceSeconds}s)`
                  : live.status === 'stale'
                    ? 'Stale for strict replay receivers'
                    : live.status === 'in future'
                      ? 'Too far in the future for replay'
                      : 'No valid timestamp'}
              </dd>
            </div>
          )}
        </dl>
      </Section>
    </div>
  )
}
