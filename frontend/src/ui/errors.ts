// One wording per failure of the accepted client. POSTs are never retried: when the answer is lost the outcome is
// unknown and the page says so, then re-reads state with a GET.
import { ApiError, ContractError, OutcomeUnknownError, UnreachableError } from './contract'

export const NO_LLEGO = 'No llegó la respuesta de la API. La solicitud no se reintentó: puede haberse registrado o no.'
export const SIN_WORKERS =
  'No hay workers activos: las tareas en cola no avanzarán hasta que arranque uno. En el servicio configurado, el worker no arranca si falta LLM_PROVIDER, LLM_MODEL o la clave en el .env del servidor.'
export const SIN_API = 'No se puede contactar la API. Comprueba que el servicio esté en marcha.'

export function errText(e: unknown): string {
  if (e instanceof OutcomeUnknownError) return NO_LLEGO
  if (e instanceof UnreachableError) return SIN_API
  if (e instanceof ContractError) return 'La API respondió con un formato inesperado. No se muestra nada que no se pudo leer.'
  if (e instanceof ApiError) {
    if (e.status === 503) return 'La API no puede usar Redis en este momento (503). Prueba de nuevo más tarde.'
    if (e.status === 404) return 'La API no tiene ese registro (404).'
    return `La API rechazó la solicitud (${e.status}): ${e.detail || 'sin detalle'}.`
  }
  return `Error inesperado: ${e instanceof Error ? e.message : String(e)}`
}

// Failures of the configured model provider, as the worker reports them (errors.py type names). The fix is always on
// the server: credentials are never entered in this page.
const PROVEEDOR: Record<string, string> = {
  ConfigurationError:
    'El backend rechazó la configuración del proveedor para esta tarea (un valor de LLM_* en el .env del servidor). Se corrige en el servidor y se reinicia el worker; después inicia una investigación nueva.',
  LLMAuthenticationError:
    'El proveedor rechazó la clave configurada en el backend. Revísala en el .env del servidor y reinicia el worker; después inicia una investigación nueva.',
  LLMConnectionError: 'No se pudo contactar al proveedor del modelo. Prueba más tarde con una investigación nueva.',
  LLMTimeoutError: 'El proveedor del modelo no respondió a tiempo. Prueba más tarde con una investigación nueva.',
  LLMRateLimitError: 'El proveedor limitó el uso (cuota o tasa de solicitudes). Prueba más tarde con una investigación nueva.',
  LLMBadRequestError: 'El proveedor rechazó la solicitud; por ejemplo, LLM_MODEL no está disponible para la cuenta configurada.',
  LLMInvalidResponseError: 'El proveedor respondió con un formato que el agente no pudo usar.',
  StructuredOutputError: 'El proveedor respondió con un formato que el agente no pudo usar.',
  KnowledgeBaseError: 'El servicio no pudo consultar su base de runbooks.',
}

export const providerHint = (tipo: string | undefined): string | null => (tipo ? PROVEEDOR[tipo] ?? null : null)
