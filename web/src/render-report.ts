import type { Diagnostic, Verdict, VerificationResult } from '../../src/verify/types.ts'
import { el } from './dom.ts'

export function verdictBadgeClass(verdict: Verdict): string {
  switch (verdict) {
    case 'VALID':
      return 'badge badge-valid'
    case 'VALID_WITH_WARNINGS':
      return 'badge badge-warn'
    case 'INVALID':
      return 'badge badge-invalid'
    case 'UNVERIFIED_NO_KEYS':
      return 'badge badge-neutral'
  }
}

export function verdictLabel(verdict: Verdict): string {
  switch (verdict) {
    case 'VALID':
      return 'VALID'
    case 'VALID_WITH_WARNINGS':
      return 'WARN'
    case 'INVALID':
      return 'INVALID'
    case 'UNVERIFIED_NO_KEYS':
      return 'UNVERIFIED'
  }
}

function formatSkew(seconds: number | null): string {
  if (seconds === null) return 'n/a'
  const sign = seconds > 0 ? '+' : ''
  return `${sign}${seconds.toFixed(1)}s`
}

function renderDiagnosticCard(diag: Diagnostic): HTMLElement {
  const cls =
    diag.severity === 'ERROR'
      ? 'diag-item diag-error'
      : diag.severity === 'WARN'
        ? 'diag-item diag-warn'
        : 'diag-item diag-hint'

  const detailEntries = diag.details ? Object.entries(diag.details) : []
  return el(
    'div',
    { className: cls },
    el(
      'div',
      { className: 'diag-header' },
      el('span', { className: 'diag-severity', text: diag.severity }),
      el('code', { className: 'diag-code', text: diag.code }),
    ),
    el('p', { className: 'diag-message', text: diag.message }),
    detailEntries.length > 0
      ? el(
          'div',
          { className: 'diag-meta' },
          ...detailEntries.map(([k, v]) =>
            el('span', { className: 'meta-chip', text: `${k}=${String(v)}` }),
          ),
        )
      : null,
  )
}

