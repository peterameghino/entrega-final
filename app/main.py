"""API REST del DevOps Agent: acepta tareas (sueltas o como turnos de una conversación), informa su estado, recibe
aprobaciones humanas y permite continuar desde su checkpoint una tarea que la infraestructura interrumpió.

Uso local (con Redis en marcha; la API no necesita claves del LLM):
    uvicorn app.main:app --host 127.0.0.1 --port 8000      # documentación interactiva en /docs

La API nunca ejecuta agentes: persiste la tarea y la encola en una transacción de Redis y responde enseguida con el
`job_id` (202). Toda operación del event loop es de Redis asíncrono; el trabajo pesado está en `app/worker.py`.
"""

import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Any

from fastapi import FastAPI, Path, Request, Response
from fastapi.responses import JSONResponse
from redis.asyncio import Redis
from redis.exceptions import RedisError

from agent import cargar_incidentes
from app.config import cargar_ajustes
from app.schemas import (
    CONVERSACION_ID_RE,
    JOB_ID_RE,
    Conversacion,
    DecisionAprobacion,
    DecisionRegistrada,
    ErrorApi,
    ResumenTurno,
    Salud,
    SolicitudTarea,
    TareaAceptada,
    Trabajo,
    ahora,
)
from app.store import (
    Almacen,
    ConversacionOcupada,
    RecuperacionNoAdmitida,
    TrabajoNoEncontrado,
    TransicionInvalida,
)

DESCRIPCION = """
Equipo de agentes de diagnóstico de incidentes (supervisor, investigador, analista, validador y síntesis) expuesto
como servicio asíncrono. `POST /tasks` devuelve un `job_id` sin esperar a los agentes; `GET /tasks/{job_id}` informa
el estado (PENDING, RUNNING, WAITING_APPROVAL, DONE, FAILED, REJECTED) y el resultado; las acciones críticas
(simuladas) esperan `POST /tasks/{job_id}/approve`. Con `conversacion_id`, las tareas forman una conversación
(`GET /conversations/{conversacion_id}`) y una pregunta de seguimiento recibe el turno anterior como contexto. Una
tarea interrumpida por la infraestructura continúa desde su último checkpoint con `POST /tasks/{job_id}/resume`.
"""
JobIdPath = Annotated[str, Path(pattern=JOB_ID_RE, description="Identificador devuelto por POST /tasks")]
ConversacionPath = Annotated[str, Path(pattern=CONVERSACION_ID_RE, description="Identificador de la conversación")]
RESPUESTAS_ERROR: dict[int | str, dict[str, Any]] = {
    404: {"model": ErrorApi, "description": "No existe una tarea con ese job_id"},
    503: {"model": ErrorApi, "description": "Redis no está disponible"},
}


