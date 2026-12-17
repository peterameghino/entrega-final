"""Integración del Capstone: búsqueda híbrida local opcional, contratos tipados de salida y detalles de observabilidad.

ChromaDB real en un directorio temporal con embeddings deterministas (`KeywordEmbeddings`); grafo del Módulo 6 real con
modelo, Redis y checkpointer SIMULADOS (`tests/m7_fakes.py`). Sin red ni claves.
"""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Literal

import pytest
from chromadb.api.client import SharedSystemClient
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

import app.worker as modulo_worker
from agents.runtime import huella_del_codigo
from app.config import cargar_ajustes
from app.main import crear_app
from app.observability import RetrieverInstrumentado, costo_estimado, version_prompts
from app.schemas import ContextoAprobacion, ResultadoTarea, Trabajo
from errors import ConfigurationError, KnowledgeBaseError
from rag.documents import DATA_DIR, load_chunks
from rag.hybrid import FragmentRetrieverAdapter, create_local_hybrid
from rag.store import Retriever, ingest
from tests.m7_fakes import Entorno

from .rag_fakes import KeywordEmbeddings, WordEncoding

EVIDENCIA_M7 = Path(__file__).resolve().parent.parent / "resultados" / "m7"


@pytest.fixture
def indice(tmp_path: Path) -> Iterator[Path]:
    db = tmp_path / "chroma"
    ingest(KeywordEmbeddings(), db_dir=db, chunks=load_chunks(DATA_DIR, WordEncoding()))
    yield db
    SharedSystemClient.clear_system_cache()


# --- Búsqueda híbrida local -----------------------------------------------------------------------------------------


def test_stored_chunks_are_the_indexed_corpus_with_the_same_ids(indice: Path):
    esperados = load_chunks(DATA_DIR, WordEncoding())
    leidos = Retriever(KeywordEmbeddings(), db_dir=indice).stored_chunks()
    assert {c.id: c.texto for c in leidos} == {c.id: c.texto for c in esperados}
    assert leidos == sorted(leidos, key=lambda c: (c.documento, c.indice))


def test_stored_chunks_without_an_index_is_a_knowledge_base_error(tmp_path: Path):
    with pytest.raises(KnowledgeBaseError):
        Retriever(KeywordEmbeddings(), db_dir=tmp_path / "no-existe").stored_chunks()


async def test_local_hybrid_fuses_chroma_and_bm25_over_the_same_index_with_provenance(indice: Path):
    semantica = Retriever(KeywordEmbeddings(), db_dir=indice, top_k=10, min_similarity=0.0)
    sistema = create_local_hybrid(semantica, semantica.stored_chunks(), top_k=5)
    resultado = await sistema.aretrieve("AcrPull kubelet ImagePullBackOff")
    textos = {c.id: c.texto for c in semantica.stored_chunks()}
    assert 0 < len(resultado) <= 5 and len({f.id for f in resultado}) == len(resultado)
    assert all(f.texto == textos[f.id] for f in resultado)  # ningún fragmento fuera del índice
    assert {f.origen for f in resultado} <= {"semantica", "lexica", "ambas"}
    assert all((f.similitud is None) == (f.origen == "lexica") for f in resultado)  # no se inventa similitud
    assert any("AcrPull" in f.texto for f in resultado)


async def test_adapter_maps_fragments_to_documents_and_is_async_only(indice: Path):
    adaptador = FragmentRetrieverAdapter(base=Retriever(KeywordEmbeddings(), db_dir=indice, min_similarity=0.0))
    documentos = await adaptador.ainvoke("ImagePullBackOff")
    assert documentos and {"chunk_id", "documento", "fragmento", "similitud"} <= set(documentos[0].metadata)
    with pytest.raises(NotImplementedError):
        adaptador.invoke("ImagePullBackOff")


def test_rag_mode_is_validated_and_defaults_to_semantic():
    assert cargar_ajustes({}).modo_rag == "semantico"
    assert cargar_ajustes({"RAG_MODE": "hibrido"}).modo_rag == "hibrido"
    with pytest.raises(ConfigurationError, match="modo_rag"):
        cargar_ajustes({"RAG_MODE": "pinecone"})


async def test_hybrid_retrieval_span_records_mode_and_provenance(indice: Path):
    exportador = InMemorySpanExporter()
    proveedor = TracerProvider()
    proveedor.add_span_processor(SimpleSpanProcessor(exportador))
    semantica = Retriever(KeywordEmbeddings(), db_dir=indice, top_k=10, min_similarity=0.0)
    sistema = create_local_hybrid(semantica, semantica.stored_chunks(), top_k=5)
    instrumentado = RetrieverInstrumentado(sistema, proveedor.get_tracer("pruebas"), hibrido=True)
    fragmentos = await instrumentado.aretrieve("AcrPull kubelet")
    (span,) = exportador.get_finished_spans()
    assert span.name == "rag.hibrido" and span.attributes["retrieval.modo"] == "hibrido"
    assert span.attributes["retrieval.n_documents"] == len(fragmentos)
    origenes = [
        json.loads(span.attributes[f"retrieval.documents.{i}.document.metadata"]) for i in range(len(fragmentos))
    ]
    assert [o["origen"] for o in origenes] == [f.origen for f in fragmentos]


