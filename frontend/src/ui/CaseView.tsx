import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { supersededBy, type Case, type Solicitud, type Trabajo } from './contract'
import { Decision } from './Decision'
import { Composer, type Draft } from './Home'
import { SIN_WORKERS, providerHint } from './errors'
import { Icon } from './icons'
import { Journey } from './Journey'
import {
  ESTADO, TIPO, answerOf, callsByAgent, headTail, headlineOf, isResumable as isResumableTurn, objectionText, reachOf, read, riskOf, sourcesOf, tipoOf,
  type Claim, type Reach, type Source,
} from './reading'
import { MODO, type Modo } from './mode'
import { weave, type Geometry } from './threads'
import { useNow } from './useNow'

/** Before there is an answer, only the two kinds of source that the researcher can read are known. */
const SLOTS = [{ hue: 0 as const }, { hue: 0 as const }]
type Focus = { src?: number; claim?: string } | null
type Lit = (s: { src: number; claim?: string }) => boolean

export function CaseView(p: {
  t: Trabajo
  c: Case
  modo: Modo
  workers?: number | null
  weave: boolean
  onPut: (t: Trabajo) => void
  onRefresh: (id: string) => Promise<void>
  onSubmit: (s: Solicitud) => Promise<void>
  onAskAction: (d: Draft) => void
}) {
  const { t } = p
  const reach = reachOf(t)
  const llmErrors = (t.metricas?.segmentos ?? []).reduce((n, x) => n + (x.errores_llm ?? 0), 0)
  const { claims, parsed } = useMemo(() => read(answerOf(t)), [t])
  const sources = useMemo(() => sourcesOf(t, claims), [t, claims])
  const calls = callsByAgent(t)
  const tipo = tipoOf(t)
  const pending = reach === 'tendido'
  const broken = reach === 'roto'
  const loom = useRef<HTMLDivElement>(null)
  const [geo, setGeo] = useState<Geometry | null>(null)
  const [pin, setPin] = useState<number | null>(null)
  const [hover, setHover] = useState<Focus>(null)
  const [play, setPlay] = useState(p.weave ? 1 : 0)
  useEffect(() => {
    if (p.weave) setPlay((n) => n || 1)
  }, [p.weave])
  const focus: Focus = hover ?? (pin !== null ? { src: pin } : null)
  // The gap closes once, only if the decision was taken while this case was on screen.
  const seenOpen = useRef(reach === 'abierto')
  if (reach === 'abierto') seenOpen.current = true
  const closing = seenOpen.current && (reach === 'cerrando' || reach === 'efecto')
  const hoverTimer = useRef(0)
  const point = (f: Focus) => {
    window.clearTimeout(hoverTimer.current)
    if (!f) setHover(null)
    else hoverTimer.current = window.setTimeout(() => setHover(f), 150)
  }
  const strands = pending || broken ? SLOTS : sources

  const compute = useCallback(() => {
    const el = loom.current
    if (!el) return
    const side = el.querySelector<HTMLElement>('.outcome')
    side?.style.setProperty('--stick', `${Math.min(76, window.innerHeight - side.offsetHeight - 16)}px`)
    setGeo(weave(el, strands, reach, window.matchMedia('(min-width: 75em)').matches))
  }, [strands, reach])
  useLayoutEffect(compute, [compute, claims, play])
  useEffect(() => {
    let raf = 0
    const later = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(compute)
    }
    const ro = new ResizeObserver(later)
    const el = loom.current
    if (el) for (const x of [el, ...el.querySelectorAll('.claims, .sources, .outcome')]) ro.observe(x)
    window.addEventListener('scroll', later, { passive: true })
    window.addEventListener('resize', later)
    void document.fonts?.ready.then(later)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('scroll', later)
      window.removeEventListener('resize', later)
    }
  }, [compute, play])

  const idx = (id: string) => sources.findIndex((s) => s.id === id)
  const citesOf = (key: string | undefined) => claims.find((c) => c.key === key)?.cites.map(idx) ?? []
  const lit: Lit = (s) =>
    !focus || (focus.src !== undefined ? focus.src === s.src : s.claim !== undefined ? focus.claim === s.claim : citesOf(focus.claim).includes(s.src))
  // Pointing dims only the strands: the text being read never changes. Pinning a source also recedes the sheets.
  const claimLit = (c: Claim) => pin === null || citesOf(c.key).includes(pin)
  const togglePin = (i: number) => setPin((x) => (x === i ? null : i))

  const claimProps = (c: Claim) => ({
    'data-claim': c.key,
    'data-cites': c.cites.map(idx).join(','),
    'data-dim': claimLit(c) ? undefined : '',
    onPointerEnter: (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && c.cites.length) point({ claim: c.key })
    },
    onPointerLeave: () => point(null),
  })
  const chips = (c: Claim) => <Cites c={c} sources={sources} pin={pin} onPin={togglePin} />

  const group = (k: Claim['kind']) => claims.filter((c) => c.kind === k)
  const hyp = group('hipotesis')
  const mainH = hyp.find((c) => c.primero)

  const research = pending
    ? 'Busca en el registro y en los runbooks'
    : broken
      ? 'Sin datos del tramo interrumpido'
      : sources.length === 1
        ? 'Reunió 1 fuente'
        : `Reunió ${sources.length} fuentes`
  const analysis = pending
    ? 'Redactará hipótesis, siempre con su fuente'
    : broken
      ? 'Sin datos del tramo interrumpido'
      : reach === 'suelto' || reach === 'sin_aprobar'
        ? 'Sin una conclusión que presentar'
        : reach === 'rechazado_validador'
          ? 'Su conclusión fue rechazada'
          : 'Cada afirmación cita su fuente'

  return (
    <article className="case" data-reach={reach} data-testid="vista-caso" data-estado={t.estado} data-tipo={tipo ?? ''}>
      <header className="case-head">
        <a className="backlink" href="#/">
          <Icon name="back" /> Casos
        </a>
        <h1>{headlineOf(t)}</h1>
        <Turns t={t} c={p.c} />
        <Prompt text={t.solicitud.pregunta} />
        {!pending && !broken ? (
          <p className="provenance" data-modo={p.modo} data-testid="procedencia">
            <b>{MODO[p.modo].corta}.</b> {MODO[p.modo].resultado}
          </p>
        ) : null}
        {llmErrors > 0 && !broken ? (
          <p className="warn-note" data-testid="errores-proveedor">
            {llmErrors === 1 ? 'Una llamada al modelo terminó' : `${llmErrors} llamadas al modelo terminaron`} con error durante esta
            investigación (del proveedor o de un formato inválido; algunas pueden haberse recuperado con un reintento)
            {tipoOf(t) === 'fallo' || tipoOf(t) === 'limite' ? '. Pueden explicar que no haya diagnóstico' : ''}.
          </p>
        ) : null}
        <div className="status">
          <dl className="pair">
            <div>
              <dt>Ejecución</dt>
              <dd data-testid="ejecucion">{ESTADO[t.estado]}</dd>
            </div>
            <div>
              <dt>Diagnóstico</dt>
              <dd data-testid="diagnostico">{tipo ? TIPO[tipo].titulo : broken ? 'Sin diagnóstico' : 'Todavía no hay'}</dd>
            </div>
          </dl>
          {!pending && !broken ? (
            <button type="button" className="quiet replay" onClick={() => setPlay((n) => n + 1)}>
              <Icon name="replay" /> Ver cómo se unió
            </button>
          ) : null}
        </div>
      </header>

      <div className={`loom${closing ? ' closing' : play > 0 ? ' weaving' : ''}`} ref={loom}>
        <Threads key={play} geo={geo} lit={lit} reach={reach} />
        <p className="supervisor">
          <b>Supervisor</b> <span>Decide a quién le toca en cada paso</span> <Beads n={calls.supervisor} off={pending || broken} />
        </p>

        <section className="sources" aria-label="Fuentes">
          <AgentHead name="Investigador" does={research} n={calls.investigador} off={pending || broken} />
          <ul>
            {pending || broken
              ? ['Registro del incidente', 'Runbooks'].map((x) => (
                  <li key={x} className="source slot">
                    <span className="src-head" data-src="">
                      {x}
                    </span>
                  </li>
                ))
              : sources.map((s, i) => (
                  <SourceCard
                    key={s.id}
                    s={s}
                    t={t}
                    facts={group('hecho')}
                    pinned={pin === i}
                    dim={pin !== null && pin !== i}
                    claims={claims}
                    onPin={() => togglePin(i)}
                    onHover={(on) => point(on ? { src: i } : null)}
                  />
                ))}
          </ul>
          {!pending && sources.some((s) => s.kind === 'runbook') ? (
            <p className="note">De cada runbook, la API entrega el identificador del fragmento, no su texto.</p>
          ) : null}
        </section>

        <section className="claims" data-col="claims" aria-label="Diagnóstico">
          <AgentHead name="Analista" does={analysis} n={calls.analista} off={pending || broken} />
          {pending ? <Waiting t={t} workers={p.workers} /> : null}
          {broken ? (
            <div className="sheet broken" data-claim="roto" data-cites="">
              <h2>La ejecución se cortó</h2>
              <p>{t.error?.mensaje.replace(/; POST .*$/, '.')}</p>
              <p className="note">
                Es un error técnico (<code translate="no">{t.error?.tipo}</code>), no un resultado del diagnóstico.
              </p>
              {providerHint(t.error?.tipo) ? (
                <p className="warn-note" data-testid="falla-proveedor">{providerHint(t.error?.tipo)}</p>
              ) : null}
            </div>
          ) : null}
          {mainH ? (
            <div className="sheet main-h" {...claimProps(mainH)}>
              <h2>Hipótesis principal</h2>
              <p className="lead">
                <Rich s={mainH.text} />
              </p>
              <div className="claim-foot">
                <span>Confianza {mainH.confianza}, sin confirmar</span>
                {chips(mainH)}
              </div>
            </div>
          ) : null}
          {group('cierre').map((c) => (
            <div key={c.key} className="sheet main-h" {...claimProps(c)}>
              <h2>{reach === 'rechazado_validador' ? 'Por qué no se presenta un diagnóstico' : 'Por qué no hay una conclusión'}</h2>
              <p className="lead">{c.text}</p>
              <div className="claim-foot">
                <span>{c.cites.length ? 'Evidencia reunida' : 'No reunió evidencia'}</span>
                {chips(c)}
              </div>
            </div>
          ))}
          <Group title="Hechos citados" show={group('hecho').length > 0}>
            <ul className="facts">
              {group('hecho').map((c) => (
                <li key={c.key} className="sheet" {...claimProps(c)}>
                  <p>
                    <Rich s={c.text} />
                  </p>
                  {chips(c)}
                </li>
              ))}
            </ul>
          </Group>
          <Group title={hyp.length > 2 ? 'Otras hipótesis' : 'Otra hipótesis'} show={hyp.length > 1}>
            <ul className="facts long">
              {hyp
                .filter((c) => c !== mainH)
                .map((c) => (
                  <li key={c.key} className="sheet" {...claimProps(c)}>
                    <p>
                      <Rich s={c.text} /> <span className="note">Confianza {c.confianza}, sin confirmar.</span>
                    </p>
                    {chips(c)}
                  </li>
                ))}
            </ul>
          </Group>
          <Group
            title="Pasos propuestos"
            show={group('paso').length > 0}
            aside={group('paso').some((c) => c.primero) ? 'Rellenos: los que puso primero el sintetizador, el agente que arma la respuesta.' : undefined}
          >
            <ol className="steps">
              {group('paso').map((c) => (
                <Step key={c.key} c={c} chips={chips(c)} rest={claimProps(c)} />
              ))}
            </ol>
          </Group>
          <Group title="Lo que no pudo confirmar" id="limites" show={group('limite').length > 0}>
            <ul className="loose">
              {group('limite').map((c) => (
                <li key={c.key}>
                  <Rich s={c.text} />
                </li>
              ))}
            </ul>
          </Group>
 <Group title={reach === 'rechazado_validador' ? 'Qué objetó el validador' : 'Qué dijo el validador'} show={group('objecion').length > 0}>
            <ul className="loose">
              {group('objecion').map((c) => (
                <li key={c.key}>
                  {objectionText(c.text)}
                  {objectionText(c.text).toLowerCase() !== c.text.toLowerCase() ? (
                    <details>
                      <summary>Mensaje original</summary>
                      <p>{c.text}</p>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          </Group>
          <Group title="Qué falta" id="limites" show={group('falta').length > 0}>
            <ul className="loose">
              {group('falta').map((c) => (
                <li key={c.key}>{c.text}</li>
              ))}
            </ul>
          </Group>
          {!parsed && answerOf(t) ? (
            <div className="sheet">
              <p className="raw">{answerOf(t)}</p>
            </div>
          ) : null}
        </section>

        <section className="outcome" aria-label="Control y decisión">
          <Stations t={t} reach={reach} />
          <Decision
            t={t}
            reach={reach}
            superseded={supersededBy(p.c, p.c.turns.find((j) => j.entry.job_id === t.job_id) ?? p.c.last)}
            claims={claims}
            sources={sources}
            onPut={p.onPut}
            onRefresh={p.onRefresh}
            onAskAction={p.onAskAction}
          />
        </section>
      </div>
      {!pending ? <Journey t={t} modo={p.modo} /> : null}
      <Conversation t={t} c={p.c} onSubmit={p.onSubmit} />
    </article>
  )
}

function Prompt({ text }: { text: string }) {
  const [all, setAll] = useState(false)
  const long = text.length > 190
  return (
    <div className="prompt">
      <p>{long && !all ? `${text.slice(0, 170).trimEnd()}…` : text}</p>
      {long ? (
        <button type="button" className="quiet" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Mostrar menos' : 'Leer completa'}
        </button>
      ) : null}
    </div>
  )
}

function Threads({ geo, lit, reach }: { geo: Geometry | null; lit: Lit; reach: Reach }) {
  if (!geo) return null
  const bySrc = [...new Set(geo.strands.map((s) => s.src))]
  const order = (i: number): CSSProperties => ({ ['--i' as string]: Math.min(i, 12) })
  return (
    <svg className="threads" data-reach={reach} width={geo.w} height={geo.h} viewBox={`0 0 ${geo.w} ${geo.h}`} aria-hidden="true">
      {bySrc.map((src) => {
        const mine = geo.strands.filter((s) => s.src === src)
        return (
          <g key={src}>
            {mine.map((s, i) => (
              <path
                key={s.id}
                className="strand"
                data-part={s.part}
                data-hue={s.hue}
                data-dim={lit(s) ? undefined : ''}
                pathLength={reach === 'tendido' ? undefined : 1}
                d={s.d}
                style={order(i)}
              />
            ))}
          </g>
        )
      })}
      {geo.ends.map((e, i) =>
        e.kind === 'loose' ? (
          <circle key={i} className="end" data-hue={e.hue} data-dim={lit(e) ? undefined : ''} cx={e.x} cy={e.y} r="4" />
        ) : (
          <path key={i} className="end" data-hue={e.hue} d={`M${e.x} ${e.y - 5.5}V${e.y + 5.5}`} />
        ),
      )}
    </svg>
  )
}

/** One bead per LLM call: the only per-agent figure that the API reports. */
function Beads({ n, off }: { n: number | undefined; off?: boolean }) {
  if (off || !n) return null
  return (
    <span className="beads">
      <span aria-hidden="true">
        {Array.from({ length: Math.min(n, 12) }, (_, i) => (
          <i key={i} />
        ))}
      </span>
      <span>{n === 1 ? '1 llamada' : `${n} llamadas`}</span>
    </span>
  )
}

function AgentHead({ name, does, n, off }: { name: string; does: string; n: number | undefined; off?: boolean }) {
  return (
    <div className="agent">
      <b>{name}</b>
      <span>{does}</span>
      <Beads n={n} off={off} />
    </div>
  )
}

function SourceCard(p: {
  s: Source
  t: Trabajo
  facts: Claim[]
  claims: Claim[]
  pinned: boolean
  dim: boolean
  onPin: () => void
  onHover: (on: boolean) => void
}) {
  const { s } = p
  const h = p.t.aprobacion?.hechos_del_incidente
  const own = h?.id === s.id ? h : null
  const quoted = (line: string) => p.facts.some((x) => x.cites.includes(s.id) && line.includes(x.text.replace(/^«|»$/g, '')))
  const group = (title: string, items: string[]) =>
    items.length ? (
      <>
        <dt>{title}</dt>
        {items.map((x, i) => (
          <dd key={i}>{quoted(x) ? <mark>{x}</mark> : x}</dd>
        ))}
      </>
    ) : null
  const weight = s.claims === 0 ? 'sin citas' : s.claims === 1 ? '1 cita' : `${s.claims} citas`
  return (
    <li
      className="source"
      data-dim={p.dim ? '' : undefined}
      data-pinned={p.pinned ? '' : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') p.onHover(true)
      }}
      onPointerLeave={() => p.onHover(false)}
    >
      <button type="button" className="src-head" data-src="" aria-pressed={p.pinned} onClick={p.onPin}>
        <Tag s={s} />
        <span className="src-id" translate="no">
          {breakable(s.id)}
        </span>
      </button>
      <p className="src-sub">
        {s.kind === 'incidente' ? 'Registro de incidente' : 'Fragmento de runbook'}, {weight}
      </p>
      {p.pinned && s.claims ? (
        <ul className="jump" aria-label="Dónde se cita">
          {p.claims
            .filter((c) => c.cites.includes(s.id))
            .map((c) => (
              <li key={c.key}>
                <button type="button" className="link" onClick={() => document.querySelector(`[data-claim="${c.key}"]`)?.scrollIntoView({ block: 'center' })}>
                  {claimName(c)}
                </button>
              </li>
            ))}
        </ul>
      ) : null}
      {own ? (
        <details className="record">
          <summary>{own.titulo}</summary>
          <dl>
            {group('Síntomas', own.sintomas)}
            {group('Evidencia', own.evidencia)}
            {group('Cambios recientes', own.cambios_recientes)}
          </dl>
          <p className="note">Resaltado: lo que el diagnóstico cita de forma literal.</p>
        </details>
      ) : null}
    </li>
  )
}

const claimName = (c: Claim) =>
  c.kind === 'paso' ? `Paso ${c.n}` : c.kind === 'hecho' ? `Hecho ${Number(c.key.split('-')[1]) + 1}` : c.kind === 'cierre' ? 'Evidencia reunida' : c.primero ? 'Hipótesis principal' : 'Otra hipótesis'

const breakable = (id: string) =>
  id.split(/(?<=-)/).map((x, i) => (
    <span key={i}>
      {x}
      <wbr />
    </span>
  ))

const Tag = ({ s }: { s: Source }) => (
  <i className="tag" data-hue={s.hue} aria-hidden="true">
    {s.letter}
  </i>
)

function Cites({ c, sources, pin, onPin }: { c: Claim; sources: Source[]; pin: number | null; onPin: (i: number) => void }) {
  return (
    <span className="cites">
      {c.cites.map((id) => {
        const i = sources.findIndex((s) => s.id === id)
        const s = sources[i]
        return s ? (
          <button key={id} type="button" aria-pressed={pin === i} aria-label={`Fuente ${s.letter}: ${id}`} title={id} onClick={() => onPin(i)}>
            <Tag s={s} />
          </button>
        ) : null
      })}
    </span>
  )
}

function Group({ title, show, aside, id, children }: { title: string; show: boolean; aside?: string; id?: string; children: ReactNode }) {
  if (!show) return null
  return (
    <div className="group" id={id} tabIndex={id ? -1 : undefined}>
      <h2>{title}</h2>
      {aside ? <p className="note">{aside}</p> : null}
      {children}
    </div>
  )
}

function Step({ c, chips, rest }: { c: Claim; chips: ReactNode; rest: Record<string, unknown> }) {
  const [head, tail] = headTail(c.text)
  return (
    <li className="sheet" {...rest} data-first={c.primero ? '' : undefined}>
      <span className="n">
        {c.n}
        {c.primero ? <span className="sr"> (prioritario)</span> : null}
      </span>
      <div>
        <p>
          <Rich s={head} />
        </p>
        {tail ? (
          <details>
            <summary>Ver detalle</summary>
            <p>
              <Rich s={tail} />
            </p>
          </details>
        ) : null}
      </div>
      {chips}
    </li>
  )
}

/** Inline code only. Agent text is always rendered as text, never as markup. */
function Rich({ s }: { s: string }) {
  return (
    <>
      {s.split(/(`[^`]+`)/).map((x, i) =>
        x.startsWith('`') && x.length > 2 ? (
          <code key={i} translate="no">
            {x.slice(1, -1)}
          </code>
        ) : (
          x
        ),
      )}
    </>
  )
}

function Waiting({ t, workers }: { t: Trabajo; workers?: number | null }) {
  const now = useNow(true)
  const start = [...t.transiciones].reverse().find((x) => x.estado === t.estado)?.en ?? t.creado_en
  const s = Math.max(0, Math.floor((now - Date.parse(start)) / 1000))
  const title =
    t.estado !== 'PENDING' ? 'El equipo está investigando' : t.recuperacion_pedida ? 'Reanudando desde el último punto guardado' : 'En cola, esperando un worker'
  return (
    <div className="sheet wait" data-claim="espera" data-cites="0,1">
      <h2>{title}</h2>
      <p className="timer" aria-hidden="true">
        {s} s
      </p>
      <p>Los hilos aparecerán cuando llegue la respuesta completa. Hasta entonces, la API solo informa que la tarea sigue en marcha, no qué agente está trabajando.</p>
      <p className="note">
        {t.worker ? (
          <>
            Worker <code translate="no">{t.worker}</code>.{' '}
          </>
        ) : null}
        La página consulta el estado cada 1,5 s; no hay transmisión en vivo.
      </p>
      {t.estado === 'PENDING' && workers === 0 ? <p className="warn-note">{SIN_WORKERS}</p> : null}
    </div>
  )
}

function Stations({ t, reach }: { t: Trabajo; reach: Reach }) {
  const risk = riskOf(t)
  const no = reach === 'rechazado_validador'
  const ok = !no && !['tendido', 'roto', 'suelto', 'sin_aprobar'].includes(reach)
  const effect = t.resultado?.accion?.estado === 'ejecutada'
  const level = !risk ? 'Reglas fijas' : risk.nivel === 'critico' ? 'Riesgo crítico' : risk.nivel === 'bajo' ? 'Riesgo bajo' : 'Sin acción'
  const person = reach === 'abierto' ? 'Falta tu decisión' : t.decision ? (t.decision.aprobado ? 'Aprobó' : 'Rechazó') : ['tendido', 'roto'].includes(reach) ? 'Decides si hay riesgo' : 'No hizo falta'
  const personState = reach === 'abierto' ? 'open' : t.decision ? (t.decision.aprobado ? 'signed' : 'no') : 'idle'
  return (
    <ol className="stationline">
      <li data-state={ok ? 'ok' : no || reach === 'sin_aprobar' ? 'no' : 'idle'}>
        <i className="node" data-node="validador">
          {ok ? <Icon name="check" size={16} /> : no ? <Icon name="cross" size={16} /> : null}
        </i>
        <b>Validador</b>
        <span>{ok ? 'Aprobó' : no ? 'Rechazó' : reach === 'sin_aprobar' ? 'Nada que aprobar' : reach === 'suelto' ? 'Sin datos' : 'Reglas fijas'}</span>
      </li>
      <li data-state={ok ? 'ok' : 'idle'}>
        <i className="node" data-node="politica">
          {risk?.regla}
        </i>
        <b>Política</b>
        <span>{level}</span>
      </li>
      <li className="person" data-state={personState}>
        <i className="node" data-node="persona">
          {t.decision ? <Icon name={t.decision.aprobado ? 'check' : 'cross'} size={16} /> : null}
        </i>
        <b>{t.decision ? 'Persona' : 'Tú'}</b>
        <span>{person}</span>
      </li>
      <li data-state={effect ? 'ok' : 'idle'}>
        <i className="node" data-node="efecto">
          {effect ? <Icon name="check" size={16} /> : null}
        </i>
        <b>Efecto</b>
        <span>{effect ? 'Simulado' : ['tendido', 'abierto', 'cerrando'].includes(reach) ? 'Será simulado' : 'Ninguno'}</span>
      </li>
    </ol>
  )
}

/** Where this turn sits in its conversation. A case without a conversation has a single turn. */
function Turns({ t, c }: { t: Trabajo; c: Case }) {
  if (!c.conv) return null
  const i = c.turns.findIndex((j) => j.entry.job_id === t.job_id)
  return (
    <nav className="turns" aria-label="Turnos de la conversación" data-testid="turnos">
      <span>
        Conversación <b translate="no">{c.key}</b>, turno {i + 1} de {c.turns.length}
      </span>
      {c.turns.length > 1 ? (
        <ol>
          {c.turns.map((j, k) => (
            <li key={j.entry.job_id}>
              <a href={`#/caso/${j.entry.job_id}`} aria-current={k === i ? 'page' : undefined} title={j.entry.pregunta}>
                {k + 1}
              </a>
            </li>
          ))}
        </ol>
      ) : null}
    </nav>
  )
}

/** Follow-up questions keep the conversation: the API passes the earlier turns to the agent as context. */
function Conversation({ t, c, onSubmit }: { t: Trabajo; c: Case; onSubmit: (s: Solicitud) => Promise<void> }) {
  const field = useRef<HTMLTextAreaElement>(null)
  const [d, setD] = useState<Draft>({ pregunta: '', incidente: t.solicitud.incidente ?? '', accion: '' })
  if (!c.conv) return null
  const last = c.last.entry.job_id === t.job_id
  if (!last)
    return (
      <section className="follow" aria-label="Seguir la conversación">
        <p className="note">
          Este es un turno anterior. <a href={`#/caso/${c.last.entry.job_id}`}>Ir al último turno</a> para seguir preguntando.
        </p>
      </section>
    )
  const lt = c.last.trabajo
  const working = !lt || lt.estado === 'PENDING' || lt.estado === 'RUNNING'
  const deciding = lt?.estado === 'WAITING_APPROVAL'
  const hint = working
    ? 'El agente está trabajando. Podrás preguntar cuando termine este turno.'
    : deciding
      ? 'Primero decide la acción pendiente de este turno.'
      : lt?.estado === 'FAILED' && isResumableTurn(lt)
        ? 'Si preguntas de nuevo, este turno ya no podrá reanudarse.'
        : `Será el turno ${c.turns.length + 1}.`
  return (
    <section className="follow" aria-labelledby="seguir-h">
      <h2 id="seguir-h">Seguir la conversación</h2>
      <Composer d={d} set={setD} field={field} onSubmit={onSubmit} conv={c.key} disabled={working || deciding} hint={hint} />
    </section>
  )
}
