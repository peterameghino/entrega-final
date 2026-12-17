"""Worker del Módulo 7: toma tareas de la cola de Redis y ejecuta el grafo de la tarea fuera de la API.

Uso (con Redis y el índice de runbooks listos; hace llamadas pagas al LLM del `.env`):
    python -m app.worker

Concurrencia acotada: `WORKER_CONCURRENCY` consumidores en un mismo event loop (por defecto 3). Cada uno toma un
mensaje con `BLMOVE` (cola -> lista propia del worker), pasa la tarea de PENDING a RUNNING y ejecuta un segmento:

- ejecución inicial: el grafo completo hasta el final o hasta la pausa de aprobación (`WAITING_APPROVAL`);
- reanudación (tras POST /approve): `Command(resume=decision)` sobre el mismo hilo (`thread_id = job_id`);
- recuperación (tras POST /resume de una tarea interrumpida): `astream(None)` sobre el mismo hilo, que continúa desde
  el último checkpoint sin repetir los nodos terminados (si la pausa de aprobación ya tenía una decisión, se aplica).

Cualquier excepción técnica termina la tarea en FAILED con un error saneado; el consumidor sigue con la próxima. Las
llamadas bloqueantes (embeddings, ChromaDB) ya corren en hilos (`asyncio.to_thread`) dentro del Módulo 3.

Cortes de Redis: el latido y los consumidores sobreviven (registran el corte y reintentan con espera creciente). Si el
corte alcanza una escritura de la tarea (un checkpoint), la tarea termina en FAILED (`RedisNoDisponible`) en cuanto
Redis vuelve: no se reintenta sola porque repetiría llamadas al LLM. Las escrituras que cierran una tarea (estado final
y liberación del mensaje) se repiten hasta que Redis responda o el worker se detenga.
"""

import argparse
import asyncio
import contextlib
import json
import logging
import os
import signal
import socket
import sys
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeVar
from uuid import uuid4

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import BaseTool
from langgraph.checkpoint.base import (
    BaseCheckpointSaver,
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
    get_checkpoint_id,
)
from langgraph.types import Command
from opentelemetry.trace import Tracer
from pydantic import ValidationError
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from agent.schemas import Incidente
from agents.runtime import RegistroEventos
from app.graph import RECURSION_LIMIT_TAREA, build_task_graph
from app.hitl import EjecutorAcciones, TareaAjena
from app.observability import cerrar_span_de_tarea, costo_estimado, id_de_traza, span_de_tarea, version_prompts
from app.schemas import (
    ContextoAprobacion,
    ErrorSeguro,
    Metricas,
    ResultadoTarea,
    Segmento,
    Trabajo,
    ahora,
    ms_entre,
)
from app.store import Almacen, TrabajoNoEncontrado, TransicionInvalida, fallida
from errors import LLMError, redact
from extraction.chain import classify_error
from orquestador import ContadorPorAgente

logger = logging.getLogger("app.worker")

# Fábrica del modelo por segmento: (chat model, secreto para sanear errores, nombre del modelo).
FabricaModelo = Callable[[], tuple[BaseChatModel, str | None, str]]
T = TypeVar("T")


class CheckpointSinAprobacion(RuntimeError):
    """Se pidió reanudar una tarea cuyo checkpoint no está detenido en la aprobación."""


def _exigir_aprobacion_presentada(estado: Any, trabajo: Trabajo) -> None:
    """La decisión humana vale para el contexto que se publicó: el checkpoint que se reanuda debe tener ese mismo
    contexto (diagnóstico, riesgo y propuesta). Si no (un checkpoint escrito por otro worker, o alterado), falla
    cerrada antes de aplicar la decisión."""
    if (
        trabajo.aprobacion is None
        or ContextoAprobacion.model_validate(estado.interrupts[0].value) != trabajo.aprobacion
    ):
        raise CheckpointSinAprobacion("El checkpoint de la tarea no tiene el contexto que se presentó para aprobar.")


