// The API contract, the HTTP client, the polling loop and the browser-local registry live in api/ and lib/;
// this module is the single seam between them and the views, so retry and error semantics are defined in one place.
import type * as C from '../api/types'

export {
  ApiError,
  ContractError,
  OutcomeUnknownError,
  UnreachableError,
  api,
} from '../api/client'
export {
  CONVERSACION_ID_RE,
  ERRORES_REANUDABLES as REANUDABLES,
  INCIDENTE_RE,
  JOB_ID_RE,
  MAX_COMENTARIO,
  OPERADOR_RE,
} from '../api/types'
export { useWorkspace, type HealthState, type Workspace } from '../lib/useWorkspace'
export { buildCases, isResumable as isResumableJob, supersededBy, type Case, type JobView } from '../lib/model'

export type Trabajo = C.Trabajo
export type Solicitud = C.SolicitudTarea
export type Decision = C.DecisionAprobacion
export type AccionId = C.AccionId
export type Estado = C.EstadoTrabajo
export type Tipo = C.TipoResultado
export type Regla = C.Regla
export type Salud = C.Salud
export type ContextoAprobacion = C.ContextoAprobacion
