import { IconChevronDown, IconPlus } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { BIN_ID_RE, type FacilityConfigResponse } from '../../src/api.ts'
import { encodeBase64 } from '../../src/verify/index.ts'
import { createBin, patchConfig, putKeys, replaceIngestToken, reverifyEvents } from './api.ts'
import { Button } from './components/ui/button.tsx'
import { Checkbox } from './components/ui/checkbox.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './components/ui/popover.tsx'
import { ConfirmDialog } from './confirm-dialog.tsx'
import { ingestEndpointUrl } from './format.ts'
import { KeyRow, nextKeyId } from './key-row.tsx'
import { type DraftKey, draftKey } from './playground-draft.ts'
import { configQuery, facilitiesQuery, facilityKey } from './queries.ts'
import { CopyButton, ErrorBanner, ToneBadge } from './report.tsx'

const MAX_EVENTS = 10_000
const MAX_RETENTION_DAYS = 90

const isIntegerUpTo = (text: string, max: number) =>
  /^[0-9]+$/.test(text) && Number(text) >= 1 && Number(text) <= max

/** A key that the Worker has, or a new one. Only a new one has a `secret`. */
type KeyDraft = DraftKey & { saved: boolean }

function useReplaceIngestToken(bin: string, token: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (keepOld: boolean) => replaceIngestToken(bin, token, keepOld),
    onSuccess: (config) => queryClient.setQueryData(configQuery(bin, token).queryKey, config),
  })
}

/** For a bin without an ingest token, so there is no old URL to warn about. */
export function CreateIngestUrl({ bin, token }: { bin: string; token: string }) {
  const replace = useReplaceIngestToken(bin, token)
  return (
    <>
      <Button
        size="sm"
        className="self-start"
        disabled={replace.isPending}
        onClick={() => replace.mutate(false)}
      >
        Create ingest URL
      </Button>
      <ErrorBanner error={replace.error} />
    </>
  )
}

const generateSecret = () => `whsec_${encodeBase64(crypto.getRandomValues(new Uint8Array(32)))}`