class CheckpointerDelPropietario(BaseCheckpointSaver[str]):
    """El checkpointer del worker para UN segmento: antes de cada escritura comprueba que la tarea siga `RUNNING` en
    este worker; si no, `TareaAjena` corta el segmento. Así un worker que perdió la tarea (otro la dio por interrumpida
    y quizá ya la recuperó) no agrega checkpoints al thread: termina a lo sumo el paso en curso, cuyo resultado se
    descarta. La comprobación no es atómica con la escritura del saver: un segmento que se congela justo entre ambas más
    que la vida del latido todavía escribe un checkpoint (el efecto de la acción, en cambio, sí se cerca en una
    transacción). Por eso las lecturas sin `checkpoint_id` eligen el checkpoint más reciente por id (`aget_tuple`)."""

    def __init__(self, base: BaseCheckpointSaver[str], exigir: Callable[[], Awaitable[None]]) -> None:
        super().__init__(serde=base.serde)
        self.base = base
        self.exigir = exigir

    @property
    def config_specs(self) -> list[Any]:
        return list(self.base.config_specs)

    def with_allowlist(self, extra_allowlist: Collection[tuple[str, ...]]) -> "CheckpointerDelPropietario":
        # LangGraph lo llama con LANGGRAPH_STRICT_MSGPACK: el allowlist tiene que llegar al saver que serializa.
        base = self.base.with_allowlist(extra_allowlist)
        return self if base is self.base else CheckpointerDelPropietario(base, self.exigir)

    def get_next_version(self, current: str | None, channel: None) -> str:
        return self.base.get_next_version(current, channel)

    async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        # Sin `checkpoint_id`, el saver de Redis devuelve el que marca su puntero "último", y ese puntero lo gana el
        # último que escribe: un segmento superado que escribe tarde (ver la ventana arriba) lo movería hacia atrás y
        # la reanudación siguiente perdería lo que avanzó el dueño. El último es el de id mayor (uuid6, ordenado por
        # tiempo): todo checkpoint de un segmento superado se creó antes de que otro tomara la tarea, mientras el reloj
        # de pared no retroceda entre los dos segmentos. Un id vacío cuenta como ausente, igual que en el saver.
        if get_checkpoint_id(config):
            return await self.base.aget_tuple(config)
        configurable = config.get("configurable", {})
        hilo: RunnableConfig = {
            "configurable": {
                "thread_id": configurable["thread_id"],
                "checkpoint_ns": configurable.get("checkpoint_ns", ""),
            }
        }
        async for ultimo in self.base.alist(hilo, limit=1):
            elegido = ultimo.config["configurable"]["checkpoint_id"]
            return await self.base.aget_tuple({**config, "configurable": {**configurable, "checkpoint_id": elegido}})
        return None

    async def alist(
        self,
        config: RunnableConfig | None,
        *,
        filter: dict[str, Any] | None = None,
        before: RunnableConfig | None = None,
        limit: int | None = None,
    ) -> AsyncIterator[CheckpointTuple]:
        async for tupla in self.base.alist(config, filter=filter, before=before, limit=limit):
            yield tupla

    async def aget_delta_channel_history(self, *, config: RunnableConfig, channels: Sequence[str]) -> Mapping[str, Any]:
        return await self.base.aget_delta_channel_history(config=config, channels=channels)

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        await self.exigir()
        return await self.base.aput(config, checkpoint, metadata, new_versions)

    async def aput_writes(
        self, config: RunnableConfig, writes: Sequence[tuple[str, Any]], task_id: str, task_path: str = ""
    ) -> None:
        await self.exigir()
        await self.base.aput_writes(config, writes, task_id, task_path)


class ResultadoFueraDeContrato(RuntimeError):
    """El grafo terminó con un resultado o un contexto de aprobación que no cumple su contrato Pydantic."""


@dataclass
class Componentes:
    almacen: Almacen
    checkpointer: BaseCheckpointSaver[str]
    tools: list[BaseTool]
    incidentes: dict[str, Incidente]
    ejecutor: EjecutorAcciones
    fabrica_modelo: FabricaModelo
    tracer: Tracer
    max_llamadas_llm: int = 24
    concurrencia: int = 3
    latido_s: float = 5.0
    vida_latido_s: int = 20
    reintento_redis_max_s: float = 5.0  # espera máxima entre reintentos mientras Redis no responde


def es_corte_de_redis(exc: BaseException) -> bool:
    """La excepción, o alguna de sus causas (p. ej. un error de redisvl en el checkpointer), es un corte de Redis."""
    vistas: set[int] = set()
    actual: BaseException | None = exc
    while actual is not None and id(actual) not in vistas:
        if isinstance(actual, (RedisConnectionError, RedisTimeoutError)):
            return True
        vistas.add(id(actual))
        actual = actual.__cause__ or actual.__context__
    return False


