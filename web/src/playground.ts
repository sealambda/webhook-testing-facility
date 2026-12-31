import { encodeBase64, encodeHex, encodeUtf8, verifyWebhook } from '../../src/verify/index.ts'
import type { KeyStatus, LocalKey, VerificationResult } from '../../src/verify/types.ts'
import { clear, el, parseHeaderLines } from './dom.ts'
import { renderVerificationReport } from './render-report.ts'

const DEMO_BYTES = new Uint8Array(32).map((_, i) => (i + 17) & 0xff)
const DEMO_BYTES_ALT = new Uint8Array(32).map((_, i) => (i + 81) & 0xff)
const DEMO_KEY_PRIMARY = `whsec_${encodeBase64(DEMO_BYTES)}`
const DEMO_KEY_RETIRING = `whsec_${encodeBase64(DEMO_BYTES_ALT)}`
const DEMO_ID = 'msg_playground_demo_001'
const DEMO_TS = 1700000000

async function hmacSha256(keyBytes: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes.slice(),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, msg.slice())
  return new Uint8Array(sig)
}

async function signBytes(
  keyBytes: Uint8Array,
  id: string,
  ts: string,
  body: Uint8Array,
): Promise<string> {
  const meta = encodeUtf8(`${id}.${ts}.`)
  const combined = new Uint8Array(meta.length + body.length)
  combined.set(meta, 0)
  combined.set(body, meta.length)
  return encodeBase64(await hmacSha256(keyBytes, combined))
}

