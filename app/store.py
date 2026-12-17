"""Cola y estado de las tareas en Redis (Módulo 7).

Claves (todas con el prefijo configurado, por defecto `devops-agent`):

- `<p>:trabajo:<job_id>`: el registro `Trabajo` en JSON (estado, resultado, métricas, transiciones).
- `<p>:cola`: lista de mensajes `{"job_id": ...}`; la API agrega por la izquierda y los workers toman por la derecha.
- `<p>:procesando:<worker>`: mensajes que un worker tomó y todavía no terminó (`BLMOVE` atómico desde la cola).
- `<p>:worker:<worker>`: latido con vencimiento; si falta, ese worker murió.
- `<p>:conversacion:<id>`: `job_id` de los turnos de una conversación, en orden.

Garantías:

- Crear una tarea guarda el registro y la encola en una sola transacción (`MULTI`): nunca hay una sin la otra. En una
  conversación, la misma transacción la agrega como turno, vigilando la lista y el turno anterior (`WATCH`): si el
  anterior no terminó, o si otra petición cambió la conversación entre la lectura y la escritura, no se crea nada.
- Recuperación pedida (`POST /resume`): solo desde FAILED por una falla de infraestructura, y en una conversación solo
  el último turno (un turno ya seguido por otro no vuelve a ejecutarse).
- Cada cambio de estado se hace con `WATCH`/`MULTI` y verifica el estado de origen: dos workers, dos aprobaciones o una
  aprobación y una recuperación concurrentes no pueden aplicar la misma transición dos veces.
- Un mensaje duplicado es inofensivo: el worker solo ejecuta una tarea que pasa de PENDING a RUNNING.
- Recuperación: los mensajes de un worker sin latido se revisan; una tarea que quedó en RUNNING pasa a FAILED con un
  error explícito (no se reintenta sola: repetiría solicitudes pagas) y una que seguía en PENDING vuelve a la cola.
"""

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

from redis.asyncio import Redis
from redis.exceptions import WatchError

from app.conversacion import contexto_de_seguimiento
from app.hitl import exigir_propietario
from app.schemas import (
    ERRORES_REANUDABLES,
    ESTADOS_FINALES,
    ErrorSeguro,
    EstadoTrabajo,
    SolicitudTarea,
    Trabajo,
    Transicion,
    TurnoConversacion,
    ahora,
)


class TrabajoNoEncontrado(LookupError):
    pass


class ConversacionOcupada(RuntimeError):
    """La conversación tiene un turno que todavía no terminó: el seguimiento necesita su resultado."""

    def __init__(self, activo: Trabajo) -> None:
        super().__init__(f"el turno {activo.job_id} está en {activo.estado}")
        self.activo = activo


class RecuperacionNoAdmitida(RuntimeError):
    """La tarea no puede continuar desde su checkpoint (no falló por la infraestructura, o ya tiene un turno nuevo)."""

    def __init__(self, actual: Trabajo, motivo: str) -> None:
        super().__init__(motivo)
        self.actual = actual
        self.motivo = motivo


class TransicionInvalida(RuntimeError):
    """El estado actual de la tarea no admite la transición pedida."""

    def __init__(self, actual: Trabajo) -> None:
        super().__init__(f"la tarea está en {actual.estado}")
        self.actual = actual


@dataclass
class Recuperacion:
    fallidas: list[str] = field(default_factory=list)
    reencoladas: list[str] = field(default_factory=list)


MENSAJE_INTERRUMPIDA = (
    "El worker que ejecutaba la tarea se detuvo antes de terminarla. No se reintenta automáticamente para no repetir "
    "solicitudes al modelo; POST /tasks/{job_id}/resume la continúa desde su último checkpoint."
)


