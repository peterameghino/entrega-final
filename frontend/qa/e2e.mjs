// Functional, visual and accessibility verification of the Agentic Workspace against the REAL local API with the
// scripted model (`npm run local`), plus a second server in service mode pointed at a closed port (API unreachable).
//
//   node qa/e2e.mjs [appUrl] [--down URL] [--out DIR]
//
// appUrl defaults to http://127.0.0.1:5180 (`npm run local`). --down defaults to http://127.0.0.1:5181, started with
//   $env:WORKSPACE_PORT = '5181'; $env:DEVOPS_AGENT_API = 'http://127.0.0.1:9'; npx vite preview --bypass-lock
// (after `npm run build`). Dependencies are NOT installed in this project: it reuses an existing playwright-core and
// axe-core build (PLAYWRIGHT_CORE, AXE_JS) and the installed Chrome. Writes results.json and screenshots to --out
// (default qa-out). Deterministic: no provider, no key, no paid call; it never runs the real service.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, dflt) => (args.includes(name) && args[args.indexOf(name) + 1] ? args[args.indexOf(name) + 1] : dflt)
const { PLAYWRIGHT_CORE, AXE_JS } = process.env
if (!PLAYWRIGHT_CORE || !AXE_JS) {
  console.error('Set PLAYWRIGHT_CORE (path to a playwright-core package) and AXE_JS (path to axe.min.js).')
  process.exit(2)
}
const pw = createRequire(import.meta.url)(PLAYWRIGHT_CORE)
const AXE = readFileSync(AXE_JS, 'utf8')
const APP = (args.find((a) => /^https?:/.test(a) && args[args.indexOf(a) - 1] !== '--down') ?? 'http://127.0.0.1:5180').replace(/\/$/, '')
const DOWN = opt('--down', 'http://127.0.0.1:5181').replace(/\/$/, '')
const shots = resolve(opt('--out', 'qa-out'))
mkdirSync(shots, { recursive: true })
const R = { at: new Date().toISOString(), checks: [], measures: {} }
const chk = (name, ok, extra) => { R.checks.push({ name, ok: !!ok, ...(ok || extra === undefined ? {} : { extra }) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || extra === undefined ? '' : ` ${JSON.stringify(extra).slice(0, 400)}`}`) }
const errors = []
const offsite = []
const browser = await pw.chromium.launch({ channel: 'chrome' })

/* ---------- API fixtures (same proxy the page uses) ---------- */
const post = async (path, body) => { const r = await fetch(`${APP}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) } }
const get = async (id) => (await fetch(`${APP}/api/tasks/${id}`)).json()
const create = async (body) => (await post('/tasks', body)).data.job_id
async function settle(id, states = ['DONE', 'FAILED', 'REJECTED', 'WAITING_APPROVAL'], ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) { const t = await get(id); if (states.includes(t.estado)) return t; await new Promise((r) => setTimeout(r, 300)) }
  throw new Error(`timeout ${id}`)
}
const S = {
  hitl: { pregunta: 'Investiga INC-1038 hasta la causa raíz y propón reiniciar el despliegue si corresponde.', incidente: 'INC-1038', accion: 'reiniciar_despliegue' },
  lectura: { pregunta: 'Investiga INC-1042 hasta la causa raíz y propón los pasos a seguir, con referencias.', incidente: 'INC-1042' },
  anotada: { pregunta: 'Investiga INC-1042 y anota el diagnóstico en el incidente.', incidente: 'INC-1042', accion: 'anotar_incidente' },
  insuficiente: { pregunta: 'Investiga INC-1060 y propón revertir el despliegue si corresponde.', incidente: 'INC-1060', accion: 'rollback_despliegue' },
  no_validada: { pregunta: 'Investiga INC-1042 hasta la causa raíz. [simular:no_validada]' },
  interrumpida: { pregunta: 'Investiga INC-1038 hasta la causa raíz. [simular:interrupcion]' },
  rechazada: { pregunta: 'Investiga INC-1038 y propón revertir el despliegue si corresponde.', incidente: 'INC-1038', accion: 'rollback_despliegue' },
  fallo: { pregunta: 'Investiga INC-1063 hasta la causa raíz.', incidente: 'INC-1063' },
}
const ID = {}
// The interruption scenario stops the worker and cancels EVERY task in flight on it (tests/frontend_harness.py), so it
// runs alone, after the others have settled.
const T = {}
for (const [k, b] of Object.entries(S)) if (k !== 'interrumpida') ID[k] = await create(b)
for (const k of Object.keys(ID)) T[k] = await settle(ID[k])
ID.interrumpida = await create(S.interrumpida)
T.interrumpida = await settle(ID.interrumpida)
await post(`/tasks/${ID.rechazada}/approve`, { aprobado: false, operador: 'oncall-1', comentario: 'Antes hay que confirmar qué identidad usa cada réplica.' })
T.rechazada = await settle(ID.rechazada, ['REJECTED'])
console.log(Object.fromEntries(Object.entries(T).map(([k, t]) => [k, `${t.estado} ${t.resultado?.diagnostico.tipo ?? t.aprobacion?.diagnostico.tipo ?? t.error?.tipo ?? ''}`])))