def crear_app(almacen: Almacen | None = None) -> FastAPI:
    """`almacen` permite inyectar uno (tests); si no, se conecta a `REDIS_URL` al arrancar."""
    incidentes = cargar_incidentes()

    @asynccontextmanager
    async def ciclo(app: FastAPI) -> AsyncIterator[None]:
        if almacen is not None:
            app.state.almacen = almacen
            yield
            return
        ajustes = cargar_ajustes()
        redis = Redis.from_url(ajustes.redis_url)
        app.state.almacen = Almacen(redis, ajustes.prefijo)
        try:
            yield
        finally:
            await redis.aclose()

    app = FastAPI(title="DevOps Agent API", version="8.0.0", description=DESCRIPCION, lifespan=ciclo)

    def _almacen(request: Request) -> Almacen:
        almacen_: Almacen = request.app.state.almacen
        return almacen_

    @app.exception_handler(RedisError)
    async def redis_caido(request: Request, exc: RedisError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": "Redis no está disponible"})

    @app.post(
        "/tasks",
        status_code=202,
        response_model=TareaAceptada,
        responses={
            409: {"model": ErrorApi, "description": "La conversación tiene un turno que todavía no terminó"},
            422: {"description": "Solicitud inválida"},
            503: RESPUESTAS_ERROR[503],
        },
        summary="Acepta una tarea y la encola",
    )
    async def crear_tarea(solicitud: SolicitudTarea, request: Request, response: Response) -> Any:
        if solicitud.incidente is not None and solicitud.incidente not in incidentes:
            return JSONResponse(status_code=422, content={"detail": f"No existe el incidente {solicitud.incidente}"})
        inicio = time.perf_counter()
        try:
            trabajo = await _almacen(request).crear(solicitud)
        except ConversacionOcupada as exc:
            return JSONResponse(
                status_code=409,
                content=ErrorApi(
                    detail=f"La conversación tiene un turno sin terminar ({exc.activo.job_id})",
                    estado_actual=exc.activo.estado,
                ).model_dump(),
            )
        duracion_ms = (time.perf_counter() - inicio) * 1000
        url = f"/tasks/{trabajo.job_id}"
        response.headers["Location"] = url
        response.headers["Server-Timing"] = f"persistir-y-encolar;dur={duracion_ms:.1f}"
        return TareaAceptada(job_id=trabajo.job_id, estado="PENDING", creado_en=trabajo.creado_en, estado_url=url)

    @app.get(
        "/tasks/{job_id}",
        response_model=Trabajo,
        responses=RESPUESTAS_ERROR,
        summary="Estado, resultado, contexto de aprobación y métricas de una tarea",
    )
    async def estado_tarea(job_id: JobIdPath, request: Request) -> Any:
        try:
            return await _almacen(request).obtener(job_id)
        except TrabajoNoEncontrado:
            return JSONResponse(status_code=404, content={"detail": "No existe la tarea"})

    @app.post(
        "/tasks/{job_id}/approve",
        status_code=202,
        response_model=Trabajo,
        responses={
            **RESPUESTAS_ERROR,
            409: {"model": ErrorApi, "description": "La tarea no está esperando una aprobación (o ya se decidió)"},
        },
        summary="Aprueba o rechaza la acción crítica propuesta y reanuda la tarea",
    )
    async def aprobar(job_id: JobIdPath, decision: DecisionAprobacion, request: Request) -> Any:
        registrada = DecisionRegistrada(**decision.model_dump(), decidido_en=ahora())
        detalle = "aprobada" if decision.aprobado else "rechazada"

        def decidir(t: Trabajo) -> Trabajo:
            return t.con_estado("PENDING", f"{detalle} por {decision.operador}").model_copy(
                update={"decision": registrada}
            )

        try:
            return await _almacen(request).transicionar(job_id, {"WAITING_APPROVAL"}, decidir, encolar=True)
        except TrabajoNoEncontrado:
            return JSONResponse(status_code=404, content={"detail": "No existe la tarea"})
        except TransicionInvalida as exc:
            return JSONResponse(
                status_code=409,
                content={
                    "detail": "La tarea no está esperando una aprobación",
                    "estado_actual": exc.actual.estado,
                },
            )

    @app.post(
        "/tasks/{job_id}/resume",
        status_code=202,
        response_model=Trabajo,
        responses={
            **RESPUESTAS_ERROR,
            409: {"model": ErrorApi, "description": "La tarea no fue interrumpida por la infraestructura"},
        },
        summary="Continúa desde su último checkpoint una tarea interrumpida (worker, cancelación o Redis)",
    )
    async def recuperar(job_id: JobIdPath, request: Request) -> Any:
        try:
            return await _almacen(request).pedir_recuperacion(job_id)
        except TrabajoNoEncontrado:
            return JSONResponse(status_code=404, content={"detail": "No existe la tarea"})
        except TransicionInvalida as exc:
            contenido = ErrorApi(detail="Solo se recupera una tarea en FAILED", estado_actual=exc.actual.estado)
            return JSONResponse(status_code=409, content=contenido.model_dump())
        except RecuperacionNoAdmitida as exc:
            contenido = ErrorApi(detail=f"No se puede recuperar: {exc.motivo}", estado_actual=exc.actual.estado)
            return JSONResponse(status_code=409, content=contenido.model_dump())

    @app.get(
        "/conversations/{conversacion_id}",
        response_model=Conversacion,
        responses={404: {"model": ErrorApi, "description": "No existe la conversación"}, 503: RESPUESTAS_ERROR[503]},
        summary="Turnos de una conversación, en orden, con su estado y su respuesta",
    )
    async def conversacion(conversacion_id: ConversacionPath, request: Request) -> Any:
        turnos = await _almacen(request).turnos(conversacion_id)
        if not turnos:
            return JSONResponse(status_code=404, content={"detail": "No existe la conversación"})
        return Conversacion(
            conversacion_id=conversacion_id,
            turnos=[
                ResumenTurno(
                    turno=t.conversacion.turno if t.conversacion else n,
                    job_id=t.job_id,
                    estado=t.estado,
                    pregunta=t.solicitud.pregunta,
                    tipo=t.resultado.diagnostico.tipo if t.resultado else None,
                    respuesta=t.resultado.respuesta if t.resultado else None,
                )
                for n, t in enumerate(turnos, start=1)
            ],
        )

    @app.get("/health", response_model=Salud, summary="Estado de Redis, la cola y los workers")
    async def salud(request: Request) -> Any:
        almacen_ = _almacen(request)
        try:
            await almacen_.r.ping()
            en_cola, workers = await almacen_.en_cola(), await almacen_.workers_activos()
            return Salud(estado="ok", redis=True, en_cola=en_cola, workers_activos=workers)
        except RedisError:
            return JSONResponse(status_code=503, content=Salud(estado="degradado", redis=False).model_dump())

    return app


app = crear_app()
