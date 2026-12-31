import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, encodeBase64, encodeHex, encodeUtf8 } from '../../src/verify/base64.ts'
import { verifyWebhook } from '../../src/verify/engine.ts'
import type { LocalKey } from '../../src/verify/types.ts'
import {
  buildCurlCommand,
  findIgnoredHeaderLines,
  formatHeadersText,
  formatJsonPretty,
  formatRotationState,
  ingestEndpointUrl,
  parseHeaderLines,
} from './format.ts'

const KEY_BYTES = new Uint8Array(32).map((_, i) => (i + 23) & 0xff)
const KEY_BYTES_ALT = new Uint8Array(32).map((_, i) => (i + 97) & 0xff)
const KEY_ACTIVE: LocalKey = {
  id: 'primary',
  status: 'active',
  secret: `whsec_${encodeBase64(KEY_BYTES)}`,
}
const KEY_RETIRING: LocalKey = {
  id: 'old',
  status: 'retiring',
  secret: `whsec_${encodeBase64(KEY_BYTES_ALT)}`,
}
const MSG_ID = 'msg_offline_check'
const TS = 1700000000
const TS_STR = String(TS)

async function hmac(keyBytes: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    'raw',
    keyBytes.slice(),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, msg.slice()))
}

async function sign(
  keyBytes: Uint8Array,
  id: string,
  ts: string,
  body: Uint8Array,
): Promise<string> {
  return `v1,${encodeBase64(await hmac(keyBytes, concatBytes([encodeUtf8(`${id}.${ts}.`), body])))}`
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Inspector UI safety & offline Paste & Diagnose', () => {
  it('contains zero node:* imports in src/verify/ and zero unsafe HTML sinks in web/src/', () => {
    const verifyDir = join(process.cwd(), 'src', 'verify')
    const verifyFiles = readdirSync(verifyDir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    )
    expect(verifyFiles.length).toBeGreaterThanOrEqual(4)
    for (const file of verifyFiles) {
      const content = readFileSync(join(verifyDir, file), 'utf8')
      expect(content).not.toMatch(/from\s+['"]node:/)
      expect(content).not.toMatch(/from\s+['"](crypto|buffer|fs|path|util)['"]/)
    }

    const webSrcDir = join(process.cwd(), 'web', 'src')
    const files = readdirSync(webSrcDir, { encoding: 'utf8', recursive: true }).filter(
      (f) => /\.tsx?$/.test(f) && !f.includes('.test.'),
    )
    expect(files.length).toBeGreaterThanOrEqual(5)
    for (const file of files) {
      const content = readFileSync(join(webSrcDir, file), 'utf8')
      expect(content).not.toMatch(/\.innerHTML\b/)
      expect(content).not.toMatch(/\.outerHTML\b/)
      expect(content).not.toMatch(/\.insertAdjacentHTML\b/)
      expect(content).not.toMatch(/dangerouslySetInnerHTML/)
    }
  })

  it('safely quotes hostile headers and bodies in the curl output', () => {
    const xssPayload = `<script>alert(1)</script><svg onload="alert('xss')"><b>`
    const curl = buildCurlCommand(
      'https://example.com/in/tok',
      'POST',
      [['X-Bad', "a'b; rm -rf /"]],
      xssPayload,
      encodeBase64(encodeUtf8(xssPayload)),
    )
    expect(curl).toContain(`'X-Bad: a'\\''b; rm -rf /'`)
    expect(curl).toContain(
      `--data-raw '<script>alert(1)</script><svg onload="alert('\\''xss'\\'')"><b>'`,
    )
  })

  it('sends bytes that are no shell text through Base64 in the curl output', () => {
    const curl = (text: string, bytes: Uint8Array) =>
      buildCurlCommand('https://example.com/in/tok', 'POST', [], text, encodeBase64(bytes))
    // Not UTF-8, a byte order mark that the decoder strips, and NUL.
    for (const [text, bytes] of [
      ['\ufffd\ufffd', new Uint8Array([0xff, 0xfe])],
      ['{}', new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])],
      ['a\0b', new Uint8Array([0x61, 0, 0x62])],
    ] as const) {
      expect(curl(text, bytes)).toMatch(
        new RegExp(`^printf %s '${encodeBase64(bytes)}' \\| openssl base64 -d -A \\| curl `),
      )
      expect(curl(text, bytes)).toContain('--data-binary @-')
    }
    expect(curl('', new Uint8Array())).not.toContain('--data')
  })

  it('reads the headers back from its own curl output', () => {
    const headers: [string, string][] = [
      ['webhook-id', "msg_it's"],
      ['webhook-signature', 'v1,a= v1,b='],
      ['x-quote', '"q" \\ -H'],
    ]
    const curl = buildCurlCommand(
      'https://example.com/in/tok',
      'POST',
      headers,
      '{"a":1}',
      'eyJhIjoxfQ==',
    )
    expect(parseHeaderLines(curl)).toEqual(headers)
    // Only the header lines of the command, and the double quotes of the README.
    expect(parseHeaderLines(`-H 'webhook-id: msg_1' \\\n  -H "x-a: \\"b\\"" \\`)).toEqual([
      ['webhook-id', 'msg_1'],
      ['x-a', '"b"'],
    ])
    expect(parseHeaderLines("x-note: use -H 'a: b'")).toEqual([['x-note', "use -H 'a: b'"]])
  })

  it('indents JSON without changing any value', () => {
    const json =
      '{"id":12345678901234567890,"k":1,"k":2.0, "s":"{\\"a\\": [1, 2]}  ,","e":{ },"l":[ ],"n":[null,-1e5]}'
    const { isJson, formatted } = formatJsonPretty(json)
    expect(isJson).toBe(true)
    expect(formatted).toBe(
      [
        '{',
        '  "id": 12345678901234567890,',
        '  "k": 1,',
        '  "k": 2.0,',
        '  "s": "{\\"a\\": [1, 2]}  ,",',
        '  "e": {},',
        '  "l": [],',
        '  "n": [',
        '    null,',
        '    -1e5',
        '  ]',
        '}',
      ].join('\n'),
    )
    expect(formatJsonPretty('{"a":}')).toEqual({ isJson: false, formatted: '{"a":}' })
    expect(formatJsonPretty('['.repeat(50_000) + ']'.repeat(50_000)).formatted.length).toBeLessThan(
      10_000_000,
    )
  })

  it('reproduces all diagnostic hints offline with zero network fetch calls', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Offline Paste & Diagnose must never call fetch!')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const prettyBody = '{\n  "ok": true\n}'
    const bodyBytes = encodeUtf8(prettyBody)

    // 1. KEY_ENCODING_LITERAL_UTF8_HINT
    const litSig = await sign(encodeUtf8(KEY_ACTIVE.secret), MSG_ID, TS_STR, bodyBytes)
    const litRes = await verifyWebhook({
      headers: parseHeaderLines(
        `webhook-id: ${MSG_ID}\nwebhook-timestamp: ${TS_STR}\nwebhook-signature: ${litSig}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE],
      receivedAtMs: TS * 1000,
    })
    expect(litRes.hints.map((h) => h.code)).toContain('KEY_ENCODING_LITERAL_UTF8_HINT')

    // 2. BODY_RESERIALIZED_HINT
    const compact = encodeUtf8(JSON.stringify(JSON.parse(prettyBody)))
    const reSig = await sign(KEY_BYTES, MSG_ID, TS_STR, compact)
    const reRes = await verifyWebhook({
      headers: parseHeaderLines(
        `webhook-id: ${MSG_ID}\nwebhook-timestamp: ${TS_STR}\nwebhook-signature: ${reSig}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE],
      receivedAtMs: TS * 1000,
    })
    expect(reRes.hints.map((h) => h.code)).toContain('BODY_RESERIALIZED_HINT')

    // 3. SIGNATURE_HEX_ENCODING_HINT
    const hex = encodeHex(
      await hmac(KEY_BYTES, concatBytes([encodeUtf8(`${MSG_ID}.${TS_STR}.`), bodyBytes])),
    )
    const hexRes = await verifyWebhook({
      headers: parseHeaderLines(
        `webhook-id: ${MSG_ID}\nwebhook-timestamp: ${TS_STR}\nwebhook-signature: v1,${hex}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE],
      receivedAtMs: TS * 1000,
    })
    expect(hexRes.hints.map((h) => h.code)).toContain('SIGNATURE_HEX_ENCODING_HINT')

    // 4. SIGNED_WITHOUT_METADATA_HINT
    const bodyOnly = `v1,${encodeBase64(await hmac(KEY_BYTES, bodyBytes))}`
    const boRes = await verifyWebhook({
      headers: parseHeaderLines(
        `webhook-id: ${MSG_ID}\nwebhook-timestamp: ${TS_STR}\nwebhook-signature: ${bodyOnly}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE],
      receivedAtMs: TS * 1000,
    })
    expect(boRes.hints.map((h) => h.code)).toContain('SIGNED_WITHOUT_METADATA_HINT')

    // 5. SIGNATURE_COMMA_DELIMITED_SUSPECTED
    const s1 = await sign(KEY_BYTES_ALT, MSG_ID, TS_STR, bodyBytes)
    const s2 = await sign(KEY_BYTES, MSG_ID, TS_STR, bodyBytes)
    const commaRes = await verifyWebhook({
      headers: parseHeaderLines(
        `webhook-id: ${MSG_ID}\nwebhook-timestamp: ${TS_STR}\nwebhook-signature: ${s1},${s2}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE, KEY_RETIRING],
      receivedAtMs: TS * 1000,
    })
    expect(commaRes.hints.map((h) => h.code)).toContain('SIGNATURE_COMMA_DELIMITED_SUSPECTED')

    // 6. LEGACY_SVIX_HEADERS_DETECTED
    const svixRes = await verifyWebhook({
      headers: parseHeaderLines(
        `svix-id: ${MSG_ID}\nsvix-timestamp: ${TS_STR}\nsvix-signature: ${s2}`,
      ),
      rawBody: bodyBytes,
      keys: [KEY_ACTIVE],
      receivedAtMs: TS * 1000,
    })
    expect(svixRes.hints.map((h) => h.code)).toContain('LEGACY_SVIX_HEADERS_DETECTED')

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('formats rotation states, headers, ignored header lines, and ingest URLs', () => {
    expect(formatRotationState('SINGLE_ACTIVE')).toBe('Single active')
    expect(formatRotationState('DUAL_ROTATION_HEALTHY')).toBe('Dual rotation')
    expect(formatRotationState('RETIRING_ONLY')).toBe('Retiring only')
    expect(formatRotationState('STAGED_READY')).toBe('Staged only')
    expect(formatRotationState('NONE')).toBe('None')

    expect(
      formatHeadersText([
        ['webhook-id', 'msg_1'],
        ['x-dup', 'a'],
        ['x-dup', 'b'],
      ]),
    ).toBe('webhook-id: msg_1\nx-dup: a\nx-dup: b')

    expect(findIgnoredHeaderLines('bad line\n\nwebhook-id: msg_1\n:empty-name')).toEqual([1, 4])
    expect(findIgnoredHeaderLines(`-H 'webhook-id: msg_1' \\\n  bad-line`)).toEqual([])

    expect(ingestEndpointUrl('https://wtf.test', 'default')).toBe(
      'https://wtf.test/in/<INGEST_TOKEN>',
    )
    expect(ingestEndpointUrl('https://wtf.test', 'my bin')).toBe(
      'https://wtf.test/in/my%20bin/<INGEST_TOKEN>',
    )
  })
})
