"""Recuperación explícita desde el checkpoint de una tarea que la infraestructura interrumpió (`POST /resume`).

Grafo del Módulo 6, herramientas y validación reales; modelo, Redis y checkpointer SIMULADOS (`tests/m7_fakes.py`).
El modelo que "se cuelga" en una llamada elegida permite cancelar el worker a mitad del diagnóstico sin depender de
tiempos.
"""

import asyncio
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import BaseMessage
from langchain_core.outputs import ChatResult

from app.main import crear_app
from app.schemas import ErrorSeguro, Trabajo
from app.store import RecuperacionNoAdmitida, TransicionInvalida, fallida
from tests.m7_fakes import Entorno, ModeloConUso, con_escritura_competidora
from tests.test_m7_worker import decidir, estados


class ModeloQueSeCuelga(ModeloConUso):
    """Responde como el equipo guionado hasta la llamada `colgar_en`, que no termina nunca (un worker que muere)."""

    colgar_en: int = 0
    llamadas_hechas: int = 0
    llego: Any = None  # asyncio.Event

    async def _agenerate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any) -> ChatResult:
        self.llamadas_hechas += 1
        if self.llamadas_hechas == self.colgar_en:
            self.llego.set()
            await asyncio.sleep(3600)
        return await super()._agenerate(messages, *args, **kwargs)


async def interrumpir_en(entorno: Entorno, job_id: str, llamada: int) -> Trabajo:
    """Ejecuta la tarea siguiente y detiene el worker durante la llamada al modelo número `llamada`."""
    llego = asyncio.Event()
    entorno.modelo = ModeloQueSeCuelga(politica=entorno.politica, colgar_en=llamada, llego=llego)
    worker = entorno.worker()
    tarea = asyncio.create_task(entorno.procesar_siguiente(worker))
    await asyncio.wait_for(llego.wait(), 10)
    tarea.cancel()
    with pytest.raises(asyncio.CancelledError):
        await tarea
    entorno.modelo = None  # la recuperación usa un modelo normal
    return await entorno.almacen.obtener(job_id)


async def llamadas_de_una_ejecucion_completa() -> int:
    entorno = Entorno()
    await entorno.crear()
    final = await entorno.procesar_siguiente(entorno.worker())
    assert final is not None and final.estado == "DONE"
    return final.metricas.llamadas_llm


async def test_interrupted_task_resumes_from_its_checkpoint_without_repeating_finished_nodes():
    completa = await llamadas_de_una_ejecucion_completa()
    entorno = Entorno()
    creado = await entorno.crear()
    fallado = await interrumpir_en(entorno, creado.job_id, llamada=6)
    assert fallado.estado == "FAILED" and fallado.error is not None and fallado.error.tipo == "Cancelada"

    pedido = await entorno.almacen.pedir_recuperacion(creado.job_id)
    assert pedido.estado == "PENDING" and pedido.recuperacion_pedida is True and pedido.error is None
    assert pedido.transiciones[-1].detalle == "recuperación desde el checkpoint tras Cancelada"
    assert "/resume" in fallado.error.mensaje
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "DONE" and final.recuperacion_pedida is False
    assert final.error is None  # el error de la interrupción no sobrevive a una recuperación exitosa
    assert final.resultado is not None and final.resultado.diagnostico.tipo == "validada"
    assert estados(final) == ["PENDING", "RUNNING", "FAILED", "PENDING", "RUNNING", "DONE"]
    primero, segundo = final.metricas.segmentos
    assert (primero.fase, segundo.fase) == ("ejecucion", "recuperacion")
    # Los nodos terminados antes de la caída no se repiten: la recuperación hace menos llamadas que una ejecución
    # completa, y entre los dos segmentos no se pagan más que las de la llamada que quedó a medias.
    assert segundo.llamadas_llm < completa
    assert completa <= primero.llamadas_llm + segundo.llamadas_llm <= completa + 1