/** The popover with the ingest URL and the keys of a bin. It also opens other bins. */
export function BinDetails(props: {
  bin: string
  token: string
  config: FacilityConfigResponse | undefined
  onOpen: (bin: string) => void
}) {
  const { bin, token, config, onOpen } = props
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState<'url' | 'verify' | 'limits' | null>(null)
  const [keepOld, setKeepOld] = useState(true)
  // Not inside the popover, which forgets its state on a click outside. Null while nobody edits.
  const [keys, setKeys] = useState<KeyDraft[] | null>(null)
  const [limits, setLimits] = useState<{ maxEvents?: string; retentionDays?: string }>({})

  const replace = useReplaceIngestToken(bin, token)

  const saveKeys = useMutation({
    mutationFn: (draft: KeyDraft[]) =>
      putKeys(
        bin,
        token,
        draft.map(({ id, status, secret, saved }) =>
          saved ? { id, status } : { id, status, secret },
        ),
      ),
    onSuccess: (saved) => {
      reverify.reset()
      queryClient.setQueryData(configQuery(bin, token).queryKey, saved)
      setKeys(null)
    },
  })

  const [checkedEvents, setCheckedEvents] = useState<number | null>(null)
  const reverify = useMutation({
    onMutate: () => setCheckedEvents(null),
    mutationFn: () => reverifyEvents(bin, token, ({ checked }) => setCheckedEvents(checked)),
    // Also after an error, because the batches before it are saved.
    onSettled: () => queryClient.invalidateQueries({ queryKey: facilityKey(bin) }),
  })

  const maxEvents = limits.maxEvents ?? String(config?.max_events ?? '')
  const retentionDays = limits.retentionDays ?? String(config?.retention_days ?? '')
  const saveLimits = useMutation({
    mutationFn: () =>
      patchConfig(bin, token, {
        max_events: Number(maxEvents),
        retention_days: Number(retentionDays),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: facilityKey(bin) })
      setLimits({})
    },
  })

  const [otherBin, setOtherBin] = useState('')
  // Not part of Open: a created bin has its own token, so it refuses the shared INGEST_TOKEN.
  const create = useMutation({
    mutationFn: (next: string) => createBin(next, token),
    onSuccess: (created) => {
      onOpen(created.bin_id)
      return queryClient.invalidateQueries({ queryKey: facilitiesQuery(token).queryKey })
    },
  })
  const otherBinId = otherBin.trim()
  const isOtherBinInvalid = otherBinId !== '' && !BIN_ID_RE.test(otherBinId)

  const addKey = (draft: KeyDraft[], secret: string) => {
    const status = draft.some((key) => key.status === 'active') ? 'staged' : 'active'
    setKeys([...draft, { ...draftKey({ id: nextKeyId(draft), status, secret }), saved: false }])
  }

  const ingestUrl =
    config?.ingest_token && ingestEndpointUrl(window.location.origin, bin, config.ingest_token)

  return (
    <>
      <Popover>
        <PopoverTrigger render={<Button variant="outline" size="sm" />}>
          Details
          <IconChevronDown data-icon="inline-end" />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-96">
          <PopoverTitle className="sr-only">Bin details</PopoverTitle>
          {config && (
            <>
              <div className="flex flex-col gap-1.5">
                <div className="text-[11px] font-medium text-muted-foreground">Ingest URL</div>
                {ingestUrl ? (
                  <>
                    <div className="flex items-center gap-1.5 rounded-md border bg-background px-2 py-1">
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px]">
                        {ingestUrl}
                      </code>
                      <CopyButton
                        label="Copy ingest URL"
                        text={() => ingestUrl}
                        iconOnly
                        variant="ghost"
                      />
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="self-start"
                      disabled={replace.isPending}
                      onClick={() => {
                        setKeepOld(true)
                        setConfirming('url')
                      }}
                    >
                      Replace URL
                    </Button>
                    {config.old_ingest_token_expires_at !== null && (
                      <p className="text-[11px] text-muted-foreground">
                        {`The old URL also works until ${new Date(config.old_ingest_token_expires_at).toLocaleString()}.`}
                      </p>
                    )}
                    <ErrorBanner error={replace.error} />
                  </>
                ) : (
                  <CreateIngestUrl bin={bin} token={token} />
                )}
              </div>

              <div className="flex flex-col gap-1.5 border-t pt-2.5">
                <div className="text-[11px] font-medium text-muted-foreground">Signing keys</div>
                {keys === null ? (
                  <>
                    {config.configured_keys.length === 0 ? (
                      <p className="text-muted-foreground">
                        No signing keys, so no webhook is verified.
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {config.configured_keys.map((key, index) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: two keys can share an id
                          <li key={index} className="flex items-center justify-between gap-2">
                            <code className="truncate font-mono">{key.id}</code>
                            <span className="flex gap-1">
                              {key.scheme && <ToneBadge tone="neutral">{key.scheme}</ToneBadge>}
                              <ToneBadge tone={key.status === 'active' ? 'ok' : 'neutral'}>
                                {key.status}
                              </ToneBadge>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setKeys(
                            config.configured_keys.map((key) => ({
                              ...draftKey({ ...key, secret: '' }),
                              saved: true,
                            })),
                          )
                        }
                      >
                        Edit keys
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={reverify.isPending}
                        onClick={() => setConfirming('verify')}
                      >
                        {!reverify.isPending
                          ? 'Verify stored events again'
                          : checkedEvents === null
                            ? 'Verifying…'
                            : `Verifying… (${checkedEvents} checked)`}
                      </Button>
                    </div>
                    {reverify.data && (
                      <p role="status" className="text-[11px] text-muted-foreground">
                        {`Events verified: ${reverify.data.checked}. Verdicts changed: ${reverify.data.changed}.`}
                      </p>
                    )}
                    <ErrorBanner error={reverify.error} />
                  </>
                ) : (
                  <form
                    className="flex flex-col gap-2"
                    onSubmit={(ev) => {
                      ev.preventDefault()
                      saveKeys.mutate(keys)
                    }}
                  >
                    {keys.map((row) => (
                      <KeyRow
                        key={row.rowId}
                        row={row}
                        saved={row.saved}
                        onChange={(patch) =>
                          setKeys(
                            keys.map((other) =>
                              other.rowId === row.rowId ? { ...other, ...patch } : other,
                            ),
                          )
                        }
                        onRemove={() => setKeys(keys.filter((other) => other.rowId !== row.rowId))}
                      />
                    ))}
                    <div className="flex gap-1.5">
                      <Button variant="outline" size="sm" onClick={() => addKey(keys, '')}>
                        <IconPlus data-icon="inline-start" />
                        Add key
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => addKey(keys, generateSecret())}
                      >
                        <IconPlus data-icon="inline-start" />
                        Generate key
                      </Button>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Copy a new secret before you save. Nobody can read it back. Stored events keep
                      their verdicts until you verify them again.
                    </p>
                    <ErrorBanner error={saveKeys.error} />
                    <div className="flex gap-1.5">
                      <Button type="submit" size="sm" disabled={saveKeys.isPending}>
                        Save keys
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          saveKeys.reset()
                          setKeys(null)
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </div>

              <form
                className="flex flex-col gap-1.5 border-t pt-2.5"
                // The server validates.
                noValidate
                onSubmit={(ev) => {
                  ev.preventDefault()
                  const valid =
                    isIntegerUpTo(maxEvents, MAX_EVENTS) &&
                    isIntegerUpTo(retentionDays, MAX_RETENTION_DAYS)
                  const fewer =
                    Number(maxEvents) < config.max_events ||
                    Number(retentionDays) < config.retention_days
                  // The server refuses a value that is not valid, and deletes nothing.
                  if (valid && fewer) setConfirming('limits')
                  else saveLimits.mutate()
                }}
              >
                <div className="flex items-end gap-1.5">
                  <Label className="flex-1 flex-col items-start gap-1">
                    Max events
                    <Input
                      className="w-full font-mono tabular-nums"
                      type="number"
                      min={1}
                      max={MAX_EVENTS}
                      value={maxEvents}
                      onChange={(ev) => setLimits({ ...limits, maxEvents: ev.target.value })}
                    />
                  </Label>
                  <Label className="flex-1 flex-col items-start gap-1">
                    Retention (days)
                    <Input
                      className="w-full font-mono tabular-nums"
                      type="number"
                      min={1}
                      max={MAX_RETENTION_DAYS}
                      value={retentionDays}
                      onChange={(ev) => setLimits({ ...limits, retentionDays: ev.target.value })}
                    />
                  </Label>
                  <Button
                    type="submit"
                    variant="outline"
                    disabled={
                      saveLimits.isPending ||
                      (Number(maxEvents) === config.max_events &&
                        Number(retentionDays) === config.retention_days)
                    }
                  >
                    Save limits
                  </Button>
                </div>
                <ErrorBanner error={saveLimits.error} />
              </form>
            </>
          )}

          <form
            className="flex flex-col gap-1.5 border-t pt-2.5"
            onSubmit={(ev) => {
              ev.preventDefault()
              if (!isOtherBinInvalid) onOpen(otherBinId || 'default')
            }}
          >
            <Label htmlFor="other-bin" className="text-[11px] text-muted-foreground">
              Another bin
            </Label>
            <div className="flex gap-1.5">
              <Input
                id="other-bin"
                placeholder="bin-id"
                className="font-mono"
                autoComplete="off"
                autoCapitalize="none"
                aria-invalid={isOtherBinInvalid}
                aria-describedby={isOtherBinInvalid ? 'other-bin-error' : undefined}
                value={otherBin}
                onChange={(ev) => setOtherBin(ev.target.value)}
              />
              <Button type="submit" variant="outline">
                Open
              </Button>
              <Button
                variant="outline"
                disabled={!otherBinId || isOtherBinInvalid || create.isPending}
                onClick={() => create.mutate(otherBinId)}
              >
                Create
              </Button>
            </div>
            {isOtherBinInvalid && (
              <p id="other-bin-error" className="text-[11px] text-destructive">
                A bin ID has 1 to 64 letters, digits, "_" or "-".
              </p>
            )}
            <ErrorBanner error={create.error} />
          </form>
        </PopoverContent>
      </Popover>

      <ConfirmDialog
        open={confirming === 'url'}
        onOpenChange={(open) => setConfirming(open ? 'url' : null)}
        title={`Replace the ingest URL of bin "${bin}"?`}
        description="Give your sender the new URL. A webhook to a URL that no longer works gets 401. Stored events stay."
        action="Replace URL"
        onConfirm={() => replace.mutate(keepOld)}
      >
        <div className="flex flex-col gap-1">
          <Label>
            <Checkbox checked={keepOld} onCheckedChange={setKeepOld} />
            Keep the old URL working for 24 hours
          </Label>
          <p className="pl-6 text-[11px] text-muted-foreground">
            Turn this off if the old URL leaked. It then stops at once.
          </p>
          {config && config.old_ingest_token_expires_at !== null && (
            <p className="pl-6 text-[11px] text-amber-400">
              The URL from before the last replacement still works now. It stops at once in both
              cases.
            </p>
          )}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'verify'}
        onOpenChange={(open) => setConfirming(open ? 'verify' : null)}
        title={`Verify the stored events of bin "${bin}" again?`}
        description="This replaces every verdict with one from the current keys. An event that only a removed key signed becomes invalid."
        action="Verify again"
        onConfirm={() => reverify.mutate()}
      />
      <ConfirmDialog
        open={confirming === 'limits'}
        onOpenChange={(open) => setConfirming(open ? 'limits' : null)}
        title={`Keep fewer events in bin "${bin}"?`}
        description="The events beyond the new limits are deleted at once. This cannot be undone."
        action="Save limits"
        onConfirm={() => saveLimits.mutate()}
      />
    </>
  )
}
