"""Un worker que perdió su tarea (vivo, pero sin latido: corte de red, event loop trabado) no la afecta.

Otro worker la da por interrumpida y quizá un tercero ya la recuperó desde su checkpoint. Cuando el primero sigue, no
puede escribir el registro de la tarea (`test_m8_recuperacion.py`), ni agregar checkpoints a su thread, ni aplicar su
efecto; y una decisión humana solo se aplica sobre el contexto que se presentó para aprobar. Grafo, herramientas y
validación reales; modelo, Redis y checkpointer simulados (`tests/m7_fakes.py`).
"""

import asyncio
from typing import Any

import pytest

from app.hitl import TareaAjena
from app.schemas import ErrorSeguro, Trabajo
from app.store import fallida
from tests.m7_fakes import Entorno, con_escritura_competidora
from tests.test_m7_worker import decidir
from tests.test_m8_recuperacion import ModeloQueEspera

PROPUESTA = {
    "accion": "anotar_incidente",
    "servicio": "orders-api",
    "comando_simulado": "bitacora agregar --incidente INC-1042",
}


async def checkpoints(entorno: Entorno, job_id: str) -> int:
    return len([c async for c in entorno.checkpointer.alist({"configurable": {"thread_id": job_id}})])


async def perder_la_tarea(entorno: Entorno, creado: Trabajo, llamada: int = 6) -> tuple[asyncio.Task[Any], Any]:
    """El worker "zombi" se detiene en la llamada `llamada` y otro worker lo da por interrumpido."""
    llego, seguir = asyncio.Event(), asyncio.Event()
    entorno.modelo = ModeloQueEspera(politica=entorno.politica, detener_en=llamada, llego=llego, seguir=seguir)
    zombi = asyncio.create_task(entorno.procesar_siguiente(entorno.worker("zombi")))
    await asyncio.wait_for(llego.wait(), 10)
    recuperacion = await entorno.almacen.recuperar_huerfanos("vigia")  # el zombi no tiene latido
    assert recuperacion.fallidas == [creado.job_id]
    entorno.modelo = None
    return zombi, seguir


async def test_a_worker_that_lost_its_task_applies_no_effect_and_writes_no_checkpoint():
    # Acción de riesgo bajo (R5): se ejecuta sin aprobación al final del mismo segmento. Antes de la corrección, el
    # zombi terminaba el diagnóstico, escribía 8 checkpoints más y aplicaba el efecto con la tarea en FAILED.
    entorno = Entorno()
    creado = await entorno.crear(accion="anotar_incidente", incidente="INC-1042")
    zombi, seguir = await perder_la_tarea(entorno, creado)
    antes = await checkpoints(entorno, creado.job_id)
    seguir.set()
    devuelto = await zombi
    assert devuelto is not None and devuelto.estado == "FAILED"  # el zombi abandona sin escribir
    assert await checkpoints(entorno, creado.job_id) == antes
    assert await entorno.ejecutor.efecto(creado.job_id) is None
    registro = await entorno.almacen.obtener(creado.job_id)
    assert registro.estado == "FAILED" and registro.error is not None and registro.error.tipo == "WorkerInterrumpido"
    assert registro.metricas.segmentos == []

    # La recuperación pedida por el cliente la completa con un único efecto, del worker dueño.
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("nuevo"))
    assert final is not None and final.estado == "DONE"
    assert final.resultado is not None and final.resultado.accion is not None
    assert final.resultado.accion.efecto is not None and final.resultado.accion.efecto.repetido is False
    assert await entorno.redis.llen(entorno.ejecutor.bitacora) == 1


async def test_a_worker_that_lost_its_task_does_not_extend_the_thread_after_the_new_owner_finished():
    entorno = Entorno()
    creado = await entorno.crear()
    zombi, seguir = await perder_la_tarea(entorno, creado)
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    nuevo = await entorno.procesar_siguiente(entorno.worker("nuevo"))
    assert nuevo is not None and nuevo.estado == "DONE"
    antes = await checkpoints(entorno, creado.job_id)
    estado_antes = (await entorno.grafo().aget_state({"configurable": {"thread_id": creado.job_id}})).values
    seguir.set()  # el zombi sigue DESPUÉS de que el dueño nuevo terminó
    await zombi
    assert await checkpoints(entorno, creado.job_id) == antes  # antes de la corrección agregaba 7
    estado = (await entorno.grafo().aget_state({"configurable": {"thread_id": creado.job_id}})).values
    assert estado == estado_antes
    registro = await entorno.almacen.obtener(creado.job_id)
    assert registro.estado == "DONE" and [s.worker for s in registro.metricas.segmentos] == ["nuevo"]


