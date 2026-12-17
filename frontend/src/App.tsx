import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api, buildCases, useWorkspace, type Case, type HealthState, type JobView, type Solicitud, type Trabajo } from './ui/contract'
import { CaseView } from './ui/CaseView'
import { SIN_WORKERS, errText } from './ui/errors'
import { Home, type Draft } from './ui/Home'
import { Icon } from './ui/icons'
import { MODO, useModo, type Modo } from './ui/mode'
import { Facts, ProviderSetup } from './ui/Provider'
import { phraseOf } from './ui/reading'

type Theme = 'claro' | 'oscuro'
const THEME_KEY = 'devops-agent.workspace.tema'
const routeOf = () => /^#\/caso\/([0-9a-f]{32})$/.exec(window.location.hash)?.[1] ?? null

function firstTheme(): Theme {
  const q = new URLSearchParams(window.location.search).get('tema')
  if (q === 'claro' || q === 'oscuro') return q
  try {
    const s = localStorage.getItem(THEME_KEY)
    if (s === 'claro' || s === 'oscuro') return s
  } catch { /* no storage */ }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'oscuro' : 'claro'
}

/** The turn a case points to: the one waiting for a person, else the last one. */
export const focusOf = (c: Case): JobView => c.turns.find((j) => j.trabajo?.estado === 'WAITING_APPROVAL') ?? c.last

type Opening = { id: string; state: 'loading' | 'missing' | 'error'; msg?: string } | null

