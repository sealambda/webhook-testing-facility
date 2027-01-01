import { IconPlus } from '@tabler/icons-react'
import { type ClipboardEvent, useEffect, useState } from 'react'
import { encodeBase64, encodeUtf8 } from '../../src/verify/index.ts'
import type { KeyStatus } from '../../src/verify/types.ts'
import { AppHeader } from './app-header.tsx'
import { useAppState } from './app-state.tsx'
import { Button } from './components/ui/button.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { Textarea } from './components/ui/textarea.tsx'
import {
  buildCurlCommand,
  findIgnoredHeaderLines,
  formatHeadersText,
  inspectBodyBytes,
  parseCurlCommand,
  parseHeaderLines,
} from './format.ts'
import { KeyRow, nextKeyId } from './key-row.tsx'
import {
  canSignDraft,
  type Diagnosis,
  diagnose,
  draftKey,
  loadPreset,
  type PlaygroundDraft,
  PRESETS,
  signDraftWithActiveKey,
} from './playground-draft.ts'
import {
  BodyCues,
  CopyButton,
  DiagnosticFactsStrip,
  ErrorBanner,
  SecondaryDiagnostics,
  Section,
  ToneBadge,
  VerdictHeadline,
  VerificationReport,
  verdictSummary,
} from './report.tsx'

