// Pure view-model helpers: how API records become cases, rows and status words. No I/O.

import type { RegistryEntry } from './registry'
import {
  ERRORES_REANUDABLES,
  ESTADOS_FINALES,
  type EstadoTrabajo,
  type Trabajo,
  type TipoResultado,
  esTipo,
} from '../api/types'

export interface JobView {
  entry: RegistryEntry
  trabajo: Trabajo | null // last GET response, null until the first answer
  notFound: boolean // GET answered 404 (e.g. the API was restarted with an empty store)
}

export interface Case {
  key: string
  conv: boolean
  turns: JobView[]
  last: JobView
}

export const keyOf = (j: JobView): string =>
  j.trabajo?.solicitud.conversacion_id ?? j.entry.conversacion_id ?? j.entry.job_id

export function buildCases(jobs: JobView[]): Case[] {
  const m = new Map<string, JobView[]>()
  for (const j of jobs) {
    const k = keyOf(j)
    const list = m.get(k)
    if (list) list.push(j)
    else m.set(k, [j])
  }
  const cases: Case[] = []
  for (const [key, turns] of m) {
    turns.sort((a, b) => (createdAt(a) < createdAt(b) ? -1 : createdAt(a) > createdAt(b) ? 1 : 0))
    const last = turns[turns.length - 1]
    if (last) cases.push({ key, conv: !!(last.trabajo?.solicitud.conversacion_id ?? last.entry.conversacion_id), turns, last })
  }
  // Most recent activity first.
  return cases.sort((a, b) => (updatedAt(b.last) > updatedAt(a.last) ? 1 : updatedAt(b.last) < updatedAt(a.last) ? -1 : 0))
}

const createdAt = (j: JobView) => j.trabajo?.creado_en ?? j.entry.creado_en
const updatedAt = (j: JobView) => j.trabajo?.actualizado_en ?? j.entry.creado_en

export const caseTitle = (c: Case): string => (c.conv ? c.key : truncate(c.turns[0]?.entry.pregunta ?? c.key, 48))
const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Diagnostic outcome, from the final result or (while waiting for approval) from the approval context. */
export function tipoOf(t: Trabajo | null): TipoResultado | null {
  if (!t) return null
  const v = t.resultado?.diagnostico.tipo ?? t.aprobacion?.diagnostico.tipo ?? null
  return esTipo(v) ? v : null
}

export const isTerminal = (e: EstadoTrabajo | undefined): boolean => !!e && ESTADOS_FINALES.has(e)
export const isActive = (j: JobView): boolean => !j.notFound && (!j.trabajo || !isTerminal(j.trabajo.estado))
export const isResumable = (t: Trabajo): boolean => t.estado === 'FAILED' && !!t.error && ERRORES_REANUDABLES.has(t.error.tipo)

export type RowKind = TipoResultado | 'pending' | 'failed' | 'queued' | 'running' | 'rejected' | 'unknown' | 'missing'

/** One glyph+phrase for the sidebar row: execution states that need attention first, else the diagnostic outcome. */
export function rowKind(j: JobView): RowKind {
  if (j.notFound) return 'missing'
  const t = j.trabajo
  if (!t) return 'unknown'
  switch (t.estado) {
    case 'WAITING_APPROVAL':
      return 'pending'
    case 'FAILED':
      return 'failed'
    case 'PENDING':
      return 'queued'
    case 'RUNNING':
      return 'running'
    case 'REJECTED':
      return 'rejected'
    case 'DONE':
      return tipoOf(t) ?? 'unknown'
  }
}

export const pendingJobs = (jobs: JobView[]): JobView[] => jobs.filter((j) => j.trabajo?.estado === 'WAITING_APPROVAL')

/** A FAILED turn can be resumed only if it is still the last turn of its conversation (a later turn supersedes it). */
export function supersededBy(c: Case, j: JobView): boolean {
  return c.conv && c.last.entry.job_id !== j.entry.job_id
}

export function aggregateCalls(t: Trabajo): [string, number][] {
  const agg = new Map<string, number>()
  for (const s of t.metricas.segmentos) for (const [a, n] of Object.entries(s.llamadas_por_agente)) agg.set(a, (agg.get(a) ?? 0) + n)
  return [...agg.entries()]
}

/** True when `a` is an older record of the same task than `b` (fewer transitions, or an earlier update time). */
export function isOlder(a: Trabajo, b: Trabajo): boolean {
  if (a.transiciones.length !== b.transiciones.length) return a.transiciones.length < b.transiciones.length
  return Date.parse(a.actualizado_en) < Date.parse(b.actualizado_en)
}