def error_seguro(exc: BaseException, secret: str | None) -> ErrorSeguro:
    """Representación saneada de una excepción: tipo y mensaje sin credenciales ni contenido arbitrario."""
    if isinstance(exc, asyncio.CancelledError):
        return ErrorSeguro(
            tipo="Cancelada",
            mensaje="El worker se detuvo durante la ejecución de la tarea; POST /tasks/{job_id}/resume la continúa "
            "desde su último checkpoint.",
        )
    if es_corte_de_redis(exc):
        return ErrorSeguro(
            tipo="RedisNoDisponible",
            mensaje="Se perdió la conexión con Redis durante la tarea; no se reintenta sola porque repetiría llamadas. "
            "POST /tasks/{job_id}/resume la continúa desde su último checkpoint.",
        )
    error = classify_error(exc, secret)
    if isinstance(error, LLMError):  # mensajes propios o del proveedor ya traducidos y saneados
        return ErrorSeguro(tipo=type(error).__name__, mensaje=redact(str(error), secret)[:500])
    mensajes_propios = {
        "CheckpointSinAprobacion": str(exc),
        "AccionNoAutorizada": str(exc),
        "ResultadoFueraDeContrato": str(exc),
        "ValidationError": "Un dato de la tarea no cumple su contrato.",
    }
    tipo = type(exc).__name__
    return ErrorSeguro(tipo=tipo, mensaje=mensajes_propios.get(tipo, "Error interno del worker."))


def _sumar_metricas(trabajo: Trabajo, segmento: Segmento, final: str) -> Metricas:
    segmentos = [*trabajo.metricas.segmentos, segmento]
    costos = [s.costo_estimado_usd for s in segmentos]
    primero = segmentos[0]
    # El primer segmento que continuó después de la decisión (una reanudación, o una recuperación que la aplicó).
    reanudacion = next(
        (
            s
            for s in segmentos
            if trabajo.decision and s.fase != "ejecucion" and s.inicio >= trabajo.decision.decidido_en
        ),
        None,
    )
    return Metricas(
        espera_en_cola_ms=ms_entre(trabajo.creado_en, primero.inicio),
        ejecucion_ms=round(sum(s.duracion_ms or 0 for s in segmentos), 1),
        espera_aprobacion_ms=ms_entre(trabajo.esperando_desde, trabajo.decision.decidido_en)
        if trabajo.decision
        else None,
        espera_reanudacion_ms=ms_entre(trabajo.decision.decidido_en, reanudacion.inicio)
        if trabajo.decision and reanudacion
        else None,
        total_ms=ms_entre(trabajo.creado_en, final),
        llamadas_llm=sum(s.llamadas_llm for s in segmentos),
        tokens_entrada=sum(s.tokens_entrada for s in segmentos),
        tokens_salida=sum(s.tokens_salida for s in segmentos),
        costo_estimado_usd=None if any(c is None for c in costos) else round(sum(c or 0 for c in costos), 6),
        segmentos=segmentos,
    )


