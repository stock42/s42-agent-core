# Uso y API

[README](../../README.es.md) · [English](../en/usage.md)

Las referencias al estándar apuntan a `estandares/agentes/code-mode/` en el repositorio de la base de conocimiento de Stock42, externo a este.

## Uso

Ejemplos completos y ejecutables en [`examples/`](../../examples) (ver el
[README](../../README.es.md#ejemplos)).

`loadFunctions` acepta `file://./ruta.json` (relativa al directorio de trabajo), una ruta o
directamente un array de entradas del catálogo. Sin `storage`, la librería usa
`sqliteStorage()` (archivo SQLite con `bun:sqlite`; `{ path: ":memory:" }` para pruebas); la
alternativa es `mongoStorage({ uri, dbName })`, que requiere instalar `mongodb`. Sin
`transport`, usa `httpTransport()`. Para probar sin red,
`memoryBackend({ "GET /ruta/:id": handler })` simula la API y `reply(status, data)` arma
respuestas con estado explícito. Dentro de `execute`, el programa declara
`async function main()` y devuelve `{ output, err }`; el resultado de la ejecución trae ese
valor en `result.output`, más `completed` (cada `fetch`) y, si salió bien, `evidence`.

```ts
import { agentCore, loadFunctions, deepseek } from "s42-agent-core"

const myAgent = new agentCore({
  name: "Agente de cobranzas",
  version: "0.0.1",
  functionsMap: loadFunctions("file://./functionsmap.json"),
  limits: { timeoutMs: 60_000, maxValidationAttempts: 5 }, // sobrescriben los globales
  debug: { dir: "./debug/agent-code" },
  approve: async (req) => preguntarAlUsuario(req),        // escrituras con requires_approval
  eventStream: { url: process.env.REDIS_URL },            // opcional: monitoreo en Redis Streams
})

const result = await myAgent.run({
  llm: deepseek({ apiKey: process.env.DEEPSEEK_API_KEY }),
  system_prompting: "Eres un agente experto...",
  user_prompting: "¿Quiénes deben más de un millón?",
  user_jwt: jwtDelUsuario, // lo usa el host; el programa nunca lo ve
  onEvent: (event) => socket.send(JSON.stringify(event)),
})
// result: { requestId, status, answer, runIds, turns, grounded, grounding }
```

`run` acepta además `context` (datos que se agregan al pedido del usuario), `history`
(mensajes previos `user`/`assistant` para continuar un chat), `conversation_id`, `chat`,
`task_id`, `operation_id` y `signal` (`AbortSignal`). `status` es `ok`,
`blocked` (no logró un programa válido en los intentos permitidos), `error` o `max_turns`.

Nivel bajo, sin el ciclo con el LLM: `new AgentRuntime(config)`, `runtime.createSession()`,
`runtime.explore(session, { queries })` y `runtime.execute(session, { source })`.

Límites globales para todos los agentes del proceso:

```ts
agentCore.defaults({ limits: { timeoutMs: 60_000, maxValidationAttempts: 5, memoryMb: 64, maxFetchCalls: 200 } })
```

## Identidad y reintentos

La aplicación autentica cada mensaje y cada respuesta de aprobación. El host lee la
identidad de los JWT ya validados con `resolveIdentity` o el decodificador por defecto.
La aplicación también aporta los datos de la conversación desde su propio registro.
Nunca debe aceptar del modelo ni del cuerpo de un mensaje la identidad, el creador,
la lista de participantes o los identificadores internos de tarea y operación.

Al llamar a `run`, enviar `user_jwt`, `conversation_id` y el `chat` correspondiente.

| Chat | Datos de `chat` | Quién puede aprobar |
| --- | --- | --- |
| Privado | `{ visibility: "private", tenantId, creatorId }` | Sólo el creador, también si otro usuario es administrador. |
| Público | `{ visibility: "public", tenantId, participantIds }` | Un participante del mismo tenant con permiso explícito de aprobación. |

El runtime comprueba al remitente al crear la sesión. Un chat inválido o ajeno produce
`CHAT_FORBIDDEN` antes de consultar al modelo. Sin `chat` se asume un ámbito privado
individual del remitente. Para un chat existente pasar siempre los datos registrados.
Toda escritura exige JWT, usuario y tenant. La API de destino sigue autorizando por recurso.

`authorize(identity, entry, action)` recibe `"request"` al explorar y llamar, o
`"approve"` al comprobar al aprobador. En un chat público la aprobación exige que
`authorize` devuelva `true`. Al responder, el integrador comprueba que la decisión
corresponde al `approvalId` y la huella mostrados y que la pertenencia sigue vigente.

```ts
const approve: Approver = async (req) => {
  const respuesta = await esperarRespuestaAutenticada(req)
  if (!respuesta.aprobada) return false
  return { approved: true, jwt: respuesta.jwt }
}
```

**Cambio incompatible.** El antiguo `true` sin JWT se rechaza. El JWT de respuesta,
incluso si el creador renovó su sesión, se usa sólo en la llamada aprobada. Las otras
llamadas conservan la identidad de quien envió el mensaje. La huella cubre la ruta
concreta y los argumentos. Un cambio requiere otra aprobación. La auditoría de la
llamada guarda `operation`, `requestedBy`, `approvedBy` y `executedBy` en `audit`
(JSON en SQLite, objeto en MongoDB). Las credenciales quedan fuera del registro.

Mostrá al aprobador el `summary` recibido en `approve` como texto completo. Incluye
método, ruta concreta, versión, servicio, tenant, solicitante y los argumentos
sin recortes. Si no hay cuerpo, lo indica expresamente. La interfaz puede mostrar
campos decisivos de `args` por separado. La huella vincula el texto y los datos
con la operación. El evento `approval.required` sólo anuncia el título en `summary`
y no sirve para decidir la aprobación.

### Cancelar un pedido

Pasá `signal` a `run` o a `createSession`. El agente la propaga al modelo, el
sandbox, el aprobador (`req.signal`) y el transporte. Una cancelación devuelve
`status: "cancelled"`. Si la llamada todavía no se envió, la aprobación pendiente
o aceptada queda `cancelled` y se libera la reserva. Una respuesta tardía no la reactiva.

Una vez despachada la llamada, la aprobación queda `used`. Si se cancela sin recibir
confirmación, la escritura queda `uncertain` y el agente indica que hay que verificar
el resultado. Cancelar el pedido no revierte las operaciones ya realizadas.

### Continuar una tarea

- Cada `run` inicia una tarea nueva por defecto. Para reintentar entre mensajes,
  conservar `conversation_id`, `task_id` y, si se especificó, `operation_id`.
  La API de bajo nivel usa `conversationId`, `taskId`, `operationId` y `jwt`.
- Una nueva orden idéntica requiere una tarea nueva u otro `operation_id`. Dentro de un
  programa se distinguen las llamadas idénticas por orden de aparición. Al reejecutar
  el programa completo se recuperan en ese orden. El destino y los argumentos también
  forman parte de la clave.
- Configurar `agentId` (por defecto `name`) y un `serviceId` estable por destino.
  El adaptador de la entrada tiene prioridad con `adapter.serviceId` o una huella de
  `adapter.baseUrl`. En su ausencia se usa `serviceId` de la configuración del agente,
  luego el del transporte y finalmente `default`.
- En público la clave es común a la tarea del tenant, independientemente del participante.
  Por defecto, sólo el ejecutor original recupera el resultado. Para habilitar a otro
  participante, implementar `authorizeCachedWrite` con el JWT actual y comprobar el permiso
  sobre el recurso de `operation.path`. La denegación impide la entrega y el reenvío.
  Ver el [ejemplo de reembolso](../../examples/02-write-with-approval.ts).
- SQLite agrega columnas al iniciar. Los drivers propios deben implementar
  `hasLegacyWrite`, conservar `audit` y registrar el aprobador en `approvalResolve`.
  Una coincidencia con una clave anterior confirmada, pendiente o incierta devuelve
  `LEGACY_WRITE_UNSCOPED`. Un resultado incompatible con el contrato actual devuelve
  `WRITE_CONTRACT_CHANGED`. Conciliar con el backend antes de volver a ordenar la operación.

### Escrituras simultáneas

Con todas las instancias actualizadas y conectadas a la misma base, sólo una reserva la
clave antes de pedir aprobación o enviar. Las demás reciben `OPERATION_IN_PROGRESS`
en `result.err.code` de `execute` sin esperar. El agente informa que la operación sigue
en curso. Después de la confirmación, el reintento autorizado recupera el resultado.

SQLite y MongoDB mantienen una fila o documento por clave en `code_write_operations`
y conservan los intentos en `code_run_calls`. Los drivers propios deben implementar
`reserveWrite` con exclusión atómica por clave y `transitionWrite` verificando el
`callId` titular y el estado anterior. La espera humana queda fuera de la transacción.

- Una reserva en `awaiting_approval` puede reemplazarse al vencer la aprobación.
  Un rechazo (`rejected`) o fallo (`failed`) permite otro intento.
- La reserva en `executing` no vence. Si el proceso cae, primero comprobá que se
  detuvo y consultá el backend con la misma clave de idempotencia. Conciliá la
  reserva y el intento antes de habilitar otro envío. Si el efecto sigue sin
  conocerse, mantené la operación bloqueada en `uncertain` (`WRITE_UNCERTAIN`).
- Una operación `confirmed` sin resultado recuperable también queda bloqueada.

### Errores HTTP de escritura

Todo `5xx` y todo `4xx` sin garantía de rechazo deja la operación en `uncertain`.
El primer `WRITE_UNCERTAIN` conserva el código HTTP en `result.err.status`. Un nuevo
intento de la misma operación se detiene antes de aprobar o enviar. Consultá al
servicio con la clave de idempotencia original de `code_run_calls` para conciliar
el efecto. El envío de la cabecera por sí solo no garantiza deduplicación.

Si un endpoint garantiza que determinados `4xx` se producen antes de cualquier
cambio, declaralos en el adaptador privado, por ejemplo
`adapter: { definitiveRejectionStatuses: [422] }`. Sólo esos rechazos quedan en
`failed` y permiten reintentar. Las lecturas conservan `API_ERROR`.
Los drivers propios deben revisar también los antiguos `failed` con error HTTP en
`unresolvedWrite` y `hasLegacyWrite`, excluyendo sólo los rechazos garantizados.

## Prompts en tres capas

El mensaje de sistema se arma con el **system prompt del proyecto** (`system_prompting`:
dominio, tono, reglas) seguido del **core prompt** de la librería (`src/prompts.ts`:
cómo usar `explore`, `execute` y `fetch`). El **prompt del usuario final** va aparte.
El core se versiona con la librería (`CORE_PROMPT_VERSION`).

Cada ejecución guarda en la fila `start` de `code_runs`, y en el evento `run.start`, la
versión y el hash del core, el hash del system prompt del proyecto, el proveedor y el
modelo. Sólo hashes, nunca el texto. Sirve para comparar corridas de la batería entre
versiones del core, del prompt del proyecto o del modelo.

```ts
import { CORE_PROMPT_VERSION, CORE_PROMPT_HASH } from "s42-agent-core"
```

**Salida de emergencia:** `dangerouslyOverrideCorePrompt: "..."` en el constructor
reemplaza el core. La librería avisa al crear el agente y marca cada ejecución como core
modificado (`coreOverridden`, hash del texto usado y versión `<versión>+override`) en
`code_runs` y en los eventos `run.start` y `sandbox.call`. Lo normal es no usarlo: el
dominio va en `system_prompting`.

## Proveedores de modelo

Dos proveedores cerrados sobre el mismo cliente del SDK `openai`, que cambian el
`baseURL` (estándar, `libreria.md#proveedor-de-llm`):

```ts
import { deepseek, llamaCpp } from "s42-agent-core"

const ds = deepseek({
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: "deepseek-flash", // por defecto
  thinking: true,          // modo razonador; sin valor, el de la API (activado)
  reasoningEffort: "high", // "low" | "high" | "max"
})

// llama-server iniciado con --jinja y un modelo con soporte de herramientas
const local = llamaCpp({ baseURL: "http://localhost:8080/v1", model: "nombre-del-modelo" })
```

Con el modo razonador de DeepSeek, la librería reenvía el `reasoning_content` de las
vueltas anteriores, como exige la API cuando hay herramientas.

## Catálogo

Un mapa de endpoints en JSON (por ejemplo `fixtures/cobranzas/functionsmap.json`). Cada entrada tiene
`function_name`, descripción, método y ruta, modo `read`/`write`, `requires_approval`,
schemas de entrada y salida en JSON Schema, ejemplo, `tags` y versión. El adaptador
privado (servicio y forma de inyectar el tenant) nunca se muestra al modelo. Formato
completo en el estándar (`catalogo.md#formato-de-una-entrada`).

### Parámetros de ruta

Las plantillas usan segmentos de estilo Express como `/clientes/:id`. El modelo copia
la ruta exacta obtenida con `explore` y pasa los valores sin codificar en `params`.

```ts
await fetch("/clientes/:id", { method: "GET", params: { id: 123 } })
await fetch("/clientes/:id/facturas", {
  method: "GET", params: { id: 123 }, query: { estado: "pendiente" },
})
```

Cada `:nombre` requiere un número finito o un texto no vacío. El host valida los
nombres y codifica cada valor como un solo segmento. Los filtros de `query` y el
contenido de `body` mantienen sus contratos. El transporte recibe la ruta concreta
(`/clientes/123`) y los valores de `params` como texto. Las aprobaciones y la clave
de escritura incluyen el destino concreto.

**Migración incompatible.** Reemplazá `/{id}` por `/:id` en catálogos y claves de
`memoryBackend`. Actualizá los programas guardados para que usen `params`.
Se conserva la clave de escritura si coinciden el nombre del parámetro, la ruta
concreta y los demás componentes de la operación. Una ruta fija, por ejemplo
`/clientes/exportar`, se invoca por su plantilla propia. El host rechaza un ID que
genere esa ruta, incluso cuando la operación fija está oculta por permisos.

## Eventos

`onEvent` recibe eventos tipados con `requestId`, `runId` y `seq`: `run.start`,
`llm.request`, `explore.call`, `explore.result`, `llm.code`, `validation.error`,
`sandbox.call`, `sandbox.fetch`, `approval.required`, `sandbox.result`, `run.error` y
`run.end`. El callback no bloquea la ejecución, sus errores no la cortan y los eventos
nunca incluyen el JWT ni claves.

## Monitoreo: Redis Streams y monitor de consola

Con `eventStream`, cada evento se agrega con `XADD` al stream `s42:agents:events` (o el
que se indique), con el cliente Redis nativo de Bun. Es un stream y no pub/sub, así que un
lector que se desconecta retoma desde el último ID leído.

```bash
bun run monitor --url redis://localhost:6379             # sólo eventos nuevos
bun run monitor --url redis://localhost:6379 --from 0    # también la historia del stream
```

El monitor (`bin/s42-monitor.ts`) muestra al estilo de `htop` una fila por pedido: ID
acortado, agente, estado (iniciando, pensando, buscando herramientas, validando o
corrigiendo código, ejecutando código, esperando aprobación, terminado), tiempo,
vueltas con el LLM, exploraciones, ejecuciones, `fetch`, errores, CPU, memoria máxima y
el porcentaje del límite más usado. Debajo van los últimos eventos. Teclas: `q` salir,
`p` pausa, `c` limpiar terminados y `l` mostrar u ocultar eventos. La seguridad del acceso
(VPN, IP autorizada) queda fuera del script.

## Consumo por ejecución

Cada `execute` mide `cpuMs` (CPU dentro de QuickJS), `peakMemoryBytes`, `fetchCalls`,
`maxResponseBytes` y, en `limits`, la fracción usada de cada límite (1 es el límite). Se
guarda en la fila `end` de `code_runs` y viaja en el evento `sandbox.result`. El modelo no
lo recibe.

## Modo debug

Con `debug: { dir }`, la librería escribe `<runId>.ts` con cada programa ejecutado,
`<runId>.error.json` si terminó con error y `<requestId>.attempt-<n>.ts` y `.json` con
cada intento que no pasó la verificación y su diagnóstico.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