# --- Contratos de salida --------------------------------------------------------------------------------------------


def test_published_service_records_validate_against_the_typed_contract():
    registros = [json.loads((EVIDENCIA_M7 / "prueba-real-1.json").read_text(encoding="utf-8"))]
    for nombre in ("hitl_aprobacion", "hitl_rechazo"):
        evidencia = json.loads((EVIDENCIA_M7 / f"{nombre}.json").read_text(encoding="utf-8"))
        registros += [evidencia["en_pausa"], evidencia["final"]]
    for registro in registros:
        trabajo = Trabajo.model_validate(registro)
        assert trabajo.estado in {"DONE", "REJECTED", "WAITING_APPROVAL"}
        assert trabajo.resultado is not None or trabajo.aprobacion is not None


def test_capstone_real_run_records_validate_and_reconcile_with_their_traces():
    base = EVIDENCIA_M7.parent / "m8"
    resumen = json.loads((base / "resumen.json").read_text(encoding="utf-8"))
    trazas = {t["trace_id"]: t for t in json.loads((base / "phoenix.json").read_text(encoding="utf-8"))["trazas"]}
    total = 0.0
    for corrida in resumen["corridas"]:
        trabajo = Trabajo.model_validate_json((base / "corridas" / f"{corrida['escenario']}.json").read_text("utf-8"))
        assert trabajo.job_id == corrida["job_id"] and trabajo.estado == corrida["estado"] == "DONE"
        for segmento in trabajo.metricas.segmentos:  # cada segmento tiene su traza, con las mismas llamadas y tokens
            traza = trazas[segmento.trace_id]
            assert traza["job"] == trabajo.job_id and traza["fase"] == segmento.fase
            assert (traza["llm_spans"], traza["tokens_prompt"], traza["tokens_completion"]) == (
                segmento.llamadas_llm,
                segmento.tokens_entrada,
                segmento.tokens_salida,
            )
        total += trabajo.metricas.costo_estimado_usd or 0.0
    assert len(resumen["corridas"]) >= 5
    huerfana = resumen["segmento_sin_registro"]
    assert trazas[huerfana["trace_id"]]["raiz"] == []  # la raíz del segmento del worker muerto nunca se cerró
    assert resumen["costo_total_estimado_usd"] == pytest.approx(total + huerfana["costo_estimado_usd"])


