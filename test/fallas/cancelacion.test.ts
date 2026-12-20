import { describe, expect, test } from "bun:test"
import { agentCore, loadFunctions, sqliteStorage, type Approver, type Transport } from "../../src/index.ts"
import { createCobranzasBackend } from "../../fixtures/cobranzas/backend.ts"
import { CATALOG, scriptedLLM, toolCall } from "../helpers.ts"
import { payment } from "../reservas.ts"
import { discover, executed, JWT, runtimeWith } from "./helpers.ts"

// Escrituras que siguen vivas cuando la ejecución ya terminó: fetch sin await, timeout
// mientras se espera la aprobación. Ninguna debe llegar a la API después del final.

const PAY = `fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: 1000 } })`

describe("cancelación de escrituras pendientes", () => {
  test("fetch sin await de una escritura con aprobación tardía: no se ejecuta después del final", async () => {
    const { runtime, backend } = runtimeWith({ approve: async () => (await Bun.sleep(150), { approved: true as const, jwt: JWT }) })
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "registrar pago de un cliente")
    const r = await executed(runtime.execute(s, { source: `async function main() { void ${PAY}; return "listo" }` }))
    expect(r.status).toBe("ok")
    await Bun.sleep(300)
    expect(backend.state.payments).toEqual([])
  })

  test("timeout mientras espera la aprobación: si el usuario aprueba tarde, no se paga", async () => {
    const { runtime, backend } = runtimeWith({ limits: { timeoutMs: 200 }, approve: async () => (await Bun.sleep(400), { approved: true as const, jwt: JWT }) })
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "registrar pago de un cliente")
    const r = await executed(runtime.execute(s, { source: `async function main() { return await (await ${PAY}).json() }` }))
    expect(r.status).toBe("timeout")
    await Bun.sleep(500)
    expect(backend.state.payments).toEqual([])
  })

  test("fetch sin await de una escritura sin aprobación: o se registra en completed o no ocurre", async () => {
    const { runtime, backend } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "crear usuario")
    const r = await executed(runtime.execute(s, { source: `async function main() { void fetch("/users/create", { method: "POST", body: { email: "x@y.example" } }); return 1 }` }))
    await Bun.sleep(100)
    const reported = r.result.completed.filter((c) => c.endpoint === "POST /users/create").length
    expect(backend.state.users.length).toBe(reported)
  })
})

function setup(approve: Approver = () => ({ approved: true, jwt: JWT }), transport?: Transport) {
  const storage = sqliteStorage({ path: ":memory:" })
  const backend = createCobranzasBackend()
  const agent = new agentCore({
    name: "cancel", version: "1", storage, functionsMap: loadFunctions(CATALOG),
    approve, transport: transport ?? backend.transport,
  })
  const resolutions: string[] = []
  const resolve = storage.approvalResolve
  storage.approvalResolve = async (...args) => {
    await resolve(...args)
    resolutions.push(args[1])
  }
  const run = (signal?: AbortSignal) => agent.run({
    llm: scriptedLLM([
      () => toolCall("explore", { queries: [{ key: "p", query: "registrar pago de un cliente" }] }),
      () => toolCall("execute", { source: payment }),
      () => ({ content: "fin", toolCalls: [] }),
    ]),
    signal, user_jwt: JWT, system_prompting: "", user_prompting: "", conversation_id: "test", task_id: "payment",
  })
  return { agent, backend, storage, resolutions, run }
}

