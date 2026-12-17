"""Local runtime for the Agentic Workspace frontend. SIMULATED model, no keys, no network, no cost.

Runs the REAL FastAPI application (`app.main.crear_app`) on loopback and a REAL `Worker` in the same process. Only the
model and the runbook search are test doubles (the scripted team of `tests/orquestador_fakes.py`); Redis is
`fakeredis` by default, or a real disposable server with `--redis-url` (then checkpoints use `AsyncRedisSaver`).

    python -m tests.frontend_harness                     # API on http://127.0.0.1:8765 (fakeredis)
    python -m tests.frontend_harness --port 8765 --redis-url redis://127.0.0.1:16391/0

Synthetic scenarios (the scripted team reads the real `incidentes/incidentes.json` records):
- INC-1042 or INC-1038: the investigation finds runbooks and the validator approves (`validada`).
- INC-1051, INC-1060, INC-1063: no runbook covers the evidence (`evidencia_insuficiente`).
- question containing `[simular:no_validada]`: the analyst paraphrases evidence and the validator rejects it.
- question containing `[simular:interrupcion]`: during its first execution segment the harness stops the worker
  (every task in flight on it ends FAILED with `Cancelada`, resumable with POST /tasks/{id}/resume) and starts a new
  worker. The recovery segment is not interrupted.

The harness never loads `.env`, never imports a provider SDK client and never exports telemetry. It is a development
tool for the frontend, not part of the service.
"""

import argparse
import asyncio
import contextlib
import logging
import os
import sys
from collections.abc import AsyncIterator
from typing import Any

import uvicorn
from langchain_core.messages import BaseMessage, HumanMessage

from agent import build_tools, cargar_incidentes
from app.hitl import EjecutorRedis
from app.main import crear_app
from app.store import Almacen
from app.worker import Componentes, Worker
from tests.m7_fakes import SECRETO, ModeloConUso
from tests.orquestador_fakes import RetrieverSimulado, analista_razonable, equipo

MARCA_NO_VALIDADA = "[simular:no_validada]"
MARCA_INTERRUPCION = "[simular:interrupcion]"
LOOPBACK = {"127.0.0.1", "::1", "localhost"}
logger = logging.getLogger("frontend_harness")


def _pide(messages: list[BaseMessage], marca: str) -> bool:
    return any(isinstance(m, HumanMessage) and marca in str(m.content) for m in messages)


def _analista(messages: list[BaseMessage]) -> Any:
    return analista_razonable(messages, parafrasear=_pide(messages, MARCA_NO_VALIDADA))


class Arnes:
    def __init__(self, redis: Any, checkpointer: Any, prefijo: str, demora_s: float) -> None:
        self.redis = redis
        self.almacen = Almacen(redis, prefijo)
        incidentes = cargar_incidentes()
        politica = equipo(analista=_analista)
        self.componentes_base: dict[str, Any] = {
            "almacen": self.almacen,
            "checkpointer": checkpointer,
            "tools": build_tools(RetrieverSimulado(), incidentes),
            "incidentes": dict(incidentes),
            "ejecutor": EjecutorRedis(redis, prefijo),
            "fabrica_modelo": lambda: (ModeloConUso(politica=politica, demora_s=demora_s), SECRETO, "simulado"),
            "max_llamadas_llm": 24,
            "concurrencia": 2,
            "latido_s": 0.5,
            "vida_latido_s": 5,
        }
        self.generacion = 0

    def _worker(self) -> Worker:
        from opentelemetry import trace

        self.generacion += 1
        componentes = Componentes(**self.componentes_base, tracer=trace.NoOpTracer())
        return Worker(componentes, f"worker-local-{self.generacion}")

    async def correr_workers(self, fin: asyncio.Event) -> None:
        """Keeps one worker running; restarts it when a marked task has been RUNNING for a moment."""
        while not fin.is_set():
            detener = asyncio.Event()
            worker = self._worker()
            corriendo = asyncio.create_task(worker.correr(detener))
            while not fin.is_set() and not detener.is_set():
                await asyncio.sleep(0.5)
                if await self._hay_tarea_para_interrumpir(worker.id):
                    await asyncio.sleep(1.0)  # leave the RUNNING state observable
                    logger.warning("simulated interruption: stopping %s", worker.id)
                    detener.set()
            detener.set()
            await corriendo

    async def _hay_tarea_para_interrumpir(self, worker_id: str) -> bool:
        async for clave in self.redis.scan_iter(match=f"{self.almacen.p}:trabajo:*"):
            job_id = clave.decode().rsplit(":", 1)[-1]
            with contextlib.suppress(Exception):
                t = await self.almacen.obtener(job_id)
                if (
                    t.estado == "RUNNING"
                    and t.worker == worker_id
                    and MARCA_INTERRUPCION in t.solicitud.pregunta
                    and not t.metricas.segmentos
                ):
                    return True
        return False


@contextlib.asynccontextmanager
async def _backend(redis_url: str | None) -> AsyncIterator[tuple[Any, Any]]:
    if redis_url is None:
        from fakeredis import FakeAsyncRedis
        from langgraph.checkpoint.memory import InMemorySaver

        yield FakeAsyncRedis(), InMemorySaver()
        return
    from langgraph.checkpoint.redis.aio import AsyncRedisSaver
    from redis.asyncio import Redis

    redis = Redis.from_url(redis_url)
    try:
        async with AsyncRedisSaver.from_conn_string(redis_url) as checkpointer:
            await checkpointer.asetup()
            yield redis, checkpointer
    finally:
        await redis.aclose()


async def principal(args: argparse.Namespace) -> int:
    async with _backend(args.redis_url) as (redis, checkpointer):
        arnes = Arnes(redis, checkpointer, args.prefijo, args.demora)
        app = crear_app(arnes.almacen)
        servidor = uvicorn.Server(uvicorn.Config(app, host=args.host, port=args.port, log_level="warning"))
        fin = asyncio.Event()
        workers = asyncio.create_task(arnes.correr_workers(fin))
        print(f"DevOps Agent API (simulated model) on http://{args.host}:{args.port}  - Ctrl+C to stop", flush=True)
        try:
            await servidor.serve()
        finally:
            fin.set()
            await workers
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--redis-url", default=None, help="real disposable Redis; default: fakeredis in memory")
    parser.add_argument("--prefijo", default="frontend-local")
    parser.add_argument("--demora", type=float, default=0.35, help="seconds per scripted model answer")
    args = parser.parse_args(argv)
    if args.host not in LOOPBACK:
        parser.error("the harness only binds to loopback")
    os.environ["LANGSMITH_TRACING"] = os.environ["LANGCHAIN_TRACING_V2"] = "false"
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        return asyncio.run(principal(args))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
