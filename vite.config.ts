import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: 'web/public',
  plugins: [cloudflare({ viteEnvironment: { name: 'worker' } })],
  environments: {
    // `upload_source_maps` of wrangler.jsonc uploads these; Vite has to write them first.
    worker: { build: { sourcemap: true } },
  },
})
