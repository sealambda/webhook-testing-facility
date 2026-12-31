import type { KeyStatus } from '../../src/verify/types.ts'
import { useAppState } from './app-state.tsx'
import {
  type DraftKey,
  diagnose,
  draftKey,
  loadPreset,
  type PlaygroundDraft,
  PRESETS,
} from './playground-draft.ts'
import { Section, VerificationReport } from './report.tsx'

function KeyRow(props: {
  row: DraftKey
  onChange: (patch: Partial<DraftKey>) => void
  onRemove: () => void
}) {
  const { row, onChange, onRemove } = props
  return (
    <div className="key-row">
      <input
        className="input input-sm mono"
        aria-label="Key ID"
        placeholder="key-id"
        value={row.id}
        onChange={(ev) => onChange({ id: ev.target.value })}
      />
      <select
        className="input input-sm"
        aria-label="Key status"
        value={row.status}
        onChange={(ev) => onChange({ status: ev.target.value as KeyStatus })}
      >
        <option>active</option>
        <option>retiring</option>
        <option>staged</option>
      </select>
      <input
        className="input input-sm mono flex-1"
        aria-label="Signing secret"
        placeholder="whsec_..."
        value={row.secret}
        onChange={(ev) => onChange({ secret: ev.target.value })}
      />
      <button type="button" className="btn btn-sm btn-danger" onClick={onRemove}>
        Remove
      </button>
    </div>
  )
}

export function PlaygroundPage() {
  const [{ draft }, patchState] = useAppState()
  const edit = (patch: Partial<PlaygroundDraft>) => {
    patchState((state) => ({ draft: { ...state.draft, ...patch } }))
  }

  return (
    <div className="playground-root">
      <div className="playground-intro">
        <div className="badge badge-valid">100% LOCAL / OFFLINE</div>
        <span className="muted small">
          Runs the exact same src/verify/ Web Crypto engine inside your browser. Secrets, headers,
          and bodies never leave this tab.
        </span>
      </div>

      <div className="preset-bar">
        <span className="muted small">Demo presets:</span>
        {PRESETS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="btn btn-sm"
            onClick={() => void loadPreset(id).then(edit)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="playground-grid">
        <div className="playground-form">
          <section className="panel-section">
            <div className="section-header-row">
              <h4 className="section-title">Local Signing Keys (whsec_...)</h4>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const id = `key-${draft.keys.length + 1}`
                  edit({ keys: [...draft.keys, draftKey({ id, status: 'staged', secret: '' })] })
                }}
              >
                + Add Key
              </button>
            </div>
            <div className="keys-editor">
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
          </section>
          <Section title="Raw Headers (ordered, one per line)">
            <textarea
              className="textarea mono"
              aria-label="Raw headers"
              rows={6}
              placeholder={
                'webhook-id: msg_...\nwebhook-timestamp: 1700000000\nwebhook-signature: v1,...'
              }
              value={draft.headersText}
              onChange={(ev) => edit({ headersText: ev.target.value })}
            />
          </Section>
          <Section title="Raw Body Bytes (UTF-8)">
            <textarea
              className="textarea mono"
              aria-label="Raw body"
              rows={7}
              placeholder="Exact raw request body..."
              value={draft.bodyText}
              onChange={(ev) => edit({ bodyText: ev.target.value })}
            />
          </Section>
          <div className="row-gap">
            <label className="inline-field">
              <span className="muted small">Simulated arrival Unix sec</span>
              <input
                className="input input-sm mono"
                placeholder="Unix seconds (blank = now)"
                value={draft.receivedAt}
                onChange={(ev) => edit({ receivedAt: ev.target.value })}
              />
            </label>
            <button
              type="button"
              className="btn btn-primary ml-auto"
              onClick={() => void diagnose(draft).then(edit)}
            >
              Diagnose Locally
            </button>
          </div>
        </div>

        <div className="playground-results">
          {draft.error && (
            <div className="banner banner-error" role="alert">
              {draft.error}
            </div>
          )}
          {draft.result ? (
            <VerificationReport result={draft.result} />
          ) : (
            <div className="empty-state">
              Click "Diagnose Locally" or pick a preset above. Verification runs 100% in your
              browser with zero network requests.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
