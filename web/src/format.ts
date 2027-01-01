import { encodeBase64, encodeUtf8 } from '../../src/verify/index.ts'
import type { RotationState } from '../../src/verify/types.ts'

/** Deeper levels get no more indentation, so a hostile `[[[[...` cannot fill the memory of the tab. */
const MAX_INDENT_LEVELS = 32

/** Indents valid JSON. `JSON.stringify` would round long numbers and drop duplicate keys. */
function indentJson(json: string): string {
  let depth = 0
  const newline = () => `\n${'  '.repeat(Math.min(depth, MAX_INDENT_LEVELS))}`
  // Strings, empty containers, punctuation, whitespace. Numbers and literals stay as they are.
  return json.replace(/"(?:[^"\\]+|\\.)*"|\{\s*\}|\[\s*\]|[{}[\],:]|\s+/g, (token) => {
    switch (token) {
      case '{':
      case '[':
        depth += 1
        return token + newline()
      case '}':
      case ']':
        depth -= 1
        return newline() + token
      case ',':
        return token + newline()
      case ':':
        return ': '
      default:
        return token.startsWith('"') ? token : token.replace(/\s+/g, '')
    }
  })
}

export function formatJsonPretty(rawUtf8: string): { isJson: boolean; formatted: string } {
  try {
    JSON.parse(rawUtf8)
    return { isJson: true, formatted: indentJson(rawUtf8) }
  } catch {
    return { isJson: false, formatted: rawUtf8 }
  }
}

function escapeShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

const SKIP_CURL_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'x-forwarded-proto',
  'x-real-ip',
])

/** False for bytes that are not UTF-8, and for a byte order mark, which the decoder strips. */
export function isExactText(utf8: string, base64: string): boolean {
  return encodeBase64(encodeUtf8(utf8)) === base64
}

export function buildCurlCommand(
  url: string,
  method: string,
  headers: readonly [string, string][],
  rawBodyUtf8: string,
  rawBodyB64: string,
): string {
  // No shell argument can hold a NUL.
  const isText = isExactText(rawBodyUtf8, rawBodyB64) && !rawBodyUtf8.includes('\0')
  const lines = [`curl -i -X ${method} ${escapeShellSingleQuoted(url)}`]
  for (const [name, value] of headers) {
    if (SKIP_CURL_HEADERS.has(name.toLowerCase())) continue
    lines.push(`  -H ${escapeShellSingleQuoted(`${name}: ${value}`)}`)
  }
  if (!isText) lines.push('  --data-binary @-')
  else if (rawBodyUtf8.length > 0) {
    lines.push(`  --data-raw ${escapeShellSingleQuoted(rawBodyUtf8)}`)
  }
  const command = lines.join(' \\\n')
  return isText ? command : `printf %s '${rawBodyB64}' | openssl base64 -d -A | ${command}`
}

const CURL_COMMAND = /^\s*(?:curl\s|-H\s|--header[\s=])/m
const CURL_HEADER = /(?:^|\s)(?:-H|--header)[\s=]+(?:'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)")/g

/** The values of the header arguments of a curl command, such as the one of "Copy as curl". */
function curlHeaderLines(command: string): string[] {
  return Array.from(
    command.matchAll(CURL_HEADER),
    ([, single, double = '']) => single?.replaceAll("'\\''", "'") ?? double.replace(/\\(.)/g, '$1'),
  )
}

/**
 * Parses raw `Header-Name: value` lines, or the headers of a curl command, preserving order and
 * duplicate headers.
 */
export function parseHeaderLines(text: string): [string, string][] {
  const result: [string, string][] = []
  const lines = CURL_COMMAND.test(text) ? curlHeaderLines(text) : text.split(/\r?\n/)
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const name = line.slice(0, colonIdx).trim()
    const value = line.slice(colonIdx + 1).trim()
    if (name.length > 0) {
      result.push([name, value])
    }
  }
  return result
}

export function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.round((nowMs - timestampMs) / 1000)
  if (Math.abs(diffSec) < 5) return 'just now'
  if (diffSec > 0) {
    if (diffSec < 60) return `${diffSec}s ago`
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`
    return `${Math.floor(diffSec / 86400)}d ago`
  }
  const abs = Math.abs(diffSec)
  if (abs < 60) return `in ${abs}s`
  return `in ${Math.floor(abs / 60)}m`
}

export function formatIsoTime(timestampMs: number): string {
  return new Date(timestampMs).toISOString()
}

const ROTATION_LABELS: Record<RotationState, string> = {
  SINGLE_ACTIVE: 'Single active',
  DUAL_ROTATION_HEALTHY: 'Dual rotation',
  RETIRING_ONLY: 'Retiring only',
  STAGED_READY: 'Staged only',
  NONE: 'None',
}

export function formatRotationState(state: RotationState): string {
  return ROTATION_LABELS[state]
}

export function formatHeadersText(headers: readonly [string, string][]): string {
  return headers.map(([name, value]) => `${name}: ${value}`).join('\n')
}

export function findIgnoredHeaderLines(text: string): number[] {
  if (CURL_COMMAND.test(text)) return []
  const ignored: number[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim().length === 0) continue
    if (line.indexOf(':') <= 0) ignored.push(i + 1)
  }
  return ignored
}

export function ingestEndpointUrl(origin: string, bin: string, ingestToken: string): string {
  const path = bin === 'default' ? '' : `${encodeURIComponent(bin)}/`
  return `${origin}/in/${path}${encodeURIComponent(ingestToken)}`
}

export function buildStarterCurl(url: string): string {
  const body = '{"type":"invoice.paid","amount":4200}'
  return [
    `curl -i -X POST ${escapeShellSingleQuoted(url)}`,
    `  -H 'Content-Type: application/json'`,
    `  -H 'webhook-id: msg_test_001'`,
    `  -H "webhook-timestamp: $(date +%s)"`,
    `  -H 'webhook-signature: v1,<BASE64_HMAC_SHA256>'`,
    `  --data-raw '${body}'`,
  ].join(' \\\n')
}