def test_final_quality_runs_are_validated_reconciled_and_from_the_current_code():
    """Las corridas reales sobre el código entregado (`resultados/m8/calidad/`): cada segmento concilia con su traza,
    todas terminan `validada`, llevan la versión de prompts del código actual y la acción aprobada se aplicó una vez.
    Las previas (código anterior) se conservan: la segunda es el cierre antes de investigar que se corrigió."""
    base = EVIDENCIA_M7.parent / "m8" / "calidad"
    resumen = json.loads((base / "resumen.json").read_text(encoding="utf-8"))
    trazas = {t["trace_id"]: t for t in json.loads((base / "phoenix.json").read_text(encoding="utf-8"))["trazas"]}
    huella = huella_del_codigo()
    assert resumen["huella_codigo"] == huella
    for corrida in resumen["corridas"] + resumen["corridas_previas_a_la_correccion"]:
        trabajo = Trabajo.model_validate_json((base / "corridas" / f"{corrida['escenario']}.json").read_text("utf-8"))
        assert trabajo.job_id == corrida["job_id"] and trabajo.estado == corrida["estado"] == "DONE"
        for segmento in trabajo.metricas.segmentos:
            traza = trazas[segmento.trace_id]
            assert traza["job"] == trabajo.job_id and traza["fase"] == segmento.fase and traza["raiz_cerrada"]
            assert (traza["llm_spans"], traza["tokens_prompt"], traza["tokens_completion"]) == (
                segmento.llamadas_llm,
                segmento.tokens_entrada,
                segmento.tokens_salida,
            )
    actuales = resumen["corridas"]
    assert {c["diagnostico"] for c in actuales} == {"validada"}
    assert all(s["version_prompts"] == [f"orquestador-{huella}"] for c in actuales for s in c["segmentos"])
    assert resumen["costo_total_estimado_usd"] == pytest.approx(sum(c["costo_estimado_usd"] for c in actuales))
    assert resumen["llamadas_llm_total"] == sum(c["llamadas_llm"] for c in actuales)
    previas = resumen["corridas_previas_a_la_correccion"]
    assert resumen["costo_previas_estimado_usd"] == pytest.approx(sum(c["costo_estimado_usd"] for c in previas))
    hitl = next(c for c in actuales if c["escenario"] == "r3_hitl_final")
    efecto = Trabajo.model_validate_json((base / "corridas" / "r3_hitl_final.json").read_text("utf-8"))
    assert hitl["accion"] == "ejecutada" and efecto.resultado is not None and efecto.resultado.accion is not None
    assert efecto.resultado.accion.efecto is not None and not efecto.resultado.accion.efecto.repetido
    hibrido = next(c for c in actuales if c["escenario"] == "r5_hibrido")["segmentos"][0]["phoenix"]
    assert hibrido["modo_rag"] == ["hibrido"] and set(hibrido["origenes_hibridos"]) == {"ambas", "lexica", "semantica"}
    previa = resumen["corridas_previas_a_la_correccion"][1]
    assert (previa["diagnostico"], previa["causa"], previa["llamadas_llm"]) == (
        "evidencia_insuficiente",
        "sin_evidencia",
        1,
    )
    # Recuperación tras SIGKILL: el segmento muerto no tiene registro (su raíz nunca se cerró) y se cuenta desde su
    # traza; la tarea queda FAILED por WorkerInterrumpido, sin segmentos, y POST /resume la completa en otra traza.
    interrumpida = Trabajo.model_validate_json((base / "corridas" / "r4_interrumpida.json").read_text("utf-8"))
    recuperada = Trabajo.model_validate_json((base / "corridas" / "r4_recuperada.json").read_text("utf-8"))
    assert interrumpida.job_id == recuperada.job_id and interrumpida.metricas.segmentos == []
    assert interrumpida.estado == "FAILED" and interrumpida.error is not None
    assert interrumpida.error.tipo == "WorkerInterrumpido" and recuperada.error is None
    assert [t.estado for t in recuperada.transiciones] == ["PENDING", "RUNNING", "FAILED", "PENDING", "RUNNING", "DONE"]
    assert [s.fase for s in recuperada.metricas.segmentos] == ["recuperacion"]
    assert recuperada.transiciones[1].detalle != recuperada.transiciones[4].detalle  # otro segmento
    huerfana = resumen["segmento_sin_registro"]
    traza = trazas[huerfana["trace_id"]]
    assert huerfana["corrida"] == "r4_recuperada" and traza["raiz"] == [] and not traza["raiz_cerrada"]
    assert (traza["llm_spans"], traza["tokens_prompt"], traza["tokens_completion"]) == (
        huerfana["llm_spans"],
        huerfana["tokens_prompt"],
        huerfana["tokens_completion"],
    )
    assert huerfana["version_prompts"] == [f"orquestador-{huella}"]
    assert huerfana["costo_estimado_usd"] == costo_estimado(
        resumen["modelo"], traza["tokens_prompt"], traza["tokens_completion"]
    )
    assert resumen["respuestas_api_r4"]["segundo_resume"][0] == 409


class _ResultadoImposible(ResultadoTarea):
    respuesta: Literal["nunca"]  # type: ignore[assignment]


class _ContextoImposible(ContextoAprobacion):
    instrucciones: Literal["nunca"]  # type: ignore[assignment]


async def test_a_result_outside_the_contract_fails_the_job_instead_of_persisting_it(monkeypatch):
    monkeypatch.setattr(modulo_worker, "ResultadoTarea", _ResultadoImposible)
    entorno = Entorno()
    await entorno.crear()
    final = await entorno.procesar_siguiente(entorno.worker())
    assert final is not None and final.estado == "FAILED" and final.resultado is None
    assert final.error is not None and final.error.tipo == "ResultadoFueraDeContrato"


async def test_an_approval_context_outside_the_contract_never_pauses_or_acts(monkeypatch):
    monkeypatch.setattr(modulo_worker, "ContextoAprobacion", _ContextoImposible)
    entorno = Entorno()
    creado = await entorno.crear(accion="rollback_despliegue", incidente="INC-1042")
    final = await entorno.procesar_siguiente(entorno.worker())
    assert final is not None and final.estado == "FAILED" and final.aprobacion is None
    assert final.error is not None and final.error.tipo == "ResultadoFueraDeContrato"
    assert await entorno.ejecutor.efecto(creado.job_id) is None


