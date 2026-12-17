// Pure view model: how a task record becomes threads. Everything is derived from GET /tasks/{id}.
import { REANUDABLES, type AccionId, type Tipo, type Trabajo } from './contract'

/** Strand identity. Four hues validated for colour-blind separation; from the fifth source on, a neutral strand. */
export interface Source {
  id: string
  letter: string
  hue: 1 | 2 | 3 | 4 | 0
  kind: 'incidente' | 'runbook'
  claims: number
}

export type ClaimKind = 'hipotesis' | 'hecho' | 'paso' | 'limite' | 'cierre' | 'falta' | 'objecion'
export interface Claim {
  key: string
  kind: ClaimKind
  text: string
  cites: string[]
  confianza?: string
  n?: number
  /** Chosen by the synthesizer for the summary (main hypothesis, priority steps). */
  primero?: boolean
}

export interface Reading {
  claims: Claim[]
  /** False when the answer does not follow the known format: the screen then shows it whole, as returned. */
  parsed: boolean
}

const CITE = /\[((?:INC-\d{4})|(?:[\w.-]+\.(?:md|txt)#\d+))\]/g
const ID = /(?:INC-\d{4})|(?:[\w.-]+\.(?:md|txt)#\d+)/g

function splitCites(s: string): { text: string; cites: string[] } {
  const cites = [...new Set([...s.matchAll(CITE)].map((m) => m[1] as string))]
  return { text: s.replace(CITE, '').replace(/\s+([.;,])/g, '$1').replace(/\s{2,}/g, ' ').trim(), cites }
}

/** Reads the deterministic formats of agents/synthesis.py: `informe` (validated) and `mensaje_de_cierre` (not). */
export function read(respuesta: string): Reading {
  const claims: Claim[] = []
  const parts = respuesta.split(/^## /m)
  const resumen = parts[0] ?? ''
  if (parts.length > 1) {
    for (const part of parts.slice(1)) {
      const [title = '', ...lines] = part.split('\n')
      const items = lines.filter((l) => /^(?:- |\d+\. )/.test(l))
      items.forEach((line, i) => {
        const { text, cites } = splitCites(line.replace(/^(?:- |\d+\. )/, ''))
        const key = `${title.trim().toLowerCase()}-${i}`
        const t = title.trim()
        if (t === 'Hechos') claims.push({ key, kind: 'hecho', text, cites })
        else if (t === 'Hipótesis') {
          const m = /^Hipótesis no confirmada \(confianza ([^)]+)\):\s*/.exec(text)
          const body = m ? text.slice(m[0].length) : text
          claims.push({ key, kind: 'hipotesis', text: body, cites, confianza: m?.[1], primero: resumen.includes(line.replace(/^- .*?\): /, '').split(' [')[0] ?? ' ') })
        } else if (t === 'Pasos')
          claims.push({ key, kind: 'paso', text, cites, n: i + 1, primero: resumen.includes(`) ${line.replace(/^\d+\. /, '')}`) })
        else if (t === 'Limitaciones') claims.push({ key, kind: 'limite', text, cites })
      })
    }
    const hyp = claims.filter((c) => c.kind === 'hipotesis')
    if (hyp.length && !hyp.some((h) => h.primero)) hyp[0]!.primero = true
    return { claims, parsed: claims.length > 0 }
  }
  const motivo = /^Motivo: (.+)$/m.exec(respuesta)?.[1]
  if (!motivo) return { claims: [], parsed: false }
  const reunida = /^Evidencia reunida: (.+?)\. Puede consultarse/m.exec(respuesta)?.[1] ?? ''
  claims.push({ key: 'cierre', kind: 'cierre', text: motivo.replace(/^./, (c) => c.toUpperCase()), cites: reunida.match(ID) ?? [] })
  const falta = respuesta.split(/^Qué falta:$/m)[1] ?? ''
  falta.split('\n').filter((l) => l.startsWith('- ')).forEach((l, i) =>
    claims.push({ key: `falta-${i}`, kind: /^- validación: /.test(l) ? 'objecion' : 'falta', text: l.replace(/^- (validación: )?/, ''), cites: [] }),
  )
  return { claims, parsed: true }
}

export const answerOf = (t: Trabajo): string => t.resultado?.respuesta ?? t.aprobacion?.diagnostico.respuesta ?? ''
export const riskOf = (t: Trabajo) => t.resultado?.riesgo ?? t.aprobacion?.riesgo ?? null
export const proposalOf = (t: Trabajo) => t.resultado?.riesgo?.propuesta ?? t.aprobacion?.accion_propuesta ?? null
export function tipoOf(t: Trabajo): Tipo | null {
  return (t.resultado?.diagnostico.tipo ?? t.aprobacion?.diagnostico.tipo ?? null) as Tipo | null
}

export function sourcesOf(t: Trabajo, claims: Claim[]): Source[] {
  const d = t.resultado?.diagnostico
  const cited = claims.flatMap((c) => c.cites)
  const asked = t.solicitud.incidente ?? /INC-\d{4}/.exec(t.solicitud.pregunta)?.[0]
  const ids = [...new Set([...(asked && (cited.includes(asked) || d?.incidentes.includes(asked)) ? [asked] : []), ...(d?.incidentes ?? []), ...cited, ...(d?.fuentes ?? t.aprobacion?.diagnostico.fuentes ?? [])])]
  const inc = ids.filter((x) => /^INC-/.test(x))
  return [...inc, ...ids.filter((x) => !/^INC-/.test(x))].map((id, i) => ({
    id,
    letter: String.fromCharCode(65 + i),
    hue: (i < 4 ? i + 1 : 0) as Source['hue'],
    kind: /^INC-/.test(id) ? 'incidente' : 'runbook',
    claims: cited.filter((c) => c === id).length,
  }))
}

/** How far the threads got. Each value is drawn with a different ending. */
export type Reach =
  | 'tendido' // queued or running: the API does not say which agent is working
  | 'roto' // technical failure: no diagnosis
  | 'suelto' // no conclusion and no word from the validator: open ends
  | 'sin_aprobar' // no conclusion, and the validator said why: ends at the validator
  | 'rechazado_validador' // the validator rejected the diagnosis
  | 'lectura' // validated, nothing to decide
  | 'abierto' // waiting for the person
  | 'cerrando' // decided yes, the worker continues
  | 'cortado' // the person rejected it
  | 'efecto' // simulated effect recorded

export function reachOf(t: Trabajo): Reach {
  if (t.estado === 'FAILED') return 'roto'
  if (t.estado === 'WAITING_APPROVAL') return 'abierto'
  if (t.decision) return !t.decision.aprobado ? 'cortado' : t.estado === 'DONE' ? 'efecto' : 'cerrando'
  if (t.estado === 'PENDING' || t.estado === 'RUNNING') return 'tendido'
  const tipo = tipoOf(t)
  if (tipo === 'no_validada') return 'rechazado_validador'
  if (tipo !== 'validada') return /^- validación: /m.test(answerOf(t)) ? 'sin_aprobar' : 'suelto'
  return t.resultado?.accion?.estado === 'ejecutada' ? 'efecto' : 'lectura'
}

/** Stations of the case board, in the order of the service: research, analysis, validation, policy, person, effect. */
export const ESTACIONES = ['Evidencia', 'Análisis', 'Validación', 'Política', 'Tu decisión', 'Efecto'] as const
/** -1: the API does not report the stage, so the board does not place the case at any station. */
export const STOP: Record<Reach, number> = {
  tendido: -1, roto: -1, suelto: 1, sin_aprobar: 2, rechazado_validador: 2, lectura: 3, abierto: 4, cerrando: 4, cortado: 4, efecto: 5,
}

export const isActive = (t: Trabajo) => t.estado === 'PENDING' || t.estado === 'RUNNING'
export const isResumable = (t: Trabajo) => t.estado === 'FAILED' && REANUDABLES.has(t.error?.tipo ?? '')

export function callsByAgent(t: Trabajo): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of t.metricas.segmentos) for (const [a, n] of Object.entries(s.llamadas_por_agente)) out[a] = (out[a] ?? 0) + n
  return out
}

export const ACCION: Record<AccionId, { verbo: string; nombre: string; pregunta: (s: string) => string; consecuencia: string }> = {
  anotar_incidente: {
    verbo: 'Anotar', nombre: 'Anotar el incidente', pregunta: () => '¿Anotar el diagnóstico en el incidente?',
    consecuencia: 'No toca el servicio. Si el diagnóstico se valida, se registra sin pedirte aprobación (regla R5).',
  },
  reiniciar_despliegue: {
    verbo: 'Reiniciar', nombre: 'Reiniciar el despliegue', pregunta: (s) => `¿Reiniciar ${s}?`,
    consecuencia: 'Toca un servicio en ejecución. Si el diagnóstico se valida, esperará tu decisión (regla R4).',
  },
  rollback_despliegue: {
    verbo: 'Revertir', nombre: 'Revertir el despliegue', pregunta: (s) => `¿Revertir ${s} a la versión anterior?`,
    consecuencia: 'Toca un servicio en ejecución. Si el diagnóstico se valida, esperará tu decisión (regla R4).',
  },
}

export const TIPO: Record<Tipo, { titulo: string; detalle: string }> = {
  validada: { titulo: 'Diagnóstico validado', detalle: 'Lo aprobó el validador, que aplica reglas fijas. No es una verificación humana.' },
  evidencia_insuficiente: { titulo: 'Evidencia insuficiente', detalle: 'El agente prefirió no concluir: lo reunido no alcanza.' },
  no_validada: { titulo: 'Diagnóstico no validado', detalle: 'Hubo evidencia y una conclusión, pero el validador la rechazó.' },
  limite: { titulo: 'Límite alcanzado', detalle: 'La investigación se cortó por un tope de pasos, intentos o presupuesto.' },
  fallo: { titulo: 'Sin diagnóstico', detalle: 'El agente no logró producir un diagnóstico.' },
}

export const ESTADO: Record<Trabajo['estado'], string> = {
  PENDING: 'En cola', RUNNING: 'En ejecución', WAITING_APPROVAL: 'Esperando aprobación', DONE: 'Terminada', FAILED: 'Falló', REJECTED: 'Rechazada',
}

/** One phrase per case for the board. Execution states that need the person come first. */
export function phraseOf(t: Trabajo): string {
  const r = reachOf(t)
  if (r === 'abierto') return 'Espera tu decisión'
  if (r === 'roto') return isResumable(t) ? 'Interrumpida, reanudable' : 'Falló, sin reanudación'
  if (r === 'tendido') return t.estado === 'PENDING' ? 'En cola' : 'En marcha, etapa no informada'
  if (r === 'cerrando') return 'Aprobada, en curso'
  if (r === 'cortado') return t.estado === 'REJECTED' ? 'Rechazada por una persona' : 'Rechazada, cerrando'
  if (r === 'efecto') return t.decision ? 'Aprobada, efecto simulado' : 'Anotada, efecto simulado'
  return TIPO[tipoOf(t) ?? 'fallo'].titulo
}

export interface Figure { cifra: string; nota: string; grave: boolean }
/** Figures of the diagnosis that the incident record does not contain, reduced to what a person has to weigh. */
export function figuresOf(t: Trabajo, claims: Claim[], sources: Source[]): { notas: Figure[]; runbook: string[] } {
  const ctx = t.aprobacion
  if (!ctx) return { notas: [], runbook: [] }
  const notas: Figure[] = []
  const runbook: string[] = []
  const known = new Set(ctx.procedencia_cifras.map((f) => f.cifra))
  const rows = [...ctx.procedencia_cifras, ...ctx.cifras_no_verificadas.filter((c) => !known.has(c)).map((cifra) => ({ cifra, origen: 'sin_respaldo' as const, detalle: null }))]
  for (const f of rows) {
    if (f.origen === 'runbook') runbook.push(f.cifra)
    else if (f.origen === 'producto') notas.push({ cifra: f.cifra, nota: `es una cuenta (${(f.detalle ?? '').replace(' x ', ' × ')}), no un dato observado`, grave: false })
    else {
      // The API compares only with the target incident; the figure may sit in a literal quote from another cited one.
      const own = ctx.hechos_del_incidente.id
      const quote = claims.find((c) => c.kind === 'hecho' && new RegExp(`(?<![\\d.,])${f.cifra.replace(/[.]/g, '\\.')}(?![\\d])`).test(c.text) && c.cites.some((x) => x !== own))
      const other = quote?.cites.find((x) => x !== own)
      if (other) notas.push({ cifra: f.cifra, nota: `no está en ${own}; aparece en un hecho citado de ${other}${letterOf(sources, other)}`, grave: false })
      else notas.push({ cifra: f.cifra, nota: 'no aparece en ninguna fuente disponible', grave: true })
    }
  }
  return { notas, runbook }
}
const letterOf = (s: Source[], id: string) => { const x = s.find((y) => y.id === id); return x ? ` (hilo ${x.letter})` : '' }

/** The validator's fixed messages (agents/validation.py) in plain words; anything unknown is shown as returned. */
export function objectionText(raw: string): string {
  const m = /^observación (\d+): no es una frase literal de .+ de (INC-\d{4})$/.exec(raw)
  return m ? `El hecho ${m[1]} no reproduce una frase literal del registro ${m[2]}.` : raw.replace(/^./, (c) => c.toUpperCase())
}

export const incidentOf = (t: Trabajo): string => t.solicitud.incidente ?? /INC-\d{4}/.exec(t.solicitud.pregunta)?.[0] ?? ''
/** What tells one case from another. The incident title is in the record only when an approval was requested. */
export function headlineOf(t: Trabajo): string {
  const h = t.aprobacion?.hechos_del_incidente
  const what = h?.titulo ?? (t.solicitud.accion ? ACCION[t.solicitud.accion].nombre.toLowerCase() : 'causa raíz y pasos')
  const inc = h?.id ?? incidentOf(t)
  return inc ? `${inc}: ${what}` : 'Consulta sin incidente'
}

/** First sentence as the headline of a step; the rest stays one click away. */
export function headTail(text: string): [string, string] {
  const m = /^(.{12,140}?[.])\s+(?=\S)/.exec(text)
  return m && text.length > 110 ? [m[1] as string, text.slice(m[0].length)] : [text, '']
}

const nf = new Intl.NumberFormat('es', { useGrouping: 'always' })
const nf1 = new Intl.NumberFormat('es', { maximumFractionDigits: 1 })
export const int = (n: number) => nf.format(n)
export const usd = (n: number | null | undefined) => (n == null ? 'sin dato' : `USD ${new Intl.NumberFormat('es', { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(n)}`)
export function dur(ms: number | null | undefined): string {
  if (ms == null) return 'sin dato'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60) return `${nf1.format(s)} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${Math.round(s % 60) ? ` ${Math.round(s % 60)} s` : ''}`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h${m % 60 ? ` ${m % 60} min` : ''}` : `${Math.floor(h / 24)} días`
}
export const clock = (iso: string) => new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC' }).format(new Date(iso))
export function since(iso: string, now: number): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000)
  if (s < 5) return 'ahora'
  return `hace ${dur(Math.floor(s) * 1000 >= 60_000 ? Math.floor(s / 60) * 60_000 : Math.floor(s) * 1000)}`
}