async def test_a_stale_segment_of_the_same_worker_cannot_take_over_the_live_one():
    # Un worker corre varios consumidores con el mismo id. Si pierde Redis más que la vida del latido, otro worker da la
    # tarea por interrumpida; tras POST /resume, el mismo proceso puede volver a tomarla en otro consumidor. El
    # segmento viejo no puede agregar checkpoints ni cerrar la tarea: el registro es del segmento nuevo. Antes de la
    # corrección (cerco por id de worker), el viejo agregaba 7 checkpoints y escribía DONE, y el nuevo se abandonaba.
    entorno = Entorno()
    creado = await entorno.crear()
    zombi, seguir_viejo = await perder_la_tarea(entorno, creado)
    zombi_id = (await entorno.almacen.obtener(creado.job_id)).transiciones[1].detalle
    await entorno.almacen.pedir_recuperacion(creado.job_id)
    llego, seguir_nuevo = asyncio.Event(), asyncio.Event()
    entorno.modelo = ModeloQueEspera(politica=entorno.politica, detener_en=1, llego=llego, seguir=seguir_nuevo)
    nuevo = asyncio.create_task(entorno.procesar_siguiente(entorno.worker("zombi")))  # mismo id, otro consumidor
    await asyncio.wait_for(llego.wait(), 10)
    vivo = await entorno.almacen.obtener(creado.job_id)
    assert vivo.estado == "RUNNING" and vivo.worker == zombi_id == "zombi" and vivo.ejecucion is not None
    antes = await checkpoints(entorno, creado.job_id)

    seguir_viejo.set()
    await zombi
    assert await checkpoints(entorno, creado.job_id) == antes
    assert (await entorno.almacen.obtener(creado.job_id)).model_dump() == vivo.model_dump()

    seguir_nuevo.set()
    final = await nuevo
    assert final is not None and final.estado == "DONE"
    assert [s.fase for s in final.metricas.segmentos] == ["recuperacion"]


async def test_the_effect_is_fenced_on_the_job_owner_in_the_same_transaction(monkeypatch):
    entorno = Entorno()
    creado = await entorno.crear(accion="anotar_incidente", incidente="INC-1042")
    assert entorno.ejecutor.clave_trabajo(creado.job_id) == entorno.almacen.clave(creado.job_id)
    with pytest.raises(TareaAjena):  # PENDING: no corre en ningún worker
        await entorno.ejecutor.ejecutar(creado.job_id, PROPUESTA, None, propietario="w1/a")
    await entorno.almacen.transicionar(
        creado.job_id,
        {"PENDING"},
        lambda t: t.con_estado("RUNNING", "w1").model_copy(update={"worker": "w1", "ejecucion": "w1/a"}),
    )
    with pytest.raises(TareaAjena):  # corre en otro segmento, aunque sea del mismo worker
        await entorno.ejecutor.ejecutar(creado.job_id, PROPUESTA, None, propietario="w1/b")

    # El dueño comprueba que la tarea es suya, pero antes del commit otro worker la da por interrumpida: el WATCH
    # detecta el cambio del registro, el reintento ve la tarea FAILED y no aplica nada.
    async def interrumpir() -> None:
        await entorno.almacen.transicionar(
            creado.job_id,
            {"RUNNING"},
            lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x")),
            propietario="w1",
        )

    con_escritura_competidora(monkeypatch, interrumpir)
    with pytest.raises(TareaAjena):
        await entorno.ejecutor.ejecutar(creado.job_id, PROPUESTA, None, propietario="w1/a")
    assert await entorno.ejecutor.efecto(creado.job_id) is None
    assert await entorno.redis.llen(entorno.ejecutor.bitacora) == 0


async def test_the_owner_applies_the_effect_once():
    entorno = Entorno()
    creado = await entorno.crear(accion="anotar_incidente", incidente="INC-1042")
    await entorno.almacen.transicionar(
        creado.job_id,
        {"PENDING"},
        lambda t: t.con_estado("RUNNING", "w1").model_copy(update={"worker": "w1", "ejecucion": "w1/a"}),
    )
    primero = await entorno.ejecutor.ejecutar(creado.job_id, PROPUESTA, None, propietario="w1/a")
    segundo = await entorno.ejecutor.ejecutar(creado.job_id, PROPUESTA, None, propietario="w1/a")
    assert primero["repetido"] is False and segundo["repetido"] is True
    assert await entorno.redis.llen(entorno.ejecutor.bitacora) == 1


