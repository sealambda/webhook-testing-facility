import { encodeBase64 } from '../src/verify/base64.ts'

export const TEST_INGEST_TOKEN = 'test-ingest-token-0123456789'
export const TEST_READ_TOKEN = 'test-read-token-9876543210'

export const TEST_BYTES_ACTIVE = new Uint8Array(32).map((_, i) => (i + 11) & 0xff)
export const TEST_BYTES_RETIRING = new Uint8Array(32).map((_, i) => (i + 73) & 0xff)
const TEST_BYTES_STAGED = new Uint8Array(32).map((_, i) => (i + 141) & 0xff)

export const TEST_SECRET_ACTIVE = `whsec_${encodeBase64(TEST_BYTES_ACTIVE)}`
export const TEST_SECRET_RETIRING = `whsec_${encodeBase64(TEST_BYTES_RETIRING)}`
export const TEST_SECRET_STAGED = `whsec_${encodeBase64(TEST_BYTES_STAGED)}`

export const TEST_SIGNING_SECRETS_JSON = JSON.stringify([
  { id: 'primary', status: 'active', secret: TEST_SECRET_ACTIVE },
  { id: 'previous', status: 'retiring', secret: TEST_SECRET_RETIRING },
  { id: 'next', status: 'staged', secret: TEST_SECRET_STAGED },
])

/** A facility with its own tokens. Every other bin uses the tokens above. */
export const TEST_ISOLATED_BIN = 'isolated-bin'
export const TEST_ISOLATED_INGEST_TOKEN = 'isolated-ingest-token-0123456789'
export const TEST_ISOLATED_READ_TOKEN = 'isolated-read-token-9876543210'
export const TEST_FACILITIES_JSON = JSON.stringify({
  [TEST_ISOLATED_BIN]: {
    ingest_token: TEST_ISOLATED_INGEST_TOKEN,
    read_token: TEST_ISOLATED_READ_TOKEN,
    signing_secrets: [TEST_SECRET_ACTIVE],
  },
})
