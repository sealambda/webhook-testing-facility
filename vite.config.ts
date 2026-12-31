import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: 'web/public',
  resolve: { alias: { '@': `${import.meta.dirname}/web/src` } },
  plugins: [react(), tailwindcss(), cloudflare({ viteEnvironment: { name: 'worker' } })],
  environments: {
    // `upload_source_maps` of wrangler.jsonc uploads these; Vite has to write them first.
    worker: { build: { sourcemap: true } },
  },
})
