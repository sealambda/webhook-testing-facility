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

describe('Cloudflare Access configuration', () => {
  const parse = (domain?: string, aud?: string, allow = 'true') => {
    const { cfAccess, allowCfAccessAuth } = getEnvDefaults({
      ALLOW_CF_ACCESS_AUTH: allow,
      ...(domain !== undefined && { CF_ACCESS_TEAM_DOMAIN: domain }),
      ...(aud !== undefined && { CF_ACCESS_AUD: aud }),
    } as Cloudflare.Env)
    expect(allowCfAccessAuth).toBe(cfAccess !== null)
    return cfAccess
  }

  it('normalizes the team domain and reads several audiences', () => {
    for (const domain of [
      'my-team.cloudflareaccess.com',
      'https://my-team.cloudflareaccess.com',
      ' https://My-Team.cloudflareaccess.com/ ',
    ]) {
      expect(parse(domain, 'a, b,,')).toEqual({
        teamDomain: 'my-team.cloudflareaccess.com',
        audiences: ['a', 'b'],
      })
    }
  })

  it.each([
    'evil.test',
    'cloudflareaccess.com',
    '.cloudflareaccess.com',
    '-a.cloudflareaccess.com',
    'a.b.cloudflareaccess.com',
    'team.cloudflareaccess.com.evil.test',
    'evil.test/team.cloudflareaccess.com',
    'evil.test#team.cloudflareaccess.com',
    'user@team.cloudflareaccess.com',
    'http://team.cloudflareaccess.com',
    'team.cloudflareaccess.com:8443',
    'team.cloudflareaccess.com/path',
    'team.cloudflareaccess.com?a=b',
    'team.cloudflareaccess.com//',
    `${'a'.repeat(64)}.cloudflareaccess.com`,
    '',
    undefined,
  ])('refuses the team domain %s', (domain) => {
    expect(parse(domain, 'a')).toBeNull()
  })

  it('stays off without an audience or the flag', () => {
    expect(parse('team.cloudflareaccess.com')).toBeNull()
    expect(parse('team.cloudflareaccess.com', ' ,')).toBeNull()
    expect(parse('team.cloudflareaccess.com', 'a', 'false')).toBeNull()
    expect(parse('team.cloudflareaccess.com', 'a', '')).toBeNull()
  })
})
