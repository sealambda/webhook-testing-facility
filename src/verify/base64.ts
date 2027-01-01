const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const BASE64_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i
}

const HEX_DIGITS = '0123456789abcdef'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false })
const UTF8_ENCODER = new TextEncoder()

export function encodeUtf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text)
}

export function decodeUtf8(bytes: Uint8Array): { text: string; valid: boolean } {
  try {
    return { text: UTF8_DECODER.decode(bytes), valid: true }
  } catch {
    return { text: UTF8_LOSSY_DECODER.decode(bytes), valid: false }
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.length
  if (len === 0) return ''

  const chunks: string[] = []
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0
    const hasB1 = i + 1 < len
    const hasB2 = i + 2 < len
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0

    const c0 = b0 >> 2
    const c1 = ((b0 & 0x03) << 4) | (b1 >> 4)
    const c2 = ((b1 & 0x0f) << 2) | (b2 >> 6)
    const c3 = b2 & 0x3f

    chunks.push(
      BASE64_ALPHABET[c0] ?? '',
      BASE64_ALPHABET[c1] ?? '',
      hasB1 ? (BASE64_ALPHABET[c2] ?? '') : '=',
      hasB2 ? (BASE64_ALPHABET[c3] ?? '') : '=',
    )
  }

  return chunks.join('')
}

/**
 * Strictly decodes standard padded Base64 (RFC 4648 section 4).
 * Rejects whitespace, URL-safe characters, bad padding, and non-canonical lengths.
 */
export function decodeBase64Strict(input: string): Uint8Array | null {
  if (input.length === 0) return new Uint8Array(0)
  if (input.length % 4 !== 0) return null

  let padding = 0
  if (input.endsWith('==')) padding = 2
  else if (input.endsWith('=')) padding = 1

  const dataLength = input.length - padding
  const outputLength = (input.length / 4) * 3 - padding
  const output = new Uint8Array(outputLength)

  let outIdx = 0
  for (let i = 0; i < input.length; i += 4) {
    const ch0 = input.charCodeAt(i)
    const ch1 = input.charCodeAt(i + 1)
    const ch2 = input.charCodeAt(i + 2)
    const ch3 = input.charCodeAt(i + 3)

    if (ch0 >= 128 || ch1 >= 128) return null
    const v0 = BASE64_LOOKUP[ch0] ?? -1
    const v1 = BASE64_LOOKUP[ch1] ?? -1
    if (v0 < 0 || v1 < 0) return null

    const isPad2 = i + 2 >= dataLength
    const isPad3 = i + 3 >= dataLength

    if (isPad2 && ch2 !== 61) return null
    if (isPad3 && ch3 !== 61) return null
    if (!isPad2 && ch2 >= 128) return null
    if (!isPad3 && ch3 >= 128) return null

    const v2 = isPad2 ? 0 : (BASE64_LOOKUP[ch2] ?? -1)
    const v3 = isPad3 ? 0 : (BASE64_LOOKUP[ch3] ?? -1)
    if (v2 < 0 || v3 < 0) return null

    // Reject non-zero unused padding bits.
    if (isPad2 && (v1 & 0x0f) !== 0) return null
    if (!isPad2 && isPad3 && (v2 & 0x03) !== 0) return null

    output[outIdx++] = (v0 << 2) | (v1 >> 4)
    if (!isPad2) output[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >> 2)
    if (!isPad3) output[outIdx++] = ((v2 & 0x03) << 6) | v3
  }

  return output
}

/**
 * Decodes Base64 that is URL-safe (`-` and `_`), lacks its `=` padding, or both, and says which of
 * the two it found.
 */
export function decodeBase64Lenient(
  input: string,
): { bytes: Uint8Array; urlSafe: boolean; unpadded: boolean } | null {
  const data = input.replace(/={1,2}$/, '')
  if (data.length % 4 === 1) return null
  const padded = data.padEnd(Math.ceil(data.length / 4) * 4, '=')
  if (input.length > padded.length) return null
  const bytes = decodeBase64Strict(padded.replaceAll('-', '+').replaceAll('_', '/'))
  return bytes && { bytes, urlSafe: /[-_]/.test(data), unpadded: input.length < padded.length }
}

/** Strictly decodes Base64url without padding (RFC 7515), the form of every part of a JWT. */
export function decodeBase64Url(input: string): Uint8Array | null {
  return /[+/=]/.test(input) ? null : (decodeBase64Lenient(input)?.bytes ?? null)
}

/** Decodes pairs of hexadecimal digits in any case, without a prefix or separators. */
export function decodeHexStrict(input: string): Uint8Array | null {
  if (input.length % 2 !== 0 || /[^0-9a-fA-F]/.test(input)) return null
  return new Uint8Array(input.length / 2).map((_, i) =>
    Number.parseInt(input.slice(i * 2, i * 2 + 2), 16),
  )
}

export function encodeHex(bytes: Uint8Array): string {
  const chars = new Array<string>(bytes.length * 2)
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0
    chars[i * 2] = HEX_DIGITS[b >> 4] ?? '0'
    chars[i * 2 + 1] = HEX_DIGITS[b & 0x0f] ?? '0'
  }
  return chars.join('')
}

export function bytesEqualConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) {
    total += part.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