async def test_an_unexpected_error_while_persisting_never_leaves_the_job_running(monkeypatch):
    async def falla(self, trabajo, segmento, final):
        raise KeyError("motivo")

    monkeypatch.setattr(modulo_worker.Worker, "_persistir", falla)
    entorno = Entorno()
    creado = await entorno.crear()
    final = await entorno.procesar_siguiente(entorno.worker())
    assert final is not None and final.estado == "FAILED" and final.error is not None
    assert final.error.tipo == "KeyError" and final.error.mensaje == "Error interno del worker."
    assert (await entorno.almacen.obtener(creado.job_id)).estado == "FAILED"


def test_openapi_documents_conversations_resume_and_typed_results():
    with TestClient(crear_app(Entorno().almacen)) as cliente:
        esquema = cliente.get("/openapi.json").json()
    assert {"/tasks/{job_id}/resume", "/conversations/{conversacion_id}"} <= set(esquema["paths"])
    componentes = esquema["components"]["schemas"]
    assert {"ResultadoTarea", "ContextoAprobacion", "Conversacion", "TurnoConversacion"} <= set(componentes)
    assert esquema["info"]["version"] == "8.0.0"


# --- Observabilidad -------------------------------------------------------------------------------------------------


def test_cost_estimate_accepts_a_dated_model_id():
    assert costo_estimado("claude-haiku-4-5-20251001", 1_000_000, 100_000) == costo_estimado(
        "claude-haiku-4-5", 1_000_000, 100_000
    )
    assert costo_estimado("modelo-desconocido-20250101", 10, 10) is None


def test_prompt_version_is_computed_once():
    assert version_prompts() == version_prompts()
    assert version_prompts.cache_info().hits >= 1  # type: ignore[attr-defined]


# --- Procedencia de las cifras (INC-1051) ---------------------------------------------------------------------------

RUNBOOK_POSTGRES = (DATA_DIR / "postgres-conexiones-agotadas.md").read_text(encoding="utf-8")


def test_number_provenance_separates_runbook_values_arithmetic_and_unsupported_figures():
    # Regresión de una corrida real del servicio: el diagnóstico de INC-1051 citó la consulta SQL del runbook
    # (GROUP BY 1, 2, 3), su ejemplo (10 réplicas, 200 conexiones) y calculó 240 = 12 réplicas x 20 conexiones.
    from agent import cargar_incidentes
    from app.hitl import procedencia_cifras

    inc = cargar_incidentes()["INC-1051"]
    texto = (
        "probablemente causó que el total de conexiones (240) superara el límite. SELECT usename, application_name, "
        "state, count(*) FROM pg_stat_activity GROUP BY 1, 2, 3 ORDER BY 4 DESC; con 10 réplicas y un pool de 20, el "
        "servicio puede abrir 200 conexiones. Quedan 37 conexiones libres."
    )
    procedencia = {
        p["cifra"]: (p["origen"], p["detalle"])
        for p in procedencia_cifras(texto, inc, {"postgres-conexiones-agotadas.md#0": RUNBOOK_POSTGRES})
    }
    assert procedencia == {
        "1": ("runbook", "postgres-conexiones-agotadas.md#0"),
        "2": ("runbook", "postgres-conexiones-agotadas.md#0"),
        "3": ("runbook", "postgres-conexiones-agotadas.md#0"),
        "10": ("runbook", "postgres-conexiones-agotadas.md#0"),
        "200": ("runbook", "postgres-conexiones-agotadas.md#0"),
        "240": ("producto", "12 x 20"),
        "37": ("sin_respaldo", None),
    }
    # Sin los fragmentos (checkpoints anteriores): las mismas cifras, sin atribución al runbook.
    sin_fragmentos = {p["cifra"]: p["origen"] for p in procedencia_cifras(texto, inc)}
    assert sin_fragmentos["240"] == "producto" and sin_fragmentos["200"] == "sin_respaldo"


async def test_approval_context_carries_number_provenance_from_the_consulted_runbooks():
    entorno = Entorno()
    creado = await entorno.crear(accion="rollback_despliegue", incidente="INC-1042")
    pausado = await entorno.procesar_siguiente(entorno.worker())
    assert pausado is not None and pausado.estado == "WAITING_APPROVAL" and pausado.aprobacion is not None
    contexto = pausado.aprobacion
    assert [p.cifra for p in contexto.procedencia_cifras] == contexto.cifras_no_verificadas
    # El diagnóstico guardado en el checkpoint conserva el texto de los runbooks que consultó la investigación: es la
    # fuente contra la que se atribuyen las cifras.
    estado = await entorno.grafo().aget_state({"configurable": {"thread_id": creado.job_id}})
    fragmentos = estado.values["diagnostico"]["fragmentos"]
    assert fragmentos and set(contexto.diagnostico.fuentes) <= set(fragmentos)
    assert all(isinstance(texto, str) and texto for texto in fragmentos.values())