export function createPlaygroundView(): HTMLElement {
  const root = el('div', { className: 'playground-root' })
  const keysState: LocalKey[] = [{ id: 'primary', status: 'active', secret: DEMO_KEY_PRIMARY }]
  let headersText = ''
  let bodyText = '{\n  "type": "invoice.paid",\n  "amount": 4200\n}'
  let receivedAtOverride = String(DEMO_TS)
  let lastResult: VerificationResult | null = null
  let errorMsg = ''

  const keysContainer = el('div', { className: 'keys-editor' })
  const headersInput = el('textarea', {
    className: 'textarea mono',
    attrs: {
      rows: '6',
      placeholder: 'webhook-id: msg_...\nwebhook-timestamp: 1700000000\nwebhook-signature: v1,...',
    },
  })
  const bodyInput = el('textarea', {
    className: 'textarea mono',
    attrs: { rows: '7', placeholder: 'Exact raw request body...' },
  })
  bodyInput.value = bodyText

  const receivedAtInput = el('input', {
    className: 'input input-sm mono',
    attrs: {
      type: 'text',
      value: receivedAtOverride,
      placeholder: 'Unix seconds (blank = now)',
    },
  })

  const resultContainer = el('div', { className: 'playground-results' })

  function renderKeys(): void {
    clear(keysContainer)
    keysState.forEach((key, idx) => {
      const idInput = el('input', {
        className: 'input input-sm mono',
        attrs: { type: 'text', value: key.id, placeholder: 'key-id' },
        on: {
          input: () => {
            key.id = idInput.value
          },
        },
      })
      const statusSelect = el(
        'select',
        {
          className: 'input input-sm',
          on: {
            change: () => {
              key.status = statusSelect.value as KeyStatus
            },
          },
        },
        ...(['active', 'retiring', 'staged'] as const).map((status) =>
          el('option', {
            attrs: {
              value: status,
              ...(status === key.status ? { selected: 'selected' } : {}),
            },
            text: status,
          }),
        ),
      )
      const secretInput = el('input', {
        className: 'input input-sm mono flex-1',
        attrs: { type: 'text', value: key.secret, placeholder: 'whsec_...' },
        on: {
          input: () => {
            key.secret = secretInput.value
          },
        },
      })
      const removeBtn = el('button', {
        className: 'btn btn-sm btn-danger',
        attrs: { type: 'button' },
        text: 'Remove',
        on: {
          click: () => {
            keysState.splice(idx, 1)
            renderKeys()
          },
        },
      })

      keysContainer.appendChild(
        el('div', { className: 'key-row' }, idInput, statusSelect, secretInput, removeBtn),
      )
    })
  }

  function renderResult(): void {
    clear(resultContainer)
    if (errorMsg) {
      resultContainer.appendChild(el('div', { className: 'banner banner-error', text: errorMsg }))
    }
    if (!lastResult) {
      resultContainer.appendChild(
        el('div', {
          className: 'empty-state',
          text: 'Click "Diagnose Locally" or pick a preset above. Verification runs 100% in your browser with zero network requests.',
        }),
      )
      return
    }
    resultContainer.appendChild(renderVerificationReport(lastResult))
  }

  async function runDiagnose(): Promise<void> {
    errorMsg = ''
    headersText = headersInput.value
    bodyText = bodyInput.value
    receivedAtOverride = receivedAtInput.value.trim()

    let receivedAtMs = Date.now()
    if (receivedAtOverride.length > 0) {
      if (!/^[0-9]+$/.test(receivedAtOverride)) {
        errorMsg = 'Simulated arrival time must be an integer Unix timestamp in seconds.'
        renderResult()
        return
      }
      receivedAtMs = Number(receivedAtOverride) * 1000
    }

    const headers = parseHeaderLines(headersText)
    const rawBody = encodeUtf8(bodyText)
    const activeKeys = keysState
      .map((k) => ({ id: k.id.trim() || 'key', status: k.status, secret: k.secret.trim() }))
      .filter((k) => k.secret.length > 0)

    lastResult = await verifyWebhook({
      headers,
      rawBody,
      keys: activeKeys,
      receivedAtMs,
      nowMs: receivedAtMs,
    })
    renderResult()
  }

  async function loadPreset(
    preset:
      | 'valid'
      | 'rotation'
      | 'literal_key'
      | 'reserialized'
      | 'hex_sig'
      | 'body_only'
      | 'comma_sig'
      | 'svix',
  ): Promise<void> {
    const prettyBody = '{\n  "type": "invoice.paid",\n  "amount": 4200\n}'
    const bodyBytes = encodeUtf8(prettyBody)
    const ts = String(DEMO_TS)
    keysState.length = 0
    keysState.push({ id: 'primary', status: 'active', secret: DEMO_KEY_PRIMARY })
    receivedAtInput.value = ts
    bodyInput.value = prettyBody

    if (preset === 'valid') {
      const sig = await signBytes(DEMO_BYTES, DEMO_ID, ts, bodyBytes)
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${sig}`
    } else if (preset === 'rotation') {
      keysState.push({ id: 'old-key', status: 'retiring', secret: DEMO_KEY_RETIRING })
      const s1 = await signBytes(DEMO_BYTES_ALT, DEMO_ID, ts, bodyBytes)
      const s2 = await signBytes(DEMO_BYTES, DEMO_ID, ts, bodyBytes)
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${s1} v1,${s2}`
    } else if (preset === 'literal_key') {
      const sig = await signBytes(encodeUtf8(DEMO_KEY_PRIMARY), DEMO_ID, ts, bodyBytes)
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${sig}`
    } else if (preset === 'reserialized') {
      const compact = encodeUtf8(JSON.stringify(JSON.parse(prettyBody)))
      const sig = await signBytes(DEMO_BYTES, DEMO_ID, ts, compact)
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${sig}`
    } else if (preset === 'hex_sig') {
      const meta = encodeUtf8(`${DEMO_ID}.${ts}.`)
      const combined = new Uint8Array(meta.length + bodyBytes.length)
      combined.set(meta, 0)
      combined.set(bodyBytes, meta.length)
      const hex = encodeHex(await hmacSha256(DEMO_BYTES, combined))
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${hex}`
    } else if (preset === 'body_only') {
      const sig = encodeBase64(await hmacSha256(DEMO_BYTES, bodyBytes))
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${sig}`
    } else if (preset === 'comma_sig') {
      keysState.push({ id: 'old-key', status: 'retiring', secret: DEMO_KEY_RETIRING })
      const s1 = await signBytes(DEMO_BYTES_ALT, DEMO_ID, ts, bodyBytes)
      const s2 = await signBytes(DEMO_BYTES, DEMO_ID, ts, bodyBytes)
      headersInput.value = `webhook-id: ${DEMO_ID}\nwebhook-timestamp: ${ts}\nwebhook-signature: v1,${s1},v1,${s2}`
    } else if (preset === 'svix') {
      const sig = await signBytes(DEMO_BYTES, DEMO_ID, ts, bodyBytes)
      headersInput.value = `svix-id: ${DEMO_ID}\nsvix-timestamp: ${ts}\nsvix-signature: v1,${sig}`
    }

    renderKeys()
    await runDiagnose()
  }

  renderKeys()
  renderResult()

  root.appendChild(
    el(
      'div',
      { className: 'playground-intro' },
      el('div', { className: 'badge badge-valid', text: '100% LOCAL / OFFLINE' }),
      el('span', {
        className: 'muted small',
        text: 'Runs the exact same src/verify/ Web Crypto engine inside your browser. Secrets, headers, and bodies never leave this tab.',
      }),
    ),
  )

  root.appendChild(
    el(
      'div',
      { className: 'preset-bar' },
      el('span', { className: 'muted small', text: 'Demo presets:' }),
      ...(
        [
          ['valid', 'Valid v1'],
          ['rotation', 'Dual Rotation'],
          ['literal_key', 'Literal whsec_ Bug'],
          ['reserialized', 'Re-serialized JSON Bug'],
          ['hex_sig', 'Hex Signature Bug'],
          ['body_only', 'Body-Only HMAC Bug'],
          ['comma_sig', 'Comma-Delimited Bug'],
          ['svix', 'Legacy svix-* Headers'],
        ] as const
      ).map(([id, label]) =>
        el('button', {
          className: 'btn btn-sm',
          attrs: { type: 'button' },
          text: label,
          on: { click: () => void loadPreset(id) },
        }),
      ),
    ),
  )

  root.appendChild(
    el(
      'div',
      { className: 'playground-grid' },
      el(
        'div',
        { className: 'playground-form' },
        el(
          'section',
          { className: 'panel-section' },
          el(
            'div',
            { className: 'section-header-row' },
            el('h4', { className: 'section-title', text: 'Local Signing Keys (whsec_...)' }),
            el('button', {
              className: 'btn btn-sm',
              attrs: { type: 'button' },
              text: '+ Add Key',
              on: {
                click: () => {
                  keysState.push({
                    id: `key-${keysState.length + 1}`,
                    status: 'staged',
                    secret: '',
                  })
                  renderKeys()
                },
              },
            }),
          ),
          keysContainer,
        ),
        el(
          'section',
          { className: 'panel-section' },
          el('h4', { className: 'section-title', text: 'Raw Headers (ordered, one per line)' }),
          headersInput,
        ),
        el(
          'section',
          { className: 'panel-section' },
          el('h4', { className: 'section-title', text: 'Raw Body Bytes (UTF-8)' }),
          bodyInput,
        ),
        el(
          'div',
          { className: 'row-gap' },
          el(
            'label',
            { className: 'inline-field' },
            el('span', { className: 'muted small', text: 'Simulated arrival Unix sec' }),
            receivedAtInput,
          ),
          el('button', {
            className: 'btn btn-primary ml-auto',
            attrs: { type: 'button' },
            text: 'Diagnose Locally',
            on: { click: () => void runDiagnose() },
          }),
        ),
      ),
      resultContainer,
    ),
  )

  return root
}
