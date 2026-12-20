# s42-agent-core

[English](README.md) · **Español**

Librería TypeScript para [Bun](https://bun.sh) que implementa agentes con **Code Mode**: en
lugar de recibir decenas de herramientas, el modelo ve sólo dos (`explore` y `execute`) y
escribe un programa TypeScript que combina los endpoints de tu API. La librería lo verifica
con tipos estrictos, lo ejecuta en un sandbox QuickJS y le pasa al programa un único `fetch`
interceptado por el host, que agrega el JWT y el tenant sin que el modelo los vea.

Implementa el estándar de agentes con Code Mode 1.2 de Stock42. Versión 0.1.0, prueba de
concepto (creada el 2026-12-18): todavía no está publicada en ningún registry.

## Qué resuelve

Un agente con muchas herramientas suele recibir todas sus definiciones en el contexto y
hacer una llamada por vez. Con esta librería:

1. Con `explore` el modelo descubre en un catálogo los endpoints que necesita, con sus tipos.
2. Escribe un **programa TypeScript** que los combina (paginar, filtrar, cruzar datos,
   escribir) y lo envía con `execute`.
3. La librería lo verifica con **TypeScript estricto**, lo ejecuta en **QuickJS**
   (WebAssembly, sin red, archivos ni entorno) y devuelve un resultado estructurado.

## Ventajas

- **Credenciales fuera del alcance del modelo.** El host agrega el JWT, el usuario y el
  tenant a cada llamada. El programa nunca los ve y sólo puede llamar a los endpoints del
  catálogo.
- **Errores de forma antes de llamar a la API.** Los tipos `<Nombre>Input` y
  `<Nombre>Output` de cada endpoint se generan desde los JSON Schema del catálogo, así que
  un campo mal escrito falla al compilar en lugar de ir y volver contra la API.
- **Escrituras con aprobación.** Una escritura marcada `requires_approval` se detiene y
  queda atada a una huella SHA-256 del contenido exacto. La aprobación vence y sirve una
  sola vez.
- **Aprobación en chats privados y públicos.** En privado sólo aprueba el creador.
  En público puede aprobar otro participante autorizado del mismo tenant. La escritura
  usa el JWT de quien responde.
- **Reintentos de una tarea.** El host distingue órdenes iguales y valida el acceso
  a resultados confirmados. Ver [identidad y reintentos](docs/es/uso.md#identidad-y-reintentos).
- **Respaldo de la respuesta.** Cada ejecución exitosa recibe un código de evidencia que el
  modelo cita; `run` informa si la respuesta se apoya en una ejecución real (`grounded`).
- **Auditoría completa.** `code_runs` guarda dos filas por ejecución (inicio y fin), con
  el código exacto, los contratos usados, cada `fetch`, las aprobaciones, el resultado y
  el consumo.
- **Observable en vivo.** Eventos tipados (`onEvent`), publicación opcional en Redis
  Streams y un monitor de consola al estilo de `htop`.
- **Sin servicios obligatorios.** SQLite (`bun:sqlite`) por defecto, MongoDB opcional y
  catálogo en un archivo JSON o en memoria.

## Instalación

TypeScript sin build, sólo para Bun (`engines.bun` `>=1.4.5`); Node no está soportado. El
paquete publica `src/` tal cual: `exports` y `types` apuntan a `src/index.ts` y Bun lo
ejecuta directamente. `mongodb` es una dependencia par opcional: sólo hace falta para
`mongoStorage`, que la carga con `import()` dinámico.

```bash
bun add s42-agent-core      # cuando esté publicada; hoy, con file: o desde git
bun add mongodb             # sólo si se usa mongoStorage
```

## Inicio rápido

```ts
import { agentCore, deepseek, loadFunctions } from "s42-agent-core"

const agent = new agentCore({
  name: "Agente de cobranzas",
  version: "1.0.0",
  functionsMap: loadFunctions("file://./functionsmap.json"), // catálogo de endpoints
  approve: async (req) => {
    const respuesta = await esperarRespuestaAutenticada(req)
    return respuesta.aprobada ? { approved: true, jwt: respuesta.jwt } : false
  },
})

const result = await agent.run({
  llm: deepseek({ apiKey: process.env.DEEPSEEK_API_KEY }),
  system_prompting: "Sos un agente de cobranzas. Respondé breve.",
  user_prompting: "¿Quiénes deben más de un millón?",
  user_jwt: jwtDelUsuario, // lo usa el host; el programa nunca lo ve
})

console.log(result.answer, result.grounded)
```

## Ejemplos

Cortos, con datos ficticios y backend en memoria. Usan DeepSeek si hay `DEEPSEEK_API_KEY`,
llama.cpp si hay `LLAMACPP_URL` y, si no, un proveedor guionado: corren sin red.

| Ejemplo | Qué muestra |
| --- | --- |
| [`01-basic.ts`](examples/01-basic.ts) | Catálogo de dos endpoints, `memoryBackend` y una pregunta. |
| [`02-write-with-approval.ts`](examples/02-write-with-approval.ts) | Escritura con `requires_approval`, callback `approve` y caché idempotente al reintentar. |
| [`03-grounding.ts`](examples/03-grounding.ts) | Los cuatro estados del respaldo de la respuesta. |
| [`04-events-and-storage.ts`](examples/04-events-and-storage.ts) | Eventos en vivo, modo debug y consulta de `code_runs` en SQLite. |

```bash
bun examples/01-basic.ts
```

## Documentación

- [Uso y API](docs/es/uso.md): opciones de `agentCore` y `run`, prompts en tres capas,
  proveedores (`deepseek`, `llamaCpp`), catálogo, eventos, Redis Streams y monitor,
  consumo y modo debug.
- [Seguridad](docs/es/seguridad.md): batería de fallas y ataques, respaldo de la respuesta,
  red team contra el modelo y riesgos abiertos.
- [Diseño](docs/es/diseno.md): estado de cada módulo, decisiones de la POC, comparación con
  proyectos parecidos y pendientes.
- [CHANGELOG.md](CHANGELOG.md).

## Desarrollo

Las reglas de trabajo del repositorio están en [AGENTS.md](AGENTS.md).

```bash
bun install
bun test          # incluye la batería de fallas y ataques; MongoDB y Redis reales con S42_TEST_MONGODB_URI y S42_TEST_REDIS_URL
bun run bateria   # tests + red team con los modelos disponibles y reporte en reportes/
bun run typecheck
bun run monitor   # monitor de consola de los eventos en Redis Streams
```

## Licencia

[MIT](LICENSE) © 2026 César Casas / Stock42.

## Agente de prueba

El agente de prueba con UI web (chat de cobranzas para el celular, puerto 4242) es un
proyecto aparte desde el 2026-12-19: `poc/s42-agent-poc` en el repositorio de la base de
conocimiento de Stock42 (externo a este), y usa esta librería como dependencia local. El
catálogo y el backend simulado de cobranzas quedan acá como fixture de los tests y de la
batería, en `fixtures/cobranzas/`.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
