"""Calidad de los diagnósticos: regresiones deterministas sobre diagnósticos REALES (sin LLM ni red).

`tests/m8_diagnosticos_reales.json` guarda, de las cuatro primeras corridas reales del servicio con el proveedor
(INC-1042 e INC-1038 en tres de ellas, INC-1051 en la otra), lo que recibió el validador en cada versión del
diagnóstico: la investigación, el diagnóstico del analista y el veredicto que dio entonces el validador.
Los casos fijan:

- que ningún cambio relajó la validación (todo lo rechazado se sigue rechazando);
- los defectos reales que el validador dejaba pasar (un aumento no observado, una «cita» inventada);
- que la redacción que piden las instrucciones del analista ('tras <cambio>, ... probablemente <estado>') valida,
  con las mismas fuentes, lo que antes se rechazaba solo por la forma;
- que un diagnóstico rechazado no se informa como falta de evidencia.

Los textos alternativos son reescrituras mínimas de las hipótesis grabadas (mismas fuentes y misma idea).
"""

import json
from pathlib import Path
from typing import Any

import pytest

from agents.analysis import INSTRUCCIONES, pedido
from agents.synthesis import MENSAJE_NO_VALIDADO, MENSAJE_SIN_DIAGNOSTICO, mensaje_de_cierre
from agents.validation import MAX_PROBLEMAS, TRANSICION_NO_OBSERVADA, afirmaciones_no_observadas, validar
from graph import clasificar_cierre
from state import ArtefactoDiagnostico, ArtefactoInvestigacion, Diagnostico, Validacion

DATOS = json.loads((Path(__file__).parent / "m8_diagnosticos_reales.json").read_text(encoding="utf-8"))
VERSIONES = [(corrida, e) for corrida, lista in DATOS.items() for e in lista]


def nombre(corrida: str, estado: dict[str, Any]) -> str:
    return f"{corrida}-v{estado['diagnostico']['version']}"


def validar_estado(estado: dict[str, Any], artefacto: ArtefactoDiagnostico | None = None) -> Validacion:
    investigacion = ArtefactoInvestigacion.model_validate(estado["investigacion"])
    artefacto = artefacto or ArtefactoDiagnostico.model_validate(estado["diagnostico"])
    return validar(estado["consulta_id"], estado["consulta"], investigacion, artefacto)


def con_hipotesis(estado: dict[str, Any], cambios: dict[int, str | None]) -> ArtefactoDiagnostico:
    """El diagnóstico grabado con algunas hipótesis reescritas (mismas fuentes) o quitadas (None)."""
    d = dict(estado["diagnostico"]["diagnostico"])
    hipotesis = [dict(h) for h in d["hipotesis"]]
    for i, texto in cambios.items():
        hipotesis[i]["texto"] = texto
    d["hipotesis"] = [h for h in hipotesis if h["texto"] is not None]
    artefacto = dict(estado["diagnostico"], diagnostico=Diagnostico(**d))
    return ArtefactoDiagnostico.model_validate(artefacto)


def estado(corrida: str, version: int) -> dict[str, Any]:
    return next(e for e in DATOS[corrida] if e["diagnostico"]["version"] == version)


@pytest.mark.parametrize(("corrida", "grabado"), VERSIONES, ids=[nombre(c, e) for c, e in VERSIONES])
def test_no_recorded_rejection_was_relaxed(corrida, grabado):
    antes = Validacion.model_validate(grabado["veredicto_original"])
    ahora = validar_estado(grabado)
    if not antes.aprobado:
        assert not ahora.aprobado
    else:  # la única aprobación grabada (INC-1051) tenía un cambio que el registro no dice: ahora se rechaza
        assert corrida == "r3" and not ahora.aprobado
        assert any("(aumentando)" in p for p in ahora.problemas)


def test_an_increase_the_record_does_not_state_is_rejected():
    # El registro de INC-1051 dice "con un pool de 20 por réplica": un valor, no que alguien lo haya aumentado.
    r3 = estado("r3", 1)
    for verbo in ("aumentó", "subió"):
        texto = f"Probablemente el escalado {verbo} el pool de conexiones de orders-api a 20 por réplica."
        v = validar_estado(r3, con_hipotesis(r3, {0: texto}))
        assert any(f"({verbo})" in p for p in v.problemas)


def test_the_capacity_derived_from_the_record_validates_when_written_as_derived():
    # 240 = 12 x 20 es una capacidad derivada de dos cifras del registro, no un dato observado.
    r3 = estado("r3", 1)
    texto = (
        "El escalado de orders-api de 4 a 12 réplicas, con un pool de 20 por réplica, probablemente permite que "
        "orders-api abra hasta 240 conexiones (12 x 20), lo que probablemente supera el límite configurado en "
        "PostgreSQL. Según el runbook, «muchas en `idle in transaction` indican transacciones que la aplicación no "
        "cierra»."
    )
    assert validar_estado(r3, con_hipotesis(r3, {0: texto})).aprobado