@pytest.mark.parametrize("tipo", ["WorkerInterrumpido", "RedisNoDisponible"])
async def test_every_infrastructure_interruption_is_resumable(tipo: str):
    entorno = Entorno()
    creado = await entorno.crear()
    await interrumpir_en(entorno, creado.job_id, llamada=3)
    await entorno.almacen.r.set(
        entorno.almacen.clave(creado.job_id),
        (await entorno.almacen.obtener(creado.job_id))
        .model_copy(update={"error": ErrorSeguro(tipo=tipo, mensaje="interrumpida")})
        .model_dump_json(),
    )
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "DONE"


async def test_task_interrupted_before_any_checkpoint_starts_from_its_request():
    entorno = Entorno()
    creado = await entorno.crear()
    await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "muerto"))
    await entorno.almacen.transicionar(
        creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x"))
    )
    await entorno.almacen.r.delete(entorno.almacen.cola)  # el mensaje original ya no existe
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker())
    assert final is not None and final.estado == "DONE" and final.metricas.segmentos[-1].fase == "recuperacion"


async def test_recovery_after_a_recorded_approval_applies_that_decision_and_executes_once():
    entorno = Entorno()
    creado = await entorno.crear(accion="reiniciar_despliegue", incidente="INC-1042")
    await entorno.procesar_siguiente(entorno.worker())
    await decidir(entorno, creado.job_id, aprobado=True)
    # El worker que iba a reanudar muere antes de aplicar la decisión: el checkpoint sigue en la pausa.
    await entorno.almacen.r.delete(entorno.almacen.cola)
    await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "muerto"))
    await entorno.almacen.transicionar(
        creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x"))
    )
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "DONE"
    assert final.resultado is not None and final.resultado.accion is not None
    assert final.resultado.accion.estado == "ejecutada"
    assert final.resultado.accion.efecto is not None and final.resultado.accion.efecto.aprobado_por == "oncall-1"
    assert final.metricas.segmentos[-1].llamadas_llm == 0  # no repite el diagnóstico
    assert await entorno.redis.llen(entorno.ejecutor.bitacora) == 1
    with pytest.raises(TransicionInvalida):
        await entorno.almacen.pedir_recuperacion(creado.job_id)


async def test_recovery_of_a_pause_without_decision_returns_to_waiting_approval_without_effects():
    entorno = Entorno()
    creado = await entorno.crear(accion="rollback_despliegue", incidente="INC-1042")
    await entorno.procesar_siguiente(entorno.worker())
    await entorno.almacen.transicionar(
        creado.job_id,
        {"WAITING_APPROVAL"},
        lambda t: fallida(t, ErrorSeguro(tipo="RedisNoDisponible", mensaje="x")),
    )
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "WAITING_APPROVAL" and final.aprobacion is not None
    assert await entorno.ejecutor.efecto(creado.job_id) is None


async def test_recovery_cannot_bypass_the_authorization_check():
    entorno = Entorno()
    creado = await entorno.crear(accion="reiniciar_despliegue", incidente="INC-1042")
    await entorno.procesar_siguiente(entorno.worker())
    await decidir(entorno, creado.job_id, aprobado=True)
    await entorno.almacen.r.delete(entorno.almacen.cola)
    await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "muerto"))
    await entorno.almacen.transicionar(
        creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x"))
    )
    # Checkpoint alterado mientras la tarea estaba caída: la aprobación figura como aplicada (el próximo nodo es la
    # acción) y el riesgo guardado apunta a otro servicio.
    grafo = entorno.grafo()
    config = {"configurable": {"thread_id": creado.job_id}}
    valores = (await grafo.aget_state(config)).values
    riesgo = {**valores["riesgo"], "propuesta": {**valores["riesgo"]["propuesta"], "servicio": "payments-api"}}
    trabajo = await entorno.almacen.obtener(creado.job_id)
    assert trabajo.decision is not None
    cambio = {"riesgo": riesgo, "decision": trabajo.decision.model_dump(mode="json")}
    await grafo.aupdate_state(config, cambio, as_node="aprobacion")
    assert (await grafo.aget_state(config)).next == ("ejecutar_accion",)
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "FAILED" and final.error is not None
    assert final.error.tipo == "AccionNoAutorizada"
    assert await entorno.ejecutor.efecto(creado.job_id) is None
    with pytest.raises(RecuperacionNoAdmitida):  # un rechazo de la autorización no se "recupera"
        await entorno.almacen.pedir_recuperacion(creado.job_id)