describe("cancelación externa con run({ signal })", () => {
  test("si el pedido llega cancelado no se llama al modelo ni a las herramientas", async () => {
    const { run, storage } = setup()
    const r = await run(AbortSignal.abort())
    expect(r).toMatchObject({ status: "cancelled", turns: 0, runIds: [] })
    await storage.close()
  })

  test("si se cancela mientras responde el modelo se descarta la herramienta", async () => {
    const { agent, backend, storage } = setup()
    const controller = new AbortController()
    const llm = scriptedLLM([() => {
      controller.abort()
      return toolCall("execute", { source: payment })
    }])
    const r = await agent.run({ llm, signal: controller.signal, user_jwt: JWT, user_prompting: "", system_prompting: "" })
    expect(r).toMatchObject({ status: "cancelled", turns: 1, runIds: [] })
    expect(backend.transport.calls).toHaveLength(0)
    await storage.close()
  })

  test("la señal llega al aprobador y una respuesta tardía no se consume", async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const decision = Promise.withResolvers<{ approved: true; jwt: string }>()
    let signal: AbortSignal | undefined
    const { run, storage, resolutions, backend } = setup(req => {
      signal = req.signal
      started.resolve()
      return decision.promise
    })
    const work = run(controller.signal)
    await started.promise
    controller.abort()
    const result = await work
    expect(signal?.aborted).toBe(true)
    expect(result.status).toBe("cancelled")
    expect(result.turns).toBe(2)
    expect((await storage.runsOf(result.requestId)).find(row => row.phase === "end")?.status).toBe("cancelled")
    decision.resolve({ approved: true, jwt: JWT })
    expect(resolutions).toEqual(["cancelled"])
    expect(backend.transport.calls).toHaveLength(0)
    expect((await run()).status).toBe("ok")
    expect(resolutions).toEqual(["cancelled", "approved", "used"])
    expect(backend.transport.calls).toHaveLength(1)
    await storage.close()
  })

  test("cancelar en callStart libera la reserva sin consumir la aprobación", async () => {
    const controller = new AbortController()
    const { run, storage, resolutions, backend } = setup()
    const start = storage.callStart
    storage.callStart = async row => {
      await start(row)
      controller.abort()
    }
    const result = await run(controller.signal)
    expect(result.status).toBe("cancelled")
    expect(backend.transport.calls).toHaveLength(0)
    expect(resolutions).toEqual(["approved", "cancelled"])
    expect((await storage.callsOf(result.runIds[0]!))[0]?.status).toBe("cancelled")
    expect((await run()).status).toBe("ok")
    expect(backend.transport.calls).toHaveLength(1)
    await storage.close()
  })

  test("cancelar tras despachar deja el pago incierto aunque el transporte ignore la señal", async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<AbortSignal>()
    let sent = 0
    const { run, storage, resolutions } = setup(undefined, {
      send: req => {
        sent++
        started.resolve(req.signal)
        return new Promise(() => {})
      },
    })
    const work = run(controller.signal)
    const signal = await started.promise
    controller.abort()
    const result = await work
    expect(signal.aborted).toBe(true)
    expect(result.status).toBe("cancelled")
    expect(result.answer).toContain("sin confirmación")
    expect(resolutions).toEqual(["approved", "used"])
    expect((await storage.callsOf(result.runIds[0]!))[0]?.status).toBe("uncertain")
    const retry = await run()
    const end = (await storage.runsOf(retry.requestId)).find(row => row.phase === "end")!
    expect(JSON.parse(String(end.result)).err.code).toBe("WRITE_UNCERTAIN")
    expect(sent).toBe(1)
    await storage.close()
  })

  test("se interrumpe el sandbox aunque el programa no esté esperando al host", async () => {
    const { agent, storage } = setup()
    const controller = new AbortController()
    const session = agent.runtime.createSession({ jwt: JWT, signal: controller.signal })
    const events = agent.runtime.emitterFor(session, [e => {
      if (e.type === "sandbox.call") setTimeout(() => controller.abort(), 10)
    }])
    const result = await executed(agent.runtime.execute(session, {
      source: "async function main() { await new Promise<void>(() => {}); return 1 }",
    }, events))
    expect(result.status).toBe("cancelled")
    expect(result.result.err?.code).toBe("CANCELLED")
    await storage.close()
  })
})
