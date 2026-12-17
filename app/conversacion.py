"""Continuidad conversacional del servicio: una pregunta de seguimiento recibe el turno anterior como contexto.

Cada tarea sigue teniendo su propio hilo de LangGraph (`thread_id = job_id`), así que la pausa para aprobación y la
recuperación desde el checkpoint no cambian. La conversación es una lista ordenada de tareas en Redis
(`<p>:conversacion:<id>`) y admite un solo turno activo a la vez: un seguimiento se acepta cuando el turno anterior ya
terminó, y entonces su resultado está fijo.

El contexto se arma de forma determinista y sin texto del modelo: la pregunta anterior (la escribió quien usa el
servicio), el tipo de resultado y los incidentes cuyos registros consultó la investigación (los fija el cierre del
Módulo 6). La respuesta del modelo no se reinyecta en el prompt: un texto generado no puede convertirse en una
instrucción del turno siguiente.

Solo se agrega cuando la pregunta nueva no nombra ningún incidente: si nombra uno, ya es autosuficiente. Con contexto,
el validador del Módulo 6 trata los incidentes del turno anterior como pedidos por la consulta, que es lo que significa
«ese incidente» en un seguimiento.
"""

import re

from app.schemas import Trabajo

INCIDENTE_EN_TEXTO = re.compile(r"\bINC-[0-9]{4}\b")  # el mismo criterio que el validador del Módulo 6
MAX_PREGUNTA_ANTERIOR = 300
ENCABEZADO = "Contexto de la conversación (turno anterior, solo como referencia)"


def contexto_de_seguimiento(pregunta: str, anterior: Trabajo | None) -> str | None:
    """Contexto para el orquestador a partir del turno anterior, o `None` si no corresponde agregarlo."""
    if anterior is None or INCIDENTE_EN_TEXTO.search(pregunta):
        return None
    # Sin «» propios: la pregunta anterior no puede cerrar la cita y simular campos del contexto.
    previa = " ".join(anterior.solicitud.pregunta.replace("«", '"').replace("»", '"').split())
    if len(previa) > MAX_PREGUNTA_ANTERIOR:
        previa = previa[:MAX_PREGUNTA_ANTERIOR].rstrip() + "…"
    partes = [f"pregunta «{previa}»"]
    if anterior.resultado is not None:
        cierre = anterior.resultado.diagnostico
        partes.append(f"resultado: {cierre.tipo}")
        if cierre.incidentes:
            partes.append(f"incidentes consultados: {', '.join(cierre.incidentes)}")
    else:  # terminó sin resultado (falla técnica): solo la pregunta
        partes.append(f"estado: {anterior.estado}")
    return f"{ENCABEZADO}: " + "; ".join(partes) + "."


def consulta_con_contexto(pregunta: str, contexto: str | None) -> str:
    """Texto que recibe el orquestador: la pregunta y, en un seguimiento, el contexto del turno anterior."""
    return f"{pregunta}\n\n{contexto}" if contexto else pregunta
