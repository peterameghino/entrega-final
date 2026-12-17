"""Verificación del orquestador (`verificar_orquestador.py`) sin LLM: casos con el modelo SIMULADO, la evidencia real
publicada en `resultados/orquestador/` y el historial de corridas, que se vuelven a comprobar desde los archivos."""

import hashlib
import json
from pathlib import Path

import pytest

import orquestador as cli
import verificar_orquestador as verif
from agents.runtime import huella_del_codigo
from rag.documents import PROJECT_ROOT
from tests.orquestador_fakes import ModeloGuionado, RetrieverSimulado, equipo, llamada

PUBLICADOS = PROJECT_ROOT / "resultados" / "orquestador"
HISTORIAL = PUBLICADOS / "historial"


def correr_simulado(caso: verif.Caso, salida: Path, memoria: Path, maximo: int) -> None:
    argv = ["--thread", caso.hilo, "--memoria", str(memoria), "--traza", str(salida), "--max-llamadas", str(maximo)]
    argv += ["--historial"] if caso.pregunta is None else [caso.pregunta]
    cli.main(argv, ModeloGuionado(politica=equipo()), RetrieverSimulado())


def test_cases_run_in_order_and_are_checked_with_a_simulated_model(tmp_path, capsys):
    assert [c.id for c in verif.CASOS] == ["c_sin_evidencia", "a_delegacion", "b_reinicio"]
    assert verif.main(["--salida", str(tmp_path), "--seguir-al-fallar"], correr_simulado) == 1
    resumen = json.loads((tmp_path / "resumen.json").read_text(encoding="utf-8"))
    # C: cierre de dominio por evidencia insuficiente, sin agotar topes.
    assert resumen["casos"]["c_sin_evidencia"]["ok"], resumen["casos"]["c_sin_evidencia"]
    a = resumen["casos"]["a_delegacion"]["aserciones"]
    for clave in ("supervisor_decide_con_el_modelo", "ambos_especialistas_aportan", "validado_antes_de_sintetizar"):
        assert a[clave], clave
    assert a["respuesta_validada"] and a["hipotesis_rotuladas_como_no_confirmadas"] and a["hilo_aislado"]
    # El modelo simulado no encuentra el runbook de la causa: la verificación lo detecta (no aprueba "por defecto").
    assert not a["cita_el_runbook_de_la_causa"] and not resumen["casos"]["a_delegacion"]["ok"]
    b = resumen["casos"]["b_reinicio"]["aserciones"]
    assert [k for k, ok in b.items() if not ok] == ["otro_proceso"]  # el simulado corre en este proceso
    assert resumen["aserciones_de_la_corrida"] == {"refinamiento_real_observado": True}  # C delega dos veces
    assert resumen["modelos"] == [] and resumen["costo_estimado_usd"] is None
    assert "FALLA a_delegacion" in capsys.readouterr().out


def test_stops_after_a_failed_case_to_save_requests(tmp_path):
    def c_falla(caso: verif.Caso, salida: Path, memoria: Path, maximo: int) -> None:
        salida.write_text(json.dumps({"error": "LLMAuthenticationError", "llamadas_llm": 1}), encoding="utf-8")

    assert verif.main(["--salida", str(tmp_path)], c_falla) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == ["c_sin_evidencia.json", "resumen.json"]


def test_each_case_gets_a_full_allowance_or_does_not_run(tmp_path, capsys):
    vistos: list[tuple[str, int]] = []

    def registra(caso: verif.Caso, salida: Path, memoria: Path, maximo: int) -> None:
        vistos.append((caso.id, maximo))
        correr_simulado(caso, salida, memoria, maximo)

    # Con 30 alcanza para C (10 solicitudes) pero no queda un tope completo (24) para A: A no corre con menos.
    assert verif.main(["--salida", str(tmp_path), "--presupuesto", "30", "--seguir-al-fallar"], registra) == 1
    assert vistos == [("c_sin_evidencia", cli.MAX_LLAMADAS_LLM), ("b_reinicio", cli.MAX_LLAMADAS_LLM)]
    assert "No queda un tope completo para a_delegacion" in capsys.readouterr().out
    assert verif.main(["--presupuesto", "0"]) == 2


def test_a_closed_case_a_fails_its_assertions_instead_of_crashing(tmp_path):
    """Regresión (versión final, corrida 2): A cerró sin informe y el verificador se cayó buscando las Hipótesis."""

    def a_cierra(caso: verif.Caso, salida: Path, memoria: Path, maximo: int) -> None:
        # En A el analista nunca entrega: la consulta termina con un cierre, sin secciones de informe.
        nunca_entrega = equipo(analista=lambda m: llamada("cronologia"))
        politica = nunca_entrega if caso.id == "a_delegacion" else equipo()
        argv = ["--thread", caso.hilo, "--memoria", str(memoria), "--traza", str(salida), "--max-llamadas", str(maximo)]
        argv += [caso.pregunta] if caso.pregunta else ["--historial"]
        cli.main(argv, ModeloGuionado(politica=politica), RetrieverSimulado())

    assert verif.main(["--salida", str(tmp_path), "--seguir-al-fallar"], a_cierra) == 1
    a = json.loads((tmp_path / "resumen.json").read_text(encoding="utf-8"))["casos"]["a_delegacion"]["aserciones"]
    assert a["hipotesis_rotuladas_como_no_confirmadas"] is False and a["respuesta_validada"] is False


