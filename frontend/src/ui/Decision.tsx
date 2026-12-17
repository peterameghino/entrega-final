// The sheet that hangs from the last station: what the person has to decide, or what happened.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ApiError, MAX_COMENTARIO, OPERADOR_RE, OutcomeUnknownError, api, type Trabajo } from './contract'
import { errText } from './errors'
import type { Draft } from './Home'
import { Icon } from './icons'
import { ACCION, ESTADO, TIPO, clock, figuresOf, isResumable, objectionText, proposalOf, since, tipoOf, type Claim, type Reach, type Source } from './reading'
import { useNow } from './useNow'

interface Props {
  t: Trabajo
  reach: Reach
  /** A later turn of the same conversation exists: this one can no longer be resumed. */
  superseded: boolean
  claims: Claim[]
  sources: Source[]
  onPut: (t: Trabajo) => void
  onRefresh: (id: string) => Promise<void>
  onAskAction: (d: Draft) => void
}

export function Decision(p: Props) {
  const { t, reach } = p
  if (reach === 'abierto') return <Ask {...p} />
  // A run can fail after the decision (the worker stops while applying it): the signature stays, and resuming is still
  // offered, because the backend re-applies the recorded decision from the checkpoint.
  if (reach === 'roto')
    return t.decision ? (
      <>
        <Signed t={t} />
        <Broken {...p} />
      </>
    ) : (
      <Broken {...p} />
    )
  if (t.decision) return <Signed t={t} />
  if (reach === 'tendido')
    return (
      <div className="decision idle">
        <h2>{t.solicitud.accion ? ACCION[t.solicitud.accion].nombre : 'Solo investigar'}</h2>
        <p>{t.solicitud.accion ? ACCION[t.solicitud.accion].consecuencia : 'No pediste ninguna acción. El resultado será un diagnóstico con sus pasos.'}</p>
      </div>
    )
  const inc = t.solicitud.incidente ?? /INC-\d{4}/.exec(t.solicitud.pregunta)?.[0] ?? ''
  const efecto = t.resultado?.accion?.efecto
  if (efecto)
    return (
      <div className="decision done" data-testid="resultado-accion">
        <h2>Incidente anotado</h2>
        <p>Es de bajo riesgo: no toca ningún servicio, así que no hizo falta tu aprobación.</p>
        <Command text={efecto.comando_simulado} ran />
      </div>
    )
  const tipo = tipoOf(t) ?? 'fallo'
  const objection = p.claims.find((c) => c.kind === 'objecion')
  if (reach === 'lectura')
    return (
      <div className="decision done" data-testid="resultado-accion">
        <h2>Diagnóstico listo para usar</h2>
        <p>{TIPO.validada.detalle} No pediste ninguna acción, así que nada cambió.</p>
        {inc ? <button type="button" className="btn" onClick={() => p.onAskAction({ pregunta: `Investiga ${inc} hasta la causa raíz y propón reiniciar el despliegue si corresponde.`, incidente: inc, accion: 'reiniciar_despliegue' })}>Pedir una acción sobre {inc}</button> : null}
      </div>
    )
  return (
    <div className="decision done" data-testid="resultado-accion">
      <h2>{TIPO[tipo].titulo}</h2>
      <p>{TIPO[tipo].detalle}</p>
      {tipo === 'no_validada' && objection ? <p><b>Primera objeción:</b> {objectionText(objection.text)}</p> : null}
      {t.solicitud.accion ? <p><b>{ACCION[t.solicitud.accion].nombre}: no se propuso.</b> Sin un diagnóstico validado, la política no deja avanzar ninguna acción.</p> : <p>No pediste ninguna acción, así que nada cambió.</p>}
      <button type="button" className="btn" onClick={() => p.onAskAction({ pregunta: t.solicitud.pregunta, incidente: t.solicitud.incidente ?? '', accion: t.solicitud.accion ?? '' })}>Ajustar la pregunta</button>
    </div>
  )
}

function Command({ text, ran }: { text: string; ran?: boolean }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="command">
      <p>{ran ? 'Efecto simulado, no se ejecutó en ningún sistema:' : 'Comando simulado, nunca se ejecuta:'}</p>
      <div>
        <code translate="no">{text}</code>
        <button type="button" className="icon-btn" aria-label={copied ? 'Comando copiado' : 'Copiar comando'} onClick={() => void navigator.clipboard?.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500) }, () => undefined)}>
          <Icon name={copied ? 'check' : 'copy'} />
        </button>
      </div>
    </div>
  )
}

const OP_KEY = 'devops-agent.workspace.operator'

