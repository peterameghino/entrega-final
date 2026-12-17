import { describe, expect, it, vi } from 'vitest'
import { ApiError, DevOpsAgentClient, OutcomeUnknownError, UnreachableError } from './client'

const JOB = '0123456789abcdef0123456789abcdef'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('DevOpsAgentClient', () => {
  it('sends POST /tasks once through the same-origin proxy and returns the job', async () => {
    const f = vi.fn(async () => json(202, { job_id: JOB, estado: 'PENDING', creado_en: 'x', estado_url: `/tasks/${JOB}` }))
    const c = new DevOpsAgentClient(f as unknown as typeof fetch)
    const r = await c.createTask({ pregunta: 'hola' })
    expect(r.job_id).toBe(JOB)
    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/tasks')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ pregunta: 'hola' })
  })

  it('never retries a POST whose response is lost: reports an unknown outcome', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const c = new DevOpsAgentClient(f as unknown as typeof fetch)
    await expect(c.createTask({ pregunta: 'x' })).rejects.toBeInstanceOf(OutcomeUnknownError)
    await expect(c.decide(JOB, { aprobado: true, operador: 'ana' })).rejects.toBeInstanceOf(OutcomeUnknownError)
    await expect(c.resume(JOB)).rejects.toBeInstanceOf(OutcomeUnknownError)
    expect(f).toHaveBeenCalledTimes(3)
  })

  it('treats a proxy error page on POST as unknown outcome, on GET as unreachable', async () => {
    const f = vi.fn(async () => new Response('Bad gateway', { status: 502 }))
    const c = new DevOpsAgentClient(f as unknown as typeof fetch)
    await expect(c.resume(JOB)).rejects.toBeInstanceOf(OutcomeUnknownError)
    await expect(c.getTask(JOB)).rejects.toBeInstanceOf(UnreachableError)
  })

  it('parses 409 with estado_actual and 422 validation lists', async () => {
    const c409 = new DevOpsAgentClient((async () => json(409, { detail: 'La tarea no está esperando una aprobación', estado_actual: 'PENDING' })) as unknown as typeof fetch)
    const e = await c409.decide(JOB, { aprobado: true, operador: 'ana' }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect((e as ApiError).status).toBe(409)
    expect((e as ApiError).estadoActual).toBe('PENDING')
    const c422 = new DevOpsAgentClient((async () => json(422, { detail: [{ loc: ['body'], msg: 'una acción necesita el incidente' }] })) as unknown as typeof fetch)
    const v = await c422.createTask({ pregunta: 'x', accion: 'rollback_despliegue' }).catch((x: unknown) => x)
    expect((v as ApiError).detail).toBe('una acción necesita el incidente')
  })

  it('rejects malformed ids before any request', async () => {
    const f = vi.fn()
    const c = new DevOpsAgentClient(f as unknown as typeof fetch)
    await expect(c.getTask('../health')).rejects.toBeInstanceOf(ApiError)
    await expect(c.getConversation('a b')).rejects.toBeInstanceOf(ApiError)
    expect(f).not.toHaveBeenCalled()
  })

  it('reads /health 503 (Redis down) as degraded information, not as a transport error', async () => {
    const c = new DevOpsAgentClient((async () => json(503, { estado: 'degradado', redis: false })) as unknown as typeof fetch)
    const h = await c.health()
    expect(h.salud.estado).toBe('degradado')
  })

  it('rejects a GET body that does not match the contract', async () => {
    const c = new DevOpsAgentClient((async () => json(200, { job_id: JOB, estado: 'WEIRD' })) as unknown as typeof fetch)
    await expect(c.getTask(JOB)).rejects.toThrow(/unexpected body/)
  })
})
