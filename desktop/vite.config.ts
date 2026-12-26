import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The pinned 6.0 DOM renderer sets per-cell colors via setAttribute('style').
// CSP forbids this even with a nonce. Use CSSOM for these colors only, and
// fail the build if an upstream change requires reviewing the adaptation.
const colorRule = '_addStyle(t,e){t.setAttribute("style",`${t.getAttribute("style")||""}${e};`)}'
const safeColorRule = `_addStyle(t,e){
  const [name, value] = e.split(':')
  if (name === 'color' || name === 'background-color') t.style.setProperty(name, value)
}`
const license = ['xterm', 'addon-fit'].map((name) => {
  const text = readFileSync(new URL('./node_modules/@xterm/' + name + '/LICENSE', import.meta.url), 'utf8')
  return '/*! @xterm/' + name + '\n' + text + ' */'
}).join('\n')

export default defineConfig({
  plugins: [react(), {
    name: 'xterm-csp-colors',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/@xterm/xterm/lib/xterm.mjs')) return
      if (code.split(colorRule).length !== 2) this.error('请复核 xterm DOM 渲染器与网页 CSP 的兼容性。')
      return code.replace(colorRule, safeColorRule)
    },
  }],
  clearScreen: false,
  esbuild: { legalComments: 'eof' },
  // Vite serves the browser application. Only the standalone launcher uses IPC.
  preview: { headers: {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'",
  } },
  server: { host: '127.0.0.1', port: 1420, strictPort: true },
  build: { target: 'safari15.4', rollupOptions: { output: { banner: license } } },
})
