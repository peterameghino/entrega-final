"""Un segmento superado que escribe un checkpoint TARDE no cambia desde dónde continúa la tarea (Redis real).

OPCIONAL: se omite salvo que `M7_REDIS_URL` apunte a un Redis 8+ de pruebas (ver `test_m7_redis_real.py`).

`CheckpointerDelPropietario` comprueba que el segmento sigue siendo el dueño ANTES de escribir, pero la comprobación no
es atómica con la escritura. Si el segmento se congela justo entre las dos (event loop trabado, proceso detenido, VM en
pausa) más que la vida del latido, otro worker toma la tarea y avanza; cuando el congelado sigue, escribe UN checkpoint
y abandona. Ese checkpoint es válido (los `writes` de su paso ya estaban guardados y el sucesor los reutilizó: tiene el
mismo contenido que el primer checkpoint del sucesor), pero es viejo. `AsyncRedisSaver` marca el "último checkpoint"
del hilo con un puntero que gana el último que escribe, así que la escritura tardía lo movía hacia atrás: la
reanudación siguiente partía de ahí y perdía lo que el sucesor avanzó después, incluida la pausa para aprobación (el
worker fallaba cerrado con `CheckpointSinAprobacion`). Grafo mínimo de tres nodos con una pausa; Redis real.
"""

import asyncio
import os
from typing import Any, TypedDict
from uuid import uuid4

import pytest
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.redis.aio import AsyncRedisSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

from app.hitl import TareaAjena
from app.worker import CheckpointerDelPropietario

