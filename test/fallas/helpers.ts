import { AgentRuntime, DEFAULT_LIMITS, loadFunctions, sqliteStorage, type Approver, type Limits, type Transport, type TransportRequest, type TransportResponse } from "../../src/index.ts"
import type { Identity, CatalogEntry } from "../../src/types.ts"
import { createCobranzasBackend } from "../../fixtures/cobranzas/backend.ts"
import { CATALOG } from "../helpers.ts"

export { discover, fakeJwt, JWT } from "../helpers.ts"

/**
 * Falla inyectada en el transporte, por llamada:
 * - "before": la red falla antes de que el pedido llegue al backend (nada se escribió).
 * - "after": el backend procesa el pedido y la respuesta se pierde (la escritura quedó hecha).
 * - "bad-output": el backend procesa y responde 200 con un cuerpo que no cumple el contrato.
 * - "unavailable": la API responde 503 sin procesar el pedido.
 * - "hang": el pedido nunca responde, salvo que se cancele con la señal.
 */
export type Fault = "before" | "after" | "bad-output" | "unavailable" | "hang" | null

export function faultyTransport(inner: Transport, fault: (req: TransportRequest, n: number) => Fault) {
  let n = 0
  const sent: TransportRequest[] = []
  const transport: Transport = {
    async send(req): Promise<TransportResponse> {
      const f = fault(req, ++n)
      if (f === "before") throw Object.assign(new Error("ECONNRESET antes de enviar"), { code: "ECONNRESET" })
      if (f === "unavailable") return { status: 503, data: { message: "Servicio no disponible" } }
      if (f === "hang")
        return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("cancelado")), { once: true }))
      sent.push(req)
      const res = await inner.send(req)
      if (f === "after") throw Object.assign(new Error("socket hang up: respuesta perdida"), { code: "ECONNRESET" })
      if (f === "bad-output") return { status: 200, data: { inesperado: true } }
      return res
    },
  }
  return { transport, sent }
}

export type RuntimeOpts = {
  limits?: Partial<Limits>
  approve?: Approver
  fault?: (req: TransportRequest, n: number) => Fault
  transport?: Transport
  authorize?: (identity: Identity, entry: CatalogEntry) => boolean
  approvalTtlMs?: number
}

export function runtimeWith(opts: RuntimeOpts = {}) {
  const backend = createCobranzasBackend()
  const storage = sqliteStorage({ path: ":memory:" })
  const faulty = faultyTransport(opts.transport ?? backend.transport, opts.fault ?? (() => null))
  const runtime = new AgentRuntime({
    agent: { name: "fallas", version: "0.0.1" },
    catalog: loadFunctions(CATALOG),
    storage,
    transport: faulty.transport,
    limits: { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) },
    approve: opts.approve,
    authorize: opts.authorize,
    approvalTtlMs: opts.approvalTtlMs,
  })
  return { runtime, backend, storage, sent: faulty.sent }
}

export async function executed(p: Promise<import("../../src/types.ts").ExecuteResponse>) {
  const r = await p
  if (r.kind !== "executed") throw new Error(`No ejecutó: ${JSON.stringify(r).slice(0, 500)}`)
  return r
}

/** Programa de las tres escrituras encadenadas usuario → billetera → transacción. */
export const CHAIN = (opts: { email?: string; amount?: number; wallet?: string } = {}) => `async function main() {
  const u = await (await fetch("/users/create", { method: "POST", body: { email: ${JSON.stringify(opts.email ?? "a@b.example")} } })).json()
  const w = await (await fetch("/wallets/create", { method: "POST", body: { userId: u.userId } })).json()
  const t = await (await fetch("/transactions/create", { method: "POST", body: { walletId: ${opts.wallet ?? "w.walletId"}, amountCents: ${opts.amount ?? 100} } })).json()
  return { output: { u, w, t }, err: null }
}`

export const WRITES = ["crear usuario", "crear billetera", "acreditar importe en billetera transacción"]
