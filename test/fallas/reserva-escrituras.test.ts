import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { memoryBackend, sqliteStorage } from "../../src/index.ts"
import { checkWriteReservations, payment } from "../reservas.ts"
import { discover, executed, JWT, runtimeWith } from "./helpers.ts"

describe("reserva atómica de escrituras", () => {
  test("dos instancias SQLite y diez pedidos simultáneos generan una aprobación y un pago", async () => {
    const dir = await mkdtemp(join(tmpdir(), "s42-reservas-"))
    const path = join(dir, "shared.sqlite")
    const a = sqliteStorage({ path })
    const b = sqliteStorage({ path })
    try {
      await checkWriteReservations(a, b)
    } finally {
      await Promise.all([a.close(), b.close()])
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("sin aprobación, el segundo pedido también responde durante el envío", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const transport = memoryBackend({
      "POST /users/create": async () => {
        entered.resolve()
        await release.promise
        return { userId: "U1" }
      },
    })
    const { runtime, storage } = runtimeWith({ transport })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "crear usuario")
    const run = () => executed(runtime.execute(session, { source: 'async function main() { return await (await fetch("/users/create", { method: "POST", body: { email: "x@y.example" } })).json() }' }))
    const first = run()
    try {
      await entered.promise
      expect((await run()).result.err?.code).toBe("OPERATION_IN_PROGRESS")
      expect(transport.calls).toHaveLength(1)
    } finally {
      release.resolve()
      await first
      await storage.close()
    }
  })

  test("rechazo y error del aprobador liberan la reserva para un intento nuevo", async () => {
    let attempts = 0
    const { runtime, storage, backend } = runtimeWith({
      approve: () => {
        if (++attempts === 1) return false
        if (attempts === 2) throw new Error("aprobador no disponible")
        return { approved: true, jwt: JWT }
      },
    })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    expect((await run()).result.err?.code).toBe("APPROVAL_REJECTED")
    expect((await run()).result.err?.code).toBe("APPROVAL_ERROR")
    expect((await run()).status).toBe("ok")
    expect(backend.state.payments).toHaveLength(1)
    await storage.close()
  })

  test("una aprobación que no responde deja libre la operación al terminar la ejecución", async () => {
    let attempts = 0
    const { runtime, storage, backend } = runtimeWith({
      limits: { timeoutMs: 250 },
      approve: () => ++attempts === 1 ? new Promise<false>(() => {}) : { approved: true, jwt: JWT },
    })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    expect((await run()).status).toBe("timeout")
    expect((await run()).status).toBe("ok")
    expect(backend.state.payments).toHaveLength(1)
    await storage.close()
  })

  test("si otra instancia confirmó tras la lectura inicial se vuelve a consultar la caché", async () => {
    const { runtime, storage, backend } = runtimeWith({ approve: () => ({ approved: true, jwt: JWT }) })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    expect((await run()).status).toBe("ok")
    const lookup = storage.confirmedWrite
    let reads = 0
    storage.confirmedWrite = async key => ++reads === 1 ? undefined : lookup(key)
    expect((await run()).result.completed[0]?.cached).toBe(true)
    storage.confirmedWrite = async () => undefined
    expect((await run()).result.err?.code).toBe("WRITE_UNCERTAIN")
    expect(backend.state.payments).toHaveLength(1)
    await storage.close()
  })

  test("un corte entre la confirmación de la llamada y el cierre de la reserva conserva el resultado", async () => {
    const { runtime, storage, backend } = runtimeWith({ approve: () => ({ approved: true, jwt: JWT }) })
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "registrar pago de un cliente")
    const run = () => executed(runtime.execute(session, { source: payment }))
    const transition = storage.transitionWrite
    storage.transitionWrite = async (...args) => {
      if (args[3] === "confirmed") throw new Error("corte al cerrar la reserva")
      return transition(...args)
    }
    const first = await run()
    expect(first.status).toBe("error")
    expect((await storage.callsOf(first.runId))[0]?.status).toBe("confirmed")
    expect((await run()).result.completed[0]?.cached).toBe(true)
    expect(backend.state.payments).toHaveLength(1)
    await storage.close()
  })
})