async def test_recovery_is_refused_for_finished_or_non_infrastructure_failures():
    entorno = Entorno()
    hecho = await entorno.crear()
    await entorno.procesar_siguiente(entorno.worker())
    with pytest.raises(TransicionInvalida):
        await entorno.almacen.pedir_recuperacion(hecho.job_id)
    otro = await entorno.crear()
    await entorno.almacen.transicionar(otro.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "w"))
    await entorno.almacen.transicionar(
        otro.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="LLMAuthenticationError", mensaje="x"))
    )
    with pytest.raises(RecuperacionNoAdmitida):
        await entorno.almacen.pedir_recuperacion(otro.job_id)


async def test_a_turn_already_followed_in_its_conversation_is_not_resumed():
    entorno = Entorno()
    primero = await entorno.crear(conversacion_id="c-rec")
    await entorno.almacen.transicionar(primero.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "w"))
    await entorno.almacen.transicionar(
        primero.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x"))
    )
    await entorno.crear("¿Y ahora qué conviene revisar?", conversacion_id="c-rec")
    with pytest.raises(RecuperacionNoAdmitida, match="turno posterior"):
        await entorno.almacen.pedir_recuperacion(primero.job_id)


async def test_concurrent_resume_requests_enqueue_exactly_once():
    entorno = Entorno()
    creado = await entorno.crear()
    await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "w"))
    await entorno.almacen.transicionar(
        creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="Cancelada", mensaje="x"))
    )
    await entorno.almacen.r.delete(entorno.almacen.cola)
    resultados = await asyncio.gather(
        *(entorno.almacen.pedir_recuperacion(creado.job_id) for _ in range(5)), return_exceptions=True
    )
    assert sum(isinstance(r, Trabajo) for r in resultados) == 1
    assert all(isinstance(r, TransicionInvalida) for r in resultados if not isinstance(r, Trabajo))
    assert await entorno.redis.llen(entorno.almacen.cola) == 1


async def test_a_resume_committed_between_read_and_commit_is_detected_by_the_watch(monkeypatch):
    entorno = Entorno()
    creado = await entorno.crear()
    await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "w"))
    await entorno.almacen.transicionar(
        creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="Cancelada", mensaje="x"))
    )
    await entorno.almacen.r.delete(entorno.almacen.cola)
    ganadores: list[Trabajo] = []

    async def competidor() -> None:
        ganadores.append(await entorno.almacen.pedir_recuperacion(creado.job_id))

    con_escritura_competidora(monkeypatch, competidor)
    # Cuando leyó, la tarea estaba en FAILED; el WATCH detecta la recuperación del otro cliente
    # y el reintento la rechaza.
    with pytest.raises(TransicionInvalida):
        await entorno.almacen.pedir_recuperacion(creado.job_id)
    assert len(ganadores) == 1 and await entorno.redis.llen(entorno.almacen.cola) == 1


class ModeloQueEspera(ModeloConUso):
    """Responde como el equipo guionado, pero la llamada `detener_en` espera a `seguir`.

    Simula un worker colgado, no muerto."""

    detener_en: int = 0
    llamadas_hechas: int = 0
    llego: Any = None
    seguir: Any = None

    async def _agenerate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any) -> ChatResult:
        self.llamadas_hechas += 1
        if self.llamadas_hechas == self.detener_en:
            self.llego.set()
            await self.seguir.wait()
        return await super()._agenerate(messages, *args, **kwargs)


