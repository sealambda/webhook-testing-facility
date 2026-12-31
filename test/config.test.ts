import { describe, expect, it } from 'vitest'
import { getEnvDefaults } from '../src/config.ts'

describe('getEnvDefaults', () => {
  it('refuses a body cap that a Durable Object row cannot store', () => {
    const cap = (MAX_BODY_BYTES: string) =>
      getEnvDefaults({ MAX_BODY_BYTES } as Cloudflare.Env).maxBodyBytes
    expect(cap(String(7 * 1_048_576))).toBe(7 * 1_048_576)
    // The row limit is 8 MB for the body, the headers and the verification report together.
    expect(cap(String(8 * 1_048_576))).toBe(1_048_576)
  })
})
