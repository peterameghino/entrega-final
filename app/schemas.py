"""Contratos Pydantic de la API y del registro de cada tarea (Módulo 7).

Ciclo de vida de una tarea (`EstadoTrabajo`):

    PENDING -> RUNNING -> DONE                       (sin acción crítica: diagnóstico y, si corresponde, acción leve)
                       -> WAITING_APPROVAL -> PENDING -> RUNNING -> DONE      (aprobada: se ejecuta la acción simulada)
                                                                -> REJECTED  (rechazada: la acción no se ejecuta)
                       -> FAILED                     (error técnico; nunca un resultado de dominio)

`DONE` incluye los cierres de dominio del orquestador (evidencia insuficiente, límites acotados): el detalle está en
`resultado.diagnostico.tipo`. `FAILED` es solo para excepciones técnicas, con un error saneado.

Una tarea interrumpida por la infraestructura (`WorkerInterrumpido`, `Cancelada`, `RedisNoDisponible`) puede volver de
FAILED a PENDING con `POST /tasks/{job_id}/resume`: continúa desde su último checkpoint, nunca de forma automática.
"""

from datetime import UTC, datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, model_validator

from rag.chain import MAX_QUESTION_CHARS
from state import ID_INCIDENTE_RE, ResultadoConsulta

EstadoTrabajo = Literal["PENDING", "RUNNING", "WAITING_APPROVAL", "DONE", "FAILED", "REJECTED"]
ESTADOS_FINALES: frozenset[str] = frozenset({"DONE", "FAILED", "REJECTED"})
# Fallas de infraestructura después de las cuales la tarea puede continuar desde su checkpoint si alguien lo pide.
ERRORES_REANUDABLES: frozenset[str] = frozenset({"WorkerInterrumpido", "Cancelada", "RedisNoDisponible"})
AccionId = Literal["anotar_incidente", "reiniciar_despliegue", "rollback_despliegue"]
JOB_ID_RE = r"^[0-9a-f]{32}$"
CONVERSACION_ID_RE = r"^[A-Za-z0-9._-]{1,64}$"

JobId = Annotated[str, StringConstraints(pattern=JOB_ID_RE)]
ConversacionId = Annotated[str, StringConstraints(pattern=CONVERSACION_ID_RE)]
Pregunta = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_QUESTION_CHARS)]
Operador = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z0-9._-]{1,64}$")]
IncidenteRef = Annotated[str, StringConstraints(pattern=ID_INCIDENTE_RE)]


