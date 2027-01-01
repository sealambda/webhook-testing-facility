import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventSummary, ListEventsResponse } from '../../src/api.ts'
import { concatBytes, encodeBase64, encodeHex, encodeUtf8 } from '../../src/verify/base64.ts'
import { verifyWebhook } from '../../src/verify/engine.ts'
import type { LocalKey } from '../../src/verify/types.ts'
import { buildFeedItems, mergeEventPages } from './feed.ts'
import {
  buildCurlCommand,
  findIgnoredHeaderLines,
  formatHeadersText,
  formatJsonPretty,
  formatRotationState,
  ingestEndpointUrl,
  inspectBodyBytes,
  parseCurlCommand,
  parseHeaderLines,
} from './format.ts'
import {
  diagnose,
  draftKey,
  INITIAL_DRAFT,
  loadPreset,
  type PlaygroundDraft,
  PRESETS,
  signDraftWithActiveKey,
} from './playground-draft.ts'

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

  it('serves the page with a policy that allows only its own files, and a page that obeys it', () => {
    const headers = readFileSync(join(process.cwd(), 'web', 'public', '_headers'), 'utf8')
    const policy = /^\s*Content-Security-Policy: (.*)$/m.exec(headers)?.[1] ?? ''
    const directives = new Map(
      policy.split(';').map((directive) => {
        const [name = '', ...sources] = directive.trim().split(/\s+/)
        return [name, sources.join(' ')]
      }),
    )
    for (const name of ['default-src', 'script-src', 'style-src', 'connect-src']) {
      expect(directives.get(name), name).toBe("'self'")
    }
    for (const name of ['object-src', 'base-uri', 'frame-ancestors']) {
      expect(directives.get(name), name).toBe("'none'")
    }
    expect(policy).not.toMatch(/unsafe-|\*|https?:/)
    expect(headers).toMatch(/^\s*X-Content-Type-Options: nosniff$/m)

    // `pnpm run test` builds the page first.
    const html = readFileSync(join(process.cwd(), 'dist', 'client', 'index.html'), 'utf8')
    const scripts = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g))
    expect(scripts.length).toBeGreaterThan(0)
    for (const [, attributes, content] of scripts) {
      expect(attributes).toMatch(/\ssrc="\/[^/]/)
      expect(content).toBe('')
    }
    expect(html).not.toMatch(/<style\b|\sstyle=|\son\w+=|javascript:/i)
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//)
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

    expect(ingestEndpointUrl('https://wtf.test', 'default', 'a-b_c')).toBe(
      'https://wtf.test/in/a-b_c',
    )
    expect(ingestEndpointUrl('https://wtf.test', 'my bin', 'a/b')).toBe(
      'https://wtf.test/in/my%20bin/a%2Fb',
    )
  })
})

describe('parseCurlCommand', () => {
  it('reads headers and body back from "Copy as curl"', () => {
    const headers: [string, string][] = [
      ['webhook-id', "msg_it's"],
      ['x-trick', "-H 'a: b' --data-raw c"],
    ]
    const body = `{"a":"it's -d 'x'",\r\n "b":"\\n $HOME \`id\`"}\n`
    const curl = buildCurlCommand(
      'https://a.test',
      'POST',
      headers,
      body,
      encodeBase64(encodeUtf8(body)),
    )
    expect(parseCurlCommand(curl)).toEqual({ headers, body })
  })

  it.each([
    [`curl x -d 'a'`, 'a'],
    [`curl x -d'a b'`, 'a b'],
    [`curl x --data=a`, 'a'],
    [`curl x --data-binary "a\\"b\\$c\\d"`, 'a"b$c\\d'],
    [`curl x --data-raw $'it\\'s\\n\\u0021\\x41'`, "it's\n!A"],
    [`curl x --data-raw '@not-a-file'`, '@not-a-file'],
    [`curl x -d a -d b`, 'a&b'],
    [`curl x --data-raw 'a'\\''b'`, "a'b"],
    [`curl x --data-raw \\\n  'a'`, 'a'],
    [`curl x --data-raw \\\r\n  'a'`, 'a'],
    [`curl x --data-raw 'not closed`, 'not closed'],
    [`curl x --data-raw ''`, ''],
    [`curl x`, ''],
    // curl would read these from a file or from its input.
    [`curl x --data-binary @-`, null],
    [`curl x -d @body.json`, null],
  ])('reads the body of %j', (command, body) => {
    expect(parseCurlCommand(command)).toEqual({ headers: [], body })
  })

  it('takes no other text for a command, and survives a large body', () => {
    expect(parseCurlCommand('webhook-id: curl')).toBeNull()
    const large = '"\\'.repeat(500_000)
    expect(parseCurlCommand(`curl x --data-raw '${large}'`)?.body).toBe(large)
  })
})