/* ---------- page helpers ---------- */
async function open({ w = 1440, h = 900, tema = 'claro', caso, rm = 'no-preference', touch = false, app = APP, init } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: rm, hasTouch: touch, isMobile: touch })
  if (init) await ctx.addInitScript(init)
  const p = await ctx.newPage()
  p.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()))
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('request', (r) => { if (!r.url().startsWith(APP) && !r.url().startsWith(DOWN) && !/^(data|blob):/.test(r.url())) offsite.push(r.url()) })
  await p.goto(`${app}/?tema=${tema}${caso ? `#/caso/${caso}` : ''}`)
  await p.waitForSelector(caso ? '[data-testid=vista-caso], .missing h1' : 'h1')
  await p.waitForTimeout(300)
  return p
}
const close = (p) => p.context().close()
const estado = (p) => p.getAttribute('[data-testid=vista-caso]', 'data-estado')
const reach = (p) => p.getAttribute('[data-testid=vista-caso]', 'data-reach')
const until = (p, s, t = 30000) => p.waitForSelector(`[data-testid=vista-caso][data-estado=${s}]`, { timeout: t })
const shot = (p, n, o = {}) => p.screenshot({ path: join(shots, `${n}.png`), ...o })
async function axe(p, label) {
  await p.evaluate(AXE)
  const v = await p.evaluate(async () => (await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] })).violations.map((x) => ({ id: x.id, n: x.nodes.length, at: x.nodes[0].target.join(' '), why: x.nodes[0].failureSummary?.slice(0, 160) })))
  chk(`axe ${label}`, v.length === 0, v)
}
const overflow = (p) => p.evaluate(() => {
  const W = document.documentElement.clientWidth
  const bad = [...document.querySelectorAll('main *, header *, footer *, .mode-strip, .poll-err')].filter((e) => { if (e.closest('pre, svg, .sr, .skip, [hidden]')) return false; const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > W + 1 || r.left < -13) }).slice(0, 3).map((e) => e.className || e.tagName)
  return { page: document.documentElement.scrollWidth - W, bad }
})
const threadTruth = (p) => p.evaluate(() => {
  const cites = [...document.querySelectorAll('[data-claim]')].reduce((a, e) => a + (e.dataset.cites ? e.dataset.cites.split(',').length : 0), 0)
  return { cites, strands: document.querySelectorAll('.strand[data-part=in]').length, out: document.querySelectorAll('.strand[data-part=cable]').length }
})
const logText = async (p) => { await p.click('.more > details:nth-child(1) > summary'); return p.textContent('.log') }

