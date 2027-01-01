import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
import {
  TEST_FACILITIES_JSON,
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
  TEST_SIGNING_SECRETS_JSON,
} from './test/constants.ts'

/**
 * Three projects:
 * - `unit`: the portable verifier and the browser code, next to their source, in Node.
 * - `web`: the pages of the inspector, rendered in jsdom against a stub of the API.
 * - `workerd`: the Worker and its Durable Object in the Workers runtime, with the real bindings of
 *   `wrangler.jsonc`.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['src/verify/**/*.test.ts', 'web/src/**/*.test.ts'],
        },
      },
      {
        resolve: { alias: { '@': `${import.meta.dirname}/web/src` } },
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['web/src/**/*.test.tsx'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              // Every variable of src/env.d.ts, because the plugin also loads a local .dev.vars.
              bindings: {
                INGEST_TOKEN: TEST_INGEST_TOKEN,
                READ_TOKEN: TEST_READ_TOKEN,
                SIGNING_SECRETS: TEST_SIGNING_SECRETS_JSON,
                FACILITIES_JSON: TEST_FACILITIES_JSON,
                MAX_BODY_BYTES: '65536',
                STRICT_REJECT: 'false',
                DEFAULT_MAX_EVENTS: '1000',
                DEFAULT_RETENTION_DAYS: '14',
                ALLOW_CF_ACCESS_AUTH: 'false',
                CF_ACCESS_TEAM_DOMAIN: '',
                CF_ACCESS_AUD: '',
              },
            },
          }),
        ],
        test: {
          name: 'workerd',
          include: ['test/**/*.test.ts'],
        },
      },
    ],
  },
})