export default function App() {
  const ws = useWorkspace()
  const modo = useModo()
  const cases = useMemo(() => buildCases(ws.jobs), [ws.jobs])
  const [route, setRoute] = useState(routeOf)
  const [theme, setTheme] = useState<Theme>(firstTheme)
  const [live, setLive] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [woven, setWoven] = useState<string | null>(null)
  const [sysOpen, setSysOpen] = useState(false)
  const [opening, setOpening] = useState<Opening>(null)
  const main = useRef<HTMLElement>(null)
  const sysBtn = useRef<HTMLButtonElement>(null)

  const waiting = ws.jobs.filter((j) => j.trabajo?.estado === 'WAITING_APPROVAL')
  const job = route ? ws.jobs.find((j) => j.entry.job_id === route) : undefined
  const theCase = route ? cases.find((c) => c.turns.some((j) => j.entry.job_id === route)) : undefined
  const current = job?.trabajo ?? undefined

  useEffect(() => {
    const on = () => { setRoute(routeOf()); window.scrollTo(0, 0) }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const firstRoute = useRef(true)
  useEffect(() => {
    if (firstRoute.current) { firstRoute.current = false; return }
    main.current?.focus({ preventScroll: true })
  }, [route])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'oscuro' ? '#0E2C2F' : '#E4ECEA')
  }, [theme])
  useEffect(() => {
    document.title = `${waiting.length ? `(${waiting.length}) ` : ''}${current ? `${phraseOf(current)}: ` : ''}DevOps Agent`
  }, [waiting.length, current])

  // A case opened by link that this browser does not know yet: ask the API once (GET, safe to repeat by hand).
  const openJob = useCallback(async (id: string) => {
    setOpening({ id, state: 'loading' })
    try {
      const t = await api.getTask(id)
      ws.addEntries([{ job_id: t.job_id, conversacion_id: t.solicitud.conversacion_id ?? null, pregunta: t.solicitud.pregunta, creado_en: t.creado_en }])
      ws.setSnap(t.job_id, { trabajo: t, notFound: false })
      setOpening(null)
    } catch (e) {
      setOpening(e instanceof ApiError && e.status === 404 ? { id, state: 'missing' } : { id, state: 'error', msg: errText(e) })
    }
  }, [ws])
  useEffect(() => {
    if (route && !ws.entries.some((e) => e.job_id === route) && opening?.id !== route) void openJob(route)
    if (!route && opening) setOpening(null)
  }, [route, ws.entries, opening, openJob])

  // Announce what changed while the person was looking, and weave the threads once when the answer arrives.
  const prev = useRef(new Map<string, string>())
  useEffect(() => {
    for (const j of ws.jobs) {
      const t = j.trabajo
      if (!t) continue
      const before = prev.current.get(t.job_id)
      if (before && before !== t.estado) {
        if (before === 'RUNNING' && (t.resultado || t.aprobacion) && !t.decision) setWoven(t.job_id)
        if (!['PENDING', 'RUNNING'].includes(t.estado)) setLive(`${phraseOf(t)}. ${t.solicitud.incidente ?? ''}`)
      }
      prev.current.set(t.job_id, t.estado)
    }
  }, [ws.jobs])

  const go = useCallback((id: string | null) => { window.location.hash = id ? `#/caso/${id}` : '#/' }, [])
  const put = useCallback((t: Trabajo) => ws.setSnap(t.job_id, { trabajo: t, notFound: false }), [ws])
  const refresh = useCallback(async (id: string) => { await ws.fetchOne(id).catch(() => undefined) }, [ws])

  /** POST /tasks once. Errors go back to the form that sent it; nothing is retried. */
  const submit = useCallback(async (s: Solicitud) => {
    const r = await api.createTask(s)
    ws.addEntries([{ job_id: r.job_id, conversacion_id: s.conversacion_id ?? null, pregunta: s.pregunta, creado_en: r.creado_en }])
    go(r.job_id)
    void ws.fetchOne(r.job_id).catch(() => undefined)
  }, [ws, go])

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && sysOpen) { setSysOpen(false); sysBtn.current?.focus(); return }
      const el = e.target as HTMLElement
      if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return
      if (e.key === '/' || e.key === 'n' || e.key === 'N') {
        e.preventDefault()
        const focus = () => document.getElementById('pregunta')?.focus()
        if (routeOf()) { go(null); window.setTimeout(focus, 60) } else focus()
      } else if ((e.key === 'd' || e.key === 'D') && waiting[0]) {
        const id = waiting[0].entry.job_id
        if (routeOf() !== id) go(id)
        window.setTimeout(() => document.getElementById('decision')?.focus(), 60)
      }
    }
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  }, [waiting, go, sysOpen])

  return (
    <>
      <a className="skip" href="#contenido" onClick={(e) => { e.preventDefault(); main.current?.focus() }}>Ir al contenido</a>
      <header className="top">
        <a className="brand" href="#/" aria-current={route ? undefined : 'page'}>
          <svg width="30" height="20" viewBox="0 0 30 20" fill="none" strokeWidth="3" aria-hidden="true">
            <path d="M1 4h7.5a3 3 0 013 3 3 3 0 003 3H19" stroke="var(--hilo-1)" />
            <path d="M1 16h7.5a3 3 0 003-3 3 3 0 013-3H19" stroke="var(--hilo-2)" />
            <circle cx="24.5" cy="10" r="4" stroke="var(--persona-line)" />
          </svg>
          <span className="brand-name">DevOps Agent</span>
        </a>
        <div className="top-end">
          {waiting.length ? (
            <a className="waiting" href={`#/caso/${waiting[0]!.entry.job_id}`} data-testid="pendientes">
              {waiting.length} {waiting.length === 1 ? 'decisión' : 'decisiones'} <span className="wide-only">{waiting.length === 1 ? 'te espera' : 'te esperan'}</span>
            </a>
          ) : null}
          <div className="sys">
            <button type="button" ref={sysBtn} className="mode-btn" data-modo={modo} data-salud={ws.health.kind} aria-expanded={sysOpen} aria-controls="sistema" data-testid="modo"
              onClick={() => { setSysOpen(!sysOpen); void ws.checkHealth() }}>
              <i className="dot" aria-hidden="true" />
              <span className="mode-long">{MODO[modo].corta}</span>
              <span className="mode-short" aria-hidden="true">{MODO[modo].mini}</span>
              <span className="sr"><span className="mode-short-sr">{MODO[modo].corta}</span>. {healthWord(ws.health)}. Ver detalles del sistema</span>
            </button>
            <SystemPanel open={sysOpen} modo={modo} health={ws.health} />
          </div>
          <button type="button" className="icon-btn" aria-label={theme === 'oscuro' ? 'Usar tema claro' : 'Usar tema oscuro'} onClick={() => {
            const t: Theme = theme === 'oscuro' ? 'claro' : 'oscuro'
            setTheme(t)
            try { localStorage.setItem(THEME_KEY, t) } catch { /* no storage */ }
          }}>
            <Icon name={theme === 'oscuro' ? 'sun' : 'moon'} size={20} />
          </button>
        </div>
      </header>
      <main id="contenido" ref={main} tabIndex={-1}>
        {modo === 'demo' ? (
          <div className="mode-strip" data-testid="franja-demo">
            <p>
              <b>Demostración.</b> Responde un modelo simulado con guion fijo: sin credenciales ni costo. El mismo servicio
              funciona con un proveedor real (OpenAI o Anthropic) configurado en el backend, sin cambiar código.
            </p>
            <ProviderSetup id="franja" />
          </div>
        ) : modo === 'desconocido' ? (
          <p className="mode-strip warn" data-testid="franja-desconocido">
            <b>Modo sin confirmar.</b> {MODO.desconocido.detalle}
          </p>
        ) : null}
        {ws.pollError ? (
          <div className="poll-err" role="status" data-testid="error-sondeo">
            <Icon name="alert" />
            <span>No se pudo actualizar el estado de los casos. Reintento automático en {Math.round(ws.pollError.retryInMs / 1000)} s. Lo que ves puede estar desactualizado.</span>
            <button type="button" className="btn small" onClick={() => void ws.retryNow()}>Reintentar ahora</button>
          </div>
        ) : null}
        {route ? (
          current && theCase ? (
            <CaseView
              key={route}
              t={current}
              c={theCase}
              modo={modo}
              workers={ws.health.kind === 'ok' || ws.health.kind === 'degradado' ? ws.health.salud.workers_activos : undefined}
              weave={woven === route}
              onPut={put}
              onRefresh={refresh}
              onSubmit={submit}
              onAskAction={(d) => { setDraft(d); go(null) }}
            />
          ) : job?.notFound || opening?.state === 'missing' ? (
            <section className="missing" data-testid="no-existe">
              <h1>La API no tiene esta tarea</h1>
              <p>Respondió 404. Quizá el servicio se reinició con un almacén vacío: con la demostración, los casos viven solo en memoria. La lista de este navegador no es estado del servidor.</p>
              <div className="actions">
                {job ? <button type="button" className="btn" onClick={() => { ws.forget(job.entry.job_id); go(null) }}>Quitar de la lista local</button> : null}
                <a className="btn" href="#/">Ver los casos</a>
              </div>
            </section>
          ) : opening?.state === 'error' ? (
            <section className="missing" role="alert">
              <h1>No se pudo abrir el caso</h1>
              <p>{opening.msg}</p>
              <div className="actions">
                <button type="button" className="btn" onClick={() => void openJob(opening.id)}>Reintentar</button>
                <a className="btn" href="#/">Ver los casos</a>
              </div>
            </section>
          ) : (
            <section className="missing" aria-busy="true">
              <h1>Abriendo el caso…</h1>
              <p className="note">Leyendo GET /tasks/{route}.</p>
            </section>
          )
        ) : (
          <Home cases={cases} modo={modo} ws={ws} draft={draft} onDraftUsed={() => setDraft(null)} onSubmit={submit} onOpened={go} />
        )}
      </main>

      <footer className="foot">
        <p>
          <strong>{MODO[modo].etiqueta}.</strong> {MODO[modo].detalle} Toda acción es simulada: ningún comando se ejecuta en ningún sistema.
        </p>
        <p className="note">Atajos: <kbd>/</kbd> nueva pregunta, <kbd>D</kbd> decisión pendiente, <kbd>Esc</kbd> cierra la confirmación.</p>
      </footer>
      <div className="sr" role="status" aria-live="polite" data-testid="live">{live}</div>
    </>
  )
}