// 1. Labelling: the demo says what it is everywhere a result is shown
{
  const p = await open()
  chk('demo: header badge says Demostración', (await p.textContent('[data-testid=modo]')).includes('Demostración'))
  chk('demo: strip says the model is simulated and there is no cost', /simulado.*sin credenciales ni costo/s.test(await p.textContent('[data-testid=franja-demo]')))
  chk('demo: footer says every action is simulated', (await p.textContent('.foot')).includes('Toda acción es simulada'))
  chk('demo: scenario list offered', (await p.locator('[data-testid=escenario]').count()) === 6)
  chk('demo: strip says a real provider works through backend configuration', /proveedor real.*configurado en el backend.*sin cambiar código/s.test(await p.textContent('[data-testid=franja-demo]')))
  await p.click('[data-testid=proveedor-franja] > summary')
  const setup = await p.textContent('[data-testid=proveedor-franja]')
  chk('provider guidance: .env.example, LLM_PROVIDER, LLM_MODEL, key, compose ui profile', ['.env.example', 'LLM_PROVIDER', 'LLM_MODEL', 'ANTHROPIC_API_KEY', '--profile ui'].every((x) => setup.includes(x)))
  chk('provider guidance: the key stays on the server, data stay synthetic, actions stay simulated', /nunca la pide.*sintéticos.*simuladas/s.test(setup))
  chk('no field in the page asks for a credential', (await p.locator('input[type=password], input[name*=key i], input[id*=clave i], input[id*=key i]').count()) === 0)
  await axe(p, 'demo strip, provider guidance open'); await shot(p, 'franja-proveedor')
  await p.click('[data-testid=proveedor-franja] > summary')
  await p.click('[data-testid=modo]'); await p.waitForSelector('[data-testid=sistema]:not([hidden])')
  chk('system panel: health from GET /health', /Servicio disponible[\s\S]*Redis[\s\S]*disponible/.test(await p.textContent('[data-testid=sistema]')))
  chk('system panel: inference, data and effects listed apart', /Inferencia[\s\S]*Modelo simulado[\s\S]*Datos[\s\S]*sintéticos[\s\S]*Efectos[\s\S]*simulados/.test(await p.textContent('[data-testid=ejes]')))
  chk('system panel: says what the API does not offer', (await p.textContent('[data-testid=sistema]')).includes('La API no ofrece autenticación'))
  await axe(p, 'system panel open'); await shot(p, 'sistema-demo')
  await p.keyboard.press('Escape'); chk('Escape closes the system panel and returns focus', (await p.isHidden('[data-testid=sistema]')) && (await p.evaluate(() => document.activeElement?.dataset.testid)) === 'modo')
  await close(p)
}

// 2. Meaning: every outcome of the real API ends where its record says, both themes accessible
{
  const want = { hitl: ['WAITING_APPROVAL', 'abierto'], lectura: ['DONE', 'lectura'], anotada: ['DONE', 'efecto'], insuficiente: ['DONE', 'sin_aprobar'], no_validada: ['DONE', 'rechazado_validador'], interrumpida: ['FAILED', 'roto'], rechazada: ['REJECTED', 'cortado'], fallo: ['FAILED', 'roto'] }
  for (const [k, w] of Object.entries(want)) {
    for (const tema of ['claro', 'oscuro']) {
      const p = await open({ caso: ID[k], tema })
      if (tema === 'claro') {
        const got = [await estado(p), await reach(p)]
        chk(`${k}: execution state and thread ending match the API`, got.join() === w.join(), got)
        if (!['interrumpida', 'fallo'].includes(k)) {
          const t = await threadTruth(p); chk(`${k}: one strand per citation`, t.cites > 0 && t.cites === t.strands, t)
          chk(`${k}: provenance says the answer is from the simulated model`, (await p.textContent('[data-testid=procedencia]')).includes('modelo simulado'))
        }
        const diag = await p.textContent('[data-testid=diagnostico]')
        if (['insuficiente', 'no_validada', 'interrumpida', 'fallo'].includes(k)) chk(`${k}: never shown as validated`, !diag.includes('Diagnóstico validado'), diag)
        if (k === 'rechazada') chk('rejected: diagnosis kept, nothing executed, signature shown', diag.includes('validado') && (await p.textContent('[data-testid=firma]')).includes('No se ejecutó nada') && (await p.textContent('[data-testid=firma]')).includes('oncall-1'))
        if (k === 'anotada') chk('annotation: effect labelled as simulated', (await p.textContent('[data-testid=resultado-accion]')).includes('Efecto simulado'))
        if (k === 'insuficiente') chk('insufficient: the requested action is declared not proposed', (await p.textContent('[data-testid=resultado-accion]')).includes('no se propuso'))
      }
      await axe(p, `${k} ${tema}`); await shot(p, `${k}-${tema}`)
      await close(p)
    }
  }
}

