import { IconEye, IconEyeOff, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import type { KeyStatus } from '../../src/verify/types.ts'
import { Button } from './components/ui/button.tsx'
import { Input } from './components/ui/input.tsx'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from './components/ui/input-group.tsx'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select.tsx'
import type { DraftKey } from './playground-draft.ts'
import { CopyButton } from './report.tsx'

export function nextKeyId(keys: readonly DraftKey[]): string {
  const used = new Set(keys.map((key) => key.id))
  let n = 1
  while (used.has(`key-${n}`)) n += 1
  return `key-${n}`
}

export function KeyRow(props: {
  row: DraftKey
  /** The Worker has the secret and does not return it, so only the status can change. */
  saved?: boolean
  onChange: (patch: Partial<DraftKey>) => void
  onRemove: () => void
}) {
  const { row, saved = false, onChange, onRemove } = props
  const [revealed, setRevealed] = useState(false)
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Input
        className="w-28 font-mono"
        aria-label="Key ID"
        placeholder="key-id"
        autoCapitalize="none"
        readOnly={saved}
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
      {saved ? (
        <span className="flex-1 text-muted-foreground">Secret saved</span>
      ) : (
        <InputGroup className="w-auto min-w-44 flex-1">
          <InputGroupInput
            type={revealed ? 'text' : 'password'}
            className="font-mono"
            aria-label="Signing secret"
            placeholder="whsec_... or whpk_..."
            value={row.secret}
            onChange={(ev) => onChange({ secret: ev.target.value })}
          />
          <InputGroupAddon align="inline-end">
            {row.secret && (
              <CopyButton label="Copy secret" text={() => row.secret} iconOnly variant="ghost" />
            )}
            <InputGroupButton
              size="icon-xs"
              aria-label={revealed ? 'Hide secret' : 'Show secret'}
              onClick={() => setRevealed((prev) => !prev)}
            >
              {revealed ? <IconEyeOff /> : <IconEye />}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      )}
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