def ahora() -> str:
    """Marca de tiempo UTC con milisegundos (ISO 8601)."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ms_entre(inicio: str | None, fin: str | None) -> float | None:
    if not inicio or not fin:
        return None
    a = datetime.fromisoformat(inicio.replace("Z", "+00:00"))
    b = datetime.fromisoformat(fin.replace("Z", "+00:00"))
    return round((b - a).total_seconds() * 1000, 1)


class _Contrato(BaseModel):
    model_config = ConfigDict(extra="forbid")


# --- Entrada --------------------------------------------------------------------------------------------------------


class SolicitudTarea(_Contrato):
    """Una tarea para el equipo de agentes. `accion` (opcional) pide además una remediación SIMULADA sobre el servicio
    del `incidente`: la política de riesgo decide si necesita aprobación humana."""

    pregunta: Pregunta = Field(examples=["Investigá el incidente INC-1042 hasta la causa raíz y proponé los pasos."])
    accion: AccionId | None = Field(default=None, description="Acción simulada a proponer después del diagnóstico.")
    incidente: IncidenteRef | None = Field(
        default=None, description="Incidente sobre cuyo servicio actuaría la acción (obligatorio si hay acción)."
    )
    conversacion_id: ConversacionId | None = Field(
        default=None,
        description="Conversación a la que pertenece la tarea. Una pregunta de seguimiento que no nombra un incidente "
        "recibe como contexto el turno anterior; una conversación admite un solo turno activo a la vez.",
        examples=["guardia-orders-api"],
    )

    @model_validator(mode="after")
    def _accion_con_incidente(self) -> Self:
        if self.accion is not None and self.incidente is None:
            raise ValueError("una acción necesita el incidente sobre el que actuaría")
        return self


class DecisionAprobacion(_Contrato):
    """Decisión humana sobre la acción crítica propuesta. `aprobado` debe ser un booleano JSON (no "true")."""

    aprobado: StrictBool
    operador: Operador = Field(description="Quién decide (identificador libre, sin espacios).")
    comentario: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] | None = None


class DecisionRegistrada(DecisionAprobacion):
    decidido_en: str


# --- Salida ---------------------------------------------------------------------------------------------------------


class ErrorSeguro(_Contrato):
    """Error técnico saneado: tipo y mensaje sin credenciales ni contenido del modelo."""

    tipo: str
    mensaje: str


class PropuestaAccion(_Contrato):
    """Acción concreta que arma la política solo con el catálogo y el registro del incidente (nunca con texto del
    modelo). Es simulada: el comando no se ejecuta."""

    accion: AccionId
    descripcion: str
    incidente: IncidenteRef
    servicio: str
    entorno: str
    severidad: str
    comando_simulado: str
    simulada: Literal[True]


class RiesgoTarea(_Contrato):
    """Evaluación de la política de riesgo (`riesgo-v1`): regla aplicada, nivel y, si corresponde, la propuesta."""

    politica: str
    regla: Literal["R1", "R2", "R3", "R4", "R5", "R6"]
    nivel: Literal["ninguno", "bajo", "critico"]
    requiere_aprobacion: bool
    motivo: str
    propuesta: PropuestaAccion | None = None


class EfectoSimulado(_Contrato):
    """Registro de la acción simulada (uno por tarea como máximo; `repetido` si el mismo efecto se pidió otra vez)."""

    job_id: JobId
    accion: AccionId
    servicio: str
    comando_simulado: str
    aprobado_por: str | None
    ejecutado_en: str
    simulada: Literal[True]
    repetido: bool


class AccionTarea(_Contrato):
    estado: Literal["no_solicitada", "no_propuesta", "ejecutada", "rechazada"]
    motivo: str | None = None
    efecto: EfectoSimulado | None = None


class ResultadoTarea(_Contrato):
    """Resultado de una tarea terminada: respuesta del orquestador, su cierre tipado, el riesgo y la acción."""

    respuesta: str
    diagnostico: ResultadoConsulta
    riesgo: RiesgoTarea | None = None
    accion: AccionTarea | None = None


class RiesgoAprobacion(_Contrato):
    nivel: Literal["ninguno", "bajo", "critico"]
    regla: Literal["R1", "R2", "R3", "R4", "R5", "R6"]
    motivo: str
    politica: str


class DiagnosticoAprobacion(_Contrato):
    tipo: str | None
    causa: str | None
    fuentes: list[str]
    respuesta: str


class HechosIncidente(_Contrato):
    id: IncidenteRef
    titulo: str
    sintomas: list[str]
    evidencia: list[str]
    cambios_recientes: list[str]


class ProcedenciaCifra(_Contrato):
    """De dónde puede venir una cifra del diagnóstico que el registro no contiene (informativo, determinista)."""

    cifra: str
    origen: Literal["runbook", "producto", "sin_respaldo"]
    detalle: str | None = None  # id del fragmento, o la cuenta («12 x 20»)


class ContextoAprobacion(_Contrato):
    """Lo que ve quien aprueba una acción crítica. Los hechos del incidente van separados del texto del modelo;
    `cifras_no_verificadas` señala números del diagnóstico que no figuran en el registro y `procedencia_cifras` dice de
    dónde puede venir cada uno (informativo: no autoriza ni bloquea nada)."""

    accion_propuesta: PropuestaAccion
    riesgo: RiesgoAprobacion
    diagnostico: DiagnosticoAprobacion
    hechos_del_incidente: HechosIncidente
    cifras_no_verificadas: list[str]
    procedencia_cifras: list[ProcedenciaCifra] = Field(default_factory=list)
    instrucciones: str


class TurnoConversacion(_Contrato):
    """Lugar de la tarea en su conversación. `contexto` es lo que se agregó a la pregunta para el orquestador (el turno
    anterior, armado sin texto del modelo); es `None` si la pregunta ya nombra un incidente o es el primer turno."""

    id: ConversacionId
    turno: int = Field(ge=1)
    anterior: JobId | None = None
    contexto: str | None = None


class Segmento(_Contrato):
    """Un tramo de ejecución en el worker: la ejecución inicial, la reanudación tras la aprobación o la recuperación
    desde el checkpoint de una tarea interrumpida."""

    fase: Literal["ejecucion", "reanudacion", "recuperacion"]
    worker: str
    inicio: str
    fin: str | None = None
    duracion_ms: float | None = None
    trace_id: str | None = None
    llamadas_llm: int = 0
    llamadas_por_agente: dict[str, int] = Field(default_factory=dict)
    errores_llm: int = 0  # solicitudes fallidas (cada una se reintenta o termina la consulta)
    tokens_entrada: int = 0
    tokens_salida: int = 0
    costo_estimado_usd: float | None = None


class Metricas(_Contrato):
    """Tiempos separados: espera en cola, ejecución del grafo y espera de la aprobación humana. La latencia de
    aceptación HTTP la mide el cliente (y el encabezado `Server-Timing` de POST /tasks)."""

    espera_en_cola_ms: float | None = None  # desde la aceptación hasta que un worker la toma
    ejecucion_ms: float | None = None  # suma de los segmentos (grafo; excluye cola y aprobación)
    espera_aprobacion_ms: float | None = None  # desde la pausa hasta la decisión humana
    espera_reanudacion_ms: float | None = None  # desde la decisión hasta que un worker reanuda
    total_ms: float | None = None  # desde la aceptación hasta el estado final
    llamadas_llm: int = 0
    tokens_entrada: int = 0
    tokens_salida: int = 0
    costo_estimado_usd: float | None = None
    segmentos: list[Segmento] = Field(default_factory=list)


class Transicion(_Contrato):
    estado: EstadoTrabajo
    en: str
    detalle: str | None = None


class Trabajo(_Contrato):
    """Registro persistido de una tarea (también es la respuesta de GET /tasks/{job_id})."""

    job_id: JobId
    estado: EstadoTrabajo
    creado_en: str
    actualizado_en: str
    solicitud: SolicitudTarea
    worker: str | None = None  # worker que la ejecuta (solo en RUNNING)
    # Segmento en curso (solo en RUNNING): `<worker>/<token>` único por segmento. Cerca las escrituras, los checkpoints
    # y el efecto de un segmento viejo, aunque sea del mismo worker (varios consumidores comparten su id).
    ejecucion: str | None = None
    conversacion: TurnoConversacion | None = None
    resultado: ResultadoTarea | None = None  # respuesta, diagnóstico, riesgo y acción (al terminar)
    aprobacion: ContextoAprobacion | None = None  # contexto de la acción propuesta (WAITING_APPROVAL y después)
    decision: DecisionRegistrada | None = None
    error: ErrorSeguro | None = None
    recuperacion_pedida: bool = False  # PENDING tras POST /resume: el próximo segmento parte del checkpoint
    esperando_desde: str | None = None
    metricas: Metricas = Field(default_factory=Metricas)
    transiciones: list[Transicion] = Field(default_factory=list)

    def con_estado(self, estado: EstadoTrabajo, detalle: str | None = None) -> "Trabajo":
        momento = ahora()
        return self.model_copy(
            update={
                "estado": estado,
                "actualizado_en": momento,
                "transiciones": [*self.transiciones, Transicion(estado=estado, en=momento, detalle=detalle)],
            }
        )


class TareaAceptada(_Contrato):
    job_id: JobId
    estado: Literal["PENDING"]
    creado_en: str
    estado_url: str


class ResumenTurno(_Contrato):
    turno: int
    job_id: JobId
    estado: EstadoTrabajo
    pregunta: str
    tipo: str | None = None  # resultado del diagnóstico, si terminó
    respuesta: str | None = None


class Conversacion(_Contrato):
    """Los turnos de una conversación, en orden, con su estado y su respuesta."""

    conversacion_id: ConversacionId
    turnos: list[ResumenTurno]


class Salud(_Contrato):
    estado: Literal["ok", "degradado"]
    redis: bool
    en_cola: int | None = None
    workers_activos: int | None = None


class ErrorApi(_Contrato):
    detail: str
    estado_actual: EstadoTrabajo | None = None
