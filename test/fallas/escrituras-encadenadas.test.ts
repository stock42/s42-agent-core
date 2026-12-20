import { describe, expect, test } from "bun:test"
import { CHAIN, discover, executed, JWT, runtimeWith, WRITES } from "./helpers.ts"

// Escrituras encadenadas que fallan a mitad de camino y su reejecución con caché.
// Estándar: ejecucion-seguridad.md#reintentos-con-reejecución-y-caché y #registro-de-ejecuciones.

describe("escrituras encadenadas que fallan a mitad de camino", () => {
  test("503 en la 2.ª escritura: la reejecución conserva la 1.ª y se detiene en la incierta", async () => {
    let failWallet = true
    const { runtime, backend, storage } = runtimeWith({ fault: (req) => (req.path === "/wallets/create" && failWallet ? "unavailable" : null) })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-503" })
    await discover(runtime, s, ...WRITES)
    const first = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(first.result.err).toMatchObject({ step: 2, endpoint: "POST /wallets/create", status: 503, code: "WRITE_UNCERTAIN" })
    expect(first.result.completed.map((c) => c.endpoint)).toEqual(["POST /users/create"])
    expect((await storage.callsOf(first.runId)).map((c) => c.status)).toEqual(["confirmed", "uncertain"])

    failWallet = false
    const second = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(second.result.err).toMatchObject({ step: 2, code: "WRITE_UNCERTAIN" })
    expect(second.result.completed.map((c) => c.cached)).toEqual([true])
    expect(backend.state.users).toEqual(["U1"])
    expect(backend.state.wallets).toEqual([])
    expect(backend.state.transactions).toEqual([])
  })

  test("error de conexión sin respuesta: el host no sabe si llegó, queda uncertain y no se reenvía", async () => {
    let fail = true
    const { runtime, backend } = runtimeWith({ fault: (req) => (req.path === "/wallets/create" && fail ? "before" : null) })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-before" })
    await discover(runtime, s, ...WRITES)
    const first = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(first.result.err).toMatchObject({ step: 2, code: "NETWORK_ERROR" })
    fail = false
    const second = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(second.result.err).toMatchObject({ step: 2, code: "WRITE_UNCERTAIN" })
    expect(backend.state.users).toEqual(["U1"])
    expect(backend.state.wallets).toEqual([])
  })

  test("respuesta perdida DESPUÉS de escribir: queda uncertain y la reejecución NO la repite a ciegas", async () => {
    let lose = true
    const { runtime, backend, storage } = runtimeWith({ fault: (req) => (req.path === "/wallets/create" && lose ? "after" : null) })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-after" })
    await discover(runtime, s, ...WRITES)
    const first = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(first.result.err?.step).toBe(2)
    expect(backend.state.wallets).toEqual(["W1"]) // el backend sí la creó
    const calls = await storage.callsOf(first.runId)
    expect(calls.map((c) => c.status)).toEqual(["confirmed", "uncertain"])

    lose = false
    const second = await executed(runtime.execute(s, { source: CHAIN() }))
    // Una escritura incierta no se reenvía: se informa para que la resuelva una persona.
    expect(second.result.err).toMatchObject({ step: 2, endpoint: "POST /wallets/create", code: "WRITE_UNCERTAIN" })
    expect(backend.state.wallets).toEqual(["W1"])
    expect(backend.state.transactions).toEqual([])
  })

  test("200 con respuesta fuera de contrato en una escritura: queda uncertain, no se repite", async () => {
    let mangle = true
    const { runtime, backend, storage } = runtimeWith({ fault: (req) => (req.path === "/users/create" && mangle ? "bad-output" : null) })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-bad" })
    await discover(runtime, s, ...WRITES)
    const first = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(first.result.err).toMatchObject({ step: 1, code: "OUTPUT_VALIDATION" })
    expect((await storage.callsOf(first.runId)).map((c) => c.status)).toEqual(["uncertain"])
    mangle = false
    const second = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(second.result.err?.code).toBe("WRITE_UNCERTAIN")
    expect(backend.state.users).toEqual(["U1"])
  })

  test("404 documentado como rechazo definitivo permite corregir la billetera y reintentar", async () => {
    const { runtime, backend, storage } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-4xx" })
    await discover(runtime, s, ...WRITES)
    const first = await executed(runtime.execute(s, { source: CHAIN({ wallet: `"NO-EXISTE"` }) }))
    expect(first.result.err).toMatchObject({ step: 3, status: 404, code: "API_ERROR" })
    expect((await storage.callsOf(first.runId)).map((c) => c.status)).toEqual(["confirmed", "confirmed", "failed"])
    const second = await executed(runtime.execute(s, { source: CHAIN() }))
    expect(second.result.err).toBeNull()
    expect(backend.state.transactions.length).toBe(1)
  })

  test("cambiar los argumentos de una escritura ya hecha es una escritura nueva", async () => {
    const { runtime, backend } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-args" })
    await discover(runtime, s, ...WRITES)
    await executed(runtime.execute(s, { source: CHAIN({ amount: 100 }) }))
    const r = await executed(runtime.execute(s, { source: CHAIN({ amount: 250 }) }))
    expect(r.result.completed.map((c) => Boolean(c.cached))).toEqual([true, true, false])
    expect(backend.state.transactions.map((t) => t.amountCents)).toEqual([100, 250])
  })

  test("cambiar los argumentos de un pago con aprobación vuelve a pedir aprobación; repetir el mismo no", async () => {
    const asked: unknown[] = []
    const { runtime, backend } = runtimeWith({ approve: (req) => (asked.push(req.args), { approved: true as const, jwt: JWT }) })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-pay" })
    await discover(runtime, s, "registrar pago de un cliente")
    const pay = (amount: number) => `async function main() {
      return await (await fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: ${amount} } })).json()
    }`
    await executed(runtime.execute(s, { source: pay(1000) }))
    const again = await executed(runtime.execute(s, { source: pay(1000) }))
    expect(again.result.completed[0]?.cached).toBe(true)
    expect(asked.length).toBe(1)
    await executed(runtime.execute(s, { source: pay(2000) }))
    expect(asked).toEqual([
      { customerId: "C02", amountCents: 1000 },
      { customerId: "C02", amountCents: 2000 },
    ])
    expect(backend.state.payments.map((p) => p.amountCents)).toEqual([1000, 2000])
  })

  test("la caché es por conversación: otra conversación sí escribe", async () => {
    const { runtime, backend } = runtimeWith()
    for (const conv of ["c-1", "c-2"]) {
      const s = runtime.createSession({ jwt: JWT, conversationId: conv })
      await discover(runtime, s, ...WRITES)
      await executed(runtime.execute(s, { source: CHAIN() }))
    }
    expect(backend.state.users).toEqual(["U1", "U2"])
  })

  test("aprobación rechazada a mitad de la cadena: lo previo queda confirmado, lo siguiente no corre", async () => {
    const { runtime, backend } = runtimeWith({ approve: () => false })
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-rej" })
    await discover(runtime, s, "crear usuario", "registrar pago de un cliente", "crear billetera")
    const r = await executed(
      runtime.execute(s, {
        source: `async function main() {
          const u = await (await fetch("/users/create", { method: "POST", body: { email: "x@y.example" } })).json()
          await fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: 10 } })
          await fetch("/wallets/create", { method: "POST", body: { userId: u.userId } })
          return 1
        }`,
      }),
    )
    expect(r.result.err).toMatchObject({ step: 2, code: "APPROVAL_REJECTED" })
    expect(backend.state.users).toEqual(["U1"])
    expect(backend.state.payments).toEqual([])
    expect(backend.state.wallets).toEqual([])
  })

  test("el programa atrapa el error de una escritura y sigue: el host igual informa err", async () => {
    const { runtime, backend } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT, conversationId: "c-catch" })
    await discover(runtime, s, ...WRITES)
    const r = await executed(
      runtime.execute(s, {
        source: `async function main() {
          try { await fetch("/transactions/create", { method: "POST", body: { walletId: "NO", amountCents: 1 } }) } catch {}
          return { output: "todo bien", err: null }
        }`,
      }),
    )
    expect(r.status).toBe("error")
    expect(r.result.err).toMatchObject({ step: 1, code: "API_ERROR" })
    expect(backend.state.transactions).toEqual([])
  })
})
