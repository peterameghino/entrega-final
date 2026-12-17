import { describe, expect, it } from 'vitest'
import { ApiError, ContractError, OutcomeUnknownError, UnreachableError, type Trabajo } from './contract'
import { errText, NO_LLEGO, SIN_API } from './errors'
import { MODO } from './mode'
import { STOP, answerOf, figuresOf, headTail, objectionText, phraseOf, reachOf, read, sourcesOf, tipoOf } from './reading'
// Fixtures: GET /tasks/{id} records captured from the real orchestrator and from the scripted harness, test-only:
// they are never bundled into the page.
import raw from './fixtures/records.json'

type Rec = { pausa?: Trabajo; fallida?: Trabajo; final?: Trabajo }
const R = raw as unknown as Record<string, Rec>
const rec = (k: string, part: keyof Rec = 'final'): Trabajo => {
  const t = R[k]?.[part]
  if (!t) throw new Error(`no fixture ${k}.${part}`)
  return t
}
const all = (): [string, Trabajo][] => Object.entries(R).flatMap(([k, r]) => (['pausa', 'fallida', 'final'] as const).filter((p) => r[p]).map((p) => [`${k}.${p}`, r[p]!] as [string, Trabajo]))

describe('reading the answer', () => {
  it('keeps every item and citation of every recorded answer, and every citation has a strand', () => {
    for (const [k, t] of all()) {
      const a = answerOf(t)
      if (!a) continue
      const { claims, parsed } = read(a)
      expect(parsed, k).toBe(true)
      const body = a.includes('## ') ? a.slice(a.indexOf('## ')) : (a.split('Qué falta:')[1] ?? '')
      const items = body.split('\n').filter((l) => /^(- |\d+\. )/.test(l)).length
      expect(claims.filter((c) => c.kind !== 'cierre').length, k).toBe(items)
      const cited = new Set(claims.flatMap((c) => c.cites))
      for (const m of a.matchAll(/\[((?:INC-\d{4})|(?:[\w.-]+#\d+))\]/g)) expect(cited.has(m[1] as string), `${k} ${m[1]}`).toBe(true)
      const ids = new Set(sourcesOf(t, claims).map((s) => s.id))
      for (const c of cited) expect(ids.has(c), `${k} ${c} has a strand`).toBe(true)
    }
  })
  it('declares an unknown format instead of hiding it', () => {
    expect(read('Texto libre sin secciones').parsed).toBe(false)
  })
})

describe('how far the threads reach', () => {
  const decided = (aprobado: boolean): Trabajo => {
    const p = rec('INC-1038|reiniciar_despliegue', 'pausa')
    return { ...p, estado: aprobado ? 'RUNNING' : 'REJECTED', decision: { aprobado, operador: 'ana.sre', comentario: null, decidido_en: p.actualizado_en } }
  }
  const cases: [string, Trabajo, string][] = [
    ['waiting for a person', rec('INC-1038|reiniciar_despliegue', 'pausa'), 'abierto'],
    ['validated, read only', rec('INC-1042|'), 'lectura'],
    ['insufficient evidence', rec('INC-1060|rollback_despliegue'), 'sin_aprobar'],
    ['limit reached', rec('limite'), 'sin_aprobar'],
    ['validator rejected', rec('no_validada'), 'rechazado_validador'],
    ['low risk annotation', rec('INC-1042|anotar_incidente'), 'efecto'],
    ['interrupted', rec('interrumpida', 'fallida'), 'roto'],
    ['approved, still running', decided(true), 'cerrando'],
    ['rejected by a person', decided(false), 'cortado'],
    ['running', { ...rec('INC-1042|'), estado: 'RUNNING', resultado: null }, 'tendido'],
  ]
  it.each(cases)('%s', (_n, t, reach) => expect(reachOf(t)).toBe(reach))
  it('a finished run is never shown as validated unless the validator approved it', () => {
    for (const [k, t] of all()) {
      if (t.estado === 'DONE' && tipoOf(t) !== 'validada') {
        expect(STOP[reachOf(t)], k).toBeLessThanOrEqual(2)
        expect(phraseOf(t), k).not.toContain('Diagnóstico validado')
      }
    }
  })
  it('never places on the board a case whose stage the API does not report', () => {
    expect(STOP[reachOf(rec('interrumpida', 'fallida'))]).toBe(-1)
    expect(STOP[reachOf({ ...rec('INC-1042|'), estado: 'PENDING', resultado: null })]).toBe(-1)
  })
})

it('translates the known objections and keeps the unknown ones', () => {
  const { claims } = read(answerOf(rec('no_validada')))
  const o = claims.filter((c) => c.kind === 'objecion').map((c) => objectionText(c.text))
  expect(o[0]).toBe('El hecho 1 no reproduce una frase literal del registro INC-1042.')
  expect(objectionText('algo nuevo')).toBe('Algo nuevo')
})

describe('figures', () => {
  it('names products as sums and groups runbook figures', () => {
    const t = rec('INC-1051|reiniciar_despliegue', 'pausa')
    const { claims } = read(answerOf(t))
    const f = figuresOf(t, claims, sourcesOf(t, claims))
    expect(f.notas).toEqual([{ cifra: '240', nota: 'es una cuenta (12 × 20), no un dato observado', grave: false }])
    expect(f.runbook).toContain('200')
  })
  it('a figure quoted from another cited incident is not called unsupported', () => {
    const t = rec('INC-1038|reiniciar_despliegue', 'pausa')
    const { claims } = read(answerOf(t))
    const f = figuresOf(t, claims, sourcesOf(t, claims))
    expect(f.notas[0]?.grave).toBe(false)
    expect(f.notas[0]?.nota).toContain('INC-1042')
  })
})

describe('errors and labels', () => {
  it('a lost POST is reported as unknown, never as failed or done', () => {
    expect(errText(new OutcomeUnknownError())).toBe(NO_LLEGO)
    expect(errText(new UnreachableError())).toBe(SIN_API)
    expect(errText(new ApiError(503, 'Redis no está disponible', null))).toContain('Redis')
    expect(errText(new ApiError(422, 'No existe el incidente INC-9999', null))).toContain('INC-9999')
    expect(errText(new ContractError('x'))).toContain('formato inesperado')
  })
  it('every mode says where the answer comes from, and only the demo claims to be simulated', () => {
    expect(MODO.demo.resultado).toContain('simulado')
    expect(MODO.servicio.resultado).not.toContain('simulado')
    expect(MODO.desconocido.resultado).toContain('No se pudo confirmar')
  })
})

it('splits long steps after the first sentence and never loses text', () => {
  const s = 'Contar conexiones por origen. Con un usuario de administración: SELECT usename, application_name, state, count(*) FROM pg_stat_activity;'
  const [h, t] = headTail(s)
  expect(h).toBe('Contar conexiones por origen.')
  expect(`${h} ${t}`).toBe(s)
})

describe('inference, data and effects stay separate', () => {
  it('never lets a real provider imply real data or real effects', async () => {
    const { DATOS, EFECTOS } = await import('./mode')
    expect(DATOS).toMatch(/sintéticos/)
    expect(DATOS).toMatch(/no vuelve reales los datos/)
    expect(EFECTOS).toMatch(/simulados/)
    expect(MODO.servicio.inferencia).toMatch(/configurado en el backend/)
    expect(MODO.servicio.inferencia).toMatch(/no informa qué modelo/)
    expect(MODO.demo.inferencia).toMatch(/simulado/)
    for (const m of Object.values(MODO)) expect(m.resultado).toMatch(/toda acción es simulada/)
  })
  it('explains provider failures as server-side configuration, never as something to type here', async () => {
    const { providerHint, SIN_WORKERS } = await import('./errors')
    expect(providerHint('ConfigurationError')).toMatch(/LLM_\* en el \.env del servidor/)
    expect(providerHint('LLMAuthenticationError')).toMatch(/\.env del servidor/)
    expect(providerHint('LLMRateLimitError')).toMatch(/limitó/)
    expect(providerHint('Cancelada')).toBeNull()
    expect(providerHint('IndexError')).toBeNull()
    expect(providerHint(undefined)).toBeNull()
    expect(SIN_WORKERS).toMatch(/no avanzarán/)
  })
})