// 3. Investigation started from the page, keyboard path, approval with a double click
{
  const p = await open()
  await p.keyboard.press('/')
  chk('"/" focuses the question', (await p.evaluate(() => document.activeElement?.id)) === 'pregunta')
  await p.click('[data-testid=escenario] >> nth=0')
  await p.keyboard.press('Control+Enter')
  await p.waitForSelector('[data-testid=vista-caso]')
  chk('queued or running: no diagnosis and no invented agent progress', (await p.textContent('[data-testid=diagnostico]')).includes('Todavía no') && (await p.locator('.beads').count()) === 0)
  await shot(p, 'en-curso-claro'); await axe(p, 'running')
  await until(p, 'WAITING_APPROVAL')
  chk('header counts the pending decision', (await p.textContent('[data-testid=pendientes]')).includes('1 decisión'))
  await p.waitForTimeout(300)
  await shot(p, 'hitl-recien-llegado')
  await p.click('[data-testid=aprobar]')
  await p.keyboard.press('Escape')
  chk('Escape leaves the confirmation and focus returns to Approve', (await p.isVisible('[data-testid=aprobar]')) && (await p.evaluate(() => document.activeElement?.dataset.testid)) === 'aprobar')
  await p.keyboard.press('Enter')
  await p.fill('#operador', 'ana perez'); await p.click('[data-testid=confirmar]')
  chk('invalid operator is explained and focused, nothing sent', (await p.getAttribute('#operador', 'aria-invalid')) === 'true' && (await get(p.url().split('/').pop())).estado === 'WAITING_APPROVAL')
  await axe(p, 'confirmation with error')
  await p.fill('#operador', 'ana.sre'); await shot(p, 'confirmar-claro')
  const box = await p.locator('[data-testid=confirmar]').boundingBox(); chk('confirm button on screen at 1440x900', box.y + box.height <= 900, box)
  await p.dblclick('[data-testid=confirmar]')
  await p.waitForSelector('[data-testid=firma]'); await until(p, 'DONE')
  await p.waitForTimeout(800)
  const log = await logText(p)
  chk('double click records exactly one approval', (log.match(/aprobada por/g) ?? []).length === 1, log)
  chk('approved: thread reaches the simulated effect', (await reach(p)) === 'efecto' && (await p.textContent('[data-testid=firma]')).includes('Efecto simulado'))
  await p.evaluate(() => scrollTo(0, 0)); await p.waitForTimeout(150); await shot(p, 'aprobada-claro')
  const url = p.url(); await p.reload(); await p.waitForSelector('[data-testid=vista-caso]')
  chk('reload keeps the case and its signature', p.url() === url && (await p.textContent('[data-testid=firma]')).includes('ana.sre'))
  await p.click('.brand'); await p.waitForSelector('[data-testid=caso]')
  chk('board lists the case from the browser registry', (await p.locator('[data-testid=caso]').count()) >= 1)
  await shot(p, 'home-con-casos'); await axe(p, 'home with cases')
  await close(p)
}

// 4. Reject from the page; 409 when somebody else decided first
{
  const a = await create(S.hitl); await settle(a)
  let p = await open({ caso: a })
  await p.click('[data-testid=rechazar]'); await p.fill('#operador', 'ana.sre'); await p.click('[data-testid=confirmar]')
  await until(p, 'REJECTED')
  chk('reject from the page: REJECTED, nothing executed', (await reach(p)) === 'cortado' && (await p.textContent('[data-testid=firma]')).includes('No se ejecutó nada'))
  await close(p)
  const b = await create(S.hitl); await settle(b)
  p = await open({ caso: b })
  await post(`/tasks/${b}/approve`, { aprobado: true, operador: 'otra.persona' })
  await p.click('[data-testid=rechazar]'); await p.fill('#operador', 'ana.sre'); await p.click('[data-testid=confirmar]')
  await p.waitForSelector('[data-testid=conflicto]'); await shot(p, 'conflicto-409-claro')
  chk('409: says somebody else decided and that mine was not recorded', (await p.textContent('[data-testid=conflicto]')).includes('no se registró'))
  await axe(p, '409')
  await p.click('[data-testid=conflicto] button'); await p.waitForSelector('[data-testid=firma]')
  chk('409: then shows the other signature', (await p.textContent('[data-testid=firma]')).includes('otra.persona'))
  await close(p)
}