function healthWord(h: HealthState): string {
  return h.kind === 'ok' ? 'Servicio disponible' : h.kind === 'degradado' ? 'Servicio degradado' : h.kind === 'unreachable' ? 'API sin respuesta' : 'Comprobando el servicio'
}

function SystemPanel({ open, modo, health }: { open: boolean; modo: Modo; health: HealthState }) {
  return (
    <div className="sys-pop" id="sistema" role="region" aria-label="Sistema" hidden={!open} data-testid="sistema">
      <h2>{MODO[modo].etiqueta}</h2>
      <Facts modo={modo} />
      <ProviderSetup id="sistema" />
      <h3>{healthWord(health)}</h3>
      {health.kind === 'ok' || health.kind === 'degradado' ? (
        <dl className="kv">
          <dt>Redis</dt>
          <dd>{health.salud.redis ? 'disponible' : 'caído'}</dd>
          <dt>En cola</dt>
          <dd>{health.salud.en_cola ?? 'sin dato'}</dd>
          <dt>Workers activos</dt>
          <dd>{health.salud.workers_activos ?? 'sin dato'}</dd>
        </dl>
      ) : null}
      {(health.kind === 'ok' || health.kind === 'degradado') && health.salud.workers_activos === 0 ? (
        <p className="warn-note" data-testid="sin-workers">{SIN_WORKERS}</p>
      ) : null}
      {health.kind === 'unreachable' ? (
        <p>No se puede contactar la API. Las investigaciones nuevas no se enviarán hasta que vuelva.</p>
      ) : null}
      <p className="note">
        La API no ofrece autenticación (el operador es texto libre), listado de tareas, cancelación, transmisión en vivo ni
        el texto de los fragmentos de runbook: esta interfaz tampoco.
      </p>
      <p className="note">GET /health, cada 15 s. Las trazas viven en el Phoenix local cuando el stack lo incluye; aquí solo se muestran sus ids.</p>
    </div>
  )
}
