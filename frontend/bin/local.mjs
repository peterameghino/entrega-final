// One command for the complete local application with the SIMULATED model (no keys, no cost, no network):
//   npm run local                 -> API (real FastAPI + real worker, scripted model) on 127.0.0.1:8765
//                                    + Agentic Workspace on http://127.0.0.1:5180
// Against an already running backend (for example `docker compose up -d` from the repository root), use instead:
//   npm run dev                   -> proxies /api to DEVOPS_AGENT_API (default http://127.0.0.1:8000)
//
// Environment: PYTHON (interpreter with requirements-dev.txt installed; default: ../.venv, then `python`),
// HARNESS_PORT (8765), WORKSPACE_PORT (5180), HARNESS_REDIS_URL (optional real disposable Redis).

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const frontend = resolve(here, '..')
const repo = resolve(frontend, '..')
const win = process.platform === 'win32'
const venvPython = join(repo, '.venv', win ? 'Scripts/python.exe' : 'bin/python')
const python = process.env.PYTHON ?? (existsSync(venvPython) ? venvPython : 'python')
const harnessPort = process.env.HARNESS_PORT ?? '8765'
const workspacePort = process.env.WORKSPACE_PORT ?? '5180'

const harnessArgs = ['-m', 'tests.frontend_harness', '--port', harnessPort]
if (process.env.HARNESS_REDIS_URL) harnessArgs.push('--redis-url', process.env.HARNESS_REDIS_URL)

const children = []
function run(name, cmd, args, opts) {
  const child = spawn(cmd, args, { stdio: 'inherit', ...opts })
  child.on('exit', (code, signal) => {
    console.log(`[local] ${name} exited (${signal ?? code})`)
    shutdown(code ?? 0)
  })
  children.push(child)
  return child
}

let closing = false
function shutdown(code) {
  if (closing) return
  closing = true
  for (const c of children) if (c.exitCode === null) c.kill()
  setTimeout(() => process.exit(code), 300)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

console.log(`[local] API (scripted model, demonstration): http://127.0.0.1:${harnessPort}  (python: ${python})`)
run('api', python, harnessArgs, { cwd: repo, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })

const viteBin = join(frontend, 'node_modules', 'vite', 'bin', 'vite.js')
console.log(`[local] Agentic Workspace: http://127.0.0.1:${workspacePort}`)
run('workspace', process.execPath, [viteBin], {
  cwd: frontend,
  env: { ...process.env, DEVOPS_AGENT_API: `http://127.0.0.1:${harnessPort}`, WORKSPACE_PORT: workspacePort, WORKSPACE_MODE: 'demo' },
})
