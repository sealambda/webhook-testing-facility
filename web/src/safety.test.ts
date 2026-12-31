import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { concatBytes, encodeBase64, encodeHex, encodeUtf8 } from '../../src/verify/base64.ts'
import { verifyWebhook } from '../../src/verify/engine.ts'
import type { LocalKey } from '../../src/verify/types.ts'
import { buildCurlCommand, escapeHtmlForDisplay, parseHeaderLines } from './dom.ts'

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
    const files = readdirSync(webSrcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThanOrEqual(5)
    for (const file of files) {
      const content = readFileSync(join(webSrcDir, file), 'utf8')
      expect(content).not.toMatch(/\.innerHTML\b/)
      expect(content).not.toMatch(/\.outerHTML\b/)
      expect(content).not.toMatch(/\.insertAdjacentHTML\b/)
    }
  })

  it('escapes XSS payloads in headers and body and safely quotes curl output', () => {
    const xssPayload = `<script>alert(1)</script><svg onload="alert('xss')"><b>`
    const escaped = escapeHtmlForDisplay(xssPayload)
    expect(escaped).not.toContain('<script>')
    expect(escaped).not.toContain('<svg')
    expect(escaped).toContain('&lt;script&gt;')
    expect(escaped).toContain('&lt;svg onload=&quot;alert(&#39;xss&#39;)&quot;&gt;')

    const curl = buildCurlCommand(
      'https://example.com/in/tok',
      'POST',
      [['X-Bad', "a'b; rm -rf /"]],
      xssPayload,
    )
    expect(curl).toContain(`'X-Bad: a'\\''b; rm -rf /'`)
    expect(curl).toContain(
      `--data-raw '<script>alert(1)</script><svg onload="alert('\\''xss'\\'')"><b>'`,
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
})