def test_missing_traces_fail(tmp_path):
    assert verif.main(["--recalcular", str(tmp_path)]) == 1


def test_initial_version_history_is_preserved_and_still_declares_its_failures():
    """La evidencia de la versión inicial se conserva sin cambios y con su resumen de entonces: A y B pasaron, C
    falló por el tope compartido. La corrida 1 falló antes de la corrección. No es evidencia del código actual."""
    inicial = "version-inicial"
    sumas = {
        f"{inicial}/corrida-2/a_delegacion.json": "50774635c4a0cd87247aa9d0d51ec61c6641032d8d5eb3c30af3b02257dc4a4e",
        f"{inicial}/corrida-2/b_reinicio.json": "5cb02687146d6ec2eac7747e54e80dc1bc4e526dd2468f039fae7208246acebb",
        f"{inicial}/corrida-2/c_sin_evidencia.json": "338d6e388e11959179c053c1ccd322f3def29611caaa4c09a4ac0f949b26a034",
        f"{inicial}/corrida-2/resumen.json": "d43bd43d5b29566759548a3e4fc03c169871dbb3c9c71763008392dc51b9af75",
        f"{inicial}/corrida-1/a_delegacion.json": "ec71daa9808493b71b0fc09e6a5e7c35341d5654555b76c8eb64c26d644cb5b6",
        f"{inicial}/corrida-1/resumen.json": "135dc81b69119edbc1dd9b60d698a09eccfb0295bbf9ca5700d9e6c1705e5452",
    }
    for ruta, suma in sumas.items():
        datos = (HISTORIAL / ruta).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(datos).hexdigest() == suma, ruta
    resumen = json.loads((HISTORIAL / "version-inicial" / "corrida-2" / "resumen.json").read_text(encoding="utf-8"))
    assert resumen["casos"]["a_delegacion"]["ok"] and resumen["casos"]["b_reinicio"]["ok"]
    assert resumen["casos"]["c_sin_evidencia"]["aserciones"] == {"sin_error": False}
    assert (resumen["llamadas_llm"], resumen["costo_estimado_usd"]) == (30, 0.1854)
    assert set(resumen["huellas_codigo"].values()) == {"83b62a09fe324275"} != {huella_del_codigo()}
    fallida = json.loads((HISTORIAL / "version-inicial" / "corrida-1" / "resumen.json").read_text(encoding="utf-8"))
    assert not fallida["ok"] and fallida["llamadas_llm"] == 16


@pytest.mark.skipif(not (PUBLICADOS / "resumen.json").is_file(), reason="sin evidencia real publicada")
def test_published_real_evidence_passes_and_matches_the_current_code():
    resumen = verif.resumir(verif.cargar(PUBLICADOS))
    guardado = json.loads((PUBLICADOS / "resumen.json").read_text(encoding="utf-8"))
    assert resumen["ok"], {k: v for k, v in resumen["casos"].items() if not v["ok"]}
    assert guardado["casos"] == resumen["casos"] and guardado["ok"]
    assert guardado["llamadas_llm"] == resumen["llamadas_llm"]
    assert resumen["modelos"] == ["claude-haiku-4-5"]
    assert set(resumen["huellas_codigo"].values()) == {huella_del_codigo()}  # evidencia del código entregado


def test_final_version_failed_attempts_are_preserved_with_their_causes():
    """Las corridas fallidas de la versión final se conservan sin editar, con el código que las produjo (otra huella)
    y la causa que se resolvió después: 1) decisión del supervisor rechazada por un tope de longitud; 2) A sin
    aprobar por una regla de hipótesis demasiado estricta (y el verificador se cayó, sin resumen); 3) C cerrado sin
    evaluación del analista."""
    huella_actual = huella_del_codigo()
    esperados = {
        "version-final/corrida-1/c_sin_evidencia.json": "decision_invalida",
        "version-final/corrida-2/c_sin_evidencia.json": "evidencia_insuficiente_declarada",
        "version-final/corrida-2/a_delegacion.json": "cierre_del_supervisor",
        "version-final/corrida-3/c_sin_evidencia.json": "cierre_del_supervisor",
    }
    for ruta, causa in esperados.items():
        traza = json.loads((HISTORIAL / ruta).read_text(encoding="utf-8"))
        assert traza["resultado"]["causa"] == causa, ruta
        assert traza["ejecucion"]["huella_codigo"] != huella_actual, ruta
    assert not (HISTORIAL / "version-final" / "corrida-2" / "resumen.json").exists()
    for corrida in ("version-final/corrida-1", "version-final/corrida-3"):
        assert not json.loads((HISTORIAL / corrida / "resumen.json").read_text(encoding="utf-8"))["ok"]