def test_a_quote_inside_a_hypothesis_must_be_literal_in_its_sources():
    r4 = estado("r4", 3)
    inventada = (
        "Probablemente config-sync no está disponible. El runbook dice «el firewall del vault bloquea a config-sync»."
    )
    v = validar_estado(r4, con_hipotesis(r4, {0: inventada, 1: None}))
    assert v.problemas == ["hipótesis 1: la cita «el firewall del vault bloquea a config-sync» no es literal"]


@pytest.mark.parametrize(
    ("corrida", "version", "cambios"),
    [
        # Transición no observada ("haya dejado") reescrita como cambio observado + estado.
        (
            "r2",
            2,
            {
                0: "Es probable que, tras el cambio del vault kv-checkout-demo al modelo RBAC en 13:50 UTC, la "
                "identidad administrada de config-sync no tenga el rol necesario para leer secretos, generando "
                "errores 403 ForbiddenByRbac que impiden que config-sync arranque."
            },
        ),
        # Las dos hipótesis: transición ("dejó") y causa general de un runbook sin 'probablemente'.
        (
            "r4",
            3,
            {
                0: "Probablemente config-sync no pudo leer sus secretos del vault porque, tras el cambio del modelo de "
                "permisos del vault a RBAC, su identidad administrada tiene un rol insuficiente. El rol Reader solo "
                "permite ver metadatos del vault, no el contenido de los secretos; config-sync requiere el rol Key "
                "Vault Secrets User.",
                1: "El endpoint /health/ready de checkout-api probablemente devuelve 503 en la readiness probe porque "
                "config-sync, una dependencia de checkout-api, no está disponible. Según el runbook, «La readiness "
                "probe decide si un pod recibe tráfico: cuando falla, Kubernetes lo quita de los endpoints del "
                "Service».",
            },
        ),
        # Una inferencia afirmada como hecho, con 'probablemente' en cada oración.
        (
            "r1",
            3,
            {
                1: "config-sync probablemente no completa su arranque porque no puede acceder a los secretos del vault "
                "con el rol Reader insuficiente. El endpoint /health/ready de checkout-api probablemente devuelve 503 "
                "porque verifica que config-sync esté disponible como dependencia."
            },
        ),
    ],
    ids=["r2-v2", "r4-v3", "r1-v3"],
)
def test_the_wording_the_analyst_is_asked_for_validates_with_the_same_sources(corrida, version, cambios):
    grabado = estado(corrida, version)
    assert not validar_estado(grabado).aprobado
    assert validar_estado(grabado, con_hipotesis(grabado, cambios)).aprobado


def test_a_negated_assignment_describes_a_state_not_a_transition():
    texto = "la identidad de config-sync no tiene acceso a secretos, pues no fue asignado el rol Key Vault Secrets User"
    assert afirmaciones_no_observadas(texto, "") == []
    assert afirmaciones_no_observadas("el rol fue asignado tarde", "") == ["fue asignado"]
    # Solo la palabra "no" niega: una palabra que termina en "no" no saltea la regla.
    for texto in ("el entorno fue modificado", "El token interno fue reemplazado", "uno fue eliminado"):
        assert afirmaciones_no_observadas(texto, ""), texto


def test_every_verb_the_instructions_forbid_is_one_the_validator_rejects():
    # Las instrucciones del analista y el validador no pueden contradecirse: lo que se le prohíbe se rechaza, y la
    # forma que se le propone pasa.
    regla = INSTRUCCIONES[INSTRUCCIONES.index("4. ") : INSTRUCCIONES.index("5. ")]
    prohibidos = [
        "quedó",
        "dejó",
        "pasó a tener",
        "fue asignado",
        "aumentó",
        "subió",
        "ya no tiene",
        "degradó",
        "revocó",
    ]
    for verbo in prohibidos:
        assert verbo.split()[0] in regla if verbo != "ya no tiene" else verbo in regla
        assert afirmaciones_no_observadas(f"el servicio probablemente {verbo} algo", ""), verbo
    assert "tras <cambio" in regla
    assert "'no fue asignado' describe un estado" in regla and not afirmaciones_no_observadas("no fue asignado", "")
    plantilla = "tras el cambio del vault al modelo RBAC, config-sync probablemente tiene solo el rol Reader"
    assert not TRANSICION_NO_OBSERVADA.search(plantilla)


def test_a_retry_shows_the_analyst_its_rejected_diagnosis():
    grabado = estado("r2", 2)
    investigacion = ArtefactoInvestigacion.model_validate(grabado["investigacion"])
    previo = ArtefactoDiagnostico.model_validate(grabado["diagnostico"]).diagnostico
    primero = str(pedido("consulta", "", investigacion).content)
    reintento = str(pedido("consulta", "", investigacion, ["hipótesis 1: problema"], previo).content)
    assert "RECHAZADO" not in primero and previo.hipotesis[0].texto not in primero
    assert "hipótesis 1: problema" in reintento and previo.hipotesis[0].texto in reintento
    assert "ya cumplía" in reintento
    # Con la lista de problemas llena (el validador corta en MAX_PROBLEMAS), no afirma que el resto cumplía.
    llena = [f"hipótesis {i}: problema" for i in range(MAX_PROBLEMAS)]
    truncado = str(pedido("consulta", "", investigacion, llena, previo).content)
    assert "ya cumplía" not in truncado and "truncada" in truncado


