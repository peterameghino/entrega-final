import { describe, expect, it } from 'vitest'
import type { Trabajo } from '../api/types'
import { buildCases, isOlder, isResumable, rowKind, supersededBy, tipoOf } from './model'
import { mergeEntries, loadRegistry, REGISTRY_KEY } from './registry'

const id = (n: number) => n.toString(16).padStart(32, '0')
function trabajo(p: Partial<Trabajo> & { job_id: string }): Trabajo {
  return {
    estado: 'DONE',
    creado_en: '2026-12-05T10:00:00.000Z',
    actualizado_en: '2026-12-05T10:00:05.000Z',
    solicitud: { pregunta: 'q' },
    recuperacion_pedida: false,
    metricas: { llamadas_llm: 0, tokens_entrada: 0, tokens_salida: 0, segmentos: [] },
    transiciones: [],
    ...p,
  }
}
const view = (t: Trabajo, conv: string | null = null) => ({
  entry: { job_id: t.job_id, conversacion_id: conv, pregunta: 'q', creado_en: t.creado_en },
  trabajo: t,
  notFound: false,
})
const diag = (tipo: string) => ({ respuesta: 'r', diagnostico: { tipo, causa: 'c', motivo: 'm', fuentes: [], incidentes: [] } }) as unknown as Trabajo['resultado']

describe('outcome vs execution state', () => {
  it('DONE without a validated diagnosis is never shown as validated', () => {
    for (const tipo of ['evidencia_insuficiente', 'no_validada', 'limite', 'fallo'] as const) {
      const t = trabajo({ job_id: id(1), estado: 'DONE', resultado: diag(tipo) })
      expect(tipoOf(t)).toBe(tipo)
      expect(rowKind(view(t))).toBe(tipo)
    }
  })
  it('attention states win over the outcome in the case row', () => {
    expect(rowKind(view(trabajo({ job_id: id(2), estado: 'WAITING_APPROVAL' })))).toBe('pending')
    expect(rowKind(view(trabajo({ job_id: id(3), estado: 'REJECTED', resultado: diag('validada') })))).toBe('rejected')
    expect(rowKind(view(trabajo({ job_id: id(4), estado: 'FAILED' })))).toBe('failed')
  })
  it('an unknown tipo string is not coerced into an outcome', () => {
    expect(tipoOf(trabajo({ job_id: id(5), resultado: diag('otra_cosa') }))).toBeNull()
  })
  it('only infrastructure failures are resumable', () => {
    expect(isResumable(trabajo({ job_id: id(6), estado: 'FAILED', error: { tipo: 'Cancelada', mensaje: '' } }))).toBe(true)
    expect(isResumable(trabajo({ job_id: id(7), estado: 'FAILED', error: { tipo: 'LLMError', mensaje: '' } }))).toBe(false)
  })
})

describe('cases', () => {
  it('groups conversation turns and marks earlier turns as superseded', () => {
    const a = view(trabajo({ job_id: id(8), creado_en: '2026-12-05T10:00:00Z', solicitud: { pregunta: 'a', conversacion_id: 'g1' } }), 'g1')
    const b = view(trabajo({ job_id: id(9), creado_en: '2026-12-05T10:01:00Z', solicitud: { pregunta: 'b', conversacion_id: 'g1' } }), 'g1')
    const solo = view(trabajo({ job_id: id(10) }))
    const cs = buildCases([b, solo, a])
    const g = cs.find((c) => c.key === 'g1')!
    expect(g.turns.map((t) => t.entry.job_id)).toEqual([id(8), id(9)])
    expect(supersededBy(g, a)).toBe(true)
    expect(supersededBy(g, b)).toBe(false)
    expect(cs).toHaveLength(2)
  })
})

describe('registry', () => {
  it('ignores corrupted or foreign entries', () => {
    const kv = { getItem: () => JSON.stringify([{ job_id: 'nope' }, { job_id: id(11), conversacion_id: null, pregunta: 'x', creado_en: 't' }]), setItem: () => undefined }
    expect(loadRegistry(kv).map((e) => e.job_id)).toEqual([id(11)])
    expect(loadRegistry({ getItem: () => '{bad json', setItem: () => undefined })).toEqual([])
    expect(REGISTRY_KEY).toMatch(/registry/)
  })
  it('merges without duplicates', () => {
    const e = { job_id: id(12), conversacion_id: null, pregunta: 'x', creado_en: 't' }
    expect(mergeEntries([e], [e])).toHaveLength(1)
  })
})

describe('stale responses', () => {
  it('a GET answered after the POST that changed the task is recognised as older', () => {
    const waiting = trabajo({ job_id: id(13), estado: 'WAITING_APPROVAL', actualizado_en: '2026-12-05T10:00:05.000Z', transiciones: [{ estado: 'PENDING', en: 'a' }, { estado: 'RUNNING', en: 'b' }, { estado: 'WAITING_APPROVAL', en: 'c' }] })
    const decided = trabajo({ job_id: id(13), estado: 'PENDING', actualizado_en: '2026-12-05T10:00:06.000Z', transiciones: [...waiting.transiciones, { estado: 'PENDING', en: 'd' }] })
    expect(isOlder(waiting, decided)).toBe(true)
    expect(isOlder(decided, waiting)).toBe(false)
    expect(isOlder(decided, decided)).toBe(false)
  })
})
