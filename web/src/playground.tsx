import { IconEye, IconEyeOff, IconPlus, IconTrash } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import type { KeyStatus } from '../../src/verify/types.ts'
import { AppHeader } from './app-header.tsx'
import { useAppState } from './app-state.tsx'
import { Button } from './components/ui/button.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from './components/ui/input-group.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { Textarea } from './components/ui/textarea.tsx'
import { findIgnoredHeaderLines } from './format.ts'
import {
  type Diagnosis,
  type DraftKey,
  diagnose,
  draftKey,
  loadPreset,
  type PlaygroundDraft,
  PRESETS,
} from './playground-draft.ts'
import {
  DiagnosticFactsStrip,
  ErrorBanner,
  SecondaryDiagnostics,
  Section,
  ToneBadge,
  VerdictHeadline,
  VerificationReport,
  verdictSummary,
} from './report.tsx'

function nextKeyId(keys: readonly DraftKey[]): string {
  const used = new Set(keys.map((key) => key.id))
  let n = 1
  while (used.has(`key-${n}`)) n += 1
  return `key-${n}`
}

function KeyRow(props: {
  row: DraftKey
  onChange: (patch: Partial<DraftKey>) => void
  onRemove: () => void
}) {
  const { row, onChange, onRemove } = props
  const [revealed, setRevealed] = useState(false)
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Input
        className="w-28 font-mono"
        aria-label="Key ID"
        placeholder="key-id"
        autoCapitalize="none"
        value={row.id}
        onChange={(ev) => onChange({ id: ev.target.value })}
      />
      <NativeSelect
        aria-label="Key status"
        value={row.status}
        onChange={(ev) => onChange({ status: ev.target.value as KeyStatus })}
      >
        <NativeSelectOption>active</NativeSelectOption>
        <NativeSelectOption>retiring</NativeSelectOption>
        <NativeSelectOption>staged</NativeSelectOption>
      </NativeSelect>
      <InputGroup className="w-auto min-w-44 flex-1">
        <InputGroupInput
          type={revealed ? 'text' : 'password'}
          className="font-mono"
          aria-label="Signing secret"
          placeholder="whsec_..."
          value={row.secret}
          onChange={(ev) => onChange({ secret: ev.target.value })}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={revealed ? 'Hide secret' : 'Show secret'}
            onClick={() => setRevealed((prev) => !prev)}
          >
            {revealed ? <IconEyeOff /> : <IconEye />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
        aria-label="Remove key"
        onClick={onRemove}
      >
        <IconTrash />
      </Button>
    </div>
  )
}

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
                'webhook-id: msg_...\nwebhook-timestamp: 1700000000\nwebhook-signature: v1,...\n(or paste curl -H lines)'
              }
              value={draft.headersText}
              onChange={(ev) => edit({ headersText: ev.target.value })}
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
              <VerificationReport result={result} body={draft.bodyText} />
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