it('names the bytes of a body that are easy to miss', () => {
  const cues = (bytes: Uint8Array, text: string, valid = true) =>
    inspectBodyBytes(encodeBase64(bytes), text, valid)
  expect(cues(encodeUtf8('{}'), '{}')).toEqual([])
  expect(cues(encodeUtf8('a\nb'), 'a\nb')).toEqual([])
  expect(cues(encodeUtf8('{}\n'), '{}\n')).toEqual(['Trailing \\n'])
  expect(cues(encodeUtf8('a\r\nb\r\n'), 'a\r\nb\r\n')).toEqual([
    'CRLF line breaks',
    'Trailing \\r\\n',
  ])
  // The decoder strips the mark from the text.
  expect(cues(encodeUtf8('\ufeff{}'), '{}')).toEqual(['UTF-8 BOM'])
  expect(cues(new Uint8Array([0xff]), '\ufffd', false)).toEqual(['Non-UTF-8 bytes'])
})

describe('playground drafts', () => {
  it('shows with each example what its name says', async () => {
    const causes: Record<string, string | undefined> = {}
    for (const [id] of PRESETS) {
      const { result } = await diagnose(await loadPreset(id))
      causes[id] = result?.hints[0]?.code ?? result?.verdict
    }
    expect(causes).toEqual({
      valid: 'VALID',
      rotation: 'VALID',
      v1a: 'VALID',
      literal_key: 'KEY_ENCODING_LITERAL_UTF8_HINT',
      reserialized: 'BODY_RESERIALIZED_HINT',
      hex_sig: 'SIGNATURE_HEX_ENCODING_HINT',
      body_only: 'SIGNED_WITHOUT_METADATA_HINT',
      comma_sig: 'SIGNATURE_COMMA_DELIMITED_SUSPECTED',
      svix: 'LEGACY_SVIX_HEADERS_DETECTED',
    })
  })

  const draft = (patch: Partial<PlaygroundDraft>): PlaygroundDraft => ({
    ...INITIAL_DRAFT,
    keys: [draftKey(KEY_RETIRING), draftKey(KEY_ACTIVE)],
    ...patch,
  })

  it('signs with the active key, and keeps the id and the other headers', async () => {
    const signed = await signDraftWithActiveKey(
      draft({
        headersText:
          'x-first: 1\nWebhook-Id: msg_mine\nwebhook-signature: v1,old\nwebhook-signature: v1,older\nx-last: 2',
      }),
      TS,
    )
    const signature = await sign(KEY_BYTES, 'msg_mine', TS_STR, encodeUtf8(INITIAL_DRAFT.bodyText))
    expect(signed?.headersText).toBe(
      `x-first: 1\nWebhook-Id: msg_mine\nwebhook-signature: ${signature}\nx-last: 2\nwebhook-timestamp: ${TS}`,
    )
  })

  it('makes an id, uses the simulated arrival, and verifies', async () => {
    const signed = await signDraftWithActiveKey(draft({ receivedAt: ' 1600000000 ' }), TS)
    expect(signed?.headersText).toMatch(
      /^webhook-id: msg_playground_[0-9a-f]{16}\nwebhook-timestamp: 1600000000\n/,
    )
    expect(signed && (await diagnose(signed)).result?.verdict).toBe('VALID')
  })

  it('cannot sign with a public key', async () => {
    const { keys } = await loadPreset('v1a')
    expect(await signDraftWithActiveKey(draft({ keys }))).toBeNull()
    const withSecret = [...keys, draftKey({ ...KEY_RETIRING, secret: ` ${KEY_RETIRING.secret} ` })]
    expect(await signDraftWithActiveKey(draft({ keys: withSecret }))).not.toBeNull()
  })
})

describe('event feed', () => {
  const event = (seq: number, webhook_id: string | null) =>
    ({ seq, event_id: `evt_${seq}`, webhook_id }) as EventSummary
  const page = (events: EventSummary[], attempts: number, has_more: boolean) =>
    ({
      bin_id: 'default',
      events,
      retry_chains: [{ webhook_id: 'a', total_attempts: attempts }],
      latest_seq: 9,
      has_more,
    }) as ListEventsResponse

  it('orders the rows as the screen does', () => {
    const events = [event(5, 'a'), event(4, null), event(3, 'b'), event(2, 'a'), event(1, null)]
    const seqs = (grouped: boolean) =>
      buildFeedItems(events, grouped).map((item) => item.map((ev) => ev.seq))
    expect(seqs(false)).toEqual([[5], [4], [3], [2], [1]])
    expect(seqs(true)).toEqual([[5, 2], [4], [3], [1]])
  })

  it('joins pages without repeating an event or a chain', () => {
    const merged = mergeEventPages({
      pages: [
        page([event(5, 'a'), event(4, 'a')], 2, true),
        page([event(4, 'a'), event(3, 'a')], 3, false),
      ],
    })
    expect(merged?.events.map((ev) => ev.seq)).toEqual([5, 4, 3])
    expect(merged?.retry_chains).toMatchObject([{ webhook_id: 'a', total_attempts: 3 }])
    expect(merged?.has_more).toBe(false)
    expect(mergeEventPages({ pages: [] })).toBeUndefined()
  })
})