def test_a_rejected_diagnosis_is_not_reported_as_missing_evidence():
    grabado = estado("r2", 3)
    investigacion = ArtefactoInvestigacion.model_validate(grabado["investigacion"])
    diagnostico = ArtefactoDiagnostico.model_validate(grabado["diagnostico"])
    rechazo = Validacion.model_validate(grabado["veredicto_original"])
    assert diagnostico.diagnostico.evidencia_suficiente and not rechazo.aprobado
    cierre = {"causa": None}
    assert clasificar_cierre({}, cierre, investigacion, diagnostico, rechazo) == (
        "no_validada",
        "diagnostico_rechazado",
    )
    texto = mensaje_de_cierre("diagnostico_rechazado", investigacion, diagnostico, rechazo)
    assert texto.startswith(MENSAJE_NO_VALIDADO) and MENSAJE_SIN_DIAGNOSTICO not in texto
    assert "validación: " in texto  # dice qué no pasó

    # Los demás cierres no cambian: un límite sigue siendo un límite, y sin rechazo vigente es cierre del supervisor.
    assert clasificar_cierre({}, {"causa": "tope"}, investigacion, diagnostico, rechazo) == ("limite", "tope")
    viejo = rechazo.model_copy(update={"diagnostico_version": diagnostico.version - 1})
    esperado = ("evidencia_insuficiente", "cierre_del_supervisor")
    assert clasificar_cierre({}, cierre, investigacion, diagnostico, viejo) == esperado
    assert clasificar_cierre({}, cierre, investigacion, diagnostico) == esperado


# Hipótesis reales de una corrida del orquestador (INC-1042, tercera versión): el analista quitó «quedando» de la
# hipótesis señalada y lo volvió a escribir al reescribir la otra. Se evalúan sobre una investigación grabada con los
# mismos incidentes y las mismas fuentes.
H1_ORQUESTADOR = (
    "Tras el cambio del vault kv-checkout-demo a RBAC el 2026-11-28 a las 13:50 UTC, la identidad administrada de "
    "config-sync probablemente carece de permisos suficientes: el rol Reader permite ver metadatos de recursos pero no "
    "leer valores de secretos bajo RBAC. Los logs de INC-1038 registran el error `403 Forbidden, code ForbiddenByRbac` "
    "al intentar leer secretos, lo que sugiere que config-sync no puede acceder a su configuración desde el vault."
)
H2_ORQUESTADOR = (
    "Tras la falta de acceso de config-sync al vault (cambio citado en hipótesis 1), config-sync probablemente no "
    "completa su arranque. Como el endpoint /health/ready de checkout-api devuelve 503 porque «la dependencia "
    "config-sync no está disponible», checkout-api probablemente tampoco completa su arranque: las réplicas permanecen "
    "en estado Running pero fallan la readiness probe, quedando sin recibir tráfico del Ingress (READY 0/1)."
)


def test_a_transition_problem_quotes_its_sentence_and_applies_to_every_hypothesis():
    grabado = estado("r2", 2)
    problemas = validar_estado(grabado, con_hipotesis(grabado, {0: H1_ORQUESTADOR, 1: H2_ORQUESTADOR})).problemas
    transicion = [p for p in problemas if "(quedando)" in p]
    assert len(transicion) == 1 and transicion[0].startswith("hipótesis 2: «")
    assert "fallan la readiness probe, quedando sin recibir tráfico del Ingress (READY 0/1)" in transicion[0]
    assert "en todas las hipótesis" in transicion[0]
    # Sin la transición (el estado con las palabras de la evidencia), ese problema desaparece.
    sin_transicion = H2_ORQUESTADOR.replace(", quedando sin recibir tráfico del Ingress", "")
    despues = validar_estado(grabado, con_hipotesis(grabado, {0: H1_ORQUESTADOR, 1: sin_transicion})).problemas
    assert not [p for p in despues if "afirma cambios o transiciones" in p]


def test_a_long_flagged_sentence_shows_the_word_that_flagged_it():
    relleno = "la identidad de config-sync tiene solo el rol Reader sobre el vault kv-checkout-demo, " * 4
    for palabra, texto in (
        ("impidiendo", f"Tras el cambio a RBAC, {relleno}impidiendo que config-sync arranque."),
        ("quedando", f"Tras el cambio a RBAC, {relleno}quedando checkout-api sin tráfico. Es probable."),
    ):
        grabado = estado("r2", 2)
        problemas = validar_estado(grabado, con_hipotesis(grabado, {0: texto})).problemas
        citado, motivo = next(p.split("»", 1) for p in problemas if p.startswith("hipótesis 1: «") and palabra in p)
        assert palabra in citado and "…" in citado and palabra in motivo
