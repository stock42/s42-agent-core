import type { AgentEvent, AgentEventType, OnEvent } from "./types.ts"

/**
 * Emisor de eventos de un pedido. Reglas (libreria.md#eventos):
 * no bloquea la ejecución, un callback que falla no corta nada y `seq` conserva el orden.
 */
export class EventEmitter {
  private seq = 0
  constructor(
    private readonly requestId: string,
    private readonly agent: { name: string; version: string },
    private readonly listeners: OnEvent[],
    private readonly logger: (msg: string, err: unknown) => void = (m, e) => console.error(m, e),
  ) {}

  emit(type: AgentEventType, data: unknown, runId?: string): void {
    const event: AgentEvent = {
      type,
      requestId: this.requestId,
      ...(runId ? { runId } : {}),
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      agent: this.agent,
      data,
    }
    for (const listener of this.listeners) {
      queueMicrotask(() => {
        try {
          const r = listener(event)
          if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch((e) => this.logger("onEvent falló", e))
        } catch (e) {
          this.logger("onEvent falló", e)
        }
      })
    }
  }
}
