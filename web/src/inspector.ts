import {
  ALLOWED_CHAOS_STATUSES,
  type AllowedChaosStatus,
  type AuthMethod,
  type EventDetail,
  type EventSummary,
  type FacilityConfigResponse,
  type RetryChainSummary,
} from '../../src/api.ts'
import {
  clearEvents,
  fetchAuthStatus,
  fetchConfig,
  fetchEventDetail,
  fetchEvents,
  getStoredToken,
  patchConfig,
  setStoredToken,
} from './api.ts'
import {
  buildCurlCommand,
  clear,
  el,
  formatIsoTime,
  formatJsonPretty,
  formatRelativeTime,
} from './dom.ts'
import { renderVerificationReport, verdictBadgeClass, verdictLabel } from './render-report.ts'

interface InspectorState {
  binId: string
  token: string
  authorized: boolean
  authMethod: AuthMethod
  config: FacilityConfigResponse | null
  events: EventSummary[]
  retryChains: RetryChainSummary[]
  selectedEventId: string | null
  selectedDetail: EventDetail | null
  verdictFilter: string
  webhookIdFilter: string
  groupByRetry: boolean
  autoPoll: boolean
  payloadTab: 'json' | 'raw' | 'base64' | 'headers'
  statusMsg: string
  errorMsg: string
}

