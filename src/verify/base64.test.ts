import { describe, expect, it } from 'vitest'
import {
  bytesEqualConstantTime,
  decodeBase64Lenient,
  decodeBase64Strict,
  decodeBase64Url,
  decodeHexStrict,
  decodeUtf8,
  encodeBase64,
  encodeHex,
  encodeUtf8,
} from './base64.ts'

const bytes = (...values: number[]) => new Uint8Array(values)

// RFC 4648, section 10: the first 0 to 6 characters of "foobar".
const RFC_VECTORS = ['', 'Zg==', 'Zm8=', 'Zm9v', 'Zm9vYg==', 'Zm9vYmE=', 'Zm9vYmFy'].map(
  (encoded, length) => ['foobar'.slice(0, length), encoded] as const,
)

describe('standard Base64', () => {
  it.each(RFC_VECTORS)('encodes and decodes %j', (text, encoded) => {
    expect(encodeBase64(encodeUtf8(text))).toBe(encoded)
    expect(decodeBase64Strict(encoded)).toEqual(encodeUtf8(text))
  })

  it('round-trips every byte value at every length modulo 3', () => {
    for (const length of [254, 255, 256]) {
      const input = new Uint8Array(length).map((_, i) => i)
      expect(encodeBase64(input)).toBe(Buffer.from(input).toString('base64'))
      expect(decodeBase64Strict(encodeBase64(input))).toEqual(input)
    }
  })

  it.each([
    ['no padding', 'Zg'],
    ['too little padding', 'Zg='],
    ['too much padding', 'Zm9v===='],
    ['only padding', '===='],
    ['padding inside', 'Zg==Zm9v'],
    ['whitespace', 'Zm9v\n'],
    ['the URL-safe alphabet', '-_-_'],
    ['unused bits that are not zero', 'Zh=='],
    ['unused bits that are not zero, with one =', 'Zm9='],
    ['a character that is not ASCII', 'Zm9é'],
  ])('refuses %s', (_name, input) => {
    expect(decodeBase64Strict(input)).toBeNull()
  })
})

describe('decodeBase64Lenient', () => {
  const value = bytes(0xfb, 0xff, 0xfe, 0xff)

  it.each([
    ['+//+/w==', false, false],
    ['-__-_w==', true, false],
    ['+//+/w', false, true],
    ['-__-_w', true, true],
    ['-__-_w=', true, true],
  ])('decodes %s and says what is unusual', (input, urlSafe, unpadded) => {
    expect(decodeBase64Lenient(input)).toEqual({ bytes: value, urlSafe, unpadded })
  })

  it.each(['A', 'AAAAA', 'AAAA=', 'AAAA==', 'AA==AA', 'AA AA', 'Zh', '===='])(
    'refuses %j',
    (input) => {
      expect(decodeBase64Lenient(input)).toBeNull()
    },
  )
})

describe('decodeBase64Url', () => {
  it('decodes the unpadded URL-safe form only', () => {
    expect(decodeBase64Url('-__-_w')).toEqual(bytes(0xfb, 0xff, 0xfe, 0xff))
    expect(decodeBase64Url('')).toEqual(bytes())
    for (const input of ['-__-_w==', '+//+/w', 'A', 'a.b', 'Zh']) {
      expect(decodeBase64Url(input), input).toBeNull()
    }
  })
})

describe('hex', () => {
  it('decodes pairs of digits in any case, and nothing else', () => {
    expect(decodeHexStrict('00ffAb')).toEqual(bytes(0, 255, 171))
    expect(decodeHexStrict(encodeHex(bytes(1, 2, 254)))).toEqual(bytes(1, 2, 254))
    expect(decodeHexStrict('')).toEqual(bytes())
    for (const input of ['abc', '0x12', 'zz', '1 ', ' 1', '-1', '+1']) {
      expect(decodeHexStrict(input), input).toBeNull()
    }
  })
})

describe('bytesEqualConstantTime', () => {
  it('compares length and content', () => {
    expect(bytesEqualConstantTime(bytes(1, 2), bytes(1, 2))).toBe(true)
    expect(bytesEqualConstantTime(bytes(), bytes())).toBe(true)
    expect(bytesEqualConstantTime(bytes(1, 2), bytes(1, 3))).toBe(false)
    expect(bytesEqualConstantTime(bytes(1, 2), bytes(3, 2))).toBe(false)
    expect(bytesEqualConstantTime(bytes(1, 0), bytes(1))).toBe(false)
  })
})

describe('decodeUtf8', () => {
  it('says when the text cannot show every byte', () => {
    expect(decodeUtf8(encodeUtf8('café 🚀'))).toEqual({ text: 'café 🚀', valid: true })
    expect(decodeUtf8(bytes(0x61, 0xff))).toEqual({ text: 'a\ufffd', valid: false })
  })
})
