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
const CURL_DATA_OPTIONS = new Set(['-d', '--data', '--data-ascii', '--data-binary', '--data-raw'])
const ANSI_C_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' }

/** Splits a command as a POSIX shell does, but never expands a variable or runs anything. */
function splitShellWords(command: string): string[] {
  const words: string[] = []
  let word: string | undefined
  let quote: '' | "'" | '"' | "$'" = ''
  const append = (text: string) => {
    word = (word ?? '') + text
  }
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i)
    const next = command.charAt(i + 1)
    if (quote !== '' && char === quote.at(-1)) {
      quote = ''
    } else if (quote === "'") {
      append(char)
    } else if (char === '\\') {
      i += 1
      if (quote === "$'") {
        const code = /^(?:u[0-9a-f]{4}|x[0-9a-f]{2})/i.exec(command.slice(i, i + 5))?.[0]
        append(
          code
            ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
            : (ANSI_C_ESCAPES[next] ?? next),
        )
        if (code) i += code.length - 1
      } else if (quote === '"' && !'$`"\\\n'.includes(next)) {
        // Inside double quotes, a backslash before any other character is only a backslash.
        append(char + next)
      } else if (next !== '\n' && !(quote === '' && next === '\r')) {
        append(next)
      }
    } else if (quote !== '') {
      append(char)
    } else if (char === "'" || char === '"') {
      quote = char
      append('')
    } else if (char === '$' && next === "'") {
      // Browsers write this in "Copy as cURL" when a body has a line break or a quote.
      quote = "$'"
      append('')
      i += 1
    } else if (!/\s/.test(char)) {
      append(char)
    } else if (word !== undefined) {
      words.push(word)
      word = undefined
    }
  }
  return word === undefined ? words : [...words, word]
}

interface CurlRequest {
  headers: [string, string][]
  /** Empty without a data argument, and null if curl would read the body from a file. */
  body: string | null
}

/** The headers and the body of a curl command, or of some of its lines. Null for any other text. */
export function parseCurlCommand(text: string): CurlRequest | null {
  if (!CURL_COMMAND.test(text)) return null
  const headers: [string, string][] = []
  const data: string[] = []
  let readsFile = false
  const words = splitShellWords(text)
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? ''
    // `--header=a`, and `-Ha` or `-da` without a space.
    const [, option = word, assigned] = /^(--[a-z-]+)=([\s\S]*)$/.exec(word) ??
      /^(-[Hd])([\s\S]+)$/.exec(word) ?? [word]
    const isHeader = option === '-H' || option === '--header'
    if (!isHeader && !CURL_DATA_OPTIONS.has(option)) continue
    let value = assigned
    if (value === undefined) {
      i += 1
      value = words[i] ?? ''
    }
    if (isHeader) {
      const header = parseHeaderLine(value)
      if (header) headers.push(header)
    } else if (option !== '--data-raw' && value.startsWith('@')) {
      readsFile = true
    } else {
      data.push(value)
    }
  }
  return { headers, body: readsFile ? null : data.join('&') }
}

function parseHeaderLine(line: string): [string, string] | null {
  const colonIdx = line.indexOf(':')
  const name = line.slice(0, Math.max(colonIdx, 0)).trim()
  return name ? [name, line.slice(colonIdx + 1).trim()] : null
}

/**
 * Parses raw `Header-Name: value` lines, or the headers of a curl command, preserving order and
 * duplicate headers.
 */
export function parseHeaderLines(text: string): [string, string][] {
  return (
    parseCurlCommand(text)?.headers ??
    text.split(/\r?\n/).flatMap((line) => {
      const header = parseHeaderLine(line)
      return header ? [header] : []
    })
  )
}

/** What is easy to miss in a body and changes its signature. */
export function inspectBodyBytes(rawB64: string, utf8: string, isValidUtf8: boolean): string[] {
  return [
    // EF BB BF in Base64. The decoder strips these bytes from the text.
    rawB64.startsWith('77u/') && 'UTF-8 BOM',
    !isValidUtf8 && 'Non-UTF-8 bytes',
    utf8.includes('\r\n') && 'CRLF line breaks',
    utf8.endsWith('\n') && `Trailing ${utf8.endsWith('\r\n') ? '\\r\\n' : '\\n'}`,
  ].filter((cue) => cue !== false)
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
