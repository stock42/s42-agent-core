# Changelog

## 2026-12-20

- Se inicia el historial de Git de `main` con un único commit de la versión 0.1.0.
- La carpeta local `auditoria/` queda fuera de Git y del paquete distribuible.

## 2026-12-19

### M01 · Plantillas estilo Express y parámetros de ruta separados

- Cambio incompatible en el catálogo y en `fetch`. Los programas usan la plantilla
  literal `/clientes/:id` y pasan `params: { id: 123 }`. El host valida y codifica
  los segmentos, y conserva la identidad de escrituras con igual destino concreto.
- Se verifica el contrato exacto explorado y autorizado. Se rechazan parámetros que
  produzcan otra ruta del catálogo. El orden de las entradas deja de decidir el contrato.
- Se actualizan las firmas TypeScript, el prompt 1.2.0, el transporte en memoria,
  los ejemplos, los catálogos de prueba y las guías de migración.

### A05 · Cancelación del pedido hasta el transporte

- `run` y `createSession` propagan la cancelación al ciclo del modelo, el sandbox,
  el aprobador y el transporte. El resultado de un pedido cancelado es `cancelled`.
- Una cancelación previa al envío libera la reserva sin consumir la aprobación.
  Si la escritura salió y no hay confirmación, queda `uncertain` para conciliación.
- Se prueba la cancelación antes de las herramientas, al aprobar, al registrar la
  llamada, tras despacharla y durante una espera dentro del sandbox.

### A04 · Detalle completo de la aprobación

- El resumen enviado a `approve` y guardado en auditoría incluye el destino,
  versión, servicio, tenant, solicitante y argumentos sin el corte de 500 caracteres.
  La huella protege los datos y el texto presentado. El evento `approval.required`
  conserva sólo el título en `summary`.
- Se comprueban argumentos largos, operaciones sin cuerpo y cambios en el resumen.

### A03 · Reintentos tras errores HTTP ambiguos

- Los 5xx y los 4xx sin garantía de rechazo devuelven `WRITE_UNCERTAIN` y bloquean
  el reenvío. El adaptador privado admite `definitiveRejectionStatuses` para los
  4xx que el contrato garantiza que preceden a todo cambio.
- SQLite y MongoDB comprueban también los fallos HTTP históricos. El prompt 1.1.3
  indica que se debe informar la incertidumbre y verificar el resultado.
- Se prueba un pago registrado antes de un 504, el reintento de un rechazo
  documentado y el tratamiento de fallos anteriores a la actualización.

### A02 · Reserva atómica de escrituras concurrentes

- SQLite y MongoDB reservan cada operación antes de solicitar aprobación o enviarla.
  Los pedidos simultáneos reciben `OPERATION_IN_PROGRESS` sin esperar. El prompt
  1.1.2 indica al agente que informe el estado y termine sin reintentar.
- Los drivers propios deben implementar `reserveWrite` y `transitionWrite`.
  El historial de llamadas se conserva por separado. Una aprobación vencida
  puede reemplazarse y una escritura en ejecución requiere conciliación si el proceso cae.
- Se agrega una prueba compartida para dos instancias y diez pedidos simultáneos,
  además de casos de rechazo, cancelación, escritura sin aprobación y caché.

### A01 · Identidad de los chats, aprobaciones y reintentos

- En privado sólo participa y aprueba el creador. En público el host comprueba
  pertenencia al tenant y al chat y exige permiso explícito para aprobar.
- Cambia `approve`. Una respuesta positiva devuelve `{ approved: true, jwt }` con el
  JWT validado de quien respondió. La llamada aprobada usa esa identidad. Se registran
  solicitante, aprobador, ejecutor y ruta concreta en SQLite y MongoDB.
- La clave de escritura distingue tenant, agente, servicio, conversación, tarea y
  operación. Para reintentar entre pedidos se conserva `task_id`. Se verifica el acceso
  a los resultados y se detectan claves anteriores que requieren conciliación.
- Se actualizan las guías, el ejemplo de reembolso y las pruebas de permisos,
  credenciales por HTTP, aislamiento y reintentos.

### `private: false`

