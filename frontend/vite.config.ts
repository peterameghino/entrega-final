import react from '@vitejs/plugin-react'
import type { Connect, Plugin, ProxyOptions } from 'vite'
import { defineConfig } from 'vitest/config'

// Node global used here (avoids adding @types/node for two reads of process.env).
declare const process: { env: Record<string, string | undefined> }

// Same-origin access to the existing FastAPI service: the browser only talks to this loopback server, which forwards
// /api/* to the API (no CORS needed, no backend change). The API target must also be loopback.
// Inside the optional Compose profile the API is the `api` service on the private Compose network
// (WORKSPACE_ALLOWED_API_HOSTS=api); the published port stays bound to 127.0.0.1 on the host.
const apiTarget = process.env.DEVOPS_AGENT_API ?? 'http://127.0.0.1:8000'
const host = new URL(apiTarget).hostname
const allowed = ['127.0.0.1', 'localhost', '::1', '[::1]', ...(process.env.WORKSPACE_ALLOWED_API_HOSTS ?? '').split(',').filter(Boolean)]
if (!allowed.includes(host)) {
  throw new Error(`DEVOPS_AGENT_API must point to a loopback address or an allowed host, got ${apiTarget}`)
}
// 127.0.0.1 by default; the container binds 0.0.0.0 because Compose publishes it only on the host's 127.0.0.1.
const bindHost = process.env.WORKSPACE_HOST ?? '127.0.0.1'
const proxy: Record<string, ProxyOptions> = {
  '/api': { target: apiTarget, changeOrigin: false, rewrite: (p) => p.replace(/^\/api(?=\/|$)/, '') || '/' },
}
// Built page only (the dev server needs inline scripts for hot reload): no outbound requests.
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'"
const csp: Plugin = {
  name: 'workspace-csp',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<head>', `<head>
    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
}
const port = Number(process.env.WORKSPACE_PORT ?? 5180)

// How this server was started, for the page to label every result: `demo` only when `npm run local` starts it next to
// the scripted harness; anything else (Compose, `npm run dev`/`preview` against the configured API) is `servicio`.
// The API does not report which model answered, so this is the launch mode, never a verified property of a result.
const modo = process.env.WORKSPACE_MODE === 'demo' ? 'demo' : 'servicio'
const modeInfo: Connect.NextHandleFunction = (req, res, next) => {
  if ((req as { url?: string }).url !== '/__workspace.json') return next()
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify({ modo }))
}
const modePlugin: Plugin = {
  name: 'workspace-mode',
  configureServer: (s) => void s.middlewares.use(modeInfo),
  configurePreviewServer: (s) => void s.middlewares.use(modeInfo),
}

export default defineConfig({
  plugins: [react(), csp, modePlugin],
  server: { host: bindHost, port, strictPort: true, proxy },
  preview: { host: bindHost, port, strictPort: true, proxy },
  build: { sourcemap: false, target: 'es2022' },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
})
