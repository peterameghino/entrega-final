// Browser-local task registry. The API has no task list, so the browser remembers the ids it created (or that the
// operator opened by id). This list is NOT server state: every status shown comes from GET /tasks/{id}.

import { CONVERSACION_ID_RE, JOB_ID_RE } from '../api/types'

export interface RegistryEntry {
  job_id: string
  conversacion_id: string | null
  pregunta: string
  creado_en: string
}

export const REGISTRY_KEY = 'devops-agent.workspace.registry.v1'
const MAX_ENTRIES = 200

export interface KV {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}

function valid(e: unknown): e is RegistryEntry {
  if (!e || typeof e !== 'object') return false
  const x = e as Record<string, unknown>
  return (
    typeof x.job_id === 'string' &&
    JOB_ID_RE.test(x.job_id) &&
    (x.conversacion_id === null || (typeof x.conversacion_id === 'string' && CONVERSACION_ID_RE.test(x.conversacion_id))) &&
    typeof x.pregunta === 'string' &&
    typeof x.creado_en === 'string'
  )
}

export function loadRegistry(kv: KV | null): RegistryEntry[] {
  if (!kv) return []
  try {
    const raw = kv.getItem(REGISTRY_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter(valid) : []
  } catch {
    return []
  }
}

export function saveRegistry(kv: KV | null, entries: RegistryEntry[]): void {
  if (!kv) return
  try {
    kv.setItem(REGISTRY_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)))
  } catch {
    /* storage full or disabled: the list lives only in memory */
  }
}

/** Adds entries not already present (by job_id), keeping creation order. */
export function mergeEntries(current: RegistryEntry[], extra: RegistryEntry[]): RegistryEntry[] {
  const seen = new Set(current.map((e) => e.job_id))
  const out = [...current]
  for (const e of extra) if (!seen.has(e.job_id)) (seen.add(e.job_id), out.push(e))
  return out.sort((a, b) => (a.creado_en < b.creado_en ? -1 : a.creado_en > b.creado_en ? 1 : 0))
}

export function safeStorage(): KV | null {
  try {
    const s = window.localStorage
    const k = '__probe__'
    s.setItem(k, k)
    s.removeItem(k)
    return s
  } catch {
    return null
  }
}