export function createInspectorView(): {
  element: HTMLElement
  dispose: () => void
} {
  const root = el('div', { className: 'inspector-root' })
  const state: InspectorState = {
    binId: 'default',
    token: getStoredToken(),
    authorized: false,
    authMethod: 'none',
    config: null,
    events: [],
    retryChains: [],
    selectedEventId: null,
    selectedDetail: null,
    verdictFilter: '',
    webhookIdFilter: '',
    groupByRetry: false,
    autoPoll: false,
    payloadTab: 'json',
    statusMsg: '',
    errorMsg: '',
  }

  let pollTimer: number | null = null

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function syncPolling(): void {
    stopPolling()
    if (state.autoPoll && state.authorized) {
      pollTimer = window.setInterval(() => {
        void refreshData(true)
      }, 3000)
    }
  }

  async function tryAuthenticate(tokenInput: string, binIdInput: string): Promise<void> {
    state.errorMsg = ''
    state.statusMsg = 'Checking credentials…'
    const nextBin = binIdInput.trim() || 'default'
    render()
    try {
      const status = await fetchAuthStatus(nextBin, tokenInput.trim())
      if (!status.authorized) {
        state.authorized = false
        state.authMethod = 'none'
        state.errorMsg = 'Invalid or missing READ_TOKEN.'
        state.statusMsg = ''
        render()
        return
      }
      state.binId = nextBin
      state.token = status.auth_method === 'bearer' ? tokenInput.trim() : ''
      state.authorized = true
      state.authMethod = status.auth_method
      if (state.token) setStoredToken(state.token)
      state.statusMsg = ''
      await refreshData(false)
      syncPolling()
    } catch (err) {
      state.errorMsg = err instanceof Error ? err.message : 'Authentication check failed.'
      state.statusMsg = ''
      render()
    }
  }

  async function refreshData(silent: boolean): Promise<void> {
    if (!state.authorized) return
    if (!silent) {
      state.statusMsg = 'Loading events…'
      state.errorMsg = ''
    }
    try {
      const [config, list] = await Promise.all([
        fetchConfig(state.binId, state.token),
        fetchEvents(state.binId, state.token, {
          limit: 100,
          sigStatus: state.verdictFilter || undefined,
          webhookId: state.webhookIdFilter.trim() || undefined,
        }),
      ])
      state.config = config
      state.events = list.events
      state.retryChains = list.retry_chains
      state.statusMsg = ''

      if (state.selectedEventId) {
        const stillExists = state.events.some((e) => e.event_id === state.selectedEventId)
        if (!stillExists) {
          state.selectedEventId = null
          state.selectedDetail = null
        }
      }
    } catch (err) {
      state.errorMsg = err instanceof Error ? err.message : 'Failed to load data.'
      state.statusMsg = ''
    }
    render()
  }

  async function selectEvent(eventId: string): Promise<void> {
    state.selectedEventId = eventId
    state.errorMsg = ''
    render()
    try {
      state.selectedDetail = await fetchEventDetail(state.binId, state.token, eventId)
    } catch (err) {
      state.errorMsg = err instanceof Error ? err.message : 'Failed to load event detail.'
      state.selectedDetail = null
    }
    render()
  }

  function renderLogin(): HTMLElement {
    const binInput = el('input', {
      className: 'input',
      attrs: {
        type: 'text',
        value: state.binId,
        placeholder: 'default',
        autocomplete: 'off',
      },
    })
    const tokenInput = el('input', {
      className: 'input',
      attrs: {
        type: 'password',
        value: state.token,
        placeholder: 'Bearer READ_TOKEN',
        autocomplete: 'off',
      },
    })

    const form = el(
      'form',
      {
        className: 'login-card',
        on: {
          submit: (ev) => {
            ev.preventDefault()
            void tryAuthenticate(tokenInput.value, binInput.value)
          },
        },
      },
      el('h2', { className: 'card-title', text: 'Connect to Facility' }),
      el('p', {
        className: 'muted',
        text: 'Your READ_TOKEN is kept strictly in browser sessionStorage and sent only in the Authorization header (never in URLs).',
      }),
      el('label', { className: 'field-label' }, el('span', { text: 'Facility Bin ID' }), binInput),
      el('label', { className: 'field-label' }, el('span', { text: 'READ_TOKEN' }), tokenInput),
      state.errorMsg ? el('div', { className: 'banner banner-error', text: state.errorMsg }) : null,
      state.statusMsg
        ? el('div', { className: 'banner banner-info', text: state.statusMsg })
        : null,
      el(
        'div',
        { className: 'row-gap' },
        el('button', {
          className: 'btn btn-primary',
          attrs: { type: 'submit' },
          text: 'Connect',
        }),
      ),
    )

    return el('div', { className: 'login-wrapper' }, form)
  }

  function renderChaosBar(config: FacilityConfigResponse): HTMLElement {
    const statusSelect = el(
      'select',
      { className: 'input input-sm' },
      ...ALLOWED_CHAOS_STATUSES.map((code) =>
        el('option', {
          attrs: {
            value: String(code),
            ...(code === config.chaos_status ? { selected: 'selected' } : {}),
          },
          text: String(code),
        }),
      ),
    )

    const delayInput = el('input', {
      className: 'input input-sm input-num',
      attrs: {
        type: 'number',
        min: '0',
        max: '5000',
        step: '50',
        value: String(config.response_delay_ms),
      },
    })

    const strictCheck = el('input', {
      attrs: {
        type: 'checkbox',
        ...(config.strict_reject ? { checked: 'checked' } : {}),
      },
    })

    const applyBtn = el('button', {
      className: 'btn btn-sm btn-primary',
      text: 'Apply Chaos',
      on: {
        click: () => {
          void (async () => {
            try {
              state.config = await patchConfig(state.binId, state.token, {
                chaos_status: Number(statusSelect.value) as AllowedChaosStatus,
                response_delay_ms: Number(delayInput.value),
                strict_reject: strictCheck.checked,
              })
              state.statusMsg = 'Updated chaos settings.'
              state.errorMsg = ''
            } catch (err) {
              state.errorMsg = err instanceof Error ? err.message : 'Failed to update config.'
            }
            render()
          })()
        },
      },
    })

    return el(
      'div',
      { className: 'chaos-bar' },
      el('span', { className: 'chaos-label', text: 'Chaos Controls' }),
      el('label', { className: 'inline-field' }, el('span', { text: 'HTTP' }), statusSelect),
      el('label', { className: 'inline-field' }, el('span', { text: 'Delay (ms)' }), delayInput),
      el(
        'label',
        { className: 'inline-field checkbox-label' },
        strictCheck,
        el('span', { text: 'Strict 401 on invalid' }),
      ),
      applyBtn,
      el('span', {
        className: 'muted small ml-auto',
        text: `Bin: ${config.bin_id} · Ring buffer: ${config.max_events} · TTL: ${config.retention_days}d · Keys: ${config.configured_keys.length}`,
      }),
    )
  }

  function renderEventRow(ev: EventSummary): HTMLElement {
    const selected = state.selectedEventId === ev.event_id
    const skewText =
      ev.arrival_skew_seconds !== null
        ? `${ev.arrival_skew_seconds >= 0 ? '+' : ''}${ev.arrival_skew_seconds.toFixed(1)}s`
        : 'n/a'

    return el(
      'button',
      {
        className: selected ? 'event-row event-row-selected' : 'event-row',
        attrs: { type: 'button' },
        on: {
          click: () => {
            void selectEvent(ev.event_id)
          },
        },
      },
      el(
        'div',
        { className: 'event-row-top' },
        el('span', {
          className: verdictBadgeClass(ev.sig_status),
          text: verdictLabel(ev.sig_status),
        }),
        el('span', { className: 'status-pill mono', text: String(ev.response_status) }),
        ev.retry && ev.retry.total_attempts > 1
          ? el('span', {
              className: ev.retry.stale_timestamp_reused
                ? 'badge badge-warn'
                : 'badge badge-outline',
              text: `retry ${ev.retry.attempt_number}/${ev.retry.total_attempts}${ev.retry.stale_timestamp_reused ? ' (stale ts)' : ''}`,
            })
          : null,
        ev.hint_count > 0
          ? el('span', { className: 'badge badge-hint', text: `${ev.hint_count} hint` })
          : null,
        el('span', {
          className: 'muted small ml-auto',
          title: formatIsoTime(ev.received_at),
          text: formatRelativeTime(ev.received_at),
        }),
      ),
      el(
        'div',
        { className: 'event-row-mid mono' },
        el('span', { text: ev.webhook_id ?? '(no webhook-id)' }),
      ),
      el(
        'div',
        { className: 'event-row-bot muted small' },
        el('span', { text: `#${ev.seq}` }),
        el('span', { text: `skew ${skewText}` }),
        el('span', { text: `${ev.body_bytes} B` }),
        ev.rotation_state !== 'NONE' ? el('span', { text: ev.rotation_state }) : null,
      ),
    )
  }

  function renderEventFeed(): HTMLElement {
    const list = el('div', { className: 'event-list' })
    if (state.events.length === 0) {
      list.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('p', { text: 'No webhook events captured yet.' }),
          el('p', {
            className: 'muted small',
            text:
              state.binId === 'default'
                ? 'POST a Standard Webhooks event to /in/<INGEST_TOKEN>.'
                : `POST a Standard Webhooks event to /in/${state.binId}/<INGEST_TOKEN>.`,
          }),
        ),
      )
      return list
    }

    if (!state.groupByRetry) {
      for (const ev of state.events) {
        list.appendChild(renderEventRow(ev))
      }
      return list
    }

    const byWebhookId = new Map<string, EventSummary[]>()
    const ungrouped: EventSummary[] = []
    for (const ev of state.events) {
      if (!ev.webhook_id) {
        ungrouped.push(ev)
        continue
      }
      const existing = byWebhookId.get(ev.webhook_id)
      if (existing) existing.push(ev)
      else byWebhookId.set(ev.webhook_id, [ev])
    }

    for (const [wid, items] of byWebhookId.entries()) {
      const chain = state.retryChains.find((c) => c.webhook_id === wid)
      list.appendChild(
        el(
          'div',
          { className: 'retry-group' },
          el(
            'div',
            { className: 'retry-group-header' },
            el('code', { className: 'mono small', text: wid }),
            el('span', {
              className: chain?.has_stale_timestamp_reuse
                ? 'badge badge-warn'
                : 'badge badge-outline',
              text: `${items.length} attempt${items.length === 1 ? '' : 's'}${chain?.has_stale_timestamp_reuse ? ' · stale ts reused' : ''}`,
            }),
          ),
          ...items.map((ev) => renderEventRow(ev)),
        ),
      )
    }

    for (const ev of ungrouped) {
      list.appendChild(renderEventRow(ev))
    }

    return list
  }

  function renderDetailPane(): HTMLElement {
    const pane = el('div', { className: 'detail-pane' })
    if (!state.selectedEventId) {
      pane.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('p', {
            text: 'Select an event to inspect diagnostics, retry history, and raw payload.',
          }),
        ),
      )
      return pane
    }

    if (!state.selectedDetail) {
      pane.appendChild(el('div', { className: 'empty-state', text: 'Loading event…' }))
      return pane
    }

    const detail = state.selectedDetail
    const copyBtn = el('button', {
      className: 'btn btn-sm',
      text: 'Copy as curl',
      on: {
        click: () => {
          const targetPath =
            state.binId === 'default'
              ? `${window.location.origin}/in/<INGEST_TOKEN>`
              : `${window.location.origin}/in/${encodeURIComponent(state.binId)}/<INGEST_TOKEN>`
          const cmd = buildCurlCommand(
            targetPath,
            detail.http_method,
            detail.headers,
            detail.raw_body_utf8,
          )
          if (navigator.clipboard) {
            void navigator.clipboard.writeText(cmd).then(() => {
              copyBtn.textContent = 'Copied!'
              window.setTimeout(() => {
                copyBtn.textContent = 'Copy as curl'
              }, 1500)
            })
          }
        },
      },
    })

    pane.appendChild(
      el(
        'div',
        { className: 'detail-header' },
        el(
          'div',
          {},
          el('div', { className: 'mono detail-id', text: detail.event_id }),
          el('div', {
            className: 'muted small',
            text: `seq #${detail.seq} · ${formatIsoTime(detail.received_at)} · HTTP ${detail.response_status} · ${detail.body_bytes} bytes · enc_mode=${detail.enc_mode}`,
          }),
        ),
        copyBtn,
      ),
    )

    // Diagnostic report (shared with Paste & Diagnose)
    pane.appendChild(renderVerificationReport(detail.verification))

    // Retry timeline
    if (detail.retry_chain && detail.retry_chain.total_attempts > 1) {
      pane.appendChild(
        el(
          'section',
          { className: 'panel-section' },
          el('h4', {
            className: 'section-title',
            text: `Retry Timeline (${detail.retry_chain.total_attempts} attempts for ${detail.retry_chain.webhook_id})`,
          }),
          el(
            'table',
            { className: 'data-table' },
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                el('th', { text: 'Attempt' }),
                el('th', { text: 'Received' }),
                el('th', { text: 'Backoff Δ' }),
                el('th', { text: 'webhook-timestamp' }),
                el('th', { text: 'HTTP' }),
                el('th', { text: 'Verdict' }),
              ),
            ),
            el(
              'tbody',
              {},
              ...detail.retry_chain.attempts.map((a) =>
                el(
                  'tr',
                  {
                    className: a.event_id === detail.event_id ? 'row-highlight' : undefined,
                  },
                  el('td', { text: `#${a.attempt_number}` }),
                  el('td', { className: 'mono small', text: formatIsoTime(a.received_at) }),
                  el('td', {
                    className: 'mono',
                    text:
                      a.backoff_delta_ms !== null
                        ? `+${(a.backoff_delta_ms / 1000).toFixed(2)}s`
                        : '—',
                  }),
                  el(
                    'td',
                    { className: 'mono' },
                    a.webhook_timestamp ?? 'n/a',
                    a.stale_timestamp_reused
                      ? el('span', { className: 'badge badge-warn ml-sm', text: 'STALE REUSE' })
                      : null,
                  ),
                  el('td', { text: String(a.response_status) }),
                  el(
                    'td',
                    {},
                    el('span', {
                      className: verdictBadgeClass(a.verdict),
                      text: verdictLabel(a.verdict),
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      )
    }

    // Payload viewer tabs (strict escaped text only — never HTML/SVG rendering)
    const tabBar = el(
      'div',
      { className: 'subtab-bar' },
      ...(['json', 'raw', 'base64', 'headers'] as const).map((tab) =>
        el('button', {
          className: state.payloadTab === tab ? 'subtab subtab-active' : 'subtab',
          attrs: { type: 'button' },
          text:
            tab === 'json'
              ? 'Formatted JSON'
              : tab === 'raw'
                ? 'Raw Text'
                : tab === 'base64'
                  ? 'Base64 Bytes'
                  : `Headers (${detail.headers.length})`,
          on: {
            click: () => {
              state.payloadTab = tab
              render()
            },
          },
        }),
      ),
    )

    let payloadContent: HTMLElement
    if (state.payloadTab === 'json') {
      const formatted = formatJsonPretty(detail.raw_body_utf8)
      payloadContent = el(
        'div',
        {},
        !formatted.isJson
          ? el('p', {
              className: 'muted small',
              text: 'Body is not valid JSON; showing raw UTF-8 text.',
            })
          : null,
        el('pre', { className: 'code-block', text: formatted.formatted }),
      )
    } else if (state.payloadTab === 'raw') {
      payloadContent = el(
        'div',
        {},
        !detail.is_valid_utf8
          ? el('p', {
              className: 'muted small',
              text: 'Body contains non-UTF-8 bytes; use Base64 Bytes for exact inspection.',
            })
          : null,
        el('pre', { className: 'code-block', text: detail.raw_body_utf8 }),
      )
    } else if (state.payloadTab === 'base64') {
      payloadContent = el('pre', {
        className: 'code-block break-all',
        text: detail.raw_body_b64,
      })
    } else {
      payloadContent = el(
        'table',
        { className: 'data-table' },
        el('thead', {}, el('tr', {}, el('th', { text: 'Name' }), el('th', { text: 'Value' }))),
        el(
          'tbody',
          {},
          ...detail.headers.map(([k, v]) =>
            el(
              'tr',
              {},
              el('td', { className: 'mono', text: k }),
              el('td', { className: 'mono break-all', text: v }),
            ),
          ),
        ),
      )
    }

    pane.appendChild(
      el(
        'section',
        { className: 'panel-section' },
        el('h4', { className: 'section-title', text: 'Payload & Ordered Headers' }),
        tabBar,
        payloadContent,
      ),
    )

    return pane
  }

  function render(): void {
    clear(root)
    if (!state.authorized) {
      root.appendChild(renderLogin())
      return
    }

    if (state.config) {
      root.appendChild(renderChaosBar(state.config))
    }

    if (state.errorMsg) {
      root.appendChild(el('div', { className: 'banner banner-error', text: state.errorMsg }))
    }
    if (state.statusMsg) {
      root.appendChild(el('div', { className: 'banner banner-info', text: state.statusMsg }))
    }

    const verdictSelect = el(
      'select',
      {
        className: 'input input-sm',
        on: {
          change: (ev) => {
            state.verdictFilter = (ev.target as HTMLSelectElement).value
            void refreshData(false)
          },
        },
      },
      el('option', { attrs: { value: '' }, text: 'All verdicts' }),
      ...(['VALID', 'VALID_WITH_WARNINGS', 'INVALID', 'UNVERIFIED_NO_KEYS'] as const).map((v) =>
        el('option', {
          attrs: {
            value: v,
            ...(state.verdictFilter === v ? { selected: 'selected' } : {}),
          },
          text: v,
        }),
      ),
    )

    const widInput = el('input', {
      className: 'input input-sm',
      attrs: {
        type: 'text',
        placeholder: 'Filter webhook-id…',
        value: state.webhookIdFilter,
      },
      on: {
        keydown: (ev) => {
          if ((ev as KeyboardEvent).key === 'Enter') {
            state.webhookIdFilter = widInput.value
            void refreshData(false)
          }
        },
      },
    })

    const filterBar = el(
      'div',
      { className: 'filter-bar' },
      verdictSelect,
      widInput,
      el('button', {
        className: 'btn btn-sm',
        text: 'Filter',
        on: {
          click: () => {
            state.webhookIdFilter = widInput.value
            void refreshData(false)
          },
        },
      }),
      el(
        'label',
        { className: 'inline-field checkbox-label' },
        el('input', {
          attrs: {
            type: 'checkbox',
            ...(state.groupByRetry ? { checked: 'checked' } : {}),
          },
          on: {
            change: (ev) => {
              state.groupByRetry = (ev.target as HTMLInputElement).checked
              render()
            },
          },
        }),
        el('span', { text: 'Group retries' }),
      ),
      el(
        'label',
        { className: 'inline-field checkbox-label' },
        el('input', {
          attrs: {
            type: 'checkbox',
            ...(state.autoPoll ? { checked: 'checked' } : {}),
          },
          on: {
            change: (ev) => {
              state.autoPoll = (ev.target as HTMLInputElement).checked
              syncPolling()
            },
          },
        }),
        el('span', { text: 'Auto-refresh' }),
      ),
      el('button', {
        className: 'btn btn-sm',
        text: 'Refresh',
        on: { click: () => void refreshData(false) },
      }),
      el('button', {
        className: 'btn btn-sm btn-danger',
        text: 'Clear Events',
        on: {
          click: () => {
            if (!window.confirm(`Delete all stored events in bin "${state.binId}"?`)) return
            void (async () => {
              try {
                await clearEvents(state.binId, state.token)
                state.selectedEventId = null
                state.selectedDetail = null
                await refreshData(false)
              } catch (err) {
                state.errorMsg = err instanceof Error ? err.message : 'Failed to clear events.'
                render()
              }
            })()
          },
        },
      }),
      el('button', {
        className: 'btn btn-sm ml-auto',
        text: 'Disconnect',
        on: {
          click: () => {
            stopPolling()
            state.authorized = false
            state.token = ''
            state.config = null
            state.events = []
            state.selectedEventId = null
            state.selectedDetail = null
            setStoredToken('')
            render()
          },
        },
      }),
    )

    root.appendChild(filterBar)
    root.appendChild(
      el(
        'div',
        { className: 'split-layout' },
        el('aside', { className: 'feed-pane' }, renderEventFeed()),
        renderDetailPane(),
      ),
    )
  }

  // Attempt auto-connect if token is saved in sessionStorage or CF Access is enabled.
  render()
  void (async () => {
    try {
      const status = await fetchAuthStatus(state.binId, state.token)
      if (status.authorized) {
        state.authorized = true
        state.authMethod = status.auth_method
        await refreshData(false)
      }
    } catch {
      // Remain on login screen if offline or unreachable.
    }
  })()

  return {
    element: root,
    dispose: stopPolling,
  }
}
