import { useEffect, useRef, useState } from 'react'
import { ApiError, CONVERSACION_ID_RE, JOB_ID_RE, api, type AccionId, type Case, type JobView, type Solicitud, type Trabajo, type Workspace } from './contract'
import { errText } from './errors'
import { Icon } from './icons'
import type { Modo } from './mode'
import { ACCION, ESTACIONES, STOP, answerOf, incidentOf, phraseOf, reachOf, read, since, sourcesOf, type Reach } from './reading'
import { useNow } from './useNow'

export interface Draft { pregunta: string; incidente: string; accion: '' | AccionId }

interface Start { titulo: string; detalle: string; d: Draft }

/** Starting points that the scripted demo answers deterministically (tests/frontend_harness.py). */
const DEMO: Start[] = [
  { titulo: 'Reinicio que necesita tu aprobación', detalle: 'INC-1038: el validador aprueba y la política (R4) te pide decidir', d: { pregunta: 'Investiga INC-1038 hasta la causa raíz y propón reiniciar el despliegue si corresponde.', incidente: 'INC-1038', accion: 'reiniciar_despliegue' } },
  { titulo: 'Causa raíz, solo lectura', detalle: 'INC-1042: diagnóstico validado, nada que decidir', d: { pregunta: 'Investiga INC-1042 hasta la causa raíz y propón los pasos a seguir, con referencias.', incidente: 'INC-1042', accion: '' } },
  { titulo: 'Anotar sin pedir permiso', detalle: 'INC-1042: acción de bajo riesgo (R5), efecto simulado', d: { pregunta: 'Investiga INC-1042 y anota el diagnóstico en el incidente.', incidente: 'INC-1042', accion: 'anotar_incidente' } },
  { titulo: 'Evidencia que no alcanza', detalle: 'INC-1060: ningún runbook cubre el síntoma', d: { pregunta: 'Investiga INC-1060 y propón revertir el despliegue si corresponde.', incidente: 'INC-1060', accion: 'rollback_despliegue' } },
  { titulo: 'El validador rechaza', detalle: 'El guion parafrasea la evidencia y el validador lo detecta', d: { pregunta: 'Investiga INC-1042 hasta la causa raíz. [simular:no_validada]', incidente: '', accion: '' } },
  { titulo: 'Ejecución interrumpida', detalle: 'El entorno detiene el worker; luego puedes reanudar', d: { pregunta: 'Investiga INC-1038 hasta la causa raíz. [simular:interrupcion]', incidente: '', accion: '' } },
]
/** With the configured service the answer depends on the provider: no outcome is promised. */
const SERVICIO: Start[] = [
  { titulo: 'Reinicio con aprobación', detalle: 'INC-1038, si se valida espera tu decisión', d: DEMO[0]!.d },
  { titulo: 'Diagnóstico de solo lectura', detalle: 'INC-1042, causa y pasos sin acciones', d: DEMO[1]!.d },
  { titulo: 'Reversión de un despliegue', detalle: 'INC-1051, orders-api', d: { pregunta: 'Investiga INC-1051 y propón revertir el despliegue de orders-api si corresponde.', incidente: 'INC-1051', accion: 'rollback_despliegue' } },
]