function Ask({ t, claims, sources, onPut, onRefresh }: Props) {
  const ap = t.aprobacion!
  const a = ap.accion_propuesta
  const now = useNow(true)
  const [mode, setMode] = useState<'aprobar' | 'rechazar' | null>(null)
  const [op, setOp] = useState(() => { try { return sessionStorage.getItem(OP_KEY) ?? '' } catch { return '' } })
  const [cm, setCm] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [stale, setStale] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [offscreen, setOffscreen] = useState(false)
  const lock = useRef(false)
  const opRef = useRef<HTMLInputElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const figs = figuresOf(t, claims, sources)
  const waited = since(t.esperando_desde ?? t.actualizado_en, now)
  const limits = claims.filter((c) => c.kind === 'limite')
  const verbo = ACCION[a.accion].verbo

  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (mode) opRef.current?.focus()
    else if (wasOpen.current) actions.current?.querySelector('button')?.focus()
    wasOpen.current = mode !== null
  }, [mode])
  useEffect(() => {
    const el = actions.current
    if (!el) { setOffscreen(false); return }
    const io = new IntersectionObserver(([e]) => setOffscreen(!e!.isIntersecting))
    io.observe(el)
    return () => io.disconnect()
  }, [mode, stale])

  const confirm = async () => {
    if (lock.current || !mode) return // one request per decision, even on a double click
    const operador = op.trim()
    if (!OPERADOR_RE.test(operador)) { setErr('Usa letras, números, punto o guion, sin espacios. Por ejemplo: ana.sre'); opRef.current?.focus(); return }
    lock.current = true
    setSending(true)
    setErr(null)
    try { sessionStorage.setItem(OP_KEY, operador) } catch { /* not remembered */ }
    try {
      onPut(await api.decide(t.job_id, { aprobado: mode === 'aprobar', operador, comentario: cm.trim() || null }))
      window.setTimeout(() => document.getElementById('decision')?.focus({ preventScroll: true }), 0)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setStale(e.estadoActual ? ESTADO[e.estadoActual].toLowerCase() : 'en un estado desconocido')
      else if (e instanceof ApiError && e.status === 422) setErr(`La API rechazó la decisión: ${e.detail}.`)
      else {
        setErr(e instanceof OutcomeUnknownError ? `${errText(e)} Se volvió a leer el caso: comprueba si tu decisión quedó registrada antes de repetirla.` : errText(e))
        void onRefresh(t.job_id)
      }
      lock.current = false
      setSending(false)
    }
  }

  return (
    <>
      <div className={`decision ${stale ? 'done' : 'choose'}`} id="decision" ref={sheet} tabIndex={-1} role="region" aria-label="Tu decisión" data-testid="decision"
        onKeyDown={(e) => { if (e.key === 'Escape' && mode && !sending) { setMode(null); setErr(null) } }}>
        <h2>{stale ? 'Otra persona decidió antes' : ACCION[a.accion].pregunta(a.servicio)}</h2>
        <p className="where" hidden={!!stale}>{a.entorno === 'produccion' ? 'Producción' : a.entorno}, {a.severidad}. {waited === 'ahora' ? 'Acaba de llegar' : `Espera desde ${waited}`}.</p>
        {stale ? null : <Command text={a.comando_simulado} />}
        {!stale && mode === null && (limits.length || figs.notas.length) ? (
          <div className="weigh">
            <h3>Antes de decidir</h3>
            <ul>
              {figs.notas.map((f) => <li key={f.cifra} data-grave={f.grave ? '' : undefined}><b>{f.cifra}</b> {f.nota}.</li>)}
              {limits[0] ? (
                <li>
                  <span className="first-limit">{limits[0].text}</span>
                  <button type="button" className="link" onClick={() => { const el = document.getElementById('limites'); el?.scrollIntoView({ block: 'center' }); el?.focus({ preventScroll: true }) }}>
                    {limits.length === 1 ? 'Ver lo que no pudo confirmar' : `Ver este y ${limits.length - 1} más sin confirmar`}
                  </button>
                </li>
              ) : null}
            </ul>
          </div>
        ) : null}
        {stale ? (
          <div className="stale" role="alert" data-testid="conflicto">
            <p>La tarea ya no espera aprobación; ahora está {stale}. Tu decisión no se registró.</p>
            <button type="button" className="btn" onClick={() => void onRefresh(t.job_id)}>Ver qué se decidió</button>
          </div>
        ) : mode ? (
          <form className="confirm" noValidate onSubmit={(e) => { e.preventDefault(); void confirm() }}>
            <p className="will">{mode === 'aprobar' ? 'Al aprobar, la tarea continúa y registra el efecto simulado con tu nombre.' : 'Al rechazar, no se ejecuta nada. El diagnóstico se conserva.'}</p>
            <div className="field">
              <label htmlFor="operador">Quién decide</label>
              <input id="operador" name="operador" ref={opRef} value={op} maxLength={64} placeholder="ana.sre" autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={err ? true : undefined} aria-describedby="operador-ayuda" onChange={(e) => { setOp(e.target.value); setErr(null) }} />
              <p id="operador-ayuda" className={err ? 'err' : 'note'} role={err ? 'alert' : undefined}>{err ?? 'La API no comprueba la identidad.'}</p>
            </div>
            <details className="field">
              <summary>Agregar un comentario</summary>
              <label htmlFor="comentario" className="sr">Comentario (opcional)</label>
              <textarea id="comentario" name="comentario" rows={2} maxLength={MAX_COMENTARIO} value={cm} onChange={(e) => setCm(e.target.value)} />
            </details>
            <div className="actions">
              <button type="submit" className={`btn ${mode === 'aprobar' ? 'person-btn' : 'primary'}`} aria-disabled={sending || undefined} data-testid="confirmar">{sending ? 'Enviando…' : mode === 'aprobar' ? `Aprobar y ${verbo.toLowerCase()}` : 'Confirmar rechazo'}</button>
              <button type="button" className="btn" disabled={sending} onClick={() => { setMode(null); setErr(null) }}>Volver</button>
            </div>
          </form>
        ) : (
          <div className="actions" ref={actions}>
            <button type="button" className="btn person-btn" data-testid="aprobar" onClick={() => setMode('aprobar')}>Aprobar…</button>
            <button type="button" className="btn" data-testid="rechazar" onClick={() => setMode('rechazar')}>Rechazar…</button>
          </div>
        )}
      </div>
      {offscreen ? (
        <div className="dock" data-testid="dock">
          <span>{ACCION[a.accion].pregunta(a.servicio)}</span>
          <button type="button" className="btn person-btn" onClick={() => { sheet.current?.scrollIntoView({ block: 'start' }); sheet.current?.focus({ preventScroll: true }) }}>Decidir</button>
        </div>
      ) : null}
    </>
  )
}

