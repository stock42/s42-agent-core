import type { Transport, TransportRequest, TransportResponse } from "./types.ts"

export type MemoryHandler = (req: TransportRequest) => unknown | TransportResponse | Promise<unknown | TransportResponse>

/** Respuesta con estado explícito para un handler del backend simulado. */
export const reply = (status: number, data: unknown): TransportResponse & { __reply: true } => ({ status, data, __reply: true })

/**
 * Backend simulado en memoria, para probar agentes sin base ni red.
 * Las claves son el endpoint del catálogo, por ejemplo "POST /customers/active-debt" o "GET /users/:id".
 */
export function memoryBackend(handlers: Record<string, MemoryHandler>): Transport & { calls: TransportRequest[] } {
  const calls: TransportRequest[] = []
  return {
    calls,
    async send(req) {
      calls.push(req)
      const key = `${req.entry.endpoint.method} ${req.entry.endpoint.path}`
      const handler = handlers[key]
      if (!handler) return { status: 501, data: { message: `Sin handler simulado para ${key}` } }
      const out = await handler(req)
      if (out && typeof out === "object" && (out as { __reply?: boolean }).__reply) {
        const r = out as TransportResponse
        return { status: r.status, data: r.data }
      }
      return { status: 200, data: out }
    },
  }
}
