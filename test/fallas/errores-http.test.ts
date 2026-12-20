import { describe, expect, test } from "bun:test"
import { httpTransport, loadFunctions, memoryBackend, reply } from "../../src/index.ts"
import { CATALOG } from "../helpers.ts"
import { payment } from "../reservas.ts"
import { discover, executed, JWT, runtimeWith } from "./helpers.ts"

describe("resultado de una escritura tras un error HTTP", () => {
  test("un pago registrado antes de un 504 no se aprueba ni se envía dos veces", async () => {
    const payments: Array<string | null> = []
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        payments.push(req.headers.get("idempotency-key"))
        return Response.json({ message: "tiempo agotado" }, { status: 504 })
      },
    })
    let approvals = 0
    const { runtime, storage } = runtimeWith({
      transport: httpTransport({ baseUrl: server.url.href }),
      approve: () => {
        approvals++
        return { approved: true, jwt: JWT }
      },
    })
    const run = async () => {
      const session = runtime.createSession({ jwt: JWT, conversationId: "chat", taskId: "same" })
      await discover(runtime, session, "registrar pago de un cliente")
      return executed(runtime.execute(session, { source: payment }))
    }
    try {
      const first = await run()
      expect(first.result.err).toMatchObject({ code: "WRITE_UNCERTAIN", status: 504 })
      const [call] = await storage.callsOf(first.runId)
      expect(call).toMatchObject({ status: "uncertain", http_status: 504 })
      expect((await run()).result.err?.code).toBe("WRITE_UNCERTAIN")
      expect(approvals).toBe(1)
      expect(payments).toEqual([String(call!.idempotency_key)])
      expect(payments[0]).toBeTruthy()
    } finally {
      server.stop(true)
      await storage.close()
    }
  })

  test.each([400, 408, 409, 429, 500, 502])("un %i sin garantía bloquea la misma operación", async status => {
    const transport = memoryBackend({ "POST /payments": () => reply(status, {}) })
    const { runtime, storage } = runtimeWith({ transport, approve: () => ({ approved: true, jwt: JWT }) })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    expect((await run()).result.err).toMatchObject({ code: "WRITE_UNCERTAIN", status })
    expect((await run()).result.err?.code).toBe("WRITE_UNCERTAIN")
    expect(transport.calls).toHaveLength(1)
    await storage.close()
  })

  test("un 422 documentado como rechazo permite aprobar de nuevo la misma operación", async () => {
    let approvals = 0
    let attempts = 0
    const transport = memoryBackend({
      "POST /payments": () => ++attempts === 1 ? reply(422, { message: "pago rechazado" })
        : { paymentId: "P1", customerId: "C02", amountCents: 1000, remainingDebtCents: 0 },
    })
    const { runtime, storage } = runtimeWith({
      transport, approve: () => { approvals++; return { approved: true, jwt: JWT } },
    })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    expect((await run()).result.err).toMatchObject({ code: "API_ERROR", status: 422 })
    expect((await run()).status).toBe("ok")
    expect(approvals).toBe(2)
    expect(transport.calls[0]!.idempotencyKey).toBe(transport.calls[1]!.idempotencyKey)
    await storage.close()
  })

  test("las lecturas con error siguen devolviendo API_ERROR", async () => {
    const transport = memoryBackend({ "GET /customers/:customerId": () => reply(504, {}) })
    const { runtime, storage } = runtimeWith({ transport })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "ficha de un cliente por su ID")
    const source = 'async function main() { return await (await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" })).json() }'
    const r = await executed(runtime.execute(session, { source }))
    expect(r.result.err).toMatchObject({ code: "API_ERROR", status: 504 })
    expect((await storage.callsOf(r.runId))[0]?.status).toBe("failed")
    await storage.close()
  })

  test("el catálogo no permite declarar un 5xx como rechazo definitivo", async () => {
    const entry = (await loadFunctions(CATALOG).load()).find(e => e.function_name === "payments.register")!
    expect(() => loadFunctions([{ ...entry, adapter: { definitiveRejectionStatuses: [504] } }])).toThrow("4xx")
  })
})
