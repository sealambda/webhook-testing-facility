import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const webDir = join(rootDir, 'web')
const outDir = join(rootDir, 'dist', 'web')
const outBundle = join(outDir, 'app.js')

await mkdir(outDir, { recursive: true })

await esbuild.build({
  entryPoints: [join(webDir, 'src', 'main.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: outBundle,
  sourcemap: true,
  minify: false,
  logLevel: 'warning',
})

// Sanity guard: ensure bundled browser code contains zero Node built-in imports.
const bundleText = await readFile(outBundle, 'utf8')
if (/from\s+["']node:|require\(\s*["']node:/.test(bundleText)) {
  throw new Error('Browser bundle dist/web/app.js must not reference node:* modules.')
}

for (const asset of ['index.html', 'styles.css', '_headers']) {
  await copyFile(join(webDir, asset), join(outDir, asset))
}

console.log('Built static inspector assets to dist/web/')
