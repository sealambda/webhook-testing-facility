import { IconPlus } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import type { KeyStatus } from '../../src/verify/types.ts'
import { useAppState } from './app-state.tsx'
import { Button } from './components/ui/button.tsx'
import { Card, CardContent } from './components/ui/card.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import { Textarea } from './components/ui/textarea.tsx'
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
  ErrorBanner,
  Section,
  ToneBadge,
  VerdictHeadline,
  VerificationReport,
  verdictSummary,
} from './report.tsx'

function KeyRow(props: {
  row: DraftKey
  onChange: (patch: Partial<DraftKey>) => void
  onRemove: () => void
}) {
  const { row, onChange, onRemove } = props
  return (
    <div className="flex flex-wrap gap-2">
      <Input
        className="w-32 font-mono"
        aria-label="Key ID"
        placeholder="key-id"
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
      <Input
        className="min-w-48 flex-1 font-mono"
        aria-label="Signing secret"
        placeholder="whsec_..."
        value={row.secret}
        onChange={(ev) => onChange({ secret: ev.target.value })}
      />
      <Button variant="destructive" onClick={onRemove}>
        Remove
      </Button>
    </div>
  )
}

export function PlaygroundPage() {
  const [{ draft }, patchState] = useAppState()
  const edit = (patch: Partial<PlaygroundDraft>) => {
    patchState((state) => ({ draft: { ...state.draft, ...patch } }))
  }
  const [{ result, error }, setDiagnosis] = useState<Diagnosis>({ result: null, error: '' })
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

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <ToneBadge tone="ok">100% LOCAL / OFFLINE</ToneBadge>
        Runs the exact same src/verify/ Web Crypto engine inside your browser. Secrets, headers, and
        bodies never leave this tab.
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">Demo presets:</span>
        {PRESETS.map(([id, label]) => (
          <Button key={id} variant="outline" onClick={() => void loadPreset(id).then(edit)}>
            {label}
          </Button>
        ))}
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-6">
            <Section title="Local Signing Keys (whsec_...)">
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
              <Button
                variant="outline"
                className="self-start"
                onClick={() => {
                  const id = `key-${draft.keys.length + 1}`
                  edit({ keys: [...draft.keys, draftKey({ id, status: 'staged', secret: '' })] })
                }}
              >
                <IconPlus data-icon="inline-start" />
                Add Key
              </Button>
            </Section>
            <Section title="Raw Headers (one per line, or curl -H lines)">
              <Textarea
                className="max-h-96 min-h-32 resize-y font-mono"
                aria-label="Raw headers"
                placeholder={
                  'webhook-id: msg_...\nwebhook-timestamp: 1700000000\nwebhook-signature: v1,...'
                }
                value={draft.headersText}
                onChange={(ev) => edit({ headersText: ev.target.value })}
              />
            </Section>
            <Section title="Raw Body Bytes (UTF-8)">
              <Textarea
                className="max-h-96 min-h-36 resize-y font-mono"
                aria-label="Raw body"
                placeholder="Exact raw request body..."
                value={draft.bodyText}
                onChange={(ev) => edit({ bodyText: ev.target.value })}
              />
            </Section>
            <Label className="flex-wrap">
              Simulated arrival Unix sec
              <Input
                className="w-44 font-mono"
                placeholder="blank = now"
                value={draft.receivedAt}
                onChange={(ev) => edit({ receivedAt: ev.target.value })}
              />
            </Label>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex flex-col gap-6">
            <p role="status" className="sr-only">
              {result && verdictSummary(result)}
            </p>
            <ErrorBanner error={error ? new Error(error) : null} />
            {result && (
              <>
                <VerdictHeadline result={result} />
                <VerificationReport result={result} body={draft.bodyText} />
              </>
            )}
            {!result && !error && (
              <Empty>
                <EmptyDescription>
                  Paste the headers and the body of a webhook, or pick a preset above. The result
                  follows every edit. Verification runs 100% in your browser with zero network
                  requests.
                </EmptyDescription>
              </Empty>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