def test_superseded_and_environment_failed_runs_are_preserved():
    """La evidencia publicada antes del cambio del validador (huella b9668326adc33433, las tres pasaron) se conserva sin
    editar; también los intentos del Módulo 8: el primero falló porque la carpeta de trabajo no tenía el índice local de
    runbooks (`buscar_runbooks` respondió `base_no_disponible`), no por el orquestador; el segundo pasó y quedó
    reemplazado al cambiar el código (huella d3546a81c46b2a62); el tercero (huella c2c876a49be0a9f5) cerró A como
    `no_validada` porque el analista volvió a escribir en otra hipótesis una transición no observada que el mensaje
    del validador nombraba sin mostrar la oración, y se detuvo antes de B."""
    final, m8 = "version-final/corrida-4", "version-m8/corrida-1"
    m8b, m8c = "version-m8/corrida-2", "version-m8/corrida-3"
    sumas = {
        f"{final}/a_delegacion.json": "f71fe3afd3147a1373c439b3d880b6504d3346f87e6c5dd2a55c79b3300c36d8",
        f"{final}/b_reinicio.json": "c8bcac71787bac247e11f49352c756450703c656f51336fc7fcaf2a510b6060b",
        f"{final}/c_sin_evidencia.json": "549a699034f6f3008ec889ba2fe8829cf7c65ed62d7c45e90f6835ca50822af7",
        f"{final}/resumen.json": "1b958844de0ed53261374b03ecf50f7f623fe8bfc323c4b0a3a929230f7a65f5",
        f"{m8}/a_delegacion.json": "ab9b87b32b4ee482f65f50394348ef2a6da9f0e8e99060839bef750037cb8164",
        f"{m8}/c_sin_evidencia.json": "b7de749ec4c35defaf6394c23c3fac73eec9788317a5af07583b7cb7c7057441",
        f"{m8}/resumen.json": "f1fba1c287480dee9ed4fd24f274c83d220d8c2bacd6572b62c928e4f62163b9",
        f"{m8b}/a_delegacion.json": "9416ee2dc277a473e752de2cb0cc1484ee4f1267ae6bcb6c2a3ce13d5382159a",
        f"{m8b}/b_reinicio.json": "be72f30b778322343c78cf760927154c696e1f01805e41e92d3c3b151c6df80f",
        f"{m8b}/c_sin_evidencia.json": "85cbfffd265645e829b8fd6ffa06b651595a52d144251f1a1285f8f0a827d0b9",
        f"{m8b}/resumen.json": "83e92620b062eb417c7ad0fb3d3d0b51cb6508f93337ace9cae67ac6b810350e",
        f"{m8c}/a_delegacion.json": "baf7c9a9e1e96735acd219d5e22eeb20ea40aeb7002028bfe5036b818185c63d",
        f"{m8c}/c_sin_evidencia.json": "a5c27a7c87ea257c3aa6afac38a90b5cae7503f8807ade5256e0250bd0871d65",
        f"{m8c}/resumen.json": "82456f1054868f29c47374188340728fbc678bb04ec475f53f5dcc80d5b323cb",
    }
    for ruta, suma in sumas.items():
        datos = (HISTORIAL / ruta).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(datos).hexdigest() == suma, ruta
    anterior = json.loads((HISTORIAL / "version-final" / "corrida-4" / "resumen.json").read_text(encoding="utf-8"))
    assert anterior["ok"] and (anterior["llamadas_llm"], anterior["costo_estimado_usd"]) == (28, 0.1958)
    assert set(anterior["huellas_codigo"].values()) == {"b9668326adc33433"} != {huella_del_codigo()}
    intento = json.loads((HISTORIAL / "version-m8" / "corrida-1" / "resumen.json").read_text(encoding="utf-8"))
    assert not intento["ok"] and (intento["llamadas_llm"], intento["costo_estimado_usd"]) == (24, 0.0854)
    assert "base_no_disponible" in (HISTORIAL / "version-m8" / "corrida-1" / "a_delegacion.json").read_text("utf-8")
    pasada = json.loads((HISTORIAL / m8b / "resumen.json").read_text(encoding="utf-8"))
    assert pasada["ok"] and (pasada["llamadas_llm"], pasada["costo_estimado_usd"]) == (31, 0.2287)
    assert set(pasada["huellas_codigo"].values()) == {"d3546a81c46b2a62"} != {huella_del_codigo()}
    rechazada = json.loads((HISTORIAL / m8c / "resumen.json").read_text(encoding="utf-8"))
    assert not rechazada["ok"] and (rechazada["llamadas_llm"], rechazada["costo_estimado_usd"]) == (33, 0.2616)
    assert set(rechazada["huellas_codigo"].values()) == {"c2c876a49be0a9f5"} != {huella_del_codigo()}
    assert "no_validada" in (HISTORIAL / m8c / "a_delegacion.json").read_text("utf-8")
