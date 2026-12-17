// Typed HTTP client for the DevOps Agent API, reached through the same-origin proxy (/api -> FastAPI on loopback).
//
// Retry contract (the API has no Idempotency-Key):
// - GET requests may be repeated freely (the polling loop does so, with backoff).
// - POST /tasks, /approve and /resume are sent exactly once per user action and NEVER retried automatically. If the
//   response is lost (network error or timeout) the outcome is unknown: the caller must re-read state with a GET.

import {
  type Conversacion,
  type DecisionAprobacion,
  type EstadoTrabajo,
  type Salud,
  type SolicitudTarea,
  type TareaAceptada,
  type Trabajo,
  CONVERSACION_ID_RE,
  JOB_ID_RE,
  esEstado,
} from './types'

export const API_BASE = '/api'
const GET_TIMEOUT_MS = 8000
const POST_TIMEOUT_MS = 15000

/** The API answered with an HTTP error (4xx/5xx with a JSON body from FastAPI). */
export class ApiError extends Error {
  readonly status: number
  readonly detail: string
  readonly estadoActual: EstadoTrabajo | null
  constructor(status: number, detail: string, estadoActual: EstadoTrabajo | null) {
    super(`HTTP ${status}: ${detail}`)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
    this.estadoActual = estadoActual
  }
}

/** The API could not be reached (proxy up, backend down; or the local server itself is down). */
export class UnreachableError extends Error {
  constructor(message = 'API unreachable') {
    super(message)
    this.name = 'UnreachableError'
  }
}

/** A consequential POST was sent but no response arrived: it may or may not have taken effect. */
export class OutcomeUnknownError extends Error {
  constructor(message = 'request outcome unknown') {
    super(message)
    this.name = 'OutcomeUnknownError'
  }
}

/** The API answered 2xx with a body that does not match the expected contract. */
export class ContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractError'
  }
}

type Fetch = typeof fetch

function detailText(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    // FastAPI/Pydantic validation errors: [{loc, msg, ...}]
    return detail
      .map((d) => (d && typeof d === 'object' && 'msg' in d ? String((d as { msg: unknown }).msg) : JSON.stringify(d)))
      .join('; ')
  }
  return detail == null ? '' : JSON.stringify(detail)
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined // not JSON (e.g. a proxy error page)
  }
}

export interface RequestOptions {
  signal?: AbortSignal
}

export class DevOpsAgentClient {
  private readonly fetchImpl: Fetch
  private readonly base: string

  constructor(fetchImpl: Fetch = (...a) => fetch(...a), base: string = API_BASE) {
    this.fetchImpl = fetchImpl
    this.base = base
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    opts: RequestOptions = {},
  ): Promise<{ status: number; data: unknown }> {
    const consequential = method === 'POST'
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), consequential ? POST_TIMEOUT_MS : GET_TIMEOUT_MS)
    const onAbort = () => ctrl.abort(opts.signal?.reason)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    let res: Response
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
        credentials: 'same-origin',
        cache: 'no-store',
      })
    } catch (err) {
      if (opts.signal?.aborted) throw err // cancelled by the caller (e.g. component unmounted)
      if (consequential) throw new OutcomeUnknownError(err instanceof Error ? err.message : String(err))
      throw new UnreachableError(err instanceof Error ? err.message : String(err))
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const data = await readJson(res)
    if (res.ok) return { status: res.status, data }
    // The dev/preview proxy answers 5xx without a FastAPI JSON body when the backend is down.
    const fromApi = data !== undefined && data !== null && typeof data === 'object' && ('detail' in data || 'estado' in data)
    if (!fromApi) {
      if (consequential) throw new OutcomeUnknownError(`HTTP ${res.status}`)
      throw new UnreachableError(`HTTP ${res.status}`)
    }
    const obj = (data ?? {}) as { detail?: unknown; estado_actual?: unknown }
    throw new ApiError(res.status, detailText(obj.detail), esEstado(obj.estado_actual) ? obj.estado_actual : null)
  }

  async health(opts?: RequestOptions): Promise<{ status: number; salud: Salud }> {
    try {
      const { status, data } = await this.request('GET', '/health', undefined, opts)
      return { status, salud: data as Salud }
    } catch (err) {
      // /health answers 503 with a Salud body when Redis is down: that is information, not a transport error.
      if (err instanceof UnreachableError) throw err
      if (err instanceof ApiError && err.status === 503) return { status: 503, salud: { estado: 'degradado', redis: false } }
      throw err
    }
  }

  async createTask(solicitud: SolicitudTarea): Promise<TareaAceptada> {
    const { data } = await this.request('POST', '/tasks', solicitud)
    const d = data as TareaAceptada
    if (!d || typeof d.job_id !== 'string' || !JOB_ID_RE.test(d.job_id)) throw new ContractError('POST /tasks: missing job_id')
    return d
  }

  async getTask(jobId: string, opts?: RequestOptions): Promise<Trabajo> {
    assertJobId(jobId)
    const { data } = await this.request('GET', `/tasks/${jobId}`, undefined, opts)
    const t = data as Trabajo
    if (!t || t.job_id !== jobId || !esEstado(t.estado)) throw new ContractError('GET /tasks/{id}: unexpected body')
    return t
  }

  async decide(jobId: string, decision: DecisionAprobacion): Promise<Trabajo> {
    assertJobId(jobId)
    const { data } = await this.request('POST', `/tasks/${jobId}/approve`, decision)
    return data as Trabajo
  }

  async resume(jobId: string): Promise<Trabajo> {
    assertJobId(jobId)
    const { data } = await this.request('POST', `/tasks/${jobId}/resume`, undefined)
    return data as Trabajo
  }

  async getConversation(id: string, opts?: RequestOptions): Promise<Conversacion> {
    if (!CONVERSACION_ID_RE.test(id)) throw new ApiError(422, 'invalid conversation id', null)
    const { data } = await this.request('GET', `/conversations/${encodeURIComponent(id)}`, undefined, opts)
    return data as Conversacion
  }
}

function assertJobId(jobId: string): void {
  if (!JOB_ID_RE.test(jobId)) throw new ApiError(422, 'invalid job id', null)
}

export const api = new DevOpsAgentClient()
