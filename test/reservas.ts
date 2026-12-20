import { expect } from "bun:test"
import { agentCore, loadFunctions, type StorageDriver } from "../src/index.ts"
import { createCobranzasBackend } from "../fixtures/cobranzas/backend.ts"
import { CATALOG, discover, JWT } from "./helpers.ts"
import { executed } from "./fallas/helpers.ts"

export const payment = 'async function main() { return await (await fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: 1000 } })).json() }'

// Los dos drivers deben ver la misma base a través de conexiones distintas.
export async function checkWriteReservations(a: StorageDriver, b: StorageDriver) {
  const backend = createCobranzasBackend()
  const gate = Promise.withResolvers<void>()
  let approvals = 0
  const runtimes = [a, b].map(storage => new agentCore({
    name: "test", version: "1", functionsMap: loadFunctions(CATALOG), storage, transport: backend.transport,
    approve: async () => {
      approvals++
      await gate.promise
      return { approved: true as const, jwt: JWT }
    },
  }).runtime)
  const run = async (i: number) => {
    const runtime = runtimes[i % 2]!
    const session = runtime.createSession({ jwt: JWT, conversationId: "chat", taskId: "pago" })
    await discover(runtime, session, "registrar pago de un cliente")
    return executed(runtime.execute(session, { source: payment }))
  }

  // La aprobación sólo se libera cuando los demás pedidos ya recibieron su respuesta.
  const contenders = Promise.withResolvers<void>()
  const received: string[] = []
  const requests = Array.from({ length: 10 }, (_, i) => run(i).then(result => {
    received.push(result.result.err?.code ?? result.status)
    if (received.length === 9) contenders.resolve()
    return result
  }, error => {
    contenders.reject(error)
    throw error
  }))
  const timeout = setTimeout(() => contenders.reject(new Error("Los pedidos quedaron esperando la aprobación")), 3500)
  try {
    await contenders.promise
    expect(received).toEqual(Array(9).fill("OPERATION_IN_PROGRESS"))
    expect(approvals).toBe(1)
    expect(backend.transport.calls).toHaveLength(0)
  } finally {
    clearTimeout(timeout)
    gate.resolve()
    await Promise.allSettled(requests)
  }
  const results = await Promise.all(requests)
  const winner = results.find(r => r.status === "ok")!
  expect(results.filter(r => r.status === "ok")).toHaveLength(1)
  const retry = await run(1)
  expect(retry.result.completed[0]?.cached).toBe(true)
  expect(retry.result.output).toEqual(winner.result.output)
  expect(await a.callsOf(winner.runId)).toHaveLength(1)
  expect(await b.callsOf(retry.runId)).toHaveLength(1)
  expect(approvals).toBe(1)
  expect(backend.transport.calls).toHaveLength(1)
  expect(backend.state.payments).toHaveLength(1)
  expect(await b.reserveWrite(backend.transport.calls[0]!.idempotencyKey!, "another", null)).toBe("confirmed")

  // Las versiones anteriores guardaban cualquier error HTTP como failed.
  for (const httpStatus of [422, 504]) {
    const key = `historical-${httpStatus}`
    await a.callStart({
      callId: key, runId: "old", requestId: "previous", step: 1, endpoint: "POST /payments", mode: "write",
      args: {}, idempotencyKey: key, cached: false, status: "pending", startedAt: new Date().toISOString(),
    })
    await a.callEnd(key, { status: "failed", durationMs: 1, httpStatus })
    expect(await b.unresolvedWrite(key)).toBe(true)
    expect(await b.unresolvedWrite(key, [422])).toBe(httpStatus !== 422)
    expect(await b.hasLegacyWrite(key, "t", "agent", [422])).toBe(httpStatus !== 422)
  }

  // Una respuesta tardía no puede tomar ni liberar la reserva que la reemplazó.
  expect(await a.reserveWrite("expired", "old", Date.now() - 1)).toBe("reserved")
  expect(await b.reserveWrite("expired", "new", Date.now() + 60_000)).toBe("reserved")
  expect(await a.transitionWrite("expired", "old", "awaiting_approval", "executing")).toBe(false)
  expect(await a.transitionWrite("expired", "old", "awaiting_approval", "rejected")).toBe(false)
  expect(await b.transitionWrite("expired", "new", "awaiting_approval", "executing")).toBe(true)
  expect(await a.reserveWrite("expired", "other", null)).toBe("in_progress")
  expect(await b.transitionWrite("expired", "new", "executing", "uncertain")).toBe(true)
  expect(await a.reserveWrite("expired", "other", null)).toBe("uncertain")
}
