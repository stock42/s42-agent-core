# Diseño, estado y pendientes

[README](../../README.es.md) · [English](../en/design.md)

Las referencias al estándar apuntan a `estandares/agentes/code-mode/` en el repositorio de la base de conocimiento de Stock42, externo a este.

## Estado de la implementación

| Módulo | Archivo | Estado |
| --- | --- | --- |
| Orquestador (`agentCore.run`, límites globales y por agente) | `src/agent.ts` | Hecho |
| Prompts en tres capas, con versión y hashes en `code_runs` y override de emergencia auditado | `src/prompts.ts` | Hecho |
| Proveedores `deepseek()` (con `thinking` y `reasoningEffort`) y `llamaCpp()` sobre el SDK de OpenAI | `src/llm/` | Probados contra un servidor simulado; el chat de DeepSeek se probó contra la API real antes del cambio al SDK |
| Catálogo en archivo JSON, JSON Schema → Zod y → TypeScript | `src/catalog/` | Hecho |
| Buscador | `src/catalog/catalog.ts` | Por palabras y filtros exactos; sin embeddings |
| Verificador (proyecto virtual, política, tipos estrictos, transpilación) | `src/verifier.ts` | Hecho |
| Sandbox QuickJS con límites de tiempo, memoria y llamadas, y medición de consumo | `src/sandbox.ts` | Hecho, en el mismo proceso |
| Puente `fetch` (catálogo, JWT y tenant, validación, aprobación, caché, acotado) | `src/runtime.ts` | Hecho |
| Aprobaciones con huella, vencimiento y un solo uso | `src/runtime.ts` | Aprobación sincrónica por callback `approve` |
| Registro `code_runs` (inicio y fin, con consumo), intentos, llamadas, aprobaciones | `src/storage/` | SQLite (`bun:sqlite`) por defecto y MongoDB opcional |
| Eventos `onEvent` con `requestId`, `runId` y `seq` | `src/events.ts` | Hecho |
| Publicación en Redis Streams | `src/events-redis.ts` | Hecho, probado contra Redis |
| Monitor de consola | `bin/s42-monitor.ts`, `src/monitor/` | Hecho |
| Modo debug | `src/runtime.ts` | Hecho |
| Transporte HTTP y backend simulado en memoria | `src/transport/` | Hecho |

## Decisiones tomadas en la POC

Son decisiones de implementación, no cambios al estándar.

- **TypeScript 6.0.3 para el verificador.** TypeScript 7 (versión `latest` el 2026-12-18)
  no expone la API del compilador en JavaScript (`createProgram`, `transpileModule`).
- **Alias de tipos por endpoint** (adoptados en el estándar 1.2 el 2026-12-18). Sin anotar
  la página, un bucle de paginación no compila en modo estricto (error TS7022). La guía
  que recibe el modelo lo indica.
- **Memoria máxima** muestreada desde el manejador de interrupción de QuickJS (cada ~2 ms)
  y entre tramos, con `computeMemoryUsage`. Es una medición aproximada.
- Valores no fijados por el estándar: `memoryMb` 64, `maxFetchCalls` 200,
  `maxResponseBytes` 1 MB, `maxResultBytes` 16 KB, `maxLlmTurns` 20, vencimiento de
  aprobaciones 5 minutos. Headers `x-tenant-id` y `x-user-id` (configurables).
- La identidad se lee del payload del JWT (`sub`, `tenant`, `roles`) sin verificar la
  firma, porque la API del agente ya lo validó; se puede reemplazar con `resolveIdentity`.
- `authorize(identity, entry)` filtra `explore` y cada `fetch`; por defecto permite todo
  el catálogo.
- OCR, visión y búsqueda web no son parte de la librería (estándar 1.2). OCR y visión están
  en la ingesta de documentos (`estandares/ingesta/documentos/`) y la
  búsqueda web en su propio documento (`estandares/busqueda-web/`).

## Comparación con proyectos parecidos

Según las páginas de cada proyecto consultadas el 2026-12-18:

| Proyecto | Qué hace | Qué agrega s42-agent-core |
| --- | --- | --- |
| [Code Mode de Cloudflare](https://blog.cloudflare.com/code-mode-mcp/) | Presenta herramientas MCP como una API TypeScript que el modelo programa, y corre el código en un sandbox. Es la referencia de diseño del estándar. | Corre en cualquier servidor con Bun y QuickJS, sin depender de Cloudflare. |
| [UTCP Code-Mode](https://github.com/universal-tool-calling-protocol/code-mode) | Librería abierta para que un agente llame herramientas MCP y UTCP escribiendo código TypeScript, con interfaces generadas y búsqueda de herramientas. Ejecuta en sandbox de VM de Node.js. | Credenciales y tenant inyectados por el host, aprobación de escrituras con huella, caché idempotente de escrituras y registro de cada ejecución. Su página no menciona aprobaciones humanas. |
| [TanStack AI](https://tanstack.com/ai/latest/docs/getting-started/overview) | SDK TypeScript para chat con streaming y herramientas, con adaptadores por proveedor y aprobación de llamadas a herramientas. | El modelo no llama herramientas una por una: escribe un programa verificado que las combina. |
| [AI SDK de Vercel](https://ai-sdk.dev/docs/introduction) | SDK TypeScript para llamar modelos de muchos proveedores, con herramientas y streaming. | Lo mismo que frente a TanStack AI, más el registro y el monitoreo de cada ejecución. |

Lo propio de esta librería es el conjunto: JWT y tenant inyectados por el host,
aprobación de escrituras atada al contenido, reintentos con caché idempotente y
auditoría completa en `code_runs`.

## Pendiente

- Probar `deepseek()` sobre el SDK de OpenAI contra la API real.
- Worker de Bun para el sandbox (hoy corre en el proceso del host).
- Búsqueda semántica con `sqlite-vec` y drivers de catálogo HTTP, MongoDB y Qdrant.
- Aprobación asíncrona (pedido pendiente que se retoma en otra llamada) y recuperación
  de escrituras `pending`/`uncertain` tras una caída.
- Fijación de versión del catálogo por tarea y `CONTRACT_CHANGED`.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
