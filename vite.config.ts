import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: 'web/public',
  plugins: [react(), cloudflare({ viteEnvironment: { name: 'worker' } })],
  environments: {
    // `upload_source_maps` of wrangler.jsonc uploads these; Vite has to write them first.
    worker: { build: { sourcemap: true } },
  },
})