class Worker:
    def __init__(self, componentes: Componentes, worker_id: str | None = None) -> None:
        self.c = componentes
        self.id = worker_id or f"{socket.gethostname()}-{os.getpid()}-{uuid4().hex[:6]}"

    # --- ciclo de vida ---------------------------------------------------------------------------------------------

    async def correr(self, detener: asyncio.Event) -> None:
        """Ejecuta hasta que `detener` se active; al salir cancela lo que esté en curso (queda en FAILED)."""
        await self.c.almacen.latir(self.id, self.c.vida_latido_s)
        recuperacion = await self.c.almacen.recuperar_huerfanos(self.id)
        if recuperacion.fallidas or recuperacion.reencoladas:
            logger.warning(
                "recuperación: %d tareas interrumpidas pasaron a FAILED, %d volvieron a la cola",
                len(recuperacion.fallidas),
                len(recuperacion.reencoladas),
            )
        tareas = [asyncio.create_task(self._latir(detener), name="latido")]
        tareas += [
            asyncio.create_task(self._consumir(detener), name=f"consumidor-{i}") for i in range(self.c.concurrencia)
        ]
        logger.info("worker %s listo (%d consumidores)", self.id, self.c.concurrencia)
        try:
            await detener.wait()
        finally:
            for tarea in tareas:
                tarea.cancel()
            await asyncio.gather(*tareas, return_exceptions=True)
            try:
                await self.c.almacen.retirar(self.id)
            except Exception as exc:  # sin Redis, el latido vence solo
                if not es_corte_de_redis(exc):
                    raise
                logger.warning("worker %s detenido sin poder retirarse: Redis no responde", self.id)
            logger.info("worker %s detenido", self.id)

    async def _latir(self, detener: asyncio.Event) -> None:
        while not detener.is_set():
            try:
                await self.c.almacen.latir(self.id, self.c.vida_latido_s)
                await self.c.almacen.recuperar_huerfanos(self.id)
            except Exception as exc:  # el latido nunca muere: sin él, otro worker daría por interrumpidas sus tareas
                self._registrar_falla("latido", exc)
            await asyncio.sleep(self.c.latido_s)

    async def _consumir(self, detener: asyncio.Event) -> None:
        espera = 0.1
        while not detener.is_set():
            try:
                mensaje = await self.c.almacen.tomar(self.id, espera_s=1)
                espera = 0.1
                if mensaje is None:  # BLMOVE ya esperó; la pausa solo evita girar si el servidor responde enseguida
                    await asyncio.sleep(0.05)
                else:
                    await self.procesar(mensaje)
            except Exception as exc:  # el consumidor nunca muere: registra la falla y sigue con espera creciente
                self._registrar_falla("consumidor", exc)
                await asyncio.sleep(espera)
                espera = min(espera * 2, self.c.reintento_redis_max_s)

    def _registrar_falla(self, donde: str, exc: BaseException) -> None:
        if es_corte_de_redis(exc):
            logger.warning("%s de %s: Redis no responde (%s)", donde, self.id, type(exc).__name__)
        else:
            logger.error("%s de %s: %s", donde, self.id, type(exc).__name__)

    async def _con_redis(self, que: str, operacion: Callable[[], Awaitable[T]]) -> T:
        """Repite una escritura indispensable mientras Redis no responda; solo la corta la detención del worker."""
        espera = 0.1
        while True:
            try:
                return await operacion()
            except Exception as exc:
                if not es_corte_de_redis(exc):
                    raise
                logger.warning("Redis no responde al %s; nuevo intento en %.1f s", que, espera)
                await asyncio.sleep(espera)
                espera = min(espera * 2, self.c.reintento_redis_max_s)

    # --- una tarea -------------------------------------------------------------------------------------------------

    async def procesar(self, mensaje: str) -> Trabajo | None:
        """Ejecuta el segmento pendiente de la tarea del mensaje. Un mensaje duplicado o viejo se descarta."""
        job_id = json.loads(mensaje)["job_id"]
        pedido: dict[str, bool] = {}

        def tomar(t: Trabajo) -> Trabajo:
            pedido["recuperacion"] = t.recuperacion_pedida  # la marca se consume al pasar a RUNNING
            return t.con_estado("RUNNING", self.id).model_copy(
                update={"worker": self.id, "ejecucion": f"{self.id}/{uuid4().hex}", "recuperacion_pedida": False}
            )

        try:
            try:
                trabajo = await self.c.almacen.transicionar(job_id, {"PENDING"}, tomar)
            except (TransicionInvalida, TrabajoNoEncontrado) as exc:
                logger.warning("mensaje descartado para %s: %s", job_id, exc)
                return None
            return await self._ejecutar(trabajo, recuperacion=pedido.get("recuperacion", False))
        finally:
            await asyncio.shield(
                self._con_redis("liberar el mensaje", lambda: self.c.almacen.liberar(self.id, mensaje))
            )

    async def _ejecutar(self, trabajo: Trabajo, *, recuperacion: bool = False) -> Trabajo:
        job_id = trabajo.job_id
        fase: Literal["ejecucion", "reanudacion", "recuperacion"] = (
            "recuperacion" if recuperacion else "reanudacion" if trabajo.decision is not None else "ejecucion"
        )
        metadatos = {"worker": self.id}
        if trabajo.conversacion is not None:
            metadatos |= {"conversacion_id": trabajo.conversacion.id, "turno": str(trabajo.conversacion.turno)}
        contador = ContadorPorAgente(self.c.max_llamadas_llm)
        eventos = RegistroEventos()
        secret: str | None = None
        segmento = Segmento(fase=fase, worker=self.id, inicio=ahora())
        error: BaseException | None = None
        final: Any = None
        nombre_modelo = "desconocido"
        with span_de_tarea(self.c.tracer, job_id, fase, trabajo.solicitud.pregunta, metadatos) as span:
            segmento.trace_id = id_de_traza(span)
            try:
                modelo, secret, nombre_modelo = self.c.fabrica_modelo()
                propio = CheckpointerDelPropietario(
                    self.c.checkpointer, lambda: self.c.almacen.exigir_propietario(job_id, trabajo.ejecucion)
                )
                grafo = build_task_graph(
                    modelo,
                    self.c.tools,
                    self.c.incidentes,
                    self.c.ejecutor,
                    propio,
                    secret=secret,
                    solicitudes_restantes=lambda: contador.restantes,
                )
                config: RunnableConfig = {
                    "configurable": {"thread_id": job_id, "propietario": trabajo.ejecucion},
                    "recursion_limit": RECURSION_LIMIT_TAREA,
                    "callbacks": [contador, eventos],
                    "metadata": {"job_id": job_id, "fase": fase},
                }
                entrada: Any
                inicial = {
                    "solicitud": trabajo.solicitud.model_dump(mode="json"),
                    "contexto": trabajo.conversacion.contexto if trabajo.conversacion else None,
                }
                if fase == "ejecucion":
                    entrada = inicial
                elif fase == "recuperacion":
                    entrada = await self._entrada_de_recuperacion(grafo, config, trabajo, inicial)
                else:
                    pendiente = await grafo.aget_state(config)
                    if "aprobacion" not in pendiente.next or not pendiente.interrupts:
                        raise CheckpointSinAprobacion("El checkpoint de la tarea no está esperando una aprobación.")
                    _exigir_aprobacion_presentada(pendiente, trabajo)
                    assert trabajo.decision is not None
                    entrada = Command(resume=trabajo.decision.model_dump(mode="json"))
                async for _ in grafo.astream(entrada, config, stream_mode="updates", durability="sync"):
                    pass
                final = await grafo.aget_state(config)
            except BaseException as exc:  # también la cancelación: la tarea nunca queda en RUNNING
                error = exc
            finally:
                segmento.fin = ahora()
                segmento.duracion_ms = ms_entre(segmento.inicio, segmento.fin)
                segmento.llamadas_llm = contador.llamadas
                segmento.llamadas_por_agente = dict(contador.por_agente)
                segmento.errores_llm = sum(e["tipo"] == "llm_error" for e in eventos.eventos)
                segmento.tokens_entrada = contador.tokens_entrada
                segmento.tokens_salida = contador.tokens_salida
                segmento.costo_estimado_usd = costo_estimado(
                    nombre_modelo, contador.tokens_entrada, contador.tokens_salida
                )
                valores = final.values if final is not None else {}
                cerrar_span_de_tarea(
                    span,
                    {
                        "tarea.llamadas_llm": segmento.llamadas_llm,
                        "tarea.tokens_entrada": segmento.tokens_entrada,
                        "tarea.tokens_salida": segmento.tokens_salida,
                        "tarea.costo_estimado_usd": segmento.costo_estimado_usd,
                        "tarea.diagnostico": (valores.get("diagnostico") or {}).get("resultado", {}).get("tipo"),
                        "tarea.riesgo": (valores.get("riesgo") or {}).get("nivel"),
                        "tarea.accion": (valores.get("accion") or {}).get("estado"),
                        "tarea.pausada": bool(final is not None and final.interrupts),
                    },
                    (valores.get("diagnostico") or {}).get("respuesta", ""),
                    error,
                )
        if isinstance(error, TareaAjena):  # otro worker es el dueño: no se toca su registro
            logger.warning("tarea %s abandonada por %s: %s", job_id, self.id, error)
            return await self._con_redis("leer la tarea", lambda: self.c.almacen.obtener(job_id))
        if error is not None:
            seguro = error_seguro(error, secret)
            logger.error("tarea %s terminó en FAILED: %s: %s", job_id, seguro.tipo, seguro.mensaje)
            trabajo = await asyncio.shield(self._terminar_con_error(trabajo, segmento, seguro))
            if isinstance(error, asyncio.CancelledError):
                raise error
            return trabajo
        try:
            return await self._persistir(trabajo, segmento, final)
        except TransicionInvalida:  # la tarea ya no es de este worker: no se toca
            raise
        except Exception as exc:  # p. ej. un checkpoint con un valor inesperado: la tarea no queda en RUNNING
            seguro = error_seguro(exc, secret)
            logger.error("tarea %s terminó en FAILED al guardar: %s", job_id, seguro.tipo)
            return await asyncio.shield(self._terminar_con_error(trabajo, segmento, seguro))

    @staticmethod
    async def _entrada_de_recuperacion(grafo: Any, config: RunnableConfig, trabajo: Trabajo, inicial: Any) -> Any:
        """Desde dónde continúa una tarea interrumpida, según su checkpoint (nunca se repite un nodo terminado)."""
        estado = await grafo.aget_state(config)
        if not estado.values:  # se interrumpió antes del primer checkpoint: no hay nada que reutilizar
            return inicial
        if estado.interrupts and trabajo.decision is not None:  # la decisión humana ya estaba registrada
            _exigir_aprobacion_presentada(estado, trabajo)
            return Command(resume=trabajo.decision.model_dump(mode="json"))
        return None  # continúa los nodos pendientes; si estaba pausada sin decisión, vuelve a la misma pausa

    async def _terminar_con_error(self, trabajo: Trabajo, segmento: Segmento, error: ErrorSeguro) -> Trabajo:
        def cambio(t: Trabajo) -> Trabajo:
            metricas = _sumar_metricas(t, segmento, segmento.fin or ahora())
            return fallida(t, error).model_copy(update={"metricas": metricas})

        return await self._con_redis(
            "guardar el error",
            lambda: self.c.almacen.transicionar(
                trabajo.job_id, {"RUNNING"}, cambio, propietario=self.id, ejecucion=trabajo.ejecucion
            ),
        )

    async def _persistir(self, trabajo: Trabajo, segmento: Segmento, final: Any) -> Trabajo:
        valores = final.values
        if final.interrupts:  # pausa en la aprobación: el worker queda libre
            try:  # lo que verá quien aprueba se valida antes de publicarlo; si no cumple, no hay pausa ni efecto
                contexto = ContextoAprobacion.model_validate(final.interrupts[0].value)
            except ValidationError:
                return await self._fuera_de_contrato(trabajo, segmento, "el contexto de aprobación")

            def esperar(t: Trabajo) -> Trabajo:
                momento = ahora()
                return t.con_estado("WAITING_APPROVAL", valores["riesgo"]["motivo"]).model_copy(
                    update={
                        "worker": None,
                        "aprobacion": contexto,
                        "esperando_desde": momento,
                        "metricas": _sumar_metricas(t, segmento, momento),
                    }
                )

            return await self._con_redis(
                "guardar la pausa",
                lambda: self.c.almacen.transicionar(
                    trabajo.job_id, {"RUNNING"}, esperar, propietario=self.id, ejecucion=trabajo.ejecucion
                ),
            )
        desenlace = valores.get("desenlace")
        if desenlace not in ("DONE", "REJECTED"):
            error = ErrorSeguro(tipo="EstadoFinalInvalido", mensaje="El grafo terminó sin un desenlace válido.")
            return await self._terminar_con_error(trabajo, segmento, error)
        try:
            resultado = ResultadoTarea.model_validate(
                {
                    "respuesta": valores["diagnostico"]["respuesta"],
                    "diagnostico": valores["diagnostico"]["resultado"],
                    "riesgo": valores.get("riesgo"),
                    "accion": valores.get("accion"),
                }
            )
        except (ValidationError, KeyError, TypeError):
            return await self._fuera_de_contrato(trabajo, segmento, "el resultado")

        def terminar(t: Trabajo) -> Trabajo:
            momento = ahora()
            return t.con_estado(desenlace, (valores.get("accion") or {}).get("estado")).model_copy(
                update={"worker": None, "resultado": resultado, "metricas": _sumar_metricas(t, segmento, momento)}
            )

        return await self._con_redis(
            "guardar el resultado",
            lambda: self.c.almacen.transicionar(
                trabajo.job_id, {"RUNNING"}, terminar, propietario=self.id, ejecucion=trabajo.ejecucion
            ),
        )

    async def _fuera_de_contrato(self, trabajo: Trabajo, segmento: Segmento, que: str) -> Trabajo:
        error = error_seguro(ResultadoFueraDeContrato(f"El grafo devolvió {que} fuera de contrato."), None)
        logger.error("tarea %s terminó en FAILED: %s", trabajo.job_id, error.mensaje)
        return await self._terminar_con_error(trabajo, segmento, error)