- `package.json` pasa a `"private": false`: el paquete ya se puede publicar. Todavía no se
  publicó en ningún registry. Pedido de Cesar.

### Documentación bilingüe, ejemplos y licencia MIT

- `README.md` pasa a inglés (entrada del paquete) y `README.es.md` es la versión en
  español, con enlace cruzado. El detalle del README anterior se reparte, sin perder
  contenido, en `docs/es/` (`uso.md`, `seguridad.md`, `diseno.md`) y su traducción en
  `docs/en/` (`usage.md`, `security.md`, `design.md`). Se agregan opciones de `run`
  (`context`, `history`, `conversation_id`, `signal`), los estados de `run` y la forma de
  `result.output`. Los enlaces a la base de conocimiento (externa al repositorio) pasan a
  rutas en texto. Crédito «Powered by César Casas / Stock42» con enlaces a cesarcasas.com y
  stock42.com al pie de cada documento.
- `examples/` con cuatro ejemplos ejecutables con Bun, datos ficticios y backend en
  memoria: `01-basic.ts`, `02-write-with-approval.ts`, `03-grounding.ts` y
  `04-events-and-storage.ts`, más `shared.ts`. Usan DeepSeek o llama.cpp si están
  configurados en el entorno y, si no, un proveedor guionado, así corren sin red. Importan
  `s42-agent-core` por nombre (autorreferencia del paquete) y entran en el `typecheck`.
- Licencia MIT: `LICENSE` y `license` en `package.json`. `files` suma `examples`, `docs`,
  `README.es.md` y `LICENSE`. Pedido de Cesar.

### Paquete listo para publicar en TypeScript, sólo para Bun

- `package.json`: `types` y `exports` a `./src/index.ts` (sin build), `engines.bun`
  `>=1.4.5`, `files` (`src`, `bin`, `README.md`, `CHANGELOG.md`: no se publican tests,
  batería, reportes, datos ni debug), `repository`, `homepage`, `author` y `description`.
  `mongodb` pasa a dependencia par opcional (queda en `devDependencies` para los tests):
  `mongoStorage` ya la cargaba con `import()` dinámico. Se mantienen `private: true` y el
  nombre `s42-agent-core`; falta decidir licencia y registry. README con la sección de
  instalación. Decisión de Cesar: TS sin build, sólo Bun.

### La demo sale de la librería

- El agente de prueba con UI web (`examples/demo-server.ts`, `examples/demo-ui.html`) pasa a
  la base de conocimiento como PoC propia (`poc/s42-agent-poc`, externa a este
  repositorio), que usa la librería como dependencia local. Se quita el script `demo`.
- El catálogo y el backend simulado de cobranzas, que usan los tests y la batería, pasan
  de `examples/` a `fixtures/cobranzas/`; se actualizan los imports y el `tsconfig.json`.
  La PoC tiene su propia copia.
- `package.json` expone el entry con `exports` (`./src/index.ts`) para importarla como
  `s42-agent-core`. Pedido de Cesar.

### Core prompt 1.1.1

- `CORE_PROMPT_VERSION` sube de 1.1.0 a 1.1.1: el renombre a `s42-agent-core` cambió el
  encabezado del core prompt y, con él, `CORE_PROMPT_HASH`. Así la versión vuelve a
  identificar el texto exacto al comparar corridas. Aprobado por Cesar.

### Nombre `s42-agent-core`

- El paquete (`name` de `package.json`), el README y las referencias del código, la demo,
  la batería y `AGENTS.md` pasan a `s42-agent-core`, como el repositorio de GitHub. La
  carpeta local pasa a `stock42/sources/s42-agent-core`. Pedido de Cesar.

### Reglas de trabajo del repositorio

- `AGENTS.md` con el flujo obligatorio de cada tarea: pull antes, `CHANGELOG.md`
  actualizado, tests, commit y push directo a `main` después. `CLAUDE.md` indica leer
  `AGENTS.md`. Pedido de Cesar.

## 2026-12-18

### Repositorio propio

- La librería sale de la base de conocimiento (`poc/s42-agents-core`) y pasa a este
  repositorio, con su historial extraído con `git subtree split`. Los cambios anteriores
  están en el historial de git y en el `CHANGELOG.md` de la base.