// 5. Recovery: resumable interruption (once, even on a double click) and a failure that cannot be resumed
{
  const c = await create(S.interrumpida); await settle(c, ['FAILED'])
  let p = await open({ caso: c })
  chk('interrupted: technical error, not a diagnosis', (await p.textContent('.sheet.broken')).includes('error técnico'))
  await p.dblclick('[data-testid=reanudar]'); await until(p, 'DONE', 60000); await p.waitForTimeout(500)
  const log = await logText(p)
  chk('resume: one recovery, then a diagnosis', (log.match(/recuperaci/g) ?? []).length === 1 && (await p.textContent('[data-testid=diagnostico]')).length > 0, log)
  await shot(p, 'reanudada-claro'); await close(p)
  p = await open({ caso: ID.fallo })
  chk('non-resumable failure offers no resume and says why', (await p.locator('[data-testid=reanudar]').count()) === 0 && (await p.textContent('.decision')).includes('No se puede reanudar'))
  await close(p)
}

// 6. Negative controls on the form
{
  const p = await open()
  await p.click('[data-testid=investigar]'); chk('empty question refused', (await p.textContent('#pregunta-err')).includes('Escribe'))
  await p.fill('#pregunta', 'Revisar'); await p.click('.composer .seg label:nth-child(3)'); await p.click('[data-testid=investigar]')
  chk('action without incident refused, focus on the field', (await p.evaluate(() => document.activeElement?.id)) === 'pregunta-incidente')
  await p.fill('#pregunta-incidente', 'INC-9999'); await p.click('[data-testid=investigar]')
  await p.waitForFunction(() => document.querySelector('#pregunta-err')?.textContent.includes('INC-9999'))
  chk('unknown incident: the API 422 is shown on the field', (await p.getAttribute('#pregunta-incidente', 'aria-invalid')) === 'true')
  await p.click('.conv-opt > summary'); await p.fill('#conversacion', 'con espacios'); await p.fill('#pregunta-incidente', ''); await p.click('.composer .seg label:nth-child(1)'); await p.click('[data-testid=investigar]')
  chk('invalid conversation name refused before sending', (await p.getAttribute('#conversacion', 'aria-invalid')) === 'true')
  await axe(p, 'form errors'); await shot(p, 'errores-formulario')
  await close(p)
  const q = await open({ caso: 'f'.repeat(32) })
  chk('unknown case: 404 screen with a way back', (await q.textContent('h1')).includes('no tiene esta tarea')); await axe(q, '404'); await close(q)
}

// 7. Conversations: follow-up turn, and recovery of the whole conversation by id in another browser
{
  const conv = `qa-${Date.now().toString(36)}`
  let p = await open()
  await p.fill('#pregunta', S.lectura.pregunta); await p.fill('#pregunta-incidente', 'INC-1042')
  await p.click('.conv-opt > summary'); await p.fill('#conversacion', conv); await p.click('[data-testid=investigar]')
  await p.waitForSelector('[data-testid=turnos]')
  chk('follow-up is disabled while the turn runs', await p.isDisabled('#seguir'))
  await until(p, 'DONE')
  await p.fill('#seguir', '¿Qué paso conviene hacer primero?'); await p.click('[data-testid=seguir] [data-testid=investigar]')
  await p.waitForFunction(() => document.querySelector('[data-testid=turnos]')?.textContent.includes('turno 2 de 2'))
  await until(p, 'DONE')
  chk('follow-up creates turn 2 of the same conversation', (await p.textContent('[data-testid=turnos]')).includes(conv))
  await shot(p, 'conversacion-turno-2'); await axe(p, 'conversation turn 2')
  await close(p)
  p = await open()
  await p.click('.open-id > summary'); await p.fill('[data-testid=abrir-id]', conv); await p.click('.open-id button')
  await p.waitForSelector('[data-testid=turnos]')
  chk('open by conversation id in a fresh browser: both turns recovered', (await p.textContent('[data-testid=turnos]')).includes('turno 2 de 2'))
  await p.click('.brand'); await p.click('.open-id > summary'); await p.fill('[data-testid=abrir-id]', 'a'.repeat(32)); await p.click('.open-id button')
  await p.waitForFunction(() => document.querySelector('#abrir-err')?.textContent.includes('No existe'))
  chk('open by unknown job id: 404 said plainly', true)
  await close(p)
}