# --- Proceso -------------------------------------------------------------------------------------------------------


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Worker de tareas del DevOps Agent (Módulo 7).")
    parser.add_argument("--concurrencia", type=int, help="Sobrescribe WORKER_CONCURRENCY")
    return parser.parse_args(argv)


async def principal(args: argparse.Namespace) -> int:
    from langgraph.checkpoint.redis.aio import AsyncRedisSaver
    from redis.asyncio import Redis

    from agent import build_tools, cargar_incidentes
    from agent.schemas import MAX_FRAGMENTOS
    from app.config import cargar_ajustes
    from app.hitl import EjecutorRedis
    from app.observability import EmbeddingsInstrumentados, RetrieverInstrumentado, configurar_phoenix, tracer_de
    from clients.langchain_client import build_chat_model
    from config import load_config
    from rag.chain import FragmentRetriever
    from rag.hybrid import CANDIDATES_PER_RETRIEVER, create_local_hybrid
    from rag.store import LocalEmbeddings, Retriever

    ajustes = cargar_ajustes()
    config_llm = load_config()  # falla antes de tomar tareas si falta la clave o el modelo
    secret = config_llm.api_key.get_secret_value()
    proveedor = (
        configurar_phoenix(ajustes.phoenix_endpoint, ajustes.phoenix_proyecto, ajustes.hosts_telemetria)
        if ajustes.phoenix_endpoint
        else None
    )
    tracer = tracer_de(proveedor)
    embeddings = LocalEmbeddings()
    # Calentamiento sin trazas: carga el modelo de embeddings y comprueba el índice antes de aceptar tareas, para que
    # la primera tarea no mida la carga del modelo.
    await Retriever(embeddings, db_dir=ajustes.db_dir).aretrieve("readiness probe")
    instrumentados = EmbeddingsInstrumentados(embeddings, tracer)
    busqueda: FragmentRetriever
    if ajustes.modo_rag == "hibrido":  # Módulo 4 sobre el índice local: ChromaDB (10 candidatos) + BM25, fusión RRF
        semantica = Retriever(instrumentados, db_dir=ajustes.db_dir, top_k=CANDIDATES_PER_RETRIEVER)
        chunks = await asyncio.to_thread(semantica.stored_chunks)
        busqueda = create_local_hybrid(semantica, chunks, top_k=MAX_FRAGMENTOS)
    else:
        busqueda = Retriever(instrumentados, db_dir=ajustes.db_dir, top_k=MAX_FRAGMENTOS)
    logger.info("búsqueda de runbooks: %s", ajustes.modo_rag)
    await asyncio.to_thread(version_prompts)  # huella de los prompts: se lee una vez, fuera del event loop
    incidentes = cargar_incidentes()
    tools = build_tools(RetrieverInstrumentado(busqueda, tracer, hibrido=ajustes.modo_rag == "hibrido"), incidentes)

    redis = Redis.from_url(ajustes.redis_url)
    detener = asyncio.Event()
    bucle = asyncio.get_running_loop()
    for senal in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError, RuntimeError):  # Windows: Ctrl+C llega como KeyboardInterrupt
            bucle.add_signal_handler(senal, detener.set)
    try:
        async with AsyncRedisSaver.from_conn_string(ajustes.redis_url) as checkpointer:
            await checkpointer.asetup()
            componentes = Componentes(
                almacen=Almacen(redis, ajustes.prefijo),
                checkpointer=checkpointer,
                tools=tools,
                incidentes=incidentes,
                ejecutor=EjecutorRedis(redis, ajustes.prefijo),
                fabrica_modelo=lambda: (build_chat_model(config_llm), secret, config_llm.model),
                tracer=tracer,
                max_llamadas_llm=ajustes.max_llamadas_llm,
                concurrencia=args.concurrencia or ajustes.concurrencia,
                latido_s=ajustes.latido_s,
                vida_latido_s=ajustes.vida_latido_s,
            )
            await Worker(componentes).correr(detener)
    finally:
        await redis.aclose()
        if proveedor is not None:
            proveedor.force_flush()
            proveedor.shutdown()
    return 0


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    # El proyecto no usa LangSmith: se apaga aunque el entorno lo active, para no enviar conversaciones afuera.
    os.environ["LANGSMITH_TRACING"] = os.environ["LANGCHAIN_TRACING_V2"] = "false"
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        return asyncio.run(principal(parse_args(argv)))
    except KeyboardInterrupt:
        return 0
    except LLMError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