export function renderVerificationReport(result: VerificationResult): HTMLElement {
  const container = el('div', { className: 'report-stack' })

  // Verdict summary + rotation state
  container.appendChild(
    el(
      'div',
      { className: 'report-summary' },
      el('span', { className: verdictBadgeClass(result.verdict), text: result.verdict }),
      el('span', {
        className: 'badge badge-outline',
        text: `Rotation: ${result.rotationState}`,
      }),
      el('span', {
        className: 'badge badge-outline',
        text: `Tokens: ${result.tokens.length}`,
      }),
      el('span', {
        className: 'badge badge-outline',
        text: `Usable keys: ${result.keys.filter((k) => k.valid).length}/${result.keys.length}`,
      }),
    ),
  )

  // Post-failure Root-Cause Hints (prominent)
  if (result.hints.length > 0) {
    container.appendChild(
      el(
        'section',
        { className: 'panel-section' },
        el('h4', { className: 'section-title', text: 'Root-Cause Diagnostic Hints' }),
        el('div', { className: 'diag-list' }, ...result.hints.map((h) => renderDiagnosticCard(h))),
      ),
    )
  }

  // Errors & Warnings
  if (result.diagnostics.length > 0) {
    container.appendChild(
      el(
        'section',
        { className: 'panel-section' },
        el('h4', { className: 'section-title', text: 'Verification Diagnostics' }),
        el(
          'div',
          { className: 'diag-list' },
          ...result.diagnostics.map((d) => renderDiagnosticCard(d)),
        ),
      ),
    )
  }

  // Dual-Clock Skew Comparison
  container.appendChild(
    el(
      'section',
      { className: 'panel-section' },
      el('h4', { className: 'section-title', text: 'Dual-Clock Timestamp Skew' }),
      el(
        'div',
        { className: 'skew-grid' },
        el(
          'div',
          { className: 'skew-card' },
          el('div', { className: 'skew-label', text: 'Arrival Skew (Authoritative)' }),
          el('div', {
            className: 'skew-value',
            text: formatSkew(result.skew.arrivalSkewSeconds),
          }),
          el('div', {
            className:
              result.skew.arrivalWithinTolerance === true
                ? 'skew-status status-ok'
                : result.skew.arrivalWithinTolerance === false
                  ? 'skew-status status-bad'
                  : 'skew-status',
            text:
              result.skew.arrivalWithinTolerance === true
                ? `Within ±${result.skew.toleranceSeconds}s`
                : result.skew.arrivalWithinTolerance === false
                  ? `Outside ±${result.skew.toleranceSeconds}s`
                  : 'No valid timestamp',
          }),
        ),
        el(
          'div',
          { className: 'skew-card' },
          el('div', { className: 'skew-label', text: 'Live / Replay Skew' }),
          el('div', {
            className: 'skew-value',
            text: formatSkew(result.skew.liveSkewSeconds),
          }),
          el('div', {
            className:
              result.skew.liveWithinTolerance === true
                ? 'skew-status status-ok'
                : result.skew.liveWithinTolerance === false
                  ? 'skew-status status-warn'
                  : 'skew-status',
            text:
              result.skew.liveWithinTolerance === true
                ? `Fresh for replay (±${result.skew.toleranceSeconds}s)`
                : result.skew.liveWithinTolerance === false
                  ? 'Stale for strict replay receivers'
                  : 'No valid timestamp',
          }),
        ),
        el(
          'div',
          { className: 'skew-card' },
          el('div', { className: 'skew-label', text: 'Parsed Unix Seconds' }),
          el('div', {
            className: 'skew-value mono',
            text:
              result.skew.timestampSeconds !== null
                ? String(result.skew.timestampSeconds)
                : 'invalid',
          }),
          el('div', {
            className: 'skew-status',
            text:
              result.skew.timestampSeconds !== null
                ? new Date(result.skew.timestampSeconds * 1000).toISOString()
                : 'Header missing or non-integer',
          }),
        ),
      ),
    ),
  )

  // Verification Matrix (signature token × local key)
  const matrixSection = el(
    'section',
    { className: 'panel-section' },
    el('h4', { className: 'section-title', text: 'Signature × Key Verification Matrix' }),
  )

  if (result.matrix.length === 0) {
    matrixSection.appendChild(
      el('p', {
        className: 'muted',
        text: 'No (v1 token × valid local key) pairs were evaluated.',
      }),
    )
  } else {
    const table = el(
      'table',
      { className: 'data-table' },
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          el('th', { text: 'Token' }),
          el('th', { text: 'Local Key' }),
          el('th', { text: 'Key Status' }),
          el('th', { text: 'Result' }),
        ),
      ),
      el(
        'tbody',
        {},
        ...result.matrix.map((cell) =>
          el(
            'tr',
            {},
            el('td', {
              className: 'mono',
              text: `#${cell.tokenIndex} (${cell.tokenVersion})`,
            }),
            el('td', { className: 'mono', text: cell.keyId }),
            el('td', { text: cell.keyStatus }),
            el(
              'td',
              {},
              el('span', {
                className: cell.matched ? 'badge badge-valid' : 'badge badge-invalid',
                text: cell.matched ? 'MATCH' : cell.reason ? `NO (${cell.reason})` : 'NO MATCH',
              }),
            ),
          ),
        ),
      ),
    )
    matrixSection.appendChild(table)
  }
  container.appendChild(matrixSection)

  // Parsed tokens table
  if (result.tokens.length > 0) {
    container.appendChild(
      el(
        'section',
        { className: 'panel-section' },
        el('h4', { className: 'section-title', text: 'Parsed Signature Tokens' }),
        el(
          'table',
          { className: 'data-table' },
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { text: '#' }),
              el('th', { text: 'Version' }),
              el('th', { text: 'Supported' }),
              el('th', { text: 'Base64' }),
              el('th', { text: 'Value' }),
            ),
          ),
          el(
            'tbody',
            {},
            ...result.tokens.map((tok) =>
              el(
                'tr',
                {},
                el('td', { text: String(tok.index) }),
                el('td', { className: 'mono', text: tok.version || '(none)' }),
                el('td', { text: tok.supported ? 'yes' : 'skipped' }),
                el('td', {
                  text: tok.supported ? (tok.validBase64 ? 'valid' : 'invalid') : 'n/a',
                }),
                el('td', { className: 'mono break-all', text: tok.value || tok.raw }),
              ),
            ),
          ),
        ),
      ),
    )
  }

  return container
}