async def test_a_worker_that_lost_its_task_cannot_overwrite_the_new_owner():
    # Un worker vivo pero sin latido (corte de red, event loop trabado) pierde la tarea: otro la da por interrumpida,
    # alguien pide la recuperación y un worker nuevo la ejecuta. Si el primero termina mientras el nuevo sigue
    # trabajando, su escritura se rechaza: el registro es del nuevo dueño.
    entorno = Entorno()
    creado = await entorno.crear()
    llego_z, seguir_z = asyncio.Event(), asyncio.Event()
    entorno.modelo = ModeloQueEspera(politica=entorno.politica, detener_en=6, llego=llego_z, seguir=seguir_z)
    zombi = asyncio.create_task(entorno.procesar_siguiente(entorno.worker("zombi")))
    await asyncio.wait_for(llego_z.wait(), 10)
    recuperacion = await entorno.almacen.recuperar_huerfanos("vigia")  # el zombi no tiene latido
    assert recuperacion.fallidas == [creado.job_id]
    await entorno.almacen.pedir_recuperacion(creado.job_id)

    llego_n, seguir_n = asyncio.Event(), asyncio.Event()
    entorno.modelo = ModeloQueEspera(politica=entorno.politica, detener_en=1, llego=llego_n, seguir=seguir_n)
    nuevo = asyncio.create_task(entorno.procesar_siguiente(entorno.worker("nuevo")))
    await asyncio.wait_for(llego_n.wait(), 10)
    seguir_z.set()  # el zombi termina mientras la tarea está RUNNING en el worker nuevo
    await asyncio.gather(zombi, return_exceptions=True)
    intermedio = await entorno.almacen.obtener(creado.job_id)
    assert intermedio.estado == "RUNNING" and intermedio.worker == "nuevo" and intermedio.metricas.segmentos == []

    seguir_n.set()
    final = await nuevo
    assert final is not None and final.estado == "DONE"
    registro = await entorno.almacen.obtener(creado.job_id)
    assert [s.worker for s in registro.metricas.segmentos] == ["nuevo"]


async def test_a_stale_orphan_message_does_not_fail_a_task_running_on_a_live_worker():
    entorno = Entorno()
    creado = await entorno.crear()
    await entorno.almacen.transicionar(
        creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "vivo").model_copy(update={"worker": "vivo"})
    )
    # Quedó un mensaje viejo de esta tarea en la lista de un worker muerto (p. ej. murió antes de liberarlo).
    await entorno.redis.lpush(entorno.almacen.procesando("muerto"), json.dumps({"job_id": creado.job_id}))
    recuperacion = await entorno.almacen.recuperar_huerfanos("vigia")
    assert recuperacion.fallidas == []
    actual = await entorno.almacen.obtener(creado.job_id)
    assert actual.estado == "RUNNING" and actual.worker == "vivo"
    assert await entorno.redis.llen(entorno.almacen.procesando("muerto")) == 0


def test_api_resume_endpoint_contract():
    entorno = Entorno()

    async def preparar() -> tuple[str, str]:
        interrumpida = await entorno.crear()
        await entorno.almacen.transicionar(interrumpida.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "w"))
        await entorno.almacen.transicionar(
            interrumpida.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="Cancelada", mensaje="x"))
        )
        pendiente = await entorno.crear()
        return interrumpida.job_id, pendiente.job_id

    interrumpida, pendiente = asyncio.run(preparar())
    with TestClient(crear_app(entorno.almacen)) as cliente:
        r = cliente.post(f"/tasks/{interrumpida}/resume")
        assert r.status_code == 202 and r.json()["estado"] == "PENDING" and r.json()["recuperacion_pedida"] is True
        repetida = cliente.post(f"/tasks/{interrumpida}/resume")
        assert repetida.status_code == 409 and repetida.json()["estado_actual"] == "PENDING"
        assert cliente.post(f"/tasks/{pendiente}/resume").status_code == 409
        assert cliente.post(f"/tasks/{'0' * 32}/resume").status_code == 404
        assert cliente.post("/tasks/no-es-un-id/resume").status_code == 422