export function Home(p: {
  cases: Case[]
  modo: Modo
  ws: Workspace
  draft: Draft | null
  onDraftUsed: () => void
  onSubmit: (s: Solicitud) => Promise<void>
  onOpened: (jobId: string) => void
}) {
  const [d, setD] = useState<Draft>(p.draft ?? { pregunta: '', incidente: '', accion: '' })
  const q = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (p.draft) { p.onDraftUsed(); q.current?.focus() } }, [])
  const starts = p.modo === 'demo' ? DEMO : SERVICIO
  return (
    <div className="home">
      <section className="ask">
        <h1>¿Qué incidente investigamos?</h1>
        <Composer d={d} set={setD} field={q} onSubmit={p.onSubmit} />
        <div className="starts">
          <h2>{p.modo === 'demo' ? 'Escenarios de la demostración' : 'Puntos de partida'}</h2>
          {p.modo === 'demo' ? <p className="note">Cada uno termina siempre igual: el guion de prueba es fijo.</p> : null}
          <ul>
            {starts.map((s) => (
              <li key={s.titulo}>
                <button type="button" data-testid="escenario" onClick={() => { setD(s.d); q.current?.focus() }}>
                  <b>{s.titulo}</b>
                  <span>{s.detalle}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </section>
      <Board cases={p.cases} offline={!!p.ws.pollError} />
      <OpenById ws={p.ws} onOpened={p.onOpened} />
    </div>
  )
}

const OPTIONS: ['' | AccionId, string][] = [['', 'Solo investigar'], ['anotar_incidente', 'Anotar'], ['reiniciar_despliegue', 'Reiniciar'], ['rollback_despliegue', 'Revertir']]

export function Composer({ d, set, field, onSubmit, conv, disabled, hint }: {
  d: Draft
  set: (d: Draft) => void
  field: React.RefObject<HTMLTextAreaElement | null>
  onSubmit: (s: Solicitud) => Promise<void>
  /** Fixed conversation of a follow-up turn. Undefined on the home page, where it is optional. */
  conv?: string
  disabled?: boolean
  hint?: string
}) {
  const [err, setErr] = useState<{ on: 'pregunta' | 'incidente' | 'conversacion' | 'general'; msg: string } | null>(null)
  const [sending, setSending] = useState(false)
  const [cid, setCid] = useState('')
  const lock = useRef(false)
  const inc = useRef<HTMLInputElement>(null)
  const convRef = useRef<HTMLInputElement>(null)
  const id = conv ? 'seguir' : 'pregunta'
  const send = async () => {
    if (lock.current || disabled) return // one POST per action, even on a double click
    const pregunta = d.pregunta.trim()
    const incidente = d.incidente.trim().toUpperCase()
    const conversacion = conv ?? cid.trim()
    if (!pregunta) { setErr({ on: 'pregunta', msg: 'Escribe qué quieres investigar.' }); field.current?.focus(); return }
    if (incidente && !/^INC-\d{4}$/.test(incidente)) { setErr({ on: 'incidente', msg: 'Usa el formato INC-0000.' }); inc.current?.focus(); return }
    if (d.accion && !incidente) { setErr({ on: 'incidente', msg: 'Indica sobre qué incidente actuaría.' }); inc.current?.focus(); return }
    if (conversacion && !CONVERSACION_ID_RE.test(conversacion)) { setErr({ on: 'conversacion', msg: 'Usa letras, números, punto, guion o guion bajo, sin espacios (hasta 64).' }); convRef.current?.focus(); return }
    setErr(null)
    lock.current = true
    setSending(true)
    try {
      await onSubmit({ pregunta, incidente: incidente || null, accion: d.accion || null, conversacion_id: conversacion || null })
      if (conv) set({ pregunta: '', incidente: d.incidente, accion: '' })
    } catch (e) {
      if (e instanceof ApiError && e.status === 422 && /incidente/i.test(e.detail)) { setErr({ on: 'incidente', msg: `${e.detail}.` }); inc.current?.focus() }
      else if (e instanceof ApiError && e.status === 409) setErr({ on: 'general', msg: 'Esta conversación tiene un turno sin terminar. Espera a que termine o decide la acción pendiente.' })
      else setErr({ on: 'general', msg: errText(e) })
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  const described = err ? `${id}-err` : hint ? `${id}-hint` : undefined
  return (
    <form className="composer" noValidate onSubmit={(e) => { e.preventDefault(); void send() }} data-testid={conv ? 'seguir' : 'nueva'}>
      <label htmlFor={id} className={conv ? undefined : 'sr'}>{conv ? 'Nueva pregunta en esta conversación' : 'Pregunta para el agente'}</label>
      {hint ? <p className="note" id={`${id}-hint`}>{hint}</p> : null}
      <textarea id={id} name="pregunta" ref={field} rows={conv ? 2 : 3} maxLength={2000} disabled={disabled}
        placeholder={conv ? 'Pide un detalle, otra acción o una aclaración…' : 'Describe qué pasa o nombra un incidente, por ejemplo INC-1038…'} value={d.pregunta}
        aria-invalid={err?.on === 'pregunta' || undefined} aria-describedby={described}
        onChange={(e) => set({ ...d, pregunta: e.target.value })}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } }} />
      <div className="composer-row">
        <div className="inc">
          <label htmlFor={`${id}-incidente`}>Incidente</label>
          <input id={`${id}-incidente`} name="incidente" ref={inc} value={d.incidente} placeholder="INC-0000" autoComplete="off" spellCheck={false} autoCapitalize="characters" maxLength={8} disabled={disabled}
            aria-invalid={err?.on === 'incidente' || undefined} aria-describedby={err ? `${id}-err` : undefined}
            onChange={(e) => set({ ...d, incidente: e.target.value })} />
        </div>
        <fieldset className="acts" disabled={disabled}>
          <legend>Si se confirma la causa</legend>
          <div className="seg">
            {OPTIONS.map(([v, label]) => (
              <label key={v}>
                <input type="radio" name={`${id}-accion`} value={v} checked={d.accion === v} onChange={() => set({ ...d, accion: v })} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <button type="submit" className="btn primary" aria-disabled={sending || disabled || undefined} data-testid="investigar">{sending ? 'Enviando…' : conv ? 'Preguntar' : 'Investigar'}</button>
      </div>
      {conv ? null : (
        <details className="conv-opt" open={err?.on === 'conversacion' || undefined}>
          <summary>Guardar como conversación</summary>
          <div className="field">
            <label htmlFor="conversacion">Nombre de la conversación (opcional)</label>
            <input id="conversacion" name="conversacion" ref={convRef} value={cid} maxLength={64} placeholder="guardia-inc-1038" autoComplete="off" spellCheck={false} autoCapitalize="none"
              aria-invalid={err?.on === 'conversacion' || undefined} aria-describedby="conversacion-ayuda" onChange={(e) => setCid(e.target.value)} />
            <p className="note" id="conversacion-ayuda">Con un nombre, podrás hacer preguntas de seguimiento y el agente recibe el contexto de los turnos anteriores.</p>
          </div>
        </details>
      )}
      <p className={`consequence${err ? ' err' : ''}`} id={`${id}-err`} role={err ? 'alert' : undefined}>
        {err ? <><Icon name="alert" /> {err.msg}</> : d.accion ? ACCION[d.accion].consecuencia : 'El agente lee el registro y los runbooks. No propone tocar nada.'}
      </p>
    </form>
  )
}

/* The board: every case is a cable, and it stops where the case stopped. */
function Board({ cases, offline }: { cases: Case[]; offline: boolean }) {
  const now = useNow(true, 5000)
  if (!cases.length)
    return (
      <section className="board empty" aria-labelledby="casos">
        <h2 id="casos">Casos en este navegador</h2>
        <p>Todavía no hay casos. Cuando investigues uno, aquí verás hasta dónde llegó y cuáles esperan tu decisión.</p>
      </section>
    )
  return (
    <section className="board" aria-labelledby="casos">
      <div className="board-head">
        <div>
          <h2 id="casos">Tus casos</h2>
          <p className="note">La lista vive en este navegador; el estado de cada caso se lee de la API.</p>
        </div>
        <ol className="stations" aria-hidden="true">
          {ESTACIONES.map((e, i) => <li key={e} className={i === 4 ? 'you' : ''}>{e}</li>)}
        </ol>
        <p className="note">Cada hilo es una fuente. Se detiene donde se detuvo el caso.</p>
      </div>
      <ul className="rows">
        {cases.map((c) => {
          const j = c.turns.find((x) => x.trabajo?.estado === 'WAITING_APPROVAL') ?? c.last
          return j.trabajo ? <Row key={c.key} t={j.trabajo} c={c} now={now} /> : <Placeholder key={c.key} j={j} c={c} offline={offline} />
        })}
      </ul>
    </section>
  )
}

const CAP: Partial<Record<Reach, 'check' | 'cross' | 'break'>> = { efecto: 'check', lectura: 'check', rechazado_validador: 'cross', cortado: 'cross', roto: 'break' }

function convNote(c: Case): string | null {
  return c.conv ? `Conversación ${c.key}, ${c.turns.length === 1 ? '1 turno' : `${c.turns.length} turnos`}` : null
}

function Row({ t, c, now }: { t: Trabajo; c: Case; now: number }) {
  const reach = reachOf(t)
  const { claims } = read(answerOf(t))
  const src = sourcesOf(t, claims)
  const acc = t.solicitud.accion
  const stop = STOP[reach]
  const lanes = src.length ? src.slice(0, 5) : [{ id: 'x', hue: 0 as const }]
  const conv = convNote(c)
  return (
    <li>
      <a className="row" href={`#/caso/${t.job_id}`} data-reach={reach} data-testid="caso">
        <span className="row-id">
          <b>{incidentOf(t) || 'Consulta'}, {acc ? ACCION[acc].verbo.toLowerCase() : 'investigar'}</b>
          <span className="what">{t.aprobacion?.hechos_del_incidente.titulo ?? t.solicitud.pregunta}</span>
          {conv ? <span className="what conv-tag" translate="no">{conv}</span> : null}
        </span>
        <span className="track" aria-hidden="true" style={{ ['--stop' as string]: stop }}>
          {ESTACIONES.map((e, i) => <i key={e} className={`st${i === 4 ? ' you' : ''}`} />)}
          <span className="cable">
            {lanes.map((s) => <i key={s.id} data-hue={s.hue} />)}
          </span>
          <span className="cap">{CAP[reach] ? <Icon name={CAP[reach]!} size={16} /> : null}</span>
        </span>
        <span className="row-state">
          <b>{phraseOf(t)}</b>
          <span>{since(t.actualizado_en, now)}</span>
        </span>
      </a>
    </li>
  )
}

function Placeholder({ j, c, offline }: { j: JobView; c: Case; offline: boolean }) {
  return (
    <li>
      <a className="row" href={`#/caso/${j.entry.job_id}`} data-reach={j.notFound ? 'roto' : 'tendido'} data-testid="caso">
        <span className="row-id">
          <b>{/INC-\d{4}/.exec(j.entry.pregunta)?.[0] ?? 'Consulta'}</b>
          <span className="what">{j.entry.pregunta}</span>
          {convNote(c) ? <span className="what conv-tag" translate="no">{convNote(c)}</span> : null}
        </span>
        <span className="track" aria-hidden="true" style={{ ['--stop' as string]: -1 }} />
        <span className="row-state">
          <b>{j.notFound ? 'La API ya no la tiene' : offline ? 'Estado desconocido: la API no responde' : 'Leyendo el estado…'}</b>
        </span>
      </a>
    </li>
  )
}

/** Recovers a task or a whole conversation created elsewhere (another browser, the CLI, a colleague). */
function OpenById({ ws, onOpened }: { ws: Workspace; onOpened: (jobId: string) => void }) {
  const [v, setV] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const go = async () => {
    const id = v.trim()
    if (busy || !id) return
    if (!JOB_ID_RE.test(id) && !CONVERSACION_ID_RE.test(id)) { setMsg('Usa un job_id (32 caracteres hexadecimales) o el nombre de una conversación.'); return }
    setBusy(true)
    setMsg(null)
    try {
      if (JOB_ID_RE.test(id)) {
        const t = await api.getTask(id)
        ws.addEntries([{ job_id: t.job_id, conversacion_id: t.solicitud.conversacion_id ?? null, pregunta: t.solicitud.pregunta, creado_en: t.creado_en }])
        ws.setSnap(t.job_id, { trabajo: t, notFound: false })
        onOpened(t.job_id)
      } else {
        const c = await api.getConversation(id)
        // The summary carries no creation time: keep the turn order with spaced local timestamps.
        const base = Date.now() - c.turnos.length * 1000
        ws.addEntries(c.turnos.map((tu, i) => ({ job_id: tu.job_id, conversacion_id: c.conversacion_id, pregunta: tu.pregunta, creado_en: new Date(base + i * 1000).toISOString() })))
        for (const tu of c.turnos) void ws.fetchOne(tu.job_id).catch(() => undefined)
        const last = c.turnos[c.turnos.length - 1]
        if (last) onOpened(last.job_id)
        else setMsg('La conversación existe pero no tiene turnos.')
      }
      setV('')
    } catch (e) {
      setMsg(e instanceof ApiError && e.status === 404 ? 'No existe en la API.' : errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="open-id">
      <summary>Abrir un caso por su id</summary>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void go() }}>
        <label htmlFor="abrir">job_id o nombre de la conversación</label>
        <div className="open-row">
          <input id="abrir" value={v} onChange={(e) => setV(e.target.value)} spellCheck={false} autoComplete="off" maxLength={64} aria-describedby="abrir-ayuda abrir-err" data-testid="abrir-id" translate="no" />
          <button type="submit" className="btn" aria-disabled={busy || undefined}>{busy ? 'Abriendo…' : 'Abrir'}</button>
        </div>
        <p className="note" id="abrir-ayuda">Recupera una tarea o una conversación creada fuera de este navegador.</p>
        <p className="err" id="abrir-err" role={msg ? 'alert' : undefined}>{msg ? <><Icon name="alert" /> {msg}</> : null}</p>
      </form>
    </details>
  )
}