// 8. Service mode with the API down: labels, health, polling failure, lost POST
{
  const reg = JSON.stringify([{ job_id: ID.lectura, conversacion_id: null, pregunta: S.lectura.pregunta, creado_en: new Date().toISOString() }])
  const p = await open({ app: DOWN, init: `localStorage.setItem('devops-agent.workspace.registry.v1', ${JSON.stringify(reg)})` })
  chk('service mode: badge says Servicio, no demo strip', (await p.textContent('[data-testid=modo]')).includes('Servicio') && (await p.locator('[data-testid=franja-demo]').count()) === 0)
  chk('service mode: footer warns of the configured provider and cost', /proveedor de modelo configurado.*costo/s.test(await p.textContent('.foot')))
  chk('service mode: no scripted scenarios offered', (await p.textContent('.starts h2')).includes('Puntos de partida'))
  await p.waitForSelector('[data-testid=error-sondeo]', { timeout: 15000 })
  chk('API down: polling failure shown with retry', (await p.textContent('[data-testid=error-sondeo]')).includes('Reintentar'))
  await p.waitForFunction(() => document.querySelector('[data-testid=modo]')?.dataset.salud === 'unreachable', null, { timeout: 20000 })
  chk('API down: health says unreachable', true)
  await p.fill('#pregunta', 'Investiga INC-1042'); await p.click('[data-testid=investigar]')
  await p.waitForFunction(() => document.querySelector('#pregunta-err')?.textContent.includes('No llegó'), null, { timeout: 20000 })
  chk('API down: lost POST reported as unknown outcome, not retried', true)
  await axe(p, 'service mode, API down'); await shot(p, 'servicio-api-caida')
  await close(p)
}

// 8b. Provider failures and an idle worker pool. The harness cannot make its scripted model fail like a provider, so
// these responses are SUBSTITUTED in the browser (Playwright route) from real records of this run; they test how the
// page explains them, not the backend.
{
  const fake = 'f'.repeat(32), fake2 = 'e'.repeat(32)
  const failed = await get(ID.fallo), done = await get(ID.lectura)
  const authFail = { ...failed, job_id: fake, error: { tipo: 'LLMAuthenticationError', mensaje: 'Authentication failed for the configured provider.' } }
  const withErrors = { ...done, job_id: fake2, metricas: { ...done.metricas, segmentos: done.metricas.segmentos.map((x, i) => (i === 0 ? { ...x, errores_llm: 2 } : x)) } }
  const reg = JSON.stringify([fake, fake2].map((job_id) => ({ job_id, conversacion_id: null, pregunta: S.lectura.pregunta, creado_en: new Date().toISOString() })))
  const p = await open({ init: `localStorage.setItem('devops-agent.workspace.registry.v1', ${JSON.stringify(reg)})` })
  await p.route(`**/api/tasks/${fake}`, (r) => r.fulfill({ json: authFail }))
  await p.route(`**/api/tasks/${fake2}`, (r) => r.fulfill({ json: withErrors }))
  await p.route('**/api/health', (r) => r.fulfill({ json: { estado: 'ok', redis: true, en_cola: 1, workers_activos: 0 } }))
  await p.goto(`${APP}/#/caso/${fake}`); await p.waitForSelector('[data-testid=falla-proveedor]')
  const hint = await p.textContent('[data-testid=falla-proveedor]')
  chk('provider auth failure: explained as a server-side key problem, technical error kept apart', hint.includes('.env del servidor') && (await p.textContent('.broken')).includes('no un resultado del diagnóstico'))
  chk('provider auth failure: not offered as resumable', (await p.locator('text=No se puede reanudar').count()) === 1)
  await axe(p, 'provider failure'); await shot(p, 'falla-proveedor')
  await p.goto(`${APP}/#/caso/${fake2}`); await p.waitForSelector('[data-testid=errores-proveedor]')
  chk('provider errors during a finished run are reported', (await p.textContent('[data-testid=errores-proveedor]')).includes('2 llamadas al modelo'))
  // Approved, then the worker stopped while applying it: the backend re-applies the recorded decision on resume.
  const fake3 = 'd'.repeat(32), approved = await get(ID.hitl)
  const cutAfter = { ...approved, job_id: fake3, estado: 'FAILED', decision: { aprobado: true, operador: 'ana.sre', comentario: null, decidido_en: new Date().toISOString() }, error: { tipo: 'Cancelada', mensaje: 'El worker se detuvo durante la ejecución de la tarea; POST /tasks/{job_id}/resume la continúa desde su último checkpoint.' } }
  await p.route(`**/api/tasks/${fake3}`, (r) => r.fulfill({ json: cutAfter }))
  await p.evaluate((id) => { const k = 'devops-agent.workspace.registry.v1'; const r = JSON.parse(localStorage.getItem(k) || '[]'); r.push({ job_id: id, conversacion_id: null, pregunta: 'x', creado_en: new Date().toISOString() }); localStorage.setItem(k, JSON.stringify(r)) }, fake3)
  await p.goto(`${APP}/#/caso/${fake3}`); await p.waitForSelector('[data-testid=firma]')
  chk('failure after approval: signature kept and resume still offered', (await p.locator('[data-testid=reanudar]').count()) === 1 && (await p.textContent('[data-testid=firma]')).includes('se aplica sin volver a pedirla'))
  await axe(p, 'failure after approval'); await shot(p, 'corte-tras-aprobacion')
  await p.click('[data-testid=modo]'); await p.waitForSelector('[data-testid=sin-workers]', { timeout: 20000 })
  chk('no active workers: the page says queued tasks will not move and why', (await p.textContent('[data-testid=sin-workers]')).includes('no avanzarán'))
  await close(p)
}