@pytest.mark.parametrize("camino", ["reanudacion", "recuperacion"])
async def test_a_decision_applies_only_to_the_context_that_was_presented(camino):
    # Quien aprobó vio un contexto; si el checkpoint que se reanuda tiene otro (escrito por otro worker o alterado),
    # la decisión no se aplica: FAILED sin efecto, y no es reanudable.
    entorno = Entorno()
    creado = await entorno.crear(accion="rollback_despliegue", incidente="INC-1042")
    pausada = await entorno.procesar_siguiente(entorno.worker())
    assert pausada is not None and pausada.estado == "WAITING_APPROVAL" and pausada.aprobacion is not None
    distinto = pausada.aprobacion.model_copy(update={"cifras_no_verificadas": ["999"]})
    await entorno.almacen.transicionar(
        creado.job_id, {"WAITING_APPROVAL"}, lambda t: t.model_copy(update={"aprobacion": distinto})
    )
    await decidir(entorno, creado.job_id, aprobado=True)
    if camino == "recuperacion":  # la decisión ya estaba registrada cuando el worker cayó
        await entorno.almacen.r.delete(entorno.almacen.cola)
        await entorno.almacen.transicionar(creado.job_id, {"PENDING"}, lambda t: t.con_estado("RUNNING", "muerto"))
        await entorno.almacen.transicionar(
            creado.job_id, {"RUNNING"}, lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje="x"))
        )
        await entorno.almacen.pedir_recuperacion(creado.job_id)
    final = await entorno.procesar_siguiente(entorno.worker("w2"))
    assert final is not None and final.estado == "FAILED" and final.error is not None
    assert final.error.tipo == "CheckpointSinAprobacion"
    assert await entorno.ejecutor.efecto(creado.job_id) is None


def test_the_owner_checkpointer_passes_the_msgpack_allowlist_to_the_real_saver():
    # Con LANGGRAPH_STRICT_MSGPACK, LangGraph pide un clon con allowlist: tiene que llegar al saver que serializa, y el
    # clon sigue cercando las escrituras.
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

    from app.worker import CheckpointerDelPropietario

    async def exigir() -> None:
        return None

    base = InMemorySaver(serde=JsonPlusSerializer(allowed_msgpack_modules=[("x", "Y")]))
    propio = CheckpointerDelPropietario(base, exigir)
    clon = propio.with_allowlist([("app.schemas", "Trabajo")])
    assert isinstance(clon, CheckpointerDelPropietario) and clon.exigir is exigir
    assert clon.base is not base and clon.serde is clon.base.serde and clon.base.serde is not base.serde


async def test_the_owner_checkpointer_resumes_from_the_newest_checkpoint_not_from_a_late_pointer():
    # El saver de Redis marca el "último checkpoint" con un puntero que gana el último que escribe; un segmento superado
    # que escribe tarde lo deja en un checkpoint viejo (Redis real: `test_m8_checkpoint_redis_real.py`). El checkpointer
    # del dueño elige el de id mayor, del mismo namespace, y respeta un id explícito. El namespace del subgrafo se
    # escribe primero: si el filtro por namespace se perdiera, el saver en memoria devolvería ese checkpoint.
    from langgraph.checkpoint.base import CheckpointTuple, empty_checkpoint
    from langgraph.checkpoint.memory import InMemorySaver

    from app.worker import CheckpointerDelPropietario

    class SaverConPuntero(InMemorySaver):
        puntero: str | None = None

        async def aget_tuple(self, config: Any) -> CheckpointTuple | None:
            if self.puntero is not None and not config["configurable"].get("checkpoint_id"):  # como el saver de Redis
                config = {"configurable": {**config["configurable"], "checkpoint_id": self.puntero}}
            return await super().aget_tuple(config)

    async def exigir() -> None:
        return None

    base = SaverConPuntero()
    hilo = {"configurable": {"thread_id": "t", "checkpoint_ns": ""}}
    ids = []
    for ns in ("sub:1", "", ""):
        checkpoint = empty_checkpoint()
        guardado = await base.aput({"configurable": {"thread_id": "t", "checkpoint_ns": ns}}, checkpoint, {}, {})
        ids.append(guardado["configurable"]["checkpoint_id"])
    base.puntero = ids[1]  # la escritura tardía movió el puntero hacia atrás
    propio = CheckpointerDelPropietario(base, exigir)
    assert (await base.aget_tuple(hilo)).config["configurable"]["checkpoint_id"] == ids[1]  # type: ignore[union-attr]
    ultimo = await propio.aget_tuple({"configurable": {"thread_id": "t"}})
    assert ultimo is not None and ultimo.config["configurable"]["checkpoint_id"] == ids[2]
    del_subgrafo = await propio.aget_tuple({"configurable": {"thread_id": "t", "checkpoint_ns": "sub:1"}})
    assert del_subgrafo is not None and del_subgrafo.config["configurable"]["checkpoint_id"] == ids[0]
    vacio = {"configurable": {"thread_id": "t", "checkpoint_ns": "", "checkpoint_id": ""}}  # vacío = sin id
    assert (await propio.aget_tuple(vacio)).config["configurable"]["checkpoint_id"] == ids[2]  # type: ignore[union-attr]
    explicito = {"configurable": {"thread_id": "t", "checkpoint_ns": "", "checkpoint_id": ids[1]}}
    assert (await propio.aget_tuple(explicito)).config["configurable"]["checkpoint_id"] == ids[1]  # type: ignore[union-attr]
    assert await propio.aget_tuple({"configurable": {"thread_id": "otro"}}) is None
