# DevOps Agent

*Agentic AI for DevOps, SRE & Platform Engineering*

Durante un incidente la causa rara vez está en el primer dato: hay que leer el incidente, descubrir de qué depende,
buscar el procedimiento correcto y separar lo observado de lo que se interpreta. DevOps Agent hace ese trabajo con un
equipo de agentes (supervisor, investigación, análisis, validación y síntesis) expuesto como un servicio asíncrono.
`POST /tasks` guarda el pedido en Redis y responde enseguida con un `job_id`; un worker lo ejecuta aparte. Las
preguntas pueden encadenarse en una conversación, una tarea interrumpida por la infraestructura puede continuar desde
su último checkpoint, y si la tarea pide una acción que modifica un servicio, la ejecución se detiene antes de actuar y
espera la decisión de una persona. Cada ejecución queda trazada en Phoenix con sus tokens, su latencia y su costo.

Es el proyecto final del curso Coderhouse AI Engineering y reúne en una misma aplicación lo construido en los ocho
módulos: el cliente LLM asíncrono, las cadenas LCEL con salida estructurada, el RAG local e híbrido, el agente con
herramientas, el orquestador multi-agente y el servicio con persistencia, aprobación humana y observabilidad.

El servicio corre en la máquina local con un solo comando de `docker compose` (API, worker, Redis, Phoenix e ingesta de
los runbooks). Lo único externo es el proveedor del LLM, que recibe el texto de cada consulta (ver
[Privacidad](#privacidad)). Las acciones sobre servicios son simuladas: el sistema registra qué se habría ejecutado,
pero no ejecuta comandos ni se conecta con clústeres, nubes ni sistemas de tickets. Los incidentes y los runbooks son
sintéticos.

Como funcionalidad adicional, el proyecto incluye **Agentic Workspace**, una interfaz web para usar el mismo servicio
desde el navegador. Tiene un modo **Demostración**, sin clave ni costo, y un modo **Servicio configurado**, con el
proveedor de `.env` (ver [Agentic Workspace](#agentic-workspace-interfaz-web-adicional)). No reemplaza a la API ni es
necesaria para nada de lo anterior. La [guía de experiencia interactiva](guia-agentic-workspace.pdf) (PDF) la recorre
paso a paso con capturas del modo Demostración.

## Probá el proyecto

El entregable es el servicio: API, worker, orquestador multi-agente, RAG, persistencia, aprobación humana y trazas.
Agentic Workspace es una interfaz adicional para recorrerlo desde el navegador. Hay dos caminos:

| | Demostración | Servicio configurado |
|---|---|---|
| Para qué | Recorrer los flujos sin clave ni costo | Ejecutar el servicio completo con un proveedor real |
| Requisitos | Python 3.12 con un venv activo y Node 22 o posterior | Docker con Compose 2.24 o posterior y una clave de OpenAI o Anthropic |
| Inferencia | Modelo simulado de guion fijo | El proveedor de `LLM_PROVIDER` y `LLM_MODEL`; cada tarea hace llamadas pagas |
| Persistencia | Redis y checkpoints en memoria: se pierden al cerrar | Redis con AOF y checkpoints de LangGraph en un volumen |
| Runbooks y trazas | Búsqueda simulada por el guion; sin índice ni Phoenix | Índice ChromaDB (ingesta al arrancar) y trazas en Phoenix |
| Datos y acciones | Sintéticos y simuladas | Sintéticos y simuladas |

Demostración (luego abrir <http://127.0.0.1:5180>):

```bash
pip install -r requirements-dev.txt
cd frontend && npm ci --ignore-scripts && npm run local
```

Servicio configurado (API en <http://127.0.0.1:8000/docs>, Phoenix en <http://127.0.0.1:6006> e interfaz en
<http://127.0.0.1:5180>):

```bash
cp .env.example .env                        # completar LLM_PROVIDER, LLM_MODEL y la clave de ese proveedor
docker compose --profile ui up -d --build
```

Detalle en [Puesta en marcha](#puesta-en-marcha) y [Agentic Workspace](#agentic-workspace-interfaz-web-adicional); la
[guía de experiencia interactiva](guia-agentic-workspace.pdf) (PDF) recorre la Demostración paso a paso.

**Uso local.** El proyecto está pensado para evaluarse en la propia máquina. Ni la API, ni Phoenix, ni la interfaz
tienen autenticación, y Compose publica sus puertos solo en `127.0.0.1`: quien alcanzara esos puertos podría crear
tareas, aprobar acciones, leer conversaciones y ver las trazas. No conviene exponerlos en una red ni desplegar el
servicio así; publicar el código no implica publicar el servicio (ver [Limitaciones](#limitaciones)).

## Cómo se cumple la consigna

| Requisito | Dónde está | Evidencia |
|---|---|---|
| Aplicación Python 3.12 que integra los módulos anteriores | [Cómo se integran los módulos](#cómo-se-integran-los-módulos) | Tests de todos los módulos ([Tests y seguridad](#tests-y-seguridad)) |
| RAG sobre conocimiento del dominio | [Búsqueda de runbooks](#búsqueda-de-runbooks) (`rag/`, herramienta `buscar_runbooks`) | Corrida 5 (búsqueda híbrida) y capturas 19 y 20 |
| Orquestación multi-paso con supervisor | [Grafo de la tarea](#grafo-de-la-tarea) (`graph.py`, `agents/`, `app/graph.py`) | Árboles de spans de las corridas 1, 3 y 5 (capturas 16, 17 y 19) |
| API documentada | [API y ejemplos](#api-y-ejemplos) (`app/main.py`, OpenAPI en `/docs`) | `resultados/m8/api_deterministica.json` |
| Comunicación asíncrona | API que encola y responde `202`; worker y llamadas al LLM asíncronas ([Arquitectura](#arquitectura)) | Tests del servicio; prueba de carga |
| Validación con Pydantic en la API y en las herramientas | `app/schemas.py`, `agent/schemas.py`, `args_schema` de cada herramienta ([API y ejemplos](#api-y-ejemplos)) | Tests de contratos (`422`, resultados fuera de contrato) |
| Checkpoints de LangGraph que sobreviven reinicios | [Persistencia y recuperación](#persistencia-y-recuperación) (`AsyncRedisSaver` en Redis con AOF) | Corridas 3 (reinicio del worker) y 4 (`SIGKILL` y `/resume`), capturas 14, 15, 17 y 18 |
| Al menos cinco ejecuciones E2E reales con trazas | [Evidencia de ejecución](#evidencia-de-ejecución) | Cinco corridas finales con `job_id` y `trace_id`, `resultados/m8/calidad/` |
| Trazas y costo en Phoenix | [Observabilidad](#observabilidad-con-phoenix) | Capturas 12 a 20 y `resultados/m8/calidad/phoenix.json` |
| Arquitectura y grafo de agentes documentados | [Arquitectura](#arquitectura), [Grafo de la tarea](#grafo-de-la-tarea), `demo_orquestador.ipynb` | `python orquestador.py --grafo` imprime el grafo compilado |
| Arranque reproducible | [Puesta en marcha](#puesta-en-marcha): un comando de `docker compose` | `/health`, `/docs` y Phoenix tras el arranque |
| Dependencias y configuración sin credenciales en el código | `requirements.txt`, `constraints.txt`, `.env.example` ([Puesta en marcha](#puesta-en-marcha)) | Claves solo desde el entorno ([Tests y seguridad](#tests-y-seguridad)) |

## Contenido

- [Probá el proyecto](#probá-el-proyecto) · [Cómo se cumple la consigna](#cómo-se-cumple-la-consigna) ·
  [Arquitectura](#arquitectura) ·
  [Grafo de la tarea](#grafo-de-la-tarea) · [Cómo se integran los módulos](#cómo-se-integran-los-módulos)
- [Puesta en marcha](#puesta-en-marcha) · [API y ejemplos](#api-y-ejemplos) ·
  [Agentic Workspace](#agentic-workspace-interfaz-web-adicional)
- [Persistencia y recuperación](#persistencia-y-recuperación) · [Aprobación humana](#aprobación-humana) ·
  [Búsqueda de runbooks](#búsqueda-de-runbooks) · [Observabilidad](#observabilidad-con-phoenix) ·
  [Privacidad](#privacidad)
- [Evidencia de ejecución](#evidencia-de-ejecución) · [Calidad de los diagnósticos](#calidad-de-los-diagnósticos)
- [Módulos 1 a 6 desde la línea de comandos](#módulos-1-a-6-desde-la-línea-de-comandos) ·
  [Tests y seguridad](#tests-y-seguridad) · [Estructura del repositorio](#estructura-del-repositorio)
- [Decisiones técnicas](#decisiones-técnicas) · [Limitaciones](#limitaciones)

## Arquitectura

Los colores de los diagramas son solo presentación: gris, clientes, inicio, fin y lo externo; azul, servicios y
coordinación; verde, los agentes que usan el LLM; ámbar, los pasos deterministas; violeta, persistencia y
observabilidad.

```mermaid
flowchart LR
    C([Cliente]) -- "POST /tasks · GET /tasks/{id}<br/>approve · resume · conversations" --> A[API FastAPI]
    A -- "job + turno + cola<br/>en una transacción" --> R[(Redis 8<br/>AOF)]
    W[Worker<br/>N consumidores] -- "BLMOVE · checkpoints<br/>de LangGraph" --> R
    W -- "trazas OTLP" --> P[(Phoenix local)]
    I[ingesta<br/>una vez por arranque] -- "runbooks → índice" --> V[(ChromaDB<br/>en un volumen)]
    W -- "búsqueda semántica<br/>o híbrida" --> V
    W -- "consulta, registros y fragmentos<br/>(salen de la máquina)" --> L([Proveedor LLM externo<br/>OpenAI o Anthropic])
    classDef ext fill:#eaeef2,stroke:#57606a,stroke-width:2px,color:#1f2328
    classDef svc fill:#ddf4ff,stroke:#0969da,stroke-width:2px,color:#0a3069
    classDef store fill:#fbefff,stroke:#8250df,stroke-width:2px,color:#3b1465
    class C,L ext
    class A,W,I svc
    class R,P,V store
    linkStyle default stroke:#6e7781,stroke-width:1.5px
```

| Componente | Qué hace | Por qué así |
|---|---|---|
| API (`app/main.py`) | Valida con Pydantic, guarda el job (y su turno de conversación) y lo encola en una sola transacción de Redis; responde `202` con el `job_id` | No ejecuta el agente: un pedido de un minuto no ocupa la conexión ni el event loop |
| Redis (`app/store.py`) | Estado de cada job, cola, mensajes en proceso, latidos, conversaciones, checkpoints y efectos | Un único almacén durable (AOF) para todo lo que tiene que sobrevivir a un reinicio |
| Worker (`app/worker.py`) | `WORKER_CONCURRENCY` consumidores (3 por defecto, de 1 a 10) que toman mensajes con `BLMOVE` y ejecutan el grafo de la tarea | Concurrencia acotada; varios workers pueden compartir la cola |
| Grafo de la tarea (`app/graph.py`) | Invoca el orquestador multi-agente como subgrafo y agrega la política de riesgo, la aprobación y la acción simulada | El servicio usa el mismo grafo del orquestador, sin una copia propia; la acción con efectos queda después de la aprobación |
| Ingesta (`ingestar.py`) | Indexa `data/` en ChromaDB con embeddings locales; es idempotente y el worker arranca cuando termina | El índice existe antes de la primera tarea, sin un paso manual |
| Phoenix | Recibe las trazas (OpenTelemetry/OpenInference) y muestra el árbol, tokens, costo y latencia | Local: las trazas, con preguntas y respuestas, no salen de la máquina |

### Grafo de la tarea

El grafo de la tarea es un `StateGraph` de LangGraph con checkpointer en Redis. El orquestador corre como su subgrafo
`diagnosticar` y hereda el checkpointer, así que la pausa para aprobación y la recuperación cubren también los pasos
internos de cada agente. Las líneas punteadas son caminos de excepción.

```mermaid
flowchart TB
    S([inicio]) --> D
    subgraph D [nodo diagnosticar]
        direction TB
        SUP[supervisor<br/>decisión estructurada<br/>dentro de reglas deterministas]
        INV[investigador<br/>ReAct: obtener_incidente,<br/>buscar_runbooks]
        ANA[analista<br/>ReAct: cronologia, verificar_cita,<br/>entregar_diagnostico]
        VAL[validador<br/>rúbrica sin LLM]
        SIN[sintetizador]
        CIE[cierre<br/>no_validada · evidencia_insuficiente<br/>limite · fallo]
        SUP -- delega --> INV
        SUP -- delega --> ANA
        INV --> SUP
        ANA -- entregó --> VAL
        ANA -. no entregó .-> SUP
        VAL --> SUP
        SUP -- "diagnóstico validado" --> SIN
        SUP -- "cierre o tope" --> CIE
        SIN -. "falla el control final" .-> CIE
    end
    D --> E[evaluar_riesgo<br/>política sin LLM]
    E -- "R4: acción crítica" --> H[aprobacion<br/>espera a una persona]
    E -- "R5: riesgo bajo" --> X[ejecutar_accion<br/>verifica y simula]
    E -- "R1, R2, R3, R6: sin acción" --> F([fin])
    H -- aprobada --> X
    H -- rechazada --> J[registrar_rechazo]
    X --> F
    J --> F
    classDef ext fill:#eaeef2,stroke:#57606a,stroke-width:2px,color:#1f2328
    classDef coord fill:#ddf4ff,stroke:#0969da,stroke-width:2px,color:#0a3069
    classDef llm fill:#dafbe1,stroke:#1a7f37,stroke-width:2px,color:#0f3d1c
    classDef det fill:#fff8c5,stroke:#9a6700,stroke-width:2px,color:#4d2d00
    class S,F ext
    class SUP coord
    class INV,ANA,SIN llm
    class VAL,CIE,E,H,X,J det
    style D fill:#6e77811a,stroke:#6e7781,stroke-width:1.5px,stroke-dasharray:6 4
    linkStyle default stroke:#6e7781,stroke-width:1.5px
```

| Nodo | Qué hace | Usa el LLM |
|---|---|---|
| `supervisor` | Elige el siguiente destino con una decisión estructurada; reglas deterministas deciden qué destinos son admisibles según topes, progreso y presupuesto, y gana la regla | Sí; no, si solo queda `cierre` |
| `investigador` | Subgrafo ReAct con dos herramientas de solo lectura (`obtener_incidente`, `buscar_runbooks`) con contratos Pydantic; el artefacto se arma solo con lo que devolvieron | Sí |
| `analista` | Subgrafo ReAct con `cronologia`, `verificar_cita` y `entregar_diagnostico`; separa observaciones literales de hipótesis | Sí |
| `validador` | Rúbrica determinista contra la evidencia real: observaciones literales, hipótesis citadas y matizadas, pasos y comandos respaldados por el fragmento que citan | No |
| `sintetizador` | Ordena el contenido validado; el texto final lo arma el código | Solo para priorizar |
| `cierre` | Dice por qué no hay diagnóstico validado y qué falta | No |
| `evaluar_riesgo`, `aprobacion`, `ejecutar_accion`, `registrar_rechazo` | Política de riesgo, pausa para la decisión humana, verificación de autorización y acción simulada idempotente | No |

El supervisor no puede cerrar antes de la primera investigación ni mientras haya evidencia que el analista no evaluó,
salvo que un tope bloquee esos caminos. El tipo de cierre lo decide el código: `limite` si lo forzó un tope de
delegaciones, solicitudes o pasos (aunque el último diagnóstico se haya rechazado), `no_validada` si el validador
rechazó la última versión del diagnóstico, `evidencia_insuficiente` si el analista declaró que la evidencia no alcanza o
no se reunió evidencia, y `fallo` si falló el control final o una decisión.

### Cómo se integran los módulos

Es una aplicación acumulativa: cada módulo se apoya en los anteriores y todos siguen funcionando por su cuenta.

| Módulo | Qué aporta | Cómo participa en una tarea del servicio |
|---|---|---|
| 1. Cliente LLM (`config.py`, `clients/`, `errors.py`) | Clientes asíncronos de OpenAI y Anthropic con errores propios | El worker carga proveedor, modelo y clave con `load_config()` y crea el chat model con `clients/langchain_client.py`; solo `clients/` importa un SDK y cada error del proveedor se traduce a los tipos de `errors.py`. Todas las llamadas son asíncronas. El gestor `AsyncLLMManager` sigue siendo el camino del CLI del Módulo 1 |
| 2. LCEL y salida estructurada (`extraction/chain.py`) | Composición de runnables, parser de salida estructurada y clasificación de errores | El supervisor y el sintetizador componen `with_structured_output(...) \| RunnableLambda(parse_structured_result)` y reciben modelos Pydantic (`DecisionSupervisor`, `Sintesis`). El investigador y el analista llaman al modelo con `bind_tools(...) \| RunnableLambda(validar_respuesta)` dentro de un bucle ReAct de LangGraph: esas llamadas devuelven mensajes, no objetos Pydantic, y lo tipado son los argumentos de cada herramienta (`args_schema`), sus resultados y el diagnóstico, que el analista entrega con la herramienta `entregar_diagnostico` (esquema `Diagnostico`; en su última llamada permitida es la única que puede usar). `classify_error` clasifica las fallas del proveedor. La cadena de extracción de entidades sigue siendo un CLI aparte |
| 3 y 4. RAG (`rag/store.py`, `rag/hybrid.py`) | Búsqueda semántica local y fusión híbrida con BM25 | El investigador busca runbooks con `buscar_runbooks`: por defecto, la búsqueda semántica sobre ChromaDB del Módulo 3; con `RAG_MODE=hibrido`, la fusión del Módulo 4 sobre el mismo índice local. La respuesta con citas del Módulo 3 y Pinecone quedan en sus propios scripts |
| 5. Agente con herramientas (`agent/`) | Herramientas de solo lectura con contratos Pydantic | El investigador usa esas herramientas sin cambios |
| 6. Orquestador (`graph.py`, `agents/`, `state.py`) | Supervisor jerárquico con especialistas y validación | Es el nodo `diagnosticar`. En el Módulo 8 cambiaron la validación, las instrucciones del analista, la clasificación del cierre y una regla del supervisor, y su evidencia real se regeneró |
| 7 y 8. Servicio (`app/`, `docker-compose.yml`) | API, cola y checkpoints en Redis, aprobación humana, conversaciones, recuperación, contratos de salida y trazas | Es el servicio descrito en este documento |

## Puesta en marcha

Hay tres formas de probar el proyecto. Las dos primeras no necesitan clave ni tienen costo:

| Camino | Qué se necesita | Qué se ve |
|---|---|---|
| 1. Tests | Python 3.12 y `pip install -r requirements-dev.txt` | Toda la suite, con modelos simulados ([Tests y seguridad](#tests-y-seguridad)) |
| 2. Agentic Workspace en modo Demostración | Lo del camino 1 y Node 22 o posterior | La API y el worker reales con un modelo simulado de guion fijo, desde el navegador ([Agentic Workspace](#agentic-workspace-interfaz-web-adicional)) |
| 3. Servicio completo | Docker con Compose 2.24 o posterior y un `.env` con el proveedor del LLM | API, worker, Redis, Phoenix e ingesta; cada tarea hace llamadas pagas al proveedor (abajo) |

El servicio completo requiere Docker con Compose 2.24 o posterior y un `.env` con el proveedor del LLM. Las claves llegan solo al contenedor del worker.

```bash
cp .env.example .env                 # completar LLM_PROVIDER, LLM_MODEL y la clave del proveedor
docker compose up -d --build         # API, worker, Redis, Phoenix e ingesta del índice
curl http://127.0.0.1:8000/health    # {"estado":"ok","redis":true,"en_cola":0,"workers_activos":1}
```

- La primera vez, el servicio `ingesta` arma el índice de runbooks y descarga el modelo de embeddings (unos 640 MB,
  en un volumen); el worker arranca cuando la ingesta termina (hasta entonces `/health` informa `workers_activos: 0`).
  En los arranques siguientes la ingesta no cambia nada y termina en segundos.
- API y documentación OpenAPI: <http://127.0.0.1:8000/docs>. Phoenix: <http://127.0.0.1:6006>. Los puertos se
  publican solo en `127.0.0.1`; `API_PORT`, `PHOENIX_PORT` y `REDIS_PORT` los cambian si están ocupados.
- Otras variables de Compose: `DEVOPS_AGENT_ENV_FILE` (ruta del `.env` si está en otra carpeta), `WORKER_CONCURRENCY`,
  `RAG_MODE` (`semantico` o `hibrido`), `PHOENIX_PROJECT_NAME` (por defecto `devops-agent`), `LLM_MAX_TOKENS` (2048),
  `DEVOPS_AGENT_IMAGE` (nombre de la imagen local; por defecto `devops-agent:m8`) y, para Agentic Workspace, `UI_PORT`
  (5180) y `DEVOPS_AGENT_UI_IMAGE` (por defecto `devops-agent-ui:local`).
- La imagen es local: la construye el servicio `api` y la usan `ingesta` y `worker` (`pull_policy: never`). Si no
  existe y se omite `--build`, Compose intenta primero descargarla para `api`; ese intento falla sin efecto y la
  construye igual. Las imágenes base (`python:3.12-slim`, `redis:8.2`, Phoenix) se descargan del registro público.
- Detener: `docker compose down` conserva los volúmenes; `docker compose down -v` borra también Redis, Phoenix y el
  índice.

En las 20 tareas reales publicadas del servicio, con `claude-haiku-4-5`, cada tarea hizo entre 8 y 23 llamadas al LLM
(contando los segmentos interrumpidos) y costó entre USD 0,02 y 0,18 estimados con precios de lista, salvo un
seguimiento que, con el código anterior a una corrección, cerró sin investigar en una llamada (USD 0,002). Son observaciones
de esas corridas, no una garantía: el tope es de 24 solicitudes por segmento de ejecución (`WORKER_MAX_LLM_CALLS`), una
tarea con varios segmentos puede superarlo, y el costo depende del modelo y de la consulta.

<details>
<summary>Sin Docker: instalación local y configuración</summary>

Requiere Python 3.12 (las versiones de `constraints.txt` se verificaron con esa versión) y, para el servicio, un
Redis 8 propio (`REDIS_URL`).

```bash
python -m venv .venv
source .venv/bin/activate           # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
python -m pytest                    # sin API keys ni Redis; la primera vez descarga la tabla de tokens (1,7 MB)
cp .env.example .env                # Windows PowerShell: Copy-Item .env.example .env
python ingestar.py && uvicorn app.main:app      # y en otra terminal: python -m app.worker
```

`requirements.txt` tiene lo necesario para ejecutar: los SDKs de OpenAI y Anthropic, Pydantic, LangChain y LangGraph con
sus checkpointers de SQLite y Redis, ChromaDB, fastembed y tiktoken, el SDK de Pinecone y BM25, FastAPI, uvicorn, redis y
la instrumentación de Phoenix. `requirements-dev.txt` agrega pytest, Ruff, mypy, fakeredis y httpx. `httpx2` no es un
error de tipeo: es el cliente HTTP que usan las versiones vigentes de los SDKs de OpenAI y Anthropic.

`requirements.txt` incluye `constraints.txt` (`-c constraints.txt`), que fija la versión exacta de cada paquete, directo
o transitivo: las de ejecución son las de las imágenes con las que se generó la evidencia real del servicio, y las de
desarrollo (pytest, Ruff, mypy, fakeredis), las que se verificaron sobre ellas. La imagen Docker instala las mismas.
Sin ese archivo, una resolución nueva puede traer versiones que no se probaron, y eso ya pasó: OpenTelemetry 1.46.0
cambió la firma de `get_logger` y FastAPI 0.165 todavía la llama con argumentos posicionales, así que cada request a la
API fallaba con `TypeError`. Por eso `requirements.txt` limita además OpenTelemetry (API y SDK) a la serie 1.45.

| Variable de `.env` | Descripción |
|---|---|
| `LLM_PROVIDER` | `openai` o `anthropic` |
| `LLM_MODEL` | Modelo a usar (obligatorio; uno disponible en la cuenta) |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | La del proveedor elegido |
| `LLM_MAX_TOKENS` | Para el orquestador, `2048` (el diagnóstico estructurado no entra en el valor por defecto de 1024) |
| `LLM_TEMPERATURE`, `LLM_TIMEOUT_S`, `LLM_MAX_RETRIES` | Opcionales: temperatura, timeout por solicitud (30 s) y reintentos ante errores transitorios (3) |
| `PINECONE_API_KEY` | Solo para el Módulo 4. Opcionales: `PINECONE_INDEX_NAME`, `PINECONE_CLOUD`, `PINECONE_REGION`, `PINECONE_NAMESPACE` |
| `REDIS_URL`, `REDIS_PREFIX`, `WORKER_CONCURRENCY`, `WORKER_MAX_LLM_CALLS`, `RAG_MODE`, `CHROMA_DIR`, `PHOENIX_COLLECTOR_ENDPOINT`, `PHOENIX_PROJECT_NAME`, `TELEMETRY_ALLOWED_HOSTS` | Servicio sin Docker (Compose ya fija Redis y Phoenix). La API y el worker las leen del entorno del proceso, no del archivo `.env`: se exportan en la terminal de cada uno. Valores por defecto en `.env.example` |

No hay modelo por defecto a propósito: sin proveedor, modelo o clave, los scripts terminan con un mensaje claro y código
de salida 2, y el worker no arranca. La evidencia publicada se generó con Anthropic `claude-haiku-4-5`.

</details>

## API y ejemplos

| Método y ruta | Respuesta | Errores |
|---|---|---|
| `POST /tasks` | `202` `TareaAceptada` (`job_id`, `estado: PENDING`, `estado_url`) y encabezados `Location` y `Server-Timing` | `422`: cuerpo inválido, campo extra, `accion` sin `incidente`, incidente o `conversacion_id` con formato inválido; `409` con `estado_actual`: la conversación tiene un turno sin terminar; `503`: Redis no disponible |
| `GET /tasks/{job_id}` | `200` `Trabajo`: estado, solicitud, turno de conversación, resultado tipado, aprobación pendiente, decisión, error seguro, métricas y transiciones | `404`: no existe; `422`: `job_id` con formato inválido (32 hexadecimales) |
| `POST /tasks/{job_id}/approve` | `202`: registra la decisión y vuelve a encolar el mismo job | `404`; `409` con `estado_actual` si el job no está en `WAITING_APPROVAL` |
| `POST /tasks/{job_id}/resume` | `202` `Trabajo` en `PENDING` con `recuperacion_pedida: true`: continúa desde su último checkpoint | `404`; `409` si no está en `FAILED`, si la falla no fue de infraestructura o si su conversación ya tiene un turno posterior |
| `GET /conversations/{conversacion_id}` | `200` `Conversacion`: los turnos en orden, con estado, pregunta, tipo de resultado y respuesta | `404`: no existe; `422`: id con formato inválido |
| `GET /health` | `200` `Salud`: Redis, largo de la cola y workers con latido | `503` con `estado: degradado` si Redis no responde |

Los contratos están en `app/schemas.py`, todos con `extra="forbid"`. `SolicitudTarea` recibe `pregunta` (1 a 1000
caracteres), `accion` opcional (`anotar_incidente`, `reiniciar_despliegue`, `rollback_despliegue`), `incidente`
(`INC-NNNN`, obligatorio si hay `accion`) y `conversacion_id` opcional (`[A-Za-z0-9._-]{1,64}`). `DecisionAprobacion`
recibe `aprobado` (booleano estricto: `"true"` o `1` no valen), `operador` y un `comentario` opcional. El resultado
(`ResultadoTarea`) trae la respuesta, el cierre tipado del orquestador (`tipo`, `causa`, `motivo`, `fuentes`,
`incidentes`), el riesgo y la acción con su efecto simulado. El worker valida el resultado y el contexto de aprobación
antes de guardarlos: si el grafo devolviera algo fuera de contrato, la tarea termina `FAILED`
(`ResultadoFueraDeContrato`) sin publicar una pausa ni ejecutar un efecto.

```bash
# Tarea de solo lectura dentro de una conversación
curl -s -X POST http://127.0.0.1:8000/tasks -H "Content-Type: application/json" \
  -d '{"pregunta": "Investigá el incidente INC-1042 hasta la causa raíz y proponé los pasos a seguir, con referencias.",
       "conversacion_id": "guardia-orders"}'
# {"job_id": "…", "estado": "PENDING", "creado_en": "…", "estado_url": "/tasks/…"}
curl -s http://127.0.0.1:8000/tasks/<job_id>      # … "estado": "DONE", "resultado": {"diagnostico": {"tipo": …}}

# Seguimiento: no nombra el incidente; recibe como contexto el turno anterior
curl -s -X POST http://127.0.0.1:8000/tasks -H "Content-Type: application/json" \
  -d '{"pregunta": "¿Qué pasos conviene seguir ahora para ese mismo incidente, con referencias?",
       "conversacion_id": "guardia-orders"}'
curl -s http://127.0.0.1:8000/conversations/guardia-orders   # turnos 1 y 2, con su estado y su respuesta

# Tarea crítica: pide reiniciar el despliegue del servicio afectado
curl -s -X POST http://127.0.0.1:8000/tasks -H "Content-Type: application/json" \
  -d '{"pregunta": "Investigá el incidente INC-1051 hasta la causa raíz y proponé los pasos a seguir, con referencias.",
       "accion": "reiniciar_despliegue", "incidente": "INC-1051"}'
curl -s http://127.0.0.1:8000/tasks/<job_id>      # … "estado": "WAITING_APPROVAL", "aprobacion": {…}
curl -s -X POST http://127.0.0.1:8000/tasks/<job_id>/approve -H "Content-Type: application/json" \
  -d '{"aprobado": true, "operador": "oncall-1", "comentario": "validado por guardia"}'

# Tarea interrumpida por la infraestructura (FAILED con WorkerInterrumpido, Cancelada o RedisNoDisponible)
curl -s -X POST http://127.0.0.1:8000/tasks/<job_id>/resume   # vuelve a PENDING y continúa desde su checkpoint
```

## Agentic Workspace: interfaz web adicional

Agentic Workspace es una funcionalidad adicional: una interfaz de navegador para el mismo servicio. Permite iniciar una
investigación, seguir la tarea, leer el diagnóstico con la evidencia que lo sostiene (registro del incidente,
runbooks, afirmaciones citadas, validador y política de riesgo), aprobar o rechazar la acción simulada, reanudar una
tarea interrumpida y abrir una conversación o una tarea por su id. La API, el servicio y todo lo descrito antes
funcionan sin ella. Habla solo con la API existente a través de un proxy local (`/api`), sin cambios en el backend, sin
claves en el navegador y con los puertos publicados únicamente en `127.0.0.1`.

| Modo | Cómo se inicia | Qué hay detrás |
|---|---|---|
| **Demostración** (sin clave ni costo) | Con el venv de `requirements-dev.txt` activo o en `.venv` en la raíz: `cd frontend`, `npm ci --ignore-scripts`, `npm run local`, y abrir <http://127.0.0.1:5180> | La API y un worker reales en un solo proceso, con el modelo simulado de guion fijo de los tests y Redis simulado en memoria. Requiere Node 22 o posterior. `PYTHON` elige otro intérprete; `WORKSPACE_PORT` y `HARNESS_PORT` cambian los puertos (5180 y 8765) |
| **Servicio configurado** (con el proveedor de `.env`) | Con el `.env` de la [puesta en marcha](#puesta-en-marcha): `docker compose --profile ui up -d --build`, y abrir <http://127.0.0.1:5180> | El stack completo (API, worker, Redis, Phoenix e ingesta) más la interfaz. Cada investigación hace llamadas pagas al proveedor, como cualquier `POST /tasks`. `UI_PORT` cambia el puerto. Sin el perfil `ui`, `docker compose up -d --build` levanta el stack sin la interfaz |

La interfaz indica siempre en qué modo está: en el encabezado, en una franja sobre el contenido y en cada resultado.
Separa tres cosas que no deben confundirse:

- **Inferencia**: en Demostración responde el modelo simulado, sin proveedor; en Servicio configurado, el proveedor de
  `LLM_PROVIDER` y `LLM_MODEL`. La API no informa qué modelo respondió, así que la interfaz no puede verificarlo; si no
  logra saber en qué modo arrancó, muestra "Modo sin confirmar".
- **Datos**: siempre los incidentes y runbooks sintéticos del repositorio, en cualquier modo.
- **Efectos**: siempre simulados. Configurar un proveedor real no ejecuta ningún cambio en ninguna infraestructura.

Las claves nunca pasan por el navegador: la interfaz no tiene ningún campo para ingresarlas, y en el modo Servicio
configurado el contenedor de la interfaz no recibe el `.env`. Si el worker no arrancó (por ejemplo, falta la clave o el
modelo), la interfaz avisa que las tareas en cola no van a avanzar; si falla el proveedor, muestra el tipo de error y
qué revisar en el servidor.

Escenarios de la Demostración, en la página de inicio (cada uno termina siempre igual, porque el guion es fijo):

| Escenario | Qué muestra |
|---|---|
| Reinicio que necesita tu aprobación (INC-1038) | Diagnóstico `validada`; la política R4 detiene la tarea en `WAITING_APPROVAL` hasta que una persona aprueba o rechaza; al aprobar, el efecto simulado queda registrado una vez |
| Causa raíz, solo lectura (INC-1042) | Diagnóstico `validada` sin acción: la tarea termina `DONE` sin nada que decidir |
| Anotar sin pedir permiso (INC-1042) | Acción de riesgo bajo (R5): se ejecuta sin aprobación, con efecto simulado |
| Evidencia que no alcanza (INC-1060) | Ningún runbook cubre el síntoma: `DONE` con `evidencia_insuficiente` y la acción pedida no se propone |
| El validador rechaza | El guion parafrasea la evidencia y el validador lo detecta: `DONE` con `no_validada` |
| Ejecución interrumpida | El entorno detiene el worker a mitad de la tarea: `FAILED` (`Cancelada`), y el botón de reanudar la continúa desde su checkpoint |

Desde cualquier tarea terminada se puede seguir la conversación con otra pregunta. En la Demostración también la
búsqueda de runbooks es parte del guion: los escenarios sirven para recorrer los flujos, no para juzgar la calidad de
un diagnóstico real. La interfaz muestra siempre por separado el estado de la tarea y el resultado del diagnóstico
(`DONE` no significa diagnóstico validado). Detalle técnico en [`frontend/README.md`](frontend/README.md).

Para un recorrido guiado (iniciar la Demostración, investigar INC-1038 hasta la aprobación, reconocer evidencia
insuficiente en INC-1060, reanudar una tarea interrumpida y configurar el modo Servicio), ver la
[guía de experiencia interactiva](guia-agentic-workspace.pdf) (PDF, 13 páginas). Sus capturas son del modo
Demostración: respuestas del modelo simulado, datos sintéticos y acciones simuladas.

## Persistencia y recuperación

El sistema guarda tres cosas distintas, con garantías distintas:

| Nivel | Qué sobrevive | Dónde | Para qué |
|---|---|---|---|
| Tarea | El `Trabajo`: estado, solicitud, resultado, decisión, métricas y transiciones | `trabajo:<job_id>` en Redis (AOF) | La API lo lee y lo devuelve; sobrevive a reinicios de la API, del worker y de Redis |
| Ejecución | El estado interno del grafo después de cada paso (checkpoint de LangGraph, `thread_id = job_id`) | `checkpoint:*` en Redis (`AsyncRedisSaver`, `durability="sync"`) | Continuar una tarea pausada o interrumpida sin repetir los pasos terminados |
| Conversación | La lista ordenada de tareas de una conversación | `conversacion:<id>` en Redis | Dar a una pregunta de seguimiento el turno anterior como contexto |

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /tasks
    PENDING --> RUNNING: un worker lo toma
    RUNNING --> DONE: diagnóstico (validada, no_validada,<br/>evidencia_insuficiente o limite)
    RUNNING --> WAITING_APPROVAL: acción crítica propuesta
    WAITING_APPROVAL --> PENDING: POST /approve
    RUNNING --> REJECTED: rechazo aplicado
    RUNNING --> FAILED: falla técnica
    FAILED --> PENDING: POST /resume (solo infraestructura)
    DONE --> [*]
    REJECTED --> [*]
    FAILED --> [*]
    classDef activo fill:#ddf4ff,stroke:#0969da,color:#0a3069
    classDef espera fill:#fff8c5,stroke:#9a6700,color:#4d2d00
    classDef exito fill:#dafbe1,stroke:#1a7f37,color:#0f3d1c
    classDef rechazo fill:#eaeef2,stroke:#57606a,color:#1f2328
    classDef falla fill:#ffebe9,stroke:#cf222e,color:#5c0a12
    class PENDING,RUNNING activo
    class WAITING_APPROVAL espera
    class DONE exito
    class REJECTED rechazo
    class FAILED falla
```

`WAITING_APPROVAL` no ocupa ningún worker. Resultado de dominio y falla son cosas distintas: que la evidencia no
alcance, que el validador rechace el diagnóstico o que la consulta llegue a un tope es una conclusión válida del
orquestador y termina en `DONE` con su tipo y su causa. `FAILED` queda para lo que no es una respuesta: un error del
proveedor (con el mensaje saneado), una excepción inesperada (mensaje fijo, sin el texto interno), un resultado fuera de
contrato o un worker que murió a mitad de la tarea.

### Recuperación desde el checkpoint

Una tarea que la infraestructura interrumpió termina `FAILED` con un tipo reanudable: `WorkerInterrumpido` (el worker
murió; otro worker lo detecta cuando vence su latido), `Cancelada` (el worker se detuvo con `SIGTERM`) o
`RedisNoDisponible` (un corte de Redis alcanzó un checkpoint). No se reintenta sola, porque repetiría llamadas pagas
sin que nadie lo pida. `POST /tasks/{job_id}/resume` la vuelve a encolar y el worker continúa desde el último
checkpoint: si no había ninguno, empieza desde la solicitud; si estaba en la pausa con una decisión ya registrada, la
aplica sin llamar al LLM; si estaba en la pausa sin decisión, vuelve a `WAITING_APPROVAL`; en cualquier otro punto,
continúa desde el paso en el que quedó. Los pasos terminados no se repiten; el que estaba en curso se vuelve a ejecutar
desde su inicio.

Solo se reanudan esos tres tipos de falla (una falla del proveedor, una acción no autorizada o un resultado fuera de
contrato devuelven `409`). Pedidos simultáneos encolan la tarea una sola vez, un turno con un turno posterior en su
conversación no se reanuda, y la recuperación no saltea la autorización: si el checkpoint fue alterado para llevar a la
acción con otra propuesta, `verificar_autorizacion()` falla cerrada y no se registra ningún efecto. El error de la
interrupción queda en el historial de transiciones y el registro recuperado ya no lo arrastra.

### Conversaciones

Una tarea con `conversacion_id` se agrega como turno a esa conversación. Cada turno es una tarea completa, con su
propio hilo de LangGraph, así que la aprobación y la recuperación funcionan igual que fuera de una conversación. Hay un
solo turno activo a la vez: el seguimiento se acepta cuando el anterior terminó; si no, `409`. La creación del turno,
la lista y la cola van en una transacción que vigila la conversación, y en una prueba con cinco seguimientos
simultáneos contra un mismo Redis se creó uno solo.

Si la pregunta nueva no nombra ningún incidente, el orquestador recibe además el turno anterior: su pregunta (hasta 300
caracteres), el tipo de resultado y los incidentes que consultó la investigación. La respuesta del modelo no se
reinyecta, para que un texto generado no se convierta en una instrucción del turno siguiente. El contexto agregado queda
en `conversacion.contexto` del turno, y la traza lleva `conversacion_id` y `turno` como metadatos.

### Garantías de Redis y propiedad de la tarea

Todo esto vale para un único Redis, sin réplicas:

- Cada cambio de estado es una transacción `WATCH`/`MULTI` que verifica el estado de origen; crear y encolar ocurren
  juntos. De dos aprobaciones simultáneas, una gana y la otra recibe `409`.
- `BLMOVE` pasa el mensaje a `procesando:<worker>` antes de ejecutarlo. Un mensaje repetido, o de un job que ya no está
  `PENDING`, se descarta sin ejecutar nada.
- Cada worker revisa al arrancar y periódicamente los mensajes de los workers sin latido: un job que quedó `RUNNING`
  pasa a `FAILED` (`WorkerInterrumpido`) y uno que estaba `PENDING` vuelve a la cola. Con `SIGTERM`, las tareas en
  curso terminan `FAILED` (`Cancelada`); con `SIGKILL` o una caída, quedan `RUNNING` hasta que otro worker detecta el
  latido vencido (20 s).
- Durante un corte de Redis el latido y los consumidores reintentan con espera creciente. Si el corte alcanza un
  checkpoint, la tarea termina `FAILED` (`RedisNoDisponible`) cuando Redis vuelve; mientras el worker siga vivo, las
  escrituras que cierran una tarea se repiten hasta que Redis responda. La API responde `503` mientras tanto.
- Redis corre con AOF (`appendfsync everysec`): puede perder el último segundo de escrituras.

Un worker vivo pero sin latido (corte de red, event loop trabado) puede perder su tarea: otro worker la da por
interrumpida y, tras `POST /resume`, otro segmento la ejecuta desde el checkpoint, incluso en otro consumidor del mismo
proceso. Cada segmento recibe al pasar a `RUNNING` un identificador propio (`ejecucion`) y sus escrituras se cercan
contra él:

| Escritura | Cerco |
|---|---|
| Registro de la tarea | Cada transición desde `RUNNING` exige el mismo worker y el mismo segmento, en la misma transacción |
| Checkpoints | El checkpointer del segmento (`CheckpointerDelPropietario`) comprueba antes de cada escritura que la tarea siga siendo suya; si no, el segmento termina sin escribir. La comprobación no es atómica con la escritura, así que al leer toma como último checkpoint el más reciente por id y no el que marca el puntero del saver: una escritura tardía de un segmento superado no cambia desde dónde se reanuda |
| Efecto de la acción | En la misma transacción que lo registra, con `WATCH` sobre el efecto y sobre el registro de la tarea |
| Decisión humana | Al reanudar, el contexto del checkpoint debe ser igual al que se presentó para aprobar; si no, `FAILED` (`CheckpointSinAprobacion`) sin efecto |

`tests/test_m8_propiedad.py` reproduce cada caso con el grafo real, y `tests/test_m8_checkpoint_redis_real.py` congela
un segmento entre la comprobación y la escritura sobre un Redis real: antes de leer por id, su checkpoint tardío ocultaba
la pausa que había dejado el dueño nuevo y la aprobación fallaba. Lo que los cercos no dan está en
[Limitaciones](#limitaciones).

<details>
<summary>Claves de Redis (prefijo <code>devops-agent</code>, configurable con <code>REDIS_PREFIX</code>)</summary>

| Clave | Contenido |
|---|---|
| `trabajo:<job_id>` | El `Trabajo` en JSON |
| `cola` | Lista de mensajes pendientes; `procesando:<worker>` guarda los que tiene tomados cada worker |
| `worker:<worker>` | Latido con vencimiento (cada 5 s, vida 20 s) |
| `conversacion:<id>` | Los `job_id` de la conversación, en orden |
| `efecto:<job_id>` y `efectos` | Las acciones simuladas ejecutadas: una por job como máximo |
| `checkpoint:*` (y sus índices) | Checkpoints de LangGraph, sin prefijo; el `thread_id` es el `job_id` |

</details>

## Aprobación humana

El nodo `evaluar_riesgo` aplica una política determinista (`riesgo-v1`, `app/hitl.py`), sin LLM, en el orden R1, R2,
R3, R6 y después R4 o R5:

| Regla | Condición | Resultado |
|---|---|---|
| R1 | La tarea no pide una acción | Solo lectura: termina sin aprobación |
| R2 | Pide una acción, pero el diagnóstico no quedó `validada` | No se propone ninguna acción |
| R3 | El incidente no identifica un servicio sobre el cual actuar | No se propone ninguna acción |
| R6 | El diagnóstico validado no se refiere al incidente sobre el que se pide actuar | No se propone ninguna acción |
| R4 | La acción modifica un servicio (`reiniciar_despliegue`, `rollback_despliegue`) | Crítica: pausa y aprobación humana obligatoria |
| R5 | La acción no modifica el servicio (`anotar_incidente`) | Riesgo bajo: se ejecuta sin pedir aprobación |

Toda acción crítica pasa por una persona. Las de riesgo bajo siguen la política determinista: solo ocurren con un
diagnóstico `validada` y pasan por la misma verificación de autorización. Del diagnóstico la política usa solo su
resultado tipado (el `tipo`, que depende del validador, y los `incidentes` que consultó la investigación); el texto del
modelo no entra en la decisión.

- La aprobación va antes del efecto: `aprobacion` llama a `interrupt()` y recién `ejecutar_accion` registra el efecto.
- `ejecutar_accion` llama a `verificar_autorizacion()`, que recalcula la política con el catálogo, el registro vigente
  del incidente y el resultado del diagnóstico, y exige que coincida con lo guardado: misma regla, nivel, acción,
  servicio, entorno y comando. Si la acción es crítica, exige además una decisión registrada con `aprobado: true` sobre
  esa misma acción. Cualquier diferencia (una propuesta alterada en el checkpoint, un riesgo rebajado, un registro que
  cambió durante la espera, una ruta forzada con `Command(goto=...)`) lanza `AccionNoAutorizada`: el job termina
  `FAILED` y no se registra ningún efecto.
- La propuesta sale solo del catálogo y del registro del incidente, nunca del texto del modelo, y la decisión solo la
  toma una persona por la API: un valor de reanudación que no es una decisión válida se rechaza y el hilo sigue
  esperando.
- Quien aprueba ve la acción y su comando simulado, la regla de riesgo, el diagnóstico validado con sus fuentes, los
  hechos del registro separados del texto del modelo y las cifras del diagnóstico que el registro no contiene, con su
  procedencia probable (ver [Calidad de los diagnósticos](#calidad-de-los-diagnósticos)). Esa información no autoriza
  ni bloquea nada.
- La decisión se acepta solo en `WAITING_APPROVAL` y el efecto es idempotente por job (`efecto:<job_id>` con `WATCH`):
  si el mismo mensaje llegara dos veces, la acción se registra una vez (`repetido: true` en el segundo intento).
- La acción guarda en Redis qué se habría ejecutado (`kubectl rollout restart deployment/orders-api -n produccion`),
  quién lo aprobó y cuándo, con `simulada: true`. La espera no ocupa un worker: la reanudación la toma cualquiera,
  aunque sea de otro proceso o contenedor.

## Búsqueda de runbooks

El investigador consulta los runbooks con `buscar_runbooks`, y el worker decide qué búsqueda hay detrás según
`RAG_MODE`:

| `RAG_MODE` | Búsqueda | Origen |
|---|---|---|
| `semantico` (por defecto) | Embeddings locales (fastembed) sobre ChromaDB, con umbral de similitud | `Retriever` del Módulo 3 |
| `hibrido` | La misma búsqueda semántica fusionada con BM25 (pesos 0,5/0,5, `EnsembleRetriever`) | `RAGSystem` del Módulo 4, con ChromaDB en lugar de Pinecone |

En modo híbrido el corpus de BM25 se lee del propio índice de ChromaDB, así que las dos búsquedas comparten los ids y
el texto de cada fragmento. Cada fragmento indica qué búsqueda lo encontró (`semantica`, `lexica` o `ambas`); uno que
solo encontró BM25 no tiene similitud y no se le inventa una. Pinecone no es la búsqueda del servicio: agregaría una
dependencia de red y una clave a cada tarea para un corpus chico. Sigue en los scripts del Módulo 4, donde se midió que
la híbrida mejora el Recall@5 sobre el corpus ampliado.

## Observabilidad con Phoenix

El worker exporta las trazas por OTLP a Phoenix (`arize-phoenix-otel`, procesador por lotes). Los spans de LangGraph, de
LangChain y de cada llamada al modelo los genera `openinference-instrumentation-langchain`; el worker agrega la raíz de
cada segmento y los spans de búsqueda y de embeddings. El destino debe ser un host local (`127.0.0.1`, `localhost`,
`::1` o `phoenix`, ampliable con `TELEMETRY_ALLOWED_HOSTS`): un host fuera de esa lista se rechaza al arrancar, y
LangSmith se apaga siempre.

| Aspecto | Cómo se resuelve |
|---|---|
| Jerarquía | Raíz `tarea.ejecucion`, `tarea.reanudacion` o `tarea.recuperacion` → `tarea` → `diagnosticar` → `orquestador` → agentes → llamadas al modelo (LLM), herramientas (TOOL) y `buscar_runbooks` → RETRIEVER → EMBEDDING |
| Correlación | La raíz lleva `session.id = job_id`, `tarea.job_id`, `metadata.worker` y, en una conversación, `metadata.conversacion_id` y `metadata.turno`; el job guarda el `trace_id` de cada segmento en `metricas.segmentos` |
| Tokens y costo | Los spans LLM llevan los tokens que informa el proveedor y Phoenix calcula su costo; la raíz guarda los totales como atributos propios, así Phoenix no los cuenta dos veces. El worker guarda además su estimación con precios de lista (`costo_estimado_usd`) |
| Búsqueda | El span RETRIEVER lleva los fragmentos, su similitud, `retrieval.modo` y, en modo híbrido, el origen de cada uno |
| Errores | Una excepción marca la raíz con estado `ERROR` y el evento `exception`; el span LLM que falló también |
| Versión de prompts | `llm.prompt_template.version` = `orquestador-<huella>`, la huella de los prompts y del código del orquestador (`c311978ab6c71783` en el código entregado) |
| Concurrencia | Cada segmento abre su propia raíz; un test con tres tareas simultáneas comprueba que cada traza tiene una sola raíz, una sola sesión y exactamente los spans LLM y tokens que contó su worker |

Una tarea con aprobación o recuperación genera una traza por segmento, todas en la misma sesión. La espera humana no se
mide como latencia de una traza. El job guarda la espera en cola, la duración de cada segmento, la espera de aprobación
y el total (`metricas`); `prueba_carga.py` mide además la aceptación HTTP desde el cliente, y `Server-Timing` da la parte
del servidor.

## Privacidad

Queda en la máquina: los jobs, los checkpoints, las conversaciones y los efectos simulados (en Redis), el índice de
runbooks y sus embeddings, que se calculan localmente con fastembed, y las trazas (en Phoenix, con las preguntas y las
respuestas). Nada de eso está cifrado ni tiene autenticación.

Sale de la máquina, hacia el proveedor del LLM configurado: la pregunta de cada tarea, el contexto de un turno anterior,
los registros de incidentes y los fragmentos de runbooks que consultan los agentes, y los artefactos intermedios que
cada agente le pasa al siguiente. Por eso el sistema solo debe usarse con datos que se puedan enviar a ese proveedor;
los del repositorio son sintéticos. La telemetría no sale: Phoenix es local y la de Phoenix, ChromaDB y LangSmith está
desactivada. Pinecone solo se usa en los scripts opcionales del Módulo 4.

## Evidencia de ejecución

Toda la evidencia se generó con Anthropic `claude-haiku-4-5-20251001` y preguntas sobre los incidentes sintéticos del
repositorio; la del Módulo 8, con `LLM_MAX_RETRIES=0` (cada solicitud cuenta una vez). Los costos son estimaciones con precios de lista, no
la facturación del proveedor. Hay tres conjuntos, de distinta antigüedad:

- Las corridas finales del servicio, sobre el código entregado: son la medición vigente.
- La evidencia del orquestador, regenerada con el código entregado.
- Corridas anteriores del servicio, hechas antes de los últimos cambios del diagnóstico y de los cercos. Documentan el
  flujo (conversación, aprobación, recuperación, búsqueda híbrida, trazas y costo), pero no el desenlace del
  diagnóstico; están plegadas al final de esta sección.

### Corridas finales sobre el código entregado

Corridas del 2026-12-04 contra un proyecto de Compose aislado, con imágenes construidas desde archivos limpios de los
commits correspondientes (dos, ver abajo). Registros en `resultados/m8/calidad/corridas/`, resumen y conciliación en `resultados/m8/calidad/resumen.json`
y resumen por traza, exportado con la API REST de Phoenix, en `resultados/m8/calidad/phoenix.json`. Todos los spans LLM
llevan la versión de prompts `orquestador-c311978ab6c71783`; un test lo comprueba junto con la conciliación.

| # | Escenario | `job_id` | Trazas (`trace_id`) | Resultado | Llamadas | Tokens entrada / salida | USD |
|---|---|---|---|---|---|---|---|
| 1 | Turno 1 de la conversación `capstone-calidad-2` (INC-1042) | `140303ba42074f1bb471fdfba9394484` | `8a505d581cb6be9a8d8cc805ba7c1d1d` | `DONE`, `validada` | 18 | 81 895 / 6 590 | 0,1148 |
| 2 | Turno 2: seguimiento sin id de incidente | `e189945d54c34f38bc51b10f48dbc013` | `b8b41427f17fe6578348b949d59fdc96` | `DONE`, `validada` | 12 | 61 873 / 5 076 | 0,0873 |
| 3 | Acción crítica sobre INC-1051 con reinicio del worker durante la espera | `b0a85b641a084d369fb20fd5a6b01199` | `d88c200b5e75b85e07fb1318d97ffd55` (ejecución), `08823a45a2e46084a09ebe19e7bd63d7` (reanudación) | `DONE`, `validada`, acción ejecutada | 9 + 0 | 22 104 / 3 080 | 0,0375 |
| 4 | Worker terminado con `SIGKILL` a mitad del diagnóstico (INC-1042) y `POST /resume` | `b32ee341795d46c1a1a6bda401de8616` | `84a77036098d7d948f18c0340b2e77c0` (segmento interrumpido), `719e1a809346c1669f972caeda3ef358` (recuperación) | `DONE`, `validada` | 7 + 6 | 57 809 / 4 209 | 0,0789 |
| 5 | INC-1038 con `RAG_MODE=hibrido` | `f342065a7c404eb482827ccff5b055ca` | `ee6efe8c472034fa75269541566ce6e8` | `DONE`, `validada` | 19 | 100 334 / 6 701 | 0,1338 |

Total: 71 solicitudes al LLM, sin errores ni reintentos, 324 015 tokens de entrada y 25 656 de salida, USD 0,45. En
cada segmento registrado, las llamadas y los tokens del worker coinciden exactamente con los spans LLM de su traza.

- Las cinco terminan `validada`. No es una medición controlada: son pocas corridas, el modelo varía entre una y otra, y
  una corrida del orquestador con el código casi final cerró `no_validada`.
- Turno 2: el supervisor envió primero al investigador; el validador rechazó la primera versión y aprobó la segunda.
  Con el código anterior, el mismo seguimiento se había cerrado en la primera decisión del supervisor, con una sola
  solicitud y el cierre informado como falta de evidencia; ese registro se conserva junto a las corridas finales
  (`previa_r2_conversacion_turno2.json`), con su traza.
- Corrida 3: la pausa por R4 sobrevivió al reinicio del worker; la aprobación respondió `202`, una segunda decisión
  `409`, y la reanudación aplicó la acción simulada una sola vez (`repetido: false`) sin llamadas al LLM. El diagnóstico
  incluye `240` como capacidad derivada (12 × 20), con su procedencia en el contexto de aprobación.
- Corrida 4: el worker se terminó con `docker kill` 25 s después de que la tarea pasó a `RUNNING`. El worker
  reiniciado la detectó (`FAILED`, `WorkerInterrumpido`), `POST /resume` respondió `202` y un segundo `POST /resume`,
  `409`. El segmento interrumpido no llegó a guardar sus métricas: sus 7 llamadas (USD 0,0300) se cuentan desde los
  spans que Phoenix recibió antes de la caída, así que son una cota inferior. Su traza muestra supervisor →
  investigador → supervisor; la recuperación, en otra traza de la misma sesión, empieza en el analista sin repetir la
  investigación, y termina `DONE` con un único segmento registrado.
- Corrida 5: el span `rag.hibrido` registra `retrieval.modo: hibrido` y fragmentos de los tres orígenes.

La corrida 4 se hizo después del cambio que elige el checkpoint más reciente por id al reanudar; las otras cuatro, antes.
Ese cambio está fuera del orquestador (misma huella) y, con el reloj del host sin retrocesos, solo altera el resultado
cuando un segmento superado escribe tarde: sin esa escritura el puntero del saver y el checkpoint más reciente
coinciden, como se comprobó después de esta misma corrida en los dos espacios de nombres del hilo
(`comprobacion_punteros_r4` en `resumen.json`).

Capturas del Phoenix de ese proyecto (horario GMT-3), tomadas después de las corridas, sin llamadas nuevas:

1. Las trazas de las corridas 1, 2, 3 y 5 y de las dos previas (`ca94b997…` y `4d8b3120…`), con `trace_id`, tokens y
   costo; los tokens de cada fila coinciden con la tabla.

   ![Phoenix: trazas de las corridas finales con su costo](screenshots/12-calidad-trazas-finales.png)

2. El turno 2 (`b8b41427…`): la pregunta sin id de incidente, la respuesta validada, el costo de la traza y la cadena
   del supervisor en el árbol.

   ![Phoenix: seguimiento validado](screenshots/13-calidad-seguimiento-validado.png)

3. La recuperación de la corrida 4 (`719e1a80…`): `tarea.recuperacion` empieza en el `analista`, con su costo
   (USD 0,05) y su duración.

   ![Phoenix: recuperación desde el checkpoint](screenshots/14-recuperacion-desde-checkpoint.png)

4. El segmento interrumpido de la corrida 4 (`84a77036…`): sus 7 spans LLM, filtrados por `trace_id`, en una traza sin
   raíz (USD 0,03).

   ![Phoenix: spans del segmento interrumpido](screenshots/15-recuperacion-segmento-interrumpido.png)

5. La corrida 1 (`8a505d58…`): el árbol de la traza, con los agentes del orquestador (`supervisor`, dos rondas de
   `investigador`, dos de `analista` y `validador`, y `sintetizador`), su costo (USD 0,11) y su duración (1 min 14 s).
   El validador rechazó la primera versión del diagnóstico y aprobó la segunda; el rechazo está en los spans, no en la
   captura.

   ![Phoenix: árbol de spans de la corrida 1 con su costo](screenshots/16-final-corrida1-arbol-y-costo.png)

6. La ejecución de la corrida 3 (`d88c200b…`): el orquestador (`supervisor`, `investigador`, `analista`, `validador`,
   `sintetizador`) seguido de `evaluar_riesgo` y `aprobacion`, donde la tarea se pausa antes de cualquier efecto. Costo
   de la traza: USD 0,04.

   ![Phoenix: árbol de spans de la ejecución de la corrida 3 con su costo](screenshots/17-final-corrida3-ejecucion-arbol-y-costo.png)

7. La reanudación de la corrida 3 (`08823a45…`), ya aprobada: `aprobacion` → `despues_de_aprobar` →
   `ejecutar_accion` (un único span), sin llamadas al LLM (costo USD 0). Que el efecto simulado quedó registrado una vez
   (`repetido: false`) consta en la salida de ese span y en el registro de la corrida, no en la captura.

   ![Phoenix: árbol de spans de la reanudación de la corrida 3](screenshots/18-final-corrida3-reanudacion-arbol.png)

8. La corrida 5 (`ee6efe8c…`), con `RAG_MODE=hibrido`: el árbol del orquestador, su costo (USD 0,13) y su duración
   (1 min 15 s).

   ![Phoenix: árbol de spans de la corrida 5 con su costo](screenshots/19-final-corrida5-hibrido-arbol-y-costo.png)

9. El span `rag.hibrido` de esa misma traza: `retrieval.modo: hibrido`, el índice (`chromadb`), el `session.id` de la
   corrida y el primer fragmento recuperado, de origen `ambas`; los tres orígenes están en los atributos del span, no
   todos en la captura.

   ![Phoenix: span de la búsqueda híbrida de la corrida 5](screenshots/20-final-corrida5-span-rag-hibrido.png)

Las capturas 16 a 20 se tomaron después, sobre una copia aislada de la base de datos de ese Phoenix (la original se
montó solo para lectura), abierta en una instancia local temporal; no hubo llamadas nuevas al LLM. Phoenix redondea el
costo a centavos; los valores exactos son los de la tabla. Cada corrida tiene así su árbol de spans y su costo:

| Corrida | Capturas | Trazas |
|---|---|---|
| 1 | 12, 16 | `8a505d58…` |
| 2 | 12, 13 | `b8b41427…` |
| 3 | 12, 17, 18 | `d88c200b…` (ejecución), `08823a45…` (reanudación) |
| 4 | 14, 15 | `719e1a80…` (recuperación), `84a77036…` (segmento interrumpido) |
| 5 | 12, 19, 20 | `ee6efe8c…` |

En el stack de la primera validación del módulo, sin crear tareas ni llamar al LLM
(`resultados/m8/api_deterministica.json`), pasaron 12 de 12 comprobaciones: `/health`, el contrato OpenAPI, `422`
para entradas inválidas y `404` para recursos inexistentes. El arranque creó el índice (13 fragmentos) antes de
iniciar el worker, y las cuatro pruebas opcionales contra el Redis real de ese stack, con el modelo simulado, pasaron.
Con el código final, esas cuatro y las dos del checkpoint tardío pasaron contra un Redis 8 de pruebas.

### Orquestador con el código entregado

`resultados/orquestador/` (huella `c311978ab6c71783`): INC-1042 con los dos especialistas termina `validada` en 14
solicitudes, con un refinamiento del analista que corrigió una transición que el validador había rechazado; otro
proceso recupera ese hilo desde SQLite sin LLM; INC-1060, que ningún runbook cubre, termina `evidencia_insuficiente` en
19 solicitudes. En total, 33 solicitudes y USD 0,2593. En `resultados/orquestador/historial/` se conservan sin editar las
corridas anteriores y las que fallaron, entre ellas un intento sin el índice local de runbooks (`base_no_disponible`) y
uno en que INC-1042 cerró `no_validada` porque el analista volvió a escribir en otra hipótesis la transición que el
validador le había rechazado. El notebook [`demo_orquestador.ipynb`](demo_orquestador.ipynb) muestra el grafo, una
ejecución con modelo simulado y la evidencia real guardada.

<details>
<summary>Corridas anteriores del servicio: cinco tareas con el código previo al cambio del diagnóstico</summary>

Corridas del 2026-12-04 con versión de prompts `orquestador-b9668326adc33433`. Registros en `resultados/m8/corridas/`,
resumen en `resultados/m8/resumen.json` y resumen por traza en `resultados/m8/phoenix.json`.

| # | Escenario | `job_id` | Trazas (`trace_id`) | Resultado | Llamadas | Tokens entrada / salida | USD |
|---|---|---|---|---|---|---|---|
| 1 | Turno 1 de la conversación `capstone-guardia` (INC-1042) | `1c98c274bcf2448aa064b8378abf16ef` | `7507cf15ea5f3304c49c06697bd27889` | `DONE`, `limite` | 21 | 105 793 / 8 348 | 0,1475 |
| 2 | Turno 2: seguimiento sin id de incidente | `7858efac0e6f475cb9afb843868ca0ee` | `3fe9db3438f29165b3ccc2a74559a9bf` | `DONE`, `evidencia_insuficiente` | 17 | 103 524 / 6 854 | 0,1378 |
| 3 | Acción crítica sobre INC-1051 con reinicio durante la espera | `57e71eb563ad4d428bfd6f743f87ee1f` | `d77d7b903eaf5db01b82b0edb1507c96`, `4a53190bc39b320db673412e7b1c6e51` | `DONE`, `validada`, acción ejecutada | 10 + 0 | 34 288 / 3 070 | 0,0496 |
| 4 | Worker terminado con `SIGKILL` y `POST /resume` | `23bf3ee5b02a4ad9841ce51a61c37774` | `10394a8ba1e7e7b9342ec4139dbbd891`, `8c060da3dc98c012663dedfa55562132` | `DONE`, `evidencia_insuficiente` | 7 + 16 | 130 342 / 10 481 | 0,1827 |
| 5 | INC-1038 con `RAG_MODE=hibrido` | `bc07b635e38d4945b087ffa9531659bf` | `a5e23224b277f05916d39c74a0257f52` | `DONE`, `evidencia_insuficiente` | 16 | 75 890 / 7 326 | 0,1125 |

Total: 87 solicitudes, sin errores ni reintentos, USD 0,63. En la corrida 4 la recuperación empezó en el investigador,
sin repetir el primer supervisor. Cuatro de los cinco desenlaces se explican en
[Calidad de los diagnósticos](#calidad-de-los-diagnósticos): el validador rechazaba la redacción y el cierre lo
informaba como falta de evidencia. Después de estas corridas también cambiaron detalles del servicio que no afectan su
camino: el cerco por segmento, una excepción inesperada al guardar que ahora deja la tarea `FAILED`, el formato del
contexto de conversación y la versión de prompts calculada al arrancar.

Capturas del proyecto `devops-agent-m8` (horario GMT-3):

1. Las trazas de las cinco corridas. El segmento interrumpido de la corrida 4 (`10394a8b…`) aparece como varias filas
   porque su raíz nunca se cerró, cada una con el costo de la traza entera (USD 0,03).

   ![Phoenix: trazas de las cinco corridas con su costo](screenshots/05-capstone-trazas-reales.png)

2. Corrida 3, el primer `supervisor`: `RunnableSequence` → `ChatAnthropic` → `PydanticToolsParser`.

   ![Phoenix: cadena LCEL del supervisor](screenshots/06-capstone-traza-inc1051-lcel.png)

3. Corrida 3, el `investigador` con la herramienta `obtener_incidente`.

   ![Phoenix: investigador con su herramienta](screenshots/07-capstone-traza-inc1051-herramientas.png)

4. Corrida 3 con los agentes plegados, hasta `evaluar_riesgo` y `aprobacion`, donde la tarea se pausó.

   ![Phoenix: agentes y aprobación de la corrida 3](screenshots/08-capstone-traza-inc1051-agentes-y-aprobacion.png)

5. Corrida 4, la recuperación (`8c060da3…`); el USD 0,15 de la captura es solo ese segmento.

   ![Phoenix: recuperación desde el checkpoint](screenshots/09-capstone-traza-recuperacion-tras-sigkill.png)

6. Corrida 5: el `job_id` en los metadatos de la raíz y la respuesta con el texto de cierre anterior, que informaba un
   diagnóstico rechazado como falta de evidencia.

   ![Phoenix: correlación de la traza con el job](screenshots/10-capstone-traza-hibrida-correlacion-job.png)

7. Corrida 5, atributos del span `rag.hibrido`: modo, origen de cada fragmento y `session.id` igual al `job_id`.

   ![Phoenix: atributos de la búsqueda híbrida](screenshots/11-capstone-span-rag-hibrido.png)

</details>

<details>
<summary>Evidencia del servicio base: prueba de carga, reinicios y corte de Redis</summary>

Con el LLM real (2026-12-02, `resultados/m7/`), antes de dos correcciones del servicio: la verificación de
autorización previa a cualquier efecto y la tolerancia a cortes de Redis. Las propuestas reales de aprobación y rechazo
se recalculan sin LLM con la política actual y conservan regla, acción, servicio y comando, y los registros validan
contra los contratos actuales.

Prueba de carga: 5 pedidos a la vez con 5 consumidores, en un proyecto de Phoenix propio.

```bash
PHOENIX_PROJECT_NAME=devops-agent-m7-carga WORKER_CONCURRENCY=5 docker compose up -d worker
python prueba_carga.py --n 5 --salida resultados/m7/carga.json   # solo biblioteca estándar; ~1,5 min, ~USD 0,5
```

| Medida | Valor |
|---|---|
| Tareas | 5 de 5 `DONE`, ejecutándose a la vez: 2 `validada`, 2 `evidencia_insuficiente`, 1 `limite` |
| Aceptación HTTP | máx. 63,2 ms en el cliente; 0,5 a 4,0 ms en el servidor (`Server-Timing`) |
| Espera en cola | 3 a 209 ms |
| Latencia por ejecución | mín. 22,3 s · p50 57,8 s · p95 84,7 s · máx. 91,2 s (con 5 muestras el p95 queda casi en el máximo) |
| `/health` durante la carga | 45 consultas, p95 41,2 ms |
| Llamadas, tokens y costo | 73 llamadas sin errores; 341 450 tokens de entrada y 25 954 de salida; USD 0,02 a 0,15 por ejecución, 0,47 en total (worker y Phoenix coinciden traza por traza) |

Según consultas sobre una copia de la base de Phoenix de esa corrida, que el repositorio no incluye, las llamadas al
modelo suman el 99 % de la duración de las raíces y el analista concentra el 57,6 % de los tokens de entrada.

Con el LLM real, una aprobación sobre INC-1051 sobrevivió a `docker compose stop api worker` y `start`, y un rechazo
sobrevivió además a un reinicio de Redis (estado recuperado desde el AOF); la reanudación la tomó otro worker sin
llamadas al LLM, la aprobación dejó un efecto y el rechazo ninguno. Un corte de Redis con el modelo simulado
(`tests/m7_interrupcion.py`, `resultados/m7/interrupcion_redis.json`) dio `DONE` cuando el corte no alcanzó ninguna
escritura y `FAILED` (`RedisNoDisponible`) cuando alcanzó un checkpoint, con la API respondiendo `503` en unos 2 s.

1. Métricas del proyecto de carga: 5 trazas, p95 = 84,73 s y costo del intervalo.

   ![Phoenix: métricas de la prueba de carga, latencia p95 y costo](screenshots/01-metricas-carga-p95-y-costo.png)

2. Las 5 trazas con su latencia, tokens y costo.

   ![Phoenix: trazas de la prueba de carga con costo por ejecución](screenshots/02-trazas-costo-por-ejecucion.png)

3. Una traza jerárquica, de `tarea.ejecucion` a `ChatAnthropic`.

   ![Phoenix: árbol de una traza](screenshots/03-traza-jerarquica.png)

4. Atributos de la raíz: `session.id` y `tarea.job_id` iguales al `job_id`, versión de prompts de entonces, worker,
   tokens, costo y riesgo.

   ![Phoenix: correlación de la traza con el job](screenshots/04-traza-correlacion-job.png)

</details>

## Calidad de los diagnósticos

El riesgo principal de un diagnóstico generado no es un error de formato sino una afirmación sin respaldo. El sistema
lo ataca con controles deterministas, sin un segundo modelo como juez:

- El validador exige que cada observación figure literalmente en una fuente, que cada hipótesis cite su evidencia y
  esté rotulada como no confirmada, y que cada paso y comando figure en el fragmento que cita. Rechaza, por ejemplo,
  una hipótesis que afirma una transición («quedó asignada») que ninguna fuente dice.
- Las cifras son el caso más sutil. En una corrida real sobre INC-1051, el diagnóstico validado incluyó `240` (12
  réplicas × 20 conexiones, una cuenta correcta que ningún registro dice) junto con valores de ejemplo del runbook. Por
  eso el contexto de aprobación lista las `cifras_no_verificadas` y su procedencia probable, calculada sin LLM:
  `runbook` (figura en un fragmento consultado), `producto` (producto de dos cifras del registro, con la cuenta) o
  `sin_respaldo`.
- La causalidad queda del lado humano: el validador comprueba que una hipótesis causal esté citada y matizada
  («probablemente causó»), no que sea la causa correcta.

En las cinco corridas anteriores solo una terminó `validada`. Se revisaron las 10 versiones de diagnóstico que el
validador recibió en ellas y cada uno de sus 18 señalamientos, con el resultado esperado de cada caso establecido a
partir de los registros y los runbooks, no de la salida del modelo. Ninguna versión era una abstención; la mitad de los
señalamientos eran errores reales de redacción y la otra mitad, rechazos discutibles; había dos falsos negativos; en
tres corridas bastaba reescribir una oración con las mismas fuentes, y un diagnóstico rechazado se informaba como falta
de evidencia. Los cambios no relajaron ningún control:

- El validador rechaza también aumentos no observados y citas entre comillas que no son literales; «no fue asignado»
  describe un estado y deja de leerse como transición. Su mensaje muestra la oración señalada, o el tramo que rodea a
  la palabra, y pide quitar la transición de todas las hipótesis.
- Las instrucciones del analista dan la forma que valida («tras <cambio citado>, <componente> probablemente <estado
  citado>») y la lista de verbos que el validador rechaza; una prueba exige que coincidan.
- En un reintento, el analista recibe su diagnóstico rechazado con los problemas exactos.
- Un diagnóstico rechazado cierra como `no_validada`, y el supervisor no puede cerrar antes de investigar.

`tests/test_m8_calidad.py` reproduce la evaluación sin LLM sobre las 10 entradas reales grabadas: las 10 quedan
rechazadas, incluida la única que antes se aprobaba (INC-1051), los dos falsos negativos se detectan, las reescrituras con
la forma pedida validan, y el mensaje de una transición en una oración de 300 caracteres muestra la palabra. Eso mide
el validador y la forma que se le pide al analista, no al modelo: que el modelo siga las instrucciones solo se ve en
corridas reales, y las finales son una muestra chica y no controlada.

## Módulos 1 a 6 desde la línea de comandos

Usan la instalación y el `.env` del inicio sin Docker. Los comandos con LLM o Pinecone hacen llamadas pagas; los tests
cubren todos los módulos sin credenciales.

| Módulo | Qué hace | Punto de entrada |
|---|---|---|
| 1 | Cliente asíncrono unificado de OpenAI y Anthropic, normal y streaming, con reintentos acotados y errores propios | `main.py` |
| 2 | Extracción de entidades técnicas con LCEL y salida Pydantic validada | `ejemplo_extraccion.py` |
| 3 | RAG local: embeddings locales, ChromaDB, respuesta con citas verificadas y abstención | `ingestar.py`, `ejemplo_rag.py` |
| 4 | RAG híbrido con Pinecone Serverless y BM25, evaluado con Precision@5 y Recall@5 | `ingestar_pinecone.py`, `consultar_hibrido.py`, `evaluate.py` |
| 5 | Agente ReAct con LangGraph, herramientas de solo lectura y memoria SQLite | `agente.py` |
| 6 | Orquestador multi-agente jerárquico | `orquestador.py` |

Cada consulta del orquestador termina con un resultado de tipo y causa explícitos (`validada`, `no_validada`,
`evidencia_insuficiente`, `limite` o `fallo`). Su estado (`state.py`) guarda artefactos Pydantic con dueño, versión y
aportes de solo agregado; un nodo que escribe un campo ajeno falla. Con `golden_set.json` la búsqueda híbrida del
Módulo 4 obtuvo Recall@5 0,90; con el corpus ampliado, pesos elegidos en un conjunto de ajuste e informados sobre otro,
0,983 frente a 0,933 de la semántica y 0,883 de la léxica. El agente del Módulo 5 resolvió bien sus cinco casos reales
(`resultados/agente/`).

<details>
<summary>Comandos de los módulos 1 a 6</summary>

```bash
python main.py --mode normal                          # Módulo 1: respuesta completa
python main.py --mode stream                          # fragmentos a medida que llegan
python ejemplo_extraccion.py --archivo incidente.txt  # Módulo 2: texto propio en UTF-8
python ingestar.py                                    # Módulo 3: data/ -> chroma_db/, sin credenciales
python ejemplo_rag.py                                 # pregunta positiva (con fuentes) y negativa (se abstiene)
python ingestar_pinecone.py                           # Módulo 4: índice de Pinecone (idempotente)
python consultar_hibrido.py "¿Qué significa exit code 137 en un pod?"
python evaluate.py --modo todos                       # Precision@5 y Recall@5 de las tres búsquedas
python comparar_pesos.py --verificar resultados/comparacion_pesos.json   # sin credenciales
python agente.py --thread demo "Investigá el incidente INC-1042 hasta la causa y proponé los pasos a seguir, con referencias."
python agente.py --thread demo --historial            # Módulo 5: lo guardado en SQLite, sin LLM
python verificar_agente.py --recalcular resultados/agente
python orquestador.py --thread demo6 "Investigá el incidente INC-1042 hasta la causa raíz y proponé los pasos a seguir, con referencias."
python orquestador.py --thread demo6 --historial      # Módulo 6: sin LLM
python orquestador.py --grafo                         # diagrama Mermaid del grafo compilado; sin credenciales
python verificar_orquestador.py --recalcular resultados/orquestador   # sin LLM
```

Opciones de `orquestador.py`: `--thread ID`, `--traza archivo.json`, `--reanudar`, `--max-pasos N` (24),
`--max-llamadas N` (24, reintentos incluidos), `--memoria`, `--db-dir`, `--provider`, `--model`. Códigos de salida: `0`
consulta terminada, `2` configuración o entrada inválida, `1` error. `verificar_llm.py` comprobó la respuesta del
Módulo 4 con el LLM real sobre ambos índices: 12 de 12 casos correctos, incluidas las abstenciones.

</details>

## Tests y seguridad

```bash
ruff check . && ruff format --check . && mypy
python -m pytest          # 804 tests, sin API keys ni Redis (6 más se saltean: ver abajo)
docker compose up -d redis
M7_REDIS_URL=redis://127.0.0.1:6379/0 python -m pytest tests/test_m7_redis_real.py tests/test_m8_checkpoint_redis_real.py
cd frontend && npm ci --ignore-scripts && npm run typecheck && npm test && npm run build   # Agentic Workspace
```

La suite no llama a ningún LLM ni a Pinecone y no usa el modelo de embeddings: los modelos están simulados y el grafo,
las herramientas, ChromaDB y SQLite son reales; algunos tests usan el tokenizador real, que tiktoken descarga la primera
vez. `.github/workflows/ci.yml` ejecuta lint, formato, tipos y tests con Python 3.12 en cada push y pull request a
`main`. Las seis pruebas opcionales usan un Redis 8 real: pausa, decisión y reanudación en procesos distintos, un worker
cuyo proceso se termina a mitad del diagnóstico, y un segmento superado que escribe un checkpoint tarde.

<details>
<summary>Qué cubren los tests del servicio</summary>

Con Redis simulado (fakeredis), el `TestClient` de FastAPI y spans reales de OpenTelemetry capturados en memoria:

- API: `202` sin ejecutar el agente, creación y encolado atómicos, `404`/`409`/`422`, error seguro, `/health`, `503`
  sin colgarse si Redis cae, y el contrato OpenAPI.
- Worker: los seis estados, la acción de riesgo bajo, la pausa antes de cualquier efecto, aprobación y rechazo, fallas
  del proveedor como `FAILED` seguro, el tope de llamadas como cierre de dominio, mensajes duplicados, tareas
  simultáneas aisladas, cancelación, decisiones concurrentes aplicadas una vez, efecto idempotente y resultados fuera de
  contrato.
- Recuperación: una tarea interrumpida a mitad del diagnóstico continúa con menos llamadas que una ejecución completa;
  cada tipo de interrupción, caída antes del primer checkpoint, decisión ya registrada aplicada sin LLM, pausa sin
  decisión, checkpoint alterado que falla cerrado, y rechazos para tareas terminadas o turnos superados.
- Conversaciones: contexto determinista sin texto del modelo, un turno activo, seguimientos simultáneos que crean uno
  solo, y un seguimiento sin id de incidente que continúa la investigación del turno anterior.
- Propiedad de la tarea: un segmento que perdió la tarea, también de otro consumidor del mismo worker, no agrega
  checkpoints, no aplica el efecto ni reemplaza al vigente; el último checkpoint se elige por id; una decisión solo se
  aplica sobre el contexto presentado. Cada cerco se comprobó con una mutación que lo quita y hace fallar su test.
- Política, autorización y calidad: cada regla de riesgo, la propuesta solo desde el catálogo, la procedencia de las
  cifras con el diagnóstico real de INC-1051, la frontera de autorización ante propuestas alteradas o registros que
  cambiaron, y las 10 entradas reales del validador.
- Búsqueda híbrida y trazas: el corpus léxico es el del índice de ChromaDB, la fusión no inventa similitud, trazas
  aisladas con conciliación exacta de tokens, estado `ERROR` y endpoint local obligatorio.
- Evidencia: los registros reales publicados validan contra los contratos actuales y cada segmento de las corridas
  concilia con su traza.

</details>

Seguridad:

- Las claves solo se leen del entorno (`.env`, excluido de Git y de la imagen) y llegan solo al worker; se manejan como
  `SecretStr` y los mensajes de error de los proveedores se sanean. El error que expone la API es un tipo y un mensaje
  seguros, nunca el texto de una excepción interna.
- La API valida toda entrada y toda salida con Pydantic. No tiene autenticación: está pensada para correr en local, con
  los puertos publicados solo en `127.0.0.1`. El `operador` de una aprobación es un dato declarado, no una identidad
  verificada.
- Ninguna acción se ejecuta de verdad. Las herramientas de los agentes son de solo lectura y lo que devuelven se trata
  como dato, nunca como instrucción.
- La imagen corre con un usuario sin privilegios. ChromaDB se usa solo embebido: chromadb 1.5.9 tiene vulnerabilidades
  publicadas sin parche que afectan solo al modo servidor HTTP, que no se usa; son los únicos avisos de `pip-audit`
  sobre una instalación limpia y sobre la imagen.

## Estructura del repositorio

```
app/                     Servicio: API, contratos, Redis, worker, grafo de la tarea, conversación, HITL, Phoenix
Dockerfile, docker-compose.yml   Imagen y stack local (API, worker, Redis, Phoenix, ingesta; interfaz con --profile ui)
frontend/                Agentic Workspace (React y TypeScript), con los modos Demostración y Servicio configurado
guia-agentic-workspace.pdf   Guía de experiencia interactiva de Agentic Workspace
prueba_carga.py          Prueba de carga concurrente (solo biblioteca estándar)
state.py, graph.py, agents/      Orquestador multi-agente (Módulo 6)
orquestador.py, verificar_orquestador.py, demo_orquestador.ipynb   CLI, verificación y notebook del orquestador
agent/, agente.py, verificar_agente.py   Agente ReAct y sus herramientas (Módulo 5)
incidentes/, data/       Incidentes y runbooks sintéticos
rag/, ingestar.py, ejemplo_rag.py        RAG local e híbrido (Módulos 3 y 4)
ingestar_pinecone.py, consultar_hibrido.py, evaluate.py, comparar_pesos.py, verificar_llm.py, golden_set.json   Módulo 4
data_ampliado/, benchmark/       Corpus ampliado y sus preguntas (Módulo 4)
extraction/, ejemplo_extraccion.py   Extracción con LCEL (Módulo 2)
clients/, main.py, llm_manager.py, config.py, schemas.py, errors.py   Clientes LLM y base compartida (Módulo 1)
resultados/              Salidas reales guardadas (servicio, orquestador, agente, RAG híbrido y benchmark)
screenshots/             Capturas de Phoenix: servicio base (01-04), corridas anteriores (05-11) y finales (12-20)
tests/                   pytest, sin API keys
```

`chroma_db/` (índice) y `memoria/` (SQLite) se generan al ejecutar y no se versionan; con Docker, el índice, Redis y
Phoenix viven en volúmenes.

## Decisiones técnicas

- Cola propia en Redis (`LPUSH` + `BLMOVE` con lista de procesamiento por worker) en lugar de Celery, RQ o Arq: el
  mismo Redis guarda el estado, la cola, las conversaciones y los checkpoints, y las garantías que importan (una
  transición atómica por cambio de estado, mensajes recuperables, una decisión aceptada una sola vez, un efecto por job)
  quedan en un módulo chico que se prueba entero.
- El job y el checkpoint son cosas distintas: el `Trabajo` es el contrato público y el checkpoint es el estado interno
  del grafo. Los une `thread_id = job_id`; la API nunca lee checkpoints.
- Orquestador como subgrafo, el mismo grafo que usa su CLI y sin una copia propia: hereda el checkpointer, así que la pausa y la recuperación cubren todo con
  granularidad de nodo.
- Recuperación explícita, no automática: retomar sola una tarea repetiría llamadas pagas sin que nadie lo decida.
- Conversación como lista de tareas, no como un hilo compartido: cada turno conserva su hilo, y el contexto se arma con
  datos que el sistema ya validó, nunca con texto del modelo.
- Contratos de salida tipados: el resultado y el contexto de aprobación se validan antes de guardarse.
- Política de riesgo determinista y propuesta desde el catálogo: el modelo diagnostica; no elige el servicio, el
  entorno ni el comando.
- Controles deterministas en lugar de un modelo juez: el validador y la procedencia de las cifras son reproducibles,
  gratuitos y se prueban con regresiones de corridas reales.
- Phoenix local, raíz propia y tokens solo en los spans LLM. La API no carga el modelo de embeddings ni el LLM, y lo
  bloqueante del worker (ChromaDB, lectura del corpus) corre en hilos.

## Limitaciones

- Validar no es acertar. El validador exige que cada hipótesis esté citada y rotulada como no confirmada, no que sea
  la causa correcta, y el respaldo de los pasos es léxico. Tiene falsos negativos conocidos: no distingue un valor de
  ejemplo de un runbook afirmado como dato del incidente ni detecta una oración afirmativa sin palabra causal ni verbo
  de transición. La procedencia de las cifras es una ayuda para leer, no una prueba.
- Sin autenticación ni autorización en la API ni en Phoenix. Antes de exponer el servicio haría falta autenticar a
  quien aprueba y restringir quién puede aprobar qué. Quien conozca un `conversacion_id` puede leer y continuar esa
  conversación, y `GET /conversations/{id}` no pagina.
- Acciones simuladas: tres en el catálogo, ninguna se ejecuta, sin integración con Kubernetes, nubes ni tickets.
- Recuperación con granularidad de nodo: el paso en curso se repite desde su inicio. Las métricas del segmento de un
  worker que muere no llegan al job (solo quedan los spans que Phoenix recibió), así que el costo de una tarea
  recuperada puede ser mayor que el que muestra su registro. No hay tope de recuperaciones por tarea.
- La conversación pasa al turno siguiente solo la pregunta anterior, el tipo de cierre y los incidentes consultados; no
  es una memoria de diálogo completa.
- Un único Redis, sin réplicas ni copias de seguridad. Un corte más largo que la vida del latido (20 s) puede hacer que
  otro worker dé por interrumpidas las tareas de un worker que seguía vivo; ese segmento ya no puede escribir el
  registro ni aplicar el efecto, pero el paso que tenía en curso termina igual y consume sus llamadas.
- No hay exactamente-una-vez de punta a punta. El cerco de los checkpoints lee el registro y después escribe, sin
  transacción común: un segmento que se congela justo entre las dos cosas más que la vida del latido todavía escribe un
  checkpoint. No cambia desde dónde se reanuda porque se elige el más reciente por id, lo que supone que el reloj de
  pared de los workers no retrocede entre un segmento y el siguiente (un ajuste hacia atrás del reloj, por ejemplo al
  sincronizar una máquina virtual, haría reanudar desde un checkpoint viejo). Si el segmento se congela al guardar los
  resultados parciales de un paso, esos resultados pueden quedar sobre el checkpoint desde el que trabaja el dueño
  nuevo y usarse si ese dueño también muere antes de su siguiente checkpoint; la aprobación sigue atada al contexto
  presentado. Si un worker muere después de aplicar el efecto y antes de cerrar la
  tarea, el registro queda `FAILED` con el efecto aplicado; `/resume` la completa sin repetirlo (`repetido: true`).
- La cola no tiene prioridades ni vencimiento: un job en `WAITING_APPROVAL` espera indefinidamente.
- Las corridas reales son pocas (5 en la prueba de carga y 5 finales): describen esas ejecuciones, no el comportamiento
  del servicio a escala. La latencia la domina el LLM.
- `langgraph-checkpoint-redis` necesita Redis 8 (o Redis Stack) y solo usa la base 0. Las versiones de
  `constraints.txt` se verificaron con Python 3.12 en Windows y en Linux (imagen y CI); en otra versión de Python o
  plataforma puede faltar alguna. Al estar fijadas no reciben parches solas: actualizarlas es un paso explícito, que
  vuelve a pasar todas las verificaciones.
- El servicio y toda su evidencia real usan Anthropic; con OpenAI el servicio solo corrió en los tests, con modelos
  simulados.
- Agentic Workspace no agrega capacidades a la API, así que tampoco tiene autenticación (el operador es texto libre),
  listado de tareas del servidor (la lista de casos vive en el navegador), cancelación, streaming (consulta el estado
  cada 1,5 s) ni el texto de los fragmentos citados. En la Demostración, Redis está en memoria: al reiniciarla se
  pierden las tareas y la lista del navegador las marca como que la API ya no las tiene. El modo se informa según cómo
  se inició el servidor, no por resultado. La evidencia real de este documento se generó con la API, no desde la
  interfaz: el modo Servicio configurado se verificó levantando el stack completo y comprobando la conexión con la
  API, sin enviar tareas a un proveedor real.
- Módulos anteriores: OpenAI se probó solo contra un servidor local simulado; la extracción valida la forma, no que la
  criticidad sea la que elegiría una persona; el umbral del RAG está calibrado con los runbooks de `data/`; las
  métricas del Módulo 4 salen de conjuntos chicos; SQLite (Módulos 5 y 6) es para un usuario local.

<details>
<summary>Versiones con las que se probó el servicio</summary>

Python 3.12, fastapi 0.165.0, uvicorn 0.55, redis 8.2 (cliente y servidor), langgraph 1.2.25,
langgraph-checkpoint-redis 0.6.0, arize-phoenix-otel 0.17.3, openinference-instrumentation-langchain 0.1.90,
OpenTelemetry 1.45.3 y Phoenix 22.1.0. La lista completa, con las transitivas, está en `constraints.txt`.

</details>
