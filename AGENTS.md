# Instrucciones para trabajar en s42-agent-core

## Propósito

Librería TypeScript (Bun) que implementa el estándar de agentes con Code Mode de la base
de conocimiento de Stock42 (`estandares/agentes/code-mode/`, en el repositorio de la base,
externo a este). El README explica uso, decisiones, hallazgos y pendientes.

## Flujo obligatorio para cada tarea

1. **Antes de cada tarea, hacer `git pull`.** Revisar primero `git status` y usar
   `git pull --ff-only` para sincronizar sin introducir merges involuntarios. Preservar
   los cambios existentes. Si la sincronización falla, informar el bloqueo antes de
   modificar nada; no usar `reset --hard` ni descartar trabajo ajeno.
2. Leer este archivo y las partes del README y del código involucradas antes de cambiar algo.
3. Realizar el cambio pedido, con tests cuando corresponda.
4. **Luego de cada tarea, actualizar `CHANGELOG.md`** en la misma entrega, con fecha
   `AAAA-MM-DD` y una descripción concreta de lo agregado, modificado o corregido. Las
   entradas más recientes van primero.
5. Verificar con `bun test` y `bun run typecheck`, y revisar `git diff --check`.
6. **Luego de cada tarea, hacer `git commit` y `git push`**, incluyendo el changelog.
   Agregar al commit solamente los archivos de la tarea, con un mensaje descriptivo. No
   crear commits vacíos. Si falla el commit o el push, informar qué quedó pendiente; nunca
   forzar el push.
7. **Trabajar siempre directo en `main`.** No crear ramas de trabajo ni pull requests.
8. Comunicar el resultado, las verificaciones realizadas y el estado del commit y push.

## Alcance y configuración

- No ampliar el alcance con cambios, abstracciones o protecciones no solicitados.
  Presentar las mejoras, riesgos u oportunidades detectados (especialmente de seguridad)
  y esperar aprobación explícita antes de implementarlos.
- No incorporar secretos, credenciales ni datos privados en el código, los tests o los
  ejemplos. Nunca crear archivos `.env.local`; respetar el mecanismo de configuración
  existente (`.env`, ignorado por git).
- Nunca crear ni levantar instancias adicionales de MongoDB, tampoco para pruebas, en
  Docker ni como procesos temporales. Las pruebas con MongoDB usan el MongoDB central
  existente con bases de prueba separadas, que se eliminan al terminar, incluso ante
  fallas o interrupciones.