// 9. Widths, phone decision dock, zoom
for (const w of [320, 390, 768, 1024, 1280, 1440, 1920]) {
  for (const caso of [undefined, ID.hitl, ID.lectura]) {
    const p = await open({ w, h: 860, caso, touch: w < 800 }); const o = await overflow(p)
    chk(`no overflow ${w}px ${caso ? (caso === ID.hitl ? 'hitl' : 'lectura') : 'home'}`, o.page <= 0 && !o.bad.length, o)
    if (!caso) { await p.click('.open-id > summary'); await p.click('.conv-opt > summary'); const o2 = await overflow(p); chk(`no overflow ${w}px home, disclosures open`, o2.page <= 0 && !o2.bad.length, o2); await p.click('.open-id > summary'); await p.click('.conv-opt > summary') }
    if (w === 390) await shot(p, `${caso ? (caso === ID.hitl ? 'hitl' : 'lectura') : 'home'}-telefono`)
    if (w === 390 && caso === ID.hitl) {
      const small = await p.evaluate(() => [...document.querySelectorAll('button, a, summary, input:not([type=radio])')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && !e.closest('.skip, .sr, [hidden]') && (r.height < 32 || r.width < 24) }).map((e) => `${e.textContent.slice(0, 24)} ${Math.round(e.getBoundingClientRect().height)}`))
      chk('phone: no target under 32 px', small.length === 0, small)
      const dock = p.locator('[data-testid=dock]'); chk('phone: dock shown while the decision is off screen', await dock.isVisible())
      await p.click('[data-testid=dock] button'); await p.waitForTimeout(400)
      chk('phone: dock leaves once the decision is visible', !(await dock.isVisible()) && (await p.isVisible('[data-testid=aprobar]')))
      await shot(p, 'decision-telefono'); await axe(p, 'phone decision')
    }
    await close(p)
  }
}
for (const caso of [undefined, ID.hitl]) { const p = await open({ w: 640, h: 400, caso }); const o = await overflow(p); chk(`zoom 200 % ${caso ? 'case' : 'home'}`, o.page <= 0 && !o.bad.length, o); await close(p) }

// 10. Motion: nothing plays on opening a finished case; replay is short; reduced motion plays nothing
{
  let p = await open({ caso: ID.lectura })
  chk('opening a finished case plays nothing', (await p.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length)) === 0)
  await p.click('.replay'); await p.waitForTimeout(60)
  const m = await p.evaluate(() => { const a = document.getAnimations(); return { n: a.length, end: Math.max(0, ...a.map((x) => x.effect.getComputedTiming().endTime)) } })
  R.measures.weave = m; chk('the joining ends in 1.75 s or less', m.n > 0 && m.end <= 1750, m)
  await close(p)
  p = await open({ caso: ID.lectura, rm: 'reduce' }); await p.click('.replay'); await p.waitForTimeout(40)
  chk('reduced motion: no animation', (await p.evaluate(() => document.getAnimations().length)) === 0); await close(p)
}

chk('no console errors', errors.length === 0, errors)
chk('no off-origin requests', offsite.length === 0, offsite)
R.summary = { total: R.checks.length, failed: R.checks.filter((c) => !c.ok).length }
writeFileSync(join(shots, 'results.json'), JSON.stringify(R, null, 1))
console.log(`\n${R.summary.total - R.summary.failed}/${R.summary.total} passed`)
await browser.close()
process.exit(R.summary.failed ? 1 : 0)