export function PlaygroundPage() {
  const [{ draft }, patchState] = useAppState()
  const [activePreset, setActivePreset] = useState('')
  const [previousDraft, setPreviousDraft] = useState<PlaygroundDraft | null>(null)
  const [{ result, error }, setDiagnosis] = useState<Diagnosis>({ result: null, error: '' })

  useEffect(() => {
    document.title = 'Playground · WTF'
  }, [])

  const edit = (patch: Partial<PlaygroundDraft>, fromPreset = false) => {
    if (!fromPreset) setActivePreset('')
    patchState((state) => ({ draft: { ...state.draft, ...patch } }))
  }

  useEffect(() => {
    // An older draft can finish after a newer one, and must not replace its result.
    let current = true
    void diagnose(draft).then((next) => {
      if (current) setDiagnosis(next)
    })
    return () => {
      current = false
    }
  }, [draft])

  const bodyB64 = encodeBase64(encodeUtf8(draft.bodyText))
  const bodyCues = inspectBodyBytes(bodyB64, draft.bodyText, true)
  const ignoredLines = findIgnoredHeaderLines(draft.headersText)

  const selectPreset = async (presetId: string) => {
    if (!presetId) return
    const match = PRESETS.find(([id]) => id === presetId)
    if (!match) return
    if (draft.headersText.trim() && !activePreset) {
      setPreviousDraft(draft)
    }
    const next = await loadPreset(match[0])
    setActivePreset(presetId)
    edit(next, true)
  }

  const sign = async () => {
    const signed = await signDraftWithActiveKey(draft)
    if (signed) edit({ headersText: signed.headersText })
  }

  const pasteCurl = (ev: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = ev.clipboardData.getData('text')
    // Single `-H` lines stay as they are, and only a whole command replaces the draft.
    const request = /(?:^|[|\s])curl\s/.test(text) ? parseCurlCommand(text) : null
    if (!request || request.headers.length === 0) return
    ev.preventDefault()
    if (draft.headersText.trim() && !activePreset) setPreviousDraft(draft)
    edit({
      headersText: formatHeadersText(request.headers),
      ...(request.body !== null && { bodyText: request.body }),
    })
  }

  return (
    <>
      <AppHeader right={<ToneBadge tone="ok">Local only</ToneBadge>} />

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card/40 px-4 py-2">
        <NativeSelect
          aria-label="Load example preset"
          size="sm"
          value={activePreset}
          onChange={(ev) => void selectPreset(ev.target.value)}
        >
          <NativeSelectOption value="">Load example…</NativeSelectOption>
          {PRESETS.map(([id, label]) => (
            <NativeSelectOption key={id} value={id}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {previousDraft && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              patchState({ draft: previousDraft })
              setPreviousDraft(null)
              setActivePreset('')
            }}
          >
            Restore previous
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={!canSignDraft(draft)}
          title="Write the webhook-* headers with the first active whsec_ key"
          onClick={() => void sign()}
        >
          Sign with active key
        </Button>
        <CopyButton
          label="Copy as curl"
          text={() =>
            buildCurlCommand(
              `${window.location.origin}/in/<INGEST_TOKEN>`,
              'POST',
              parseHeaderLines(draft.headersText),
              draft.bodyText,
              bodyB64,
            )
          }
        />
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto text-muted-foreground"
          onClick={() => edit({ headersText: '', bodyText: '', receivedAt: '' })}
        >
          Clear
        </Button>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-2 lg:overflow-hidden">
        <section className="flex flex-col gap-5 border-b p-5 lg:overflow-y-auto lg:border-r lg:border-b-0">
          <Section title="Signing Keys">
            <div className="flex flex-col gap-2">
              {draft.keys.map((row) => (
                <KeyRow
                  key={row.rowId}
                  row={row}
                  onChange={(patch) =>
                    edit({
                      keys: draft.keys.map((other) =>
                        other.rowId === row.rowId ? { ...other, ...patch } : other,
                      ),
                    })
                  }
                  onRemove={() =>
                    edit({ keys: draft.keys.filter((other) => other.rowId !== row.rowId) })
                  }
                />
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => {
                const status: KeyStatus = draft.keys.some((key) => key.status === 'active')
                  ? 'staged'
                  : 'active'
                edit({
                  keys: [
                    ...draft.keys,
                    draftKey({ id: nextKeyId(draft.keys), status, secret: '' }),
                  ],
                })
              }}
            >
              <IconPlus data-icon="inline-start" />
              Add Key
            </Button>
          </Section>

          <Section title="Raw Headers">
            <Textarea
              className="max-h-80 min-h-28 resize-y font-mono text-xs"
              aria-label="Raw headers"
              placeholder={
                'webhook-id: msg_...\nwebhook-timestamp: 1700000000\nwebhook-signature: v1,...\n(or paste a curl command)'
              }
              value={draft.headersText}
              onChange={(ev) => edit({ headersText: ev.target.value })}
              onPaste={pasteCurl}
            />
            {ignoredLines.length > 0 && (
              <p className="text-[11px] text-amber-400">
                {`${ignoredLines.length === 1 ? 'Line' : 'Lines'} ${ignoredLines.join(', ')} ignored: missing ":".`}
              </p>
            )}
          </Section>

          <Section title="Raw Body (UTF-8)">
            <Textarea
              className="max-h-96 min-h-36 resize-y font-mono text-xs"
              aria-label="Raw body"
              placeholder="Exact raw request body..."
              value={draft.bodyText}
              onChange={(ev) => edit({ bodyText: ev.target.value })}
            />
            <BodyCues cues={bodyCues} />
          </Section>

          <div className="flex flex-col gap-1">
            <Label className="flex-wrap">
              Simulated arrival Unix sec
              <Input
                className="w-44 font-mono tabular-nums"
                placeholder="blank = now"
                aria-invalid={Boolean(error)}
                value={draft.receivedAt}
                onChange={(ev) => edit({ receivedAt: ev.target.value })}
              />
            </Label>
            {error && <p className="text-[11px] text-destructive">{error}</p>}
          </div>
        </section>

        <section className="flex flex-col gap-4 p-5 lg:overflow-y-auto">
          <p role="status" className="sr-only">
            {result && verdictSummary(result)}
          </p>
          <ErrorBanner error={error ? new Error(error) : null} />
          {result && (
            <>
              <VerdictHeadline result={result} />
              <SecondaryDiagnostics result={result} />
              <DiagnosticFactsStrip result={result} />
              <VerificationReport result={result} body={draft.bodyText} bodyCues={bodyCues} />
            </>
          )}
          {!result && !error && (
            <Empty>
              <EmptyDescription>
                Paste webhook headers and body, or load an example above. Verification updates on
                every edit.
              </EmptyDescription>
            </Empty>
          )}
        </section>
      </div>
    </>
  )
}