class Almacen:
    def __init__(self, redis: Redis, prefijo: str = "devops-agent") -> None:
        self.r = redis
        self.p = prefijo

    # --- claves ----------------------------------------------------------------------------------------------------

    def clave(self, job_id: str) -> str:
        return f"{self.p}:trabajo:{job_id}"

    @property
    def cola(self) -> str:
        return f"{self.p}:cola"

    def procesando(self, worker: str) -> str:
        return f"{self.p}:procesando:{worker}"

    def latido(self, worker: str) -> str:
        return f"{self.p}:worker:{worker}"

    def conversacion(self, conversacion_id: str) -> str:
        return f"{self.p}:conversacion:{conversacion_id}"

    # --- operaciones -----------------------------------------------------------------------------------------------

    async def crear(self, solicitud: SolicitudTarea) -> Trabajo:
        if solicitud.conversacion_id is not None:
            return await self._crear_en_conversacion(solicitud, solicitud.conversacion_id)
        trabajo = _nuevo(solicitud)
        async with self.r.pipeline(transaction=True) as tx:
            tx.set(self.clave(trabajo.job_id), trabajo.model_dump_json())
            tx.lpush(self.cola, _mensaje(trabajo.job_id))
            await tx.execute()
        return trabajo

    async def _crear_en_conversacion(self, solicitud: SolicitudTarea, conversacion_id: str) -> Trabajo:
        lista = self.conversacion(conversacion_id)
        async with self.r.pipeline(transaction=True) as tx:
            while True:
                try:
                    await tx.watch(lista)
                    turnos = int(await tx.llen(lista))
                    anterior: Trabajo | None = None
                    if turnos:
                        ultimo = _texto(await tx.lindex(lista, -1))
                        await tx.watch(self.clave(ultimo))
                        raw = await tx.get(self.clave(ultimo))
                        anterior = None if raw is None else Trabajo.model_validate_json(raw)
                        if anterior is not None and anterior.estado not in ESTADOS_FINALES:
                            raise ConversacionOcupada(anterior)
                    turno = TurnoConversacion(
                        id=conversacion_id,
                        turno=turnos + 1,
                        anterior=anterior.job_id if anterior else None,
                        contexto=contexto_de_seguimiento(solicitud.pregunta, anterior),
                    )
                    trabajo = _nuevo(solicitud, turno)
                    tx.multi()
                    tx.set(self.clave(trabajo.job_id), trabajo.model_dump_json())
                    tx.rpush(lista, trabajo.job_id)
                    tx.lpush(self.cola, _mensaje(trabajo.job_id))
                    await tx.execute()
                    return trabajo
                except WatchError:
                    continue

    async def turnos(self, conversacion_id: str) -> list[Trabajo]:
        """Los turnos de una conversación, en orden (lista vacía si no existe)."""
        ids = [_texto(i) for i in await self.r.lrange(self.conversacion(conversacion_id), 0, -1)]
        if not ids:
            return []
        registros = await self.r.mget([self.clave(i) for i in ids])
        return [Trabajo.model_validate_json(raw) for raw in registros if raw is not None]

    async def pedir_recuperacion(self, job_id: str) -> Trabajo:
        """FAILED -> PENDING para continuar desde el checkpoint. Solo tras una falla de infraestructura y, en una
        conversación, solo si sigue siendo el último turno (vigila también la lista de la conversación)."""
        clave = self.clave(job_id)
        async with self.r.pipeline(transaction=True) as tx:
            while True:
                try:
                    await tx.watch(clave)
                    raw = await tx.get(clave)
                    if raw is None:
                        raise TrabajoNoEncontrado(job_id)
                    actual = Trabajo.model_validate_json(raw)
                    if actual.estado != "FAILED":
                        raise TransicionInvalida(actual)
                    if actual.error is None or actual.error.tipo not in ERRORES_REANUDABLES:
                        raise RecuperacionNoAdmitida(
                            actual, "solo se recupera una tarea interrumpida por la infraestructura"
                        )
                    if actual.conversacion is not None:
                        lista = self.conversacion(actual.conversacion.id)
                        await tx.watch(lista)
                        if _texto(await tx.lindex(lista, -1)) != job_id:
                            raise RecuperacionNoAdmitida(actual, "la conversación ya tiene un turno posterior")
                    # El error de la interrupción queda en el historial de transiciones; el registro ya no lo arrastra.
                    detalle = f"recuperación desde el checkpoint tras {actual.error.tipo}"
                    nuevo = actual.con_estado("PENDING", detalle).model_copy(
                        update={"recuperacion_pedida": True, "error": None}
                    )
                    tx.multi()
                    tx.set(clave, nuevo.model_dump_json())
                    tx.lpush(self.cola, _mensaje(job_id))
                    await tx.execute()
                    return nuevo
                except WatchError:
                    continue

    async def exigir_propietario(self, job_id: str, ejecucion: str | None) -> None:
        """`TareaAjena` si la tarea ya no está `RUNNING` en el segmento `ejecucion` (lectura simple, sin MULTI)."""
        exigir_propietario(await self.r.get(self.clave(job_id)), job_id, ejecucion)

    async def obtener(self, job_id: str) -> Trabajo:
        raw = await self.r.get(self.clave(job_id))
        if raw is None:
            raise TrabajoNoEncontrado(job_id)
        return Trabajo.model_validate_json(raw)

    async def transicionar(
        self,
        job_id: str,
        desde: set[EstadoTrabajo],
        cambio: Callable[[Trabajo], Trabajo],
        *,
        encolar: bool = False,
        propietario: str | None = None,
        ejecucion: str | None = None,
    ) -> Trabajo:
        """Aplica `cambio` solo si la tarea está en uno de los estados `desde` (atómico frente a otros clientes) y, con
        `propietario`, solo si la ejecuta ese worker: un worker que perdió la tarea (se la dio por interrumpida y otro
        la recuperó) no puede escribir sobre la ejecución del nuevo dueño. Con `ejecucion`, además, solo si sigue en
        curso ese mismo segmento: un segmento viejo del mismo worker tampoco escribe."""
        clave = self.clave(job_id)
        async with self.r.pipeline(transaction=True) as tx:
            while True:
                try:
                    await tx.watch(clave)
                    raw = await tx.get(clave)
                    if raw is None:
                        raise TrabajoNoEncontrado(job_id)
                    actual = Trabajo.model_validate_json(raw)
                    ajena = (propietario is not None and actual.worker != propietario) or (
                        ejecucion is not None and actual.ejecucion != ejecucion
                    )
                    if actual.estado not in desde or ajena:
                        raise TransicionInvalida(actual)
                    nuevo = cambio(actual)
                    tx.multi()
                    tx.set(clave, nuevo.model_dump_json())
                    if encolar:
                        tx.lpush(self.cola, _mensaje(job_id))
                    await tx.execute()
                    return nuevo
                except WatchError:
                    continue

    async def tomar(self, worker: str, espera_s: int) -> str | None:
        """Mueve atómicamente el próximo mensaje de la cola a la lista del worker (None si no hubo en `espera_s`)."""
        raw = await self.r.blmove(self.cola, self.procesando(worker), espera_s, "RIGHT", "LEFT")
        return None if raw is None else _texto(raw)

    async def liberar(self, worker: str, mensaje: str) -> None:
        await self.r.lrem(self.procesando(worker), 1, mensaje)

    async def latir(self, worker: str, vida_s: int) -> None:
        await self.r.set(self.latido(worker), ahora(), ex=vida_s)

    async def retirar(self, worker: str) -> None:
        await self.r.delete(self.latido(worker))

    async def en_cola(self) -> int:
        return int(await self.r.llen(self.cola))

    async def workers_activos(self) -> int:
        return len([k async for k in self.r.scan_iter(match=self.latido("*"))])

    async def recuperar_huerfanos(self, propio: str) -> Recuperacion:
        """Revisa los mensajes tomados por workers sin latido (muertos) y los resuelve sin dejar tareas colgadas."""
        resultado = Recuperacion()
        prefijo = self.procesando("")
        async for clave_lista in self.r.scan_iter(match=self.procesando("*")):
            nombre = _texto(clave_lista)
            worker = nombre[len(prefijo) :]
            if worker == propio or await self.r.exists(self.latido(worker)):
                continue
            for raw in await self.r.lrange(nombre, 0, -1):
                mensaje = _texto(raw)
                job_id = json.loads(mensaje)["job_id"]
                try:
                    await self.transicionar(
                        job_id,
                        {"RUNNING"},
                        lambda t: fallida(t, ErrorSeguro(tipo="WorkerInterrumpido", mensaje=MENSAJE_INTERRUMPIDA)),
                        propietario=worker,  # un mensaje viejo no derriba la ejecución de un worker vivo
                    )
                    resultado.fallidas.append(job_id)
                except TransicionInvalida as exc:
                    if exc.actual.estado == "PENDING":  # tomada pero nunca empezada: se puede ejecutar
                        await self.r.rpush(self.cola, mensaje)
                        resultado.reencoladas.append(job_id)
                except TrabajoNoEncontrado:
                    pass
                await self.r.lrem(nombre, 1, mensaje)
        return resultado


def _nuevo(solicitud: SolicitudTarea, conversacion: TurnoConversacion | None = None) -> Trabajo:
    momento = ahora()
    return Trabajo(
        job_id=uuid4().hex,
        estado="PENDING",
        creado_en=momento,
        actualizado_en=momento,
        solicitud=solicitud,
        conversacion=conversacion,
        transiciones=[Transicion(estado="PENDING", en=momento)],
    )


def fallida(trabajo: Trabajo, error: ErrorSeguro) -> Trabajo:
    return trabajo.con_estado("FAILED", error.tipo).model_copy(
        update={"error": error, "worker": None, "ejecucion": None}
    )


def _mensaje(job_id: str) -> str:
    return json.dumps({"job_id": job_id})


def _texto(valor: Any) -> str:
    return valor.decode() if isinstance(valor, bytes) else str(valor)