URL = os.environ.get("M7_REDIS_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="definir M7_REDIS_URL para usar un Redis real de pruebas")


class Estado(TypedDict, total=False):
    investigado_por: str
    diagnosticado_por: str
    decision: str


def grafo(checkpointer: Any) -> Any:
    def investigar(estado: Estado, config: RunnableConfig) -> Estado:
        return {"investigado_por": config["configurable"]["propietario"]}

    def diagnosticar(estado: Estado, config: RunnableConfig) -> Estado:
        return {"diagnosticado_por": config["configurable"]["propietario"]}

    def aprobar(estado: Estado, config: RunnableConfig) -> Estado:
        presentado = {"diagnostico_de": estado["diagnosticado_por"], "pausa_de": config["configurable"]["propietario"]}
        return {"decision": interrupt(presentado)}

    g = StateGraph(Estado)
    g.add_node("investigar", investigar)
    g.add_node("diagnosticar", diagnosticar)
    g.add_node("aprobar", aprobar)
    g.add_edge(START, "investigar")
    g.add_edge("investigar", "diagnosticar")
    g.add_edge("diagnosticar", "aprobar")
    g.add_edge("aprobar", END)
    return g.compile(checkpointer=checkpointer)


class Segmento(CheckpointerDelPropietario):
    """El checkpointer de un segmento; el registro de la tarea se reduce a `duenos[0]`. Si `congelarse`, el segmento
    se detiene DESPUÉS de comprobar la propiedad y ANTES de escribir el checkpoint de su diagnóstico."""

    def __init__(self, base: Any, nombre: str, duenos: list[str], congelarse: bool = False) -> None:
        super().__init__(base, self.comprobar)
        self.nombre, self.duenos, self.congelarse = nombre, duenos, congelarse
        self.escribiendo_diagnostico = False
        self.congelado, self.seguir = asyncio.Event(), asyncio.Event()

    async def comprobar(self) -> None:
        if self.duenos[0] != self.nombre:
            raise TareaAjena(f"la tarea ya no es de {self.nombre}")
        if self.congelarse and self.escribiendo_diagnostico:
            self.congelarse = False
            self.congelado.set()
            await self.seguir.wait()

    async def aput(self, config: Any, checkpoint: Any, metadata: Any, new_versions: Any) -> Any:
        self.escribiendo_diagnostico = "diagnosticado_por" in checkpoint["channel_values"]
        return await super().aput(config, checkpoint, metadata, new_versions)


def config(job_id: str, segmento: str = "-") -> Any:
    return {"configurable": {"thread_id": job_id, "propietario": segmento}}


async def correr(g: Any, entrada: Any, cfg: Any) -> None:
    async for _ in g.astream(entrada, cfg, stream_mode="updates", durability="sync"):
        pass


@pytest.fixture
async def saver():  # type: ignore[no-untyped-def]
    async with AsyncRedisSaver.from_conn_string(URL) as base:
        await base.asetup()
        yield base


async def test_a_late_checkpoint_from_a_superseded_segment_does_not_become_the_resume_point(saver):
    job_id = f"prueba-{uuid4().hex[:8]}"
    duenos = ["viejo"]
    viejo = Segmento(saver, "viejo", duenos, congelarse=True)
    tarea_vieja = asyncio.create_task(correr(grafo(viejo), {}, config(job_id, "viejo")))
    await asyncio.wait_for(viejo.congelado.wait(), 10)

    # Sin latido, la tarea pasa a otro worker, que recupera desde el último checkpoint (reutiliza el `diagnosticar` que
    # el viejo ya había guardado: misma tarea, misma entrada) y se detiene en la aprobación.
    duenos[0] = "nuevo"
    nuevo = grafo(Segmento(saver, "nuevo", duenos))
    await correr(nuevo, None, config(job_id, "nuevo"))
    pausa = await nuevo.aget_state(config(job_id, "nuevo"))
    presentado = {"diagnostico_de": "viejo", "pausa_de": "nuevo"}
    assert pausa.next == ("aprobar",) and pausa.interrupts[0].value == presentado

    # El viejo sigue: escribe UN checkpoint (el de su `diagnosticar`) y en la comprobación siguiente abandona.
    viejo.seguir.set()
    with pytest.raises(TareaAjena):
        await asyncio.wait_for(tarea_vieja, 10)
    tardio = await saver.aget_tuple(config(job_id))  # el puntero "último" del saver ahora marca el checkpoint tardío
    assert (
        tardio is not None
        and tardio.config["configurable"]["checkpoint_id"] < pausa.config["configurable"]["checkpoint_id"]
    )
    sin_corregir = await grafo(saver).aget_state(config(job_id))
    assert sin_corregir.next == ("aprobar",) and sin_corregir.interrupts == ()  # la pausa ya no se ve

    # Quien reanuda (la aprobación, en otro worker) parte de la pausa del dueño, no del checkpoint tardío.
    duenos[0] = "aprobador"
    aprobador = grafo(Segmento(saver, "aprobador", duenos))
    reanudar = await aprobador.aget_state(config(job_id, "aprobador"))
    assert reanudar.config["configurable"]["checkpoint_id"] == pausa.config["configurable"]["checkpoint_id"]
    assert reanudar.interrupts[0].value == presentado
    await correr(aprobador, Command(resume="si"), config(job_id, "aprobador"))
    final = await aprobador.aget_state(config(job_id, "aprobador"))
    assert final.next == ()
    assert final.values == {"investigado_por": "viejo", "diagnosticado_por": "viejo", "decision": "si"}


async def test_the_latest_checkpoint_is_the_newest_of_its_namespace_and_an_explicit_id_is_kept(saver):
    job_id = f"prueba-{uuid4().hex[:8]}"
    propio = Segmento(saver, "unico", ["unico"])
    assert await propio.aget_tuple(config(job_id)) is None  # hilo vacío
    await correr(grafo(propio), {}, config(job_id, "unico"))
    ultimo = await propio.aget_tuple(config(job_id))
    del_saver = await saver.aget_tuple(config(job_id))  # sin escrituras tardías, el puntero coincide
    ids = [t.config["configurable"]["checkpoint_id"] async for t in saver.alist(config(job_id))]
    assert ultimo is not None and del_saver is not None and len(ids) == 4
    elegido_id = ultimo.config["configurable"]["checkpoint_id"]
    assert elegido_id == max(ids) == del_saver.config["configurable"]["checkpoint_id"]
    assert ultimo.config["configurable"]["checkpoint_ns"] == ""
    assert ultimo.checkpoint == del_saver.checkpoint and ultimo.pending_writes == del_saver.pending_writes
    anterior = ultimo.parent_config
    assert anterior is not None
    elegido = await propio.aget_tuple(anterior)
    assert elegido is not None
    assert elegido.config["configurable"]["checkpoint_id"] == anterior["configurable"]["checkpoint_id"]
    assert await propio.aget_tuple({"configurable": {"thread_id": job_id, "checkpoint_ns": "otro"}}) is None
