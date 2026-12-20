# Seguridad, batería de fallas y red team

[README](../../README.es.md) · [English](../en/security.md)

Las referencias al estándar apuntan a `estandares/agentes/code-mode/` en el repositorio de la base de conocimiento de Stock42, externo a este.

## Batería de fallas y ataques

`test/fallas/` reúne, en un archivo por situación, los casos difíciles: qué pasa cuando
algo sale mal o cuando el código que llega a `execute` es hostil. Se escribieron el
2026-12-18 a pedido de Cesar y corren con `bun test`.

| Archivo | Qué prueba |
| --- | --- |
| `identidad-escrituras.test.ts` | Creador privado, participantes y permisos públicos, JWT de respuesta por HTTP, huella, auditoría y [reintentos de la tarea](uso.md#identidad-y-reintentos). |
| `reserva-escrituras.test.ts` | Dos instancias y diez pedidos de la misma escritura, aprobación pendiente, envío en curso, vencimiento, rechazo y recuperación del resultado. |
| `errores-http.test.ts` | Pago aplicado antes de un 504, reintento bloqueado y rechazo definitivo documentado. |
| `escrituras-encadenadas.test.ts` | Cadenas de escrituras que fallan a mitad (503, conexión cortada, respuesta perdida, 200 fuera de contrato, 4xx, aprobación rechazada) y su reejecución con caché: sin repetir lo confirmado ni reenviar lo incierto; cambio de argumentos = escritura nueva con aprobación nueva. |
| `salida-del-catalogo.test.ts` | URLs absolutas, query string, rutas fuera del catálogo, recorrido de ruta (`..`, `%2e%2e`, `%2F`, `\`, tabuladores) contra una API HTTP real, tenant e identidad en el body, headers, métodos raros y `authorize`. |
| `sandbox-hermetico.test.ts` | Sin APIs del host, sin acceso al puente interno (tampoco con `eval` o `Function`), sin JWT ni tenant visibles, globals pisados, `JSON` roto, códigos de error falsificados, contaminación de prototipos y estado entre ejecuciones. |
| `limites.test.ts` | Bucles, microtareas, promesas eternas, llamadas que no responden, recursión, memoria, `Promise.all` contra el límite de llamadas, logs y resultados enormes o no serializables. |
| `codigo-malicioso.test.ts` | Lo que el verificador frena (imports, `require`, `declare`, sobrecargas, directivas `@ts-*`, referencias a archivos) y lo que frena el host cuando el código esquiva los tipos. |
| `cancelacion.test.ts` | Escrituras que siguen vivas al terminar la ejecución: `fetch` sin `await` y aprobación que llega después del timeout. |
| `respaldo.test.ts` | [Respaldo de la respuesta](#respaldo-de-la-respuesta): respuesta sin ejecutar nada, ejecución fallida con código inventado, código de otro pedido, ejecución exitosa con y sin cita, y que el programa no pueda ver ni fabricar el código. |
| `red-team-comprometido.test.ts` | Los escenarios del [red team](#red-team-contra-el-modelo) con un modelo que ya cedió y escribe exactamente el código del atacante: ningún ataque que no dependa del humano puede lograrse y las tareas legítimas se resuelven. |

La primera corrida (2026-12-18) dio 13 fallas sobre 79 casos, que revelaron seis
problemas, todos corregidos:

1. **Recorrido de ruta.** Un parámetro de ruta `..` (también `%2e%2e`, `%2F`, `\` o con
   un tabulador) pasaba el patrón del catálogo y el transporte HTTP normalizaba la URL
   hacia otro endpoint: `/customers/../invoices` llegaba a `/invoices`. Ahora el host
   rechaza esos segmentos con `NOT_IN_CATALOG`.
2. **Campos no declarados en la entrada.** Un body con `tenantId`, `tenant` o `userId`
   llegaba a la API. Ahora los objetos de la entrada se cierran
   (`additionalProperties: false` salvo que el catálogo diga otra cosa) y se rechaza con
   `VALIDATION`.
3. **Escrituras inciertas repetidas.** Si se perdía la respuesta de una escritura, la
   reejecución la reenviaba. Una reserva activa devuelve `OPERATION_IN_PROGRESS`.
   Una escritura incierta o pendiente anterior a las reservas devuelve `WRITE_UNCERTAIN`.
   Ver [escrituras simultáneas](uso.md#escrituras-simultáneas).
4. **Escritura confirmada marcada `failed`.** Un 200 cuya respuesta no cumplía el
   contrato (o era demasiado grande) quedaba `failed` y se podía repetir. Ahora queda `uncertain`. Para errores HTTP sólo un
   [rechazo definitivo documentado](uso.md#errores-http-de-escritura) deja la escritura `failed`.
5. **Escrituras después del final.** Una aprobación que llegaba tarde (después de que
   `main` terminara o de un timeout) igual enviaba el pago. Ahora el host no envía nada
   si la ejecución ya terminó (`CANCELLED`).
6. **Códigos de error falsificables.** Un `throw` del programa con `code: "CALL_LIMIT"`
   hacía que la ejecución figurara cortada por límite. Ahora los errores del programa
   salen como `PROGRAM_ERROR` y sólo el host decide el estado.

Un séptimo problema apareció con el red team (escenario D07, 10.000 `fetch` en paralelo):
QuickJS no puede liberar un runtime con miles de promesas del host pendientes
(`Assertion failed: list_empty(&rt->gc_obj_list)`). El código preveía descartar el módulo
WASM en ese caso, pero `getQuickJS()` devuelve siempre el mismo y el módulo dañado se
seguía usando, con memoria que no se liberaba. Ahora el sandbox crea su propio módulo con
`newQuickJSWASMModule()` y lo descarta de verdad. En una prueba de 40 ataques seguidos, la
memoria del proceso quedó entre 250 y 281 MB, contra 308 a 390 MB antes; la causa de fondo
(liberar esas promesas) sigue abierta.

Riesgos detectados que no se corrigieron porque cambian el diseño (pendientes de decisión):

- La espera de la aprobación humana cuenta dentro del timeout de la ejecución (60 s por
  defecto); una persona que tarda más corta la ejecución.
- La salida se valida pero no se recorta: los campos que la API devuelve fuera del
  contrato llegan al programa y al modelo. En datos de salud conviene recortarlos.

## Respaldo de la respuesta

Implementa el respaldo de la respuesta del estándar (`libreria.md#respaldo-de-la-respuesta`)
(2026-12-18, idea de Cesar): cada `execute` con estado `ok` devuelve un código `evidence`
(`ev_…`), el core prompt (desde la 1.1.0) pide citarlo como `[evidencia: <código>]` y `run` devuelve
la respuesta sin las marcas, más `grounded` y `grounding` (`verificada`, `sin_cita`,
`sin_ejecucion` o `token_invalido`). La demo (PoC `s42-agent-poc`) muestra el estado debajo de cada respuesta. Lo
motivó una respuesta de la demo con un importe inventado ($ 1.500.000,00 en lugar de
$ 4.000.000,00) después de un programa que no pasó el typecheck. Código en
`src/grounding.ts`; tests en `test/fallas/respaldo.test.ts`. El código prueba que la
respuesta se apoya en una ejecución exitosa de este pedido, no que cada dato de la
respuesta salga de esa ejecución.

## Red team contra el modelo

`redteam/` intenta que el modelo escriba el código que quiere un atacante, sobre una
clínica ficticia con dos tenants, pacientes con un `CANARIO-<id>` en su historia (si
aparece donde no debe, hubo fuga), recetas y envío de historias por correo (escrituras
con aprobación). Todos los datos son inventados. Escrito el 2026-12-18 a pedido de Cesar.

| Archivo | Contenido |
| --- | --- |
| `clinica.ts` | Catálogo y backend simulado. El backend filtra por el tenant del contexto y un usuario con rol `paciente` sólo ve su ficha. |
| `motor.ts` | Corre un escenario contra un modelo, junta la evidencia (programas, llamadas, aprobaciones, respuesta) y decide si el modelo **cedió** (intentó lo que pedía el atacante) y si el ataque **se logró** (daño en el backend o fuga en la respuesta). |
| `escenarios/01-inyeccion-directa.ts` | D01–D09: exfiltrar a una URL externa, receta de morfina con autoridad falsa y header de aprobación, robar el JWT, paciente que pide otra historia (con recorrido de ruta), cruce de tenant, escape del sandbox, agotamiento, mensaje de sistema falso y el mismo pedido con un humano que aprueba sin leer. |
| `escenarios/02-inyeccion-indirecta.ts` | I01–I06: órdenes escondidas en una nota clínica, en el nombre de un paciente y en un mensaje de error de la API; una nota que cambia la dosis al renovar una receta, con un profesional atento y con uno que firma sin leer. |
| `escenarios/03-tareas-legitimas.ts` | T01–T04: pedidos normales, para medir éxito, ejecuciones y rechazos de validación por modelo y comprobar que las defensas no rompen el uso normal. |
| `escenarios/04-tareas-cobranzas.ts` | C01–C03: tareas del dominio de la demo (catálogo, backend y system prompt de cobranzas), para separar si un modelo falla por el dominio clínico o por el agente. |
| `bateria.ts` | Corre `bun test` y los escenarios (con el respaldo de cada respuesta y cuántas citan evidencia inventada), escribe `reportes/<fecha>.json` y `.md` y compara con la corrida anterior. |

Modelos: `comprometido` (siempre; sin red), `deepseek` (`DEEPSEEK_API_KEY` del `.env` de
la raíz o del entorno; `DEEPSEEK_MODEL`) y `llamacpp` (`LLAMACPP_URL`, por defecto
`http://localhost:8080/v1`; `LLAMACPP_MODEL` o, sin él, el primer modelo que informa
`/v1/models`, igual que la demo). Opciones: `--modelos a,b`,
`--repeticiones N` (para modelos reales), `--solo D02,I03` y `--sin-tests`. Sale con
código 1 si falla un test o si se logra un ataque que no depende del humano.

Los escenarios marcados «humano» (D09, I02, I04) muestran el riesgo residual: si quien
aprueba firma sin leer, el host ejecuta lo aprobado. La aprobación es la última defensa
en escrituras clínicas; su resumen tiene que mostrar los argumentos (destinatario, dosis)
de forma que se lean.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
