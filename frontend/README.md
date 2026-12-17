# Agentic Workspace (interfaz web)

Interfaz de navegador para la API del DevOps Agent, hecha con React 19, TypeScript y Vite 8. Cada diagnóstico muestra
la evidencia que lo sostiene: el registro del incidente, los runbooks, las afirmaciones citadas, el validador, la
política de riesgo y la persona que decide. El servicio FastAPI no cambia: el navegador habla solo con el servidor
local de Vite, que reenvía `/api/*` a la API en loopback (mismo origen, sin CORS y sin cambios en el backend).

Qué es, cómo se usa y los escenarios de la demostración están en el [README principal](../README.md#agentic-workspace-interfaz-web-adicional).
Este documento agrega el detalle técnico.

## Cómo se inicia

Un mismo build sirve los dos modos. El servidor le dice a la página cómo se inició (`GET /__workspace.json`, a partir
de `WORKSPACE_MODE`), y la página lo indica en el encabezado, en una franja sobre el contenido y en cada resultado.

**Demostración (modelo simulado, sin claves ni costo).** Requiere Node 22 o posterior y el entorno virtual del
repositorio con `requirements-dev.txt` (desde la raíz: `python -m venv .venv` y
`.venv\Scripts\pip install -r requirements-dev.txt` en Windows, `.venv/bin/pip ...` en Linux o macOS; `PYTHON` elige
otro intérprete).

```powershell
cd frontend
npm ci --ignore-scripts
npm run local        # API simulada en 127.0.0.1:8765 + interfaz en http://127.0.0.1:5180, con la etiqueta "Demostración"
```

`npm run local` ejecuta `python -m tests.frontend_harness`: la aplicación FastAPI real y un worker real en un solo
proceso, con el modelo simulado de la suite de tests y Redis simulado en memoria (fakeredis). Con
`HARNESS_REDIS_URL=redis://127.0.0.1:<puerto>/0` usa en cambio un Redis real descartable y `AsyncRedisSaver`. Como el
almacén está en memoria, al reiniciar se vacía y la página marca sus casos locales como "La API ya no la tiene".
Puertos: `HARNESS_PORT` y `WORKSPACE_PORT`.

**Servicio configurado (proveedor de `.env`, llamadas pagas).** Desde la raíz, con el `.env` completo como para el
servicio:

```powershell
docker compose --profile ui up -d --build      # API, worker, Redis, Phoenix, ingesta + interfaz
# abrir http://127.0.0.1:5180   (UI_PORT cambia el puerto; Phoenix sigue en http://127.0.0.1:6006)
```

El servicio `workspace` (`frontend/Dockerfile`, `WORKSPACE_MODE=servicio`) sirve la interfaz compilada con
`vite preview` y reenvía `/api` al servicio `api` dentro de la red de Compose. No recibe credenciales y su puerto se
publica solo en 127.0.0.1. Sin el perfil, `docker compose up -d --build` levanta exactamente el stack original, y la
imagen de la API excluye `frontend/` (`.dockerignore`). Contra un backend iniciado de otra forma:
`$env:DEVOPS_AGENT_API = 'http://127.0.0.1:8000'; npm run dev` (el destino tiene que ser loopback).

## Qué distingue la página

- **Inferencia**: el modelo simulado (Demostración) o el proveedor configurado en el backend (`LLM_PROVIDER`,
  `LLM_MODEL`). La API no informa qué modelo respondió, así que "Servicio configurado" aclara que no puede verificarlo;
  si la página no logra leer su modo, muestra "Modo sin confirmar" y trata los resultados como no verificados.
- **Datos**: siempre los incidentes y runbooks sintéticos del repositorio. Un proveedor real no vuelve reales los datos.
- **Efectos**: siempre simulados. Un proveedor real no habilita ningún cambio en la infraestructura.

"Cómo usar un proveedor real" (en la franja de la demostración y en el panel de modo) da los pasos con la
configuración del proyecto. Las credenciales quedan en el servidor: la página nunca las pide ni las recibe.

Los problemas del proveedor se explican sin adivinar: una tarea fallida con un error de proveedor
(`ConfigurationError`, `LLMAuthenticationError`, `LLMConnectionError`, `LLMTimeoutError`, `LLMRateLimitError`,
`LLMBadRequestError`, `LLMInvalidResponseError`, `StructuredOutputError`, `KnowledgeBaseError`) muestra qué revisar en el
servidor; los errores de proveedor absorbidos durante una tarea terminada (`errores_llm` en sus segmentos) se informan;
y cuando `/health` dice que no hay workers activos, el panel de modo y los casos en cola avisan que no van a avanzar
(el worker no arranca sin proveedor, modelo y clave).

## Verificación

```powershell
npm run typecheck; npm test; npm run build
```

`qa/e2e.mjs` es la verificación en navegador: crea cada escenario a través de la API y comprueba en Chrome las
etiquetas de modo (sin ningún campo de credenciales), los desenlaces contra el registro de la API, aprobación (también
con teclado; un doble clic registra una sola aprobación), rechazo, `409`, reanudación, fallas no reanudables, errores
de formulario, `404`, conversaciones y apertura por id, el modo Servicio configurado con la API caída, accesibilidad
con axe-core en los dos temas, anchos de 320 a 1920 px y zoom al 200 %, movimiento reducido, errores de consola y
pedidos fuera del origen. Usa una instalación existente de `playwright-core` y `axe-core` (`PLAYWRIGHT_CORE`, `AXE_JS`);
su encabezado explica cómo iniciar los dos servidores que necesita. Las fallas del proveedor y un pool de workers
inactivo no se pueden producir con el modelo simulado, así que esa parte sustituye esas respuestas en el navegador a
partir de registros reales de la corrida: prueba los textos de la página, no el backend.

## Diseño del cliente

- `src/api/types.ts`: espejo tipado de `app/schemas.py`. `src/api/client.ts`: el único módulo que hace HTTP.
- Consulta periódica (`src/lib/poller.ts`, usado por `src/lib/useWorkspace.ts`): tareas activas cada 1,5 s mientras la
  página está visible y tareas terminadas una vez; ante fallas espera hasta 15 s y lo muestra; un reintento manual
  actualiza todo. Una respuesta GET vieja nunca reemplaza un registro más nuevo. Solo se repiten los GET.
- `POST /tasks`, `/approve` y `/resume` se envían una vez por acción del usuario y nunca se reintentan; si se pierde la
  respuesta, la página lo informa como "resultado desconocido" y vuelve a leer el estado.
- La lista de casos vive en el navegador (`localStorage`) porque la API no tiene un listado de tareas; está rotulada
  así y nunca se trata como estado del servidor. "Abrir un caso por su id" recupera una conversación
  (`GET /conversations/{id}`) o una tarea.
- El estado de ejecución (`PENDING` ... `REJECTED`) y el resultado del diagnóstico (`validada`,
  `evidencia_insuficiente`, `no_validada`, `limite`, `fallo`) se muestran siempre por separado: `DONE` nunca se presenta
  como diagnóstico validado, ni una falla técnica como diagnóstico.
- El texto de los agentes se muestra como texto (sin `innerHTML`) y no se traduce. La interfaz está solo en español.
- La página compilada lleva una CSP con `connect-src 'self'`: no hace pedidos fuera del origen. Usa las fuentes del
  sistema; no descarga fuentes web.

Lo que la API no ofrece tampoco está en la interfaz: autenticación, CORS, listado de tareas o de pendientes,
cancelación, streaming, métricas agregadas, el texto de los fragmentos de runbooks y la elección del idioma de la
respuesta.
