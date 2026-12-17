// Typed mirror of the existing FastAPI contract (app/schemas.py and state.ResultadoConsulta). Field names stay in
// Spanish exactly as the API returns them: they are contract, not UI copy. Keep in sync with the backend.

export const ESTADOS = ['PENDING', 'RUNNING', 'WAITING_APPROVAL', 'DONE', 'FAILED', 'REJECTED'] as const
export type EstadoTrabajo = (typeof ESTADOS)[number]
export const ESTADOS_FINALES: ReadonlySet<EstadoTrabajo> = new Set(['DONE', 'FAILED', 'REJECTED'])
/** Infrastructure failures after which POST /tasks/{id}/resume is admitted (app/schemas.py ERRORES_REANUDABLES). */
export const ERRORES_REANUDABLES: ReadonlySet<string> = new Set(['WorkerInterrumpido', 'Cancelada', 'RedisNoDisponible'])

/** Diagnostic outcome of the orchestrator. Independent of the execution state: DONE is never "validated". */
export const TIPOS = ['validada', 'evidencia_insuficiente', 'no_validada', 'limite', 'fallo'] as const
export type TipoResultado = (typeof TIPOS)[number]

export const ACCIONES = ['anotar_incidente', 'reiniciar_despliegue', 'rollback_despliegue'] as const
export type AccionId = (typeof ACCIONES)[number]
export type Regla = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6'
export type Nivel = 'ninguno' | 'bajo' | 'critico'

export const JOB_ID_RE = /^[0-9a-f]{32}$/
export const CONVERSACION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
export const OPERADOR_RE = /^[A-Za-z0-9._-]{1,64}$/
export const INCIDENTE_RE = /^INC-[0-9]{4}$/
export const MAX_COMENTARIO = 500

export interface SolicitudTarea {
  pregunta: string
  accion?: AccionId | null
  incidente?: string | null
  conversacion_id?: string | null
}

export interface DecisionAprobacion {
  aprobado: boolean
  operador: string
  comentario?: string | null
}

export interface DecisionRegistrada extends DecisionAprobacion {
  decidido_en: string
}

export interface ErrorSeguro {
  tipo: string
  mensaje: string
}

export interface PropuestaAccion {
  accion: AccionId
  descripcion: string
  incidente: string
  servicio: string
  entorno: string
  severidad: string
  comando_simulado: string
  simulada: true
}

export interface RiesgoTarea {
  politica: string
  regla: Regla
  nivel: Nivel
  requiere_aprobacion: boolean
  motivo: string
  propuesta?: PropuestaAccion | null
}

export interface EfectoSimulado {
  job_id: string
  accion: AccionId
  servicio: string
  comando_simulado: string
  aprobado_por: string | null
  ejecutado_en: string
  simulada: true
  repetido: boolean
}

export interface AccionTarea {
  estado: 'no_solicitada' | 'no_propuesta' | 'ejecutada' | 'rechazada'
  motivo?: string | null
  efecto?: EfectoSimulado | null
}

export interface ResultadoConsulta {
  tipo: TipoResultado
  causa: string
  motivo: string
  fuentes: string[]
  incidentes: string[]
  investigacion_version?: number | null
  diagnostico_version?: number | null
  seleccion_por_defecto?: boolean
}

export interface ResultadoTarea {
  respuesta: string
  diagnostico: ResultadoConsulta
  riesgo?: RiesgoTarea | null
  accion?: AccionTarea | null
}

export interface RiesgoAprobacion {
  nivel: Nivel
  regla: Regla
  motivo: string
  politica: string
}

export interface DiagnosticoAprobacion {
  tipo: string | null
  causa: string | null
  fuentes: string[]
  respuesta: string
}

export interface HechosIncidente {
  id: string
  titulo: string
  sintomas: string[]
  evidencia: string[]
  cambios_recientes: string[]
}

export interface ProcedenciaCifra {
  cifra: string
  origen: 'runbook' | 'producto' | 'sin_respaldo'
  detalle?: string | null
}

export interface ContextoAprobacion {
  accion_propuesta: PropuestaAccion
  riesgo: RiesgoAprobacion
  diagnostico: DiagnosticoAprobacion
  hechos_del_incidente: HechosIncidente
  cifras_no_verificadas: string[]
  procedencia_cifras: ProcedenciaCifra[]
  instrucciones: string
}

export interface TurnoConversacion {
  id: string
  turno: number
  anterior?: string | null
  contexto?: string | null
}

export interface Segmento {
  fase: 'ejecucion' | 'reanudacion' | 'recuperacion'
  worker: string
  inicio: string
  fin?: string | null
  duracion_ms?: number | null
  trace_id?: string | null
  llamadas_llm: number
  llamadas_por_agente: Record<string, number>
  errores_llm: number
  tokens_entrada: number
  tokens_salida: number
  costo_estimado_usd?: number | null
}

export interface Metricas {
  espera_en_cola_ms?: number | null
  ejecucion_ms?: number | null
  espera_aprobacion_ms?: number | null
  espera_reanudacion_ms?: number | null
  total_ms?: number | null
  llamadas_llm: number
  tokens_entrada: number
  tokens_salida: number
  costo_estimado_usd?: number | null
  segmentos: Segmento[]
}

export interface Transicion {
  estado: EstadoTrabajo
  en: string
  detalle?: string | null
}

/** GET /tasks/{job_id}: the persisted record of one task. */
export interface Trabajo {
  job_id: string
  estado: EstadoTrabajo
  creado_en: string
  actualizado_en: string
  solicitud: SolicitudTarea
  worker?: string | null
  ejecucion?: string | null
  conversacion?: TurnoConversacion | null
  resultado?: ResultadoTarea | null
  aprobacion?: ContextoAprobacion | null
  decision?: DecisionRegistrada | null
  error?: ErrorSeguro | null
  recuperacion_pedida: boolean
  esperando_desde?: string | null
  metricas: Metricas
  transiciones: Transicion[]
}

export interface TareaAceptada {
  job_id: string
  estado: 'PENDING'
  creado_en: string
  estado_url: string
}

export interface ResumenTurno {
  turno: number
  job_id: string
  estado: EstadoTrabajo
  pregunta: string
  tipo?: string | null
  respuesta?: string | null
}

export interface Conversacion {
  conversacion_id: string
  turnos: ResumenTurno[]
}

export interface Salud {
  estado: 'ok' | 'degradado'
  redis: boolean
  en_cola?: number | null
  workers_activos?: number | null
}

export const esTipo = (v: unknown): v is TipoResultado => typeof v === 'string' && (TIPOS as readonly string[]).includes(v)
export const esEstado = (v: unknown): v is EstadoTrabajo =>
  typeof v === 'string' && (ESTADOS as readonly string[]).includes(v)