function Signed({ t }: { t: Trabajo }) {
  const d = t.decision!
  const a = proposalOf(t)
  const ended = t.estado === 'DONE' || t.estado === 'REJECTED'
  const cut = t.estado === 'FAILED'
  return (
    <div className="decision signed" id={cut ? undefined : 'decision'} tabIndex={-1} role="region" aria-label="Decisión registrada" data-ok={d.aprobado ? '' : undefined} data-testid="firma">
      <h2>{d.aprobado ? 'Aprobado' : 'Rechazado'} por <span translate="no">{d.operador}</span></h2>
      <p className="where"><time dateTime={d.decidido_en}>{clock(d.decidido_en)} UTC</time>{a ? `, ${ACCION[a.accion].nombre.toLowerCase()} de ${a.servicio}` : ''}</p>
      {d.comentario ? <blockquote>{d.comentario}</blockquote> : null}
      {cut ? <p>La ejecución se cortó después de la decisión. La decisión sigue registrada: si se reanuda, se aplica sin volver a pedirla.</p> : !ended ? <p aria-live="polite">La tarea continúa en el worker…</p> : d.aprobado ? (t.resultado?.accion?.efecto ? <Command text={t.resultado.accion.efecto.comando_simulado} ran /> : null) : <p>No se ejecutó nada. El diagnóstico sigue siendo válido y puede consultarse.</p>}
    </div>
  )
}

function Broken({ t, superseded, onPut, onRefresh }: Props) {
  const [msg, setMsg] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const lock = useRef(false)
  if (superseded)
    return (
      <div className="decision done">
        <h2>Ya no se puede reanudar</h2>
        <p>La conversación tiene un turno posterior, que reemplaza a este.</p>
      </div>
    )
  if (!isResumable(t))
    return (
      <div className="decision done">
        <h2>No se puede reanudar</h2>
        <p>La API solo reanuda fallas de infraestructura (worker detenido o Redis caído), y esta no lo es. Inicia una investigación nueva.</p>
        <a className="btn" href="#/">Nueva investigación</a>
      </div>
    )
  return (
    <div className="decision choose" id="decision" tabIndex={-1} role="region" aria-label="Reanudar" data-testid="reanudacion">
      <h2>¿Reanudar la investigación?</h2>
      <p>Sigue desde el último punto guardado. El paso que estaba en curso se repite desde su inicio, y eso puede sumar llamadas al modelo.</p>
      <p className="note">Nunca ocurre por su cuenta: solo si tú lo pides.</p>
      {msg ? <p className="err" role="alert"><Icon name="alert" /> {msg}</p> : null}
      <div className="actions">
        <button type="button" className="btn person-btn" data-testid="reanudar" aria-disabled={sending || undefined} onClick={async () => {
          if (lock.current) return
          lock.current = true
          setSending(true)
          try { onPut(await api.resume(t.job_id)) } catch (e) {
            setMsg(e instanceof ApiError && e.status === 409 ? `La API no admitió la reanudación (409): ${e.detail}.` : errText(e))
            void onRefresh(t.job_id)
            lock.current = false
            setSending(false)
          }
        }}>{sending ? 'Reanudando…' : 'Reanudar'}</button>
      </div>
    </div>
  )
}
