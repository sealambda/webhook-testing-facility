type Child = Node | string | number | null | undefined | false

interface ElOptions {
  className?: string | undefined
  text?: string
  title?: string
  attrs?: Record<string, string>
  on?: Partial<Record<keyof HTMLElementEventMap, (ev: Event) => void>>
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElOptions = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (options.className) node.className = options.className
  if (options.text !== undefined) node.textContent = options.text
  if (options.title) node.title = options.title
  if (options.attrs) {
    for (const [k, v] of Object.entries(options.attrs)) {
      node.setAttribute(k, v)
    }
  }
  if (options.on) {
    for (const [eventName, handler] of Object.entries(options.on)) {
      if (handler) {
        node.addEventListener(eventName, handler)
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function clear(node: Element): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild)
  }
}

export function formatJsonPretty(rawUtf8: string): { isJson: boolean; formatted: string } {
  try {
    const parsed: unknown = JSON.parse(rawUtf8)
    return { isJson: true, formatted: JSON.stringify(parsed, null, 2) }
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

export function buildCurlCommand(
  url: string,
  method: string,
  headers: readonly [string, string][],
  rawBodyUtf8: string,
): string {
  const lines = [`curl -i -X ${method} ${escapeShellSingleQuoted(url)}`]
  for (const [name, value] of headers) {
    if (SKIP_CURL_HEADERS.has(name.toLowerCase())) continue
    lines.push(`  -H ${escapeShellSingleQuoted(`${name}: ${value}`)}`)
  }
  if (rawBodyUtf8.length > 0) {
    lines.push(`  --data-raw ${escapeShellSingleQuoted(rawBodyUtf8)}`)
  }
  return lines.join(' \\\n')
}

/**
 * Parses raw `Header-Name: value` lines preserving order and duplicate headers.
 */
export function parseHeaderLines(text: string): [string, string][] {
  const result: [string, string][] = []
  const lines = text.split(/\r?\n/)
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

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.round((Date.now() - timestampMs) / 1000)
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

export function escapeHtmlForDisplay(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
