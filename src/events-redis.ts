import { RedisClient } from "bun"
import type { AgentEvent, OnEvent } from "./types.ts"

// Publicación de eventos en Redis Streams (libreria.md#monitoreo-en-redis-streams).
// Se usa un stream y no pub/sub para que un panel que se desconecta pueda retomar desde el
// último ID leído. Cliente: el Redis nativo de Bun (`RedisClient`, con XADD).

export type EventStreamOptions = {
  /** URL de Redis. Por defecto, la del cliente nativo de Bun (REDIS_URL o redis://localhost:6379). */
  url?: string
  /** Nombre del stream. Por defecto, "s42:agents:events", compartido por todos los agentes. */
  stream?: string
  /** Largo aproximado máximo del stream (XADD MAXLEN ~). Por defecto, 100.000 eventos. */
  maxLen?: number
  /** Cliente propio (para tests o para compartir conexión). Sólo se usa xadd. */
  client?: Pick<RedisClient, "xadd">
}

export const DEFAULT_EVENT_STREAM = "s42:agents:events"

/**
 * Devuelve un listener de onEvent que agrega cada evento al stream con XADD.
 * Cada entrada lleva campos para filtrar sin decodificar (`type`, `requestId`, `runId`,
 * `agent`) y el evento completo en `event` (JSON). Hereda las reglas de los eventos: no
 * bloquea la ejecución y, si Redis falla, la ejecución sigue.
 */
export function redisEventStream(opts: EventStreamOptions = {}): OnEvent {
  const client = opts.client ?? (opts.url ? new RedisClient(opts.url) : new RedisClient())
  const stream = opts.stream ?? DEFAULT_EVENT_STREAM
  const maxLen = opts.maxLen ?? 100_000
  return (event: AgentEvent) =>
    client
      .xadd(
        stream,
        "MAXLEN",
        "~",
        maxLen,
        "*",
        "type",
        event.type,
        "requestId",
        event.requestId,
        "runId",
        event.runId ?? "",
        "agent",
        `${event.agent.name}@${event.agent.version}`,
        "event",
        JSON.stringify(event),
      )
      .then(() => undefined)
}
