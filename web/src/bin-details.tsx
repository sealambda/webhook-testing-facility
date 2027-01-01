import { IconChevronDown, IconPlus } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { FacilityConfigResponse } from '../../src/api.ts'
import { encodeBase64 } from '../../src/verify/index.ts'
import { createBin, putKeys, replaceIngestToken } from './api.ts'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './components/ui/alert-dialog.tsx'
import { Button } from './components/ui/button.tsx'
import { Input } from './components/ui/input.tsx'
import { Label } from './components/ui/label.tsx'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './components/ui/popover.tsx'
import { ingestEndpointUrl } from './format.ts'
import { KeyRow, nextKeyId } from './key-row.tsx'
import { type DraftKey, draftKey } from './playground-draft.ts'
import { configQuery } from './queries.ts'
import { CopyButton, ErrorBanner, ToneBadge } from './report.tsx'

/** A key that the Worker has, or a new one. Only a new one has a `secret`. */
type KeyDraft = DraftKey & { saved: boolean }

function useReplaceIngestToken(bin: string, token: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => replaceIngestToken(bin, token),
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
        onClick={() => replace.mutate()}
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
  const [confirming, setConfirming] = useState(false)
  // Not inside the popover, which forgets its state on a click outside. Null while nobody edits.
  const [keys, setKeys] = useState<KeyDraft[] | null>(null)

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
      queryClient.setQueryData(configQuery(bin, token).queryKey, saved)
      setKeys(null)
    },
  })

  const [otherBin, setOtherBin] = useState('')
  // Not part of Open: a created bin has its own token, so it refuses the shared INGEST_TOKEN.
  const create = useMutation({
    mutationFn: (next: string) => createBin(next, token),
    onSuccess: (created) => onOpen(created.bin_id),
  })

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
                      onClick={() => setConfirming(true)}
                    >
                      Replace URL
                    </Button>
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
                            <ToneBadge tone={key.status === 'active' ? 'ok' : 'neutral'}>
                              {key.status}
                            </ToneBadge>
                          </li>
                        ))}
                      </ul>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      className="self-start"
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
                      Copy a new secret before you save. Nobody can read it back. The keys apply to
                      new webhooks, not to stored ones.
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

              <div className="flex flex-col gap-1 border-t pt-2.5 text-muted-foreground">
                <div className="flex justify-between">
                  <span>Ring buffer</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {config.max_events}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>TTL retention</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {`${config.retention_days}d`}
                  </span>
                </div>
              </div>
            </>
          )}

          <form
            className="flex flex-col gap-1.5 border-t pt-2.5"
            onSubmit={(ev) => {
              ev.preventDefault()
              onOpen(otherBin.trim() || 'default')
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
                value={otherBin}
                onChange={(ev) => setOtherBin(ev.target.value)}
              />
              <Button type="submit" variant="outline">
                Open
              </Button>
              <Button
                variant="outline"
                disabled={!otherBin.trim() || create.isPending}
                onClick={() => create.mutate(otherBin.trim())}
              >
                Create
              </Button>
            </div>
            <ErrorBanner error={create.error} />
          </form>
        </PopoverContent>
      </Popover>

      {/* Mounted outside the popover, so closing the popover never unmounts the dialog. */}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Replace the ingest URL of bin "${bin}"?`}</AlertDialogTitle>
            <AlertDialogDescription>
              The old URL stops working at once. A sender that still uses it gets 401 until you give
              it the new one. Stored events stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirming(false)
                replace.mutate()
              }}
            >
              Replace URL
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
