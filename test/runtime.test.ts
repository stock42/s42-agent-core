import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discover, JWT, makeRuntime } from "./helpers.ts"

const LIST_DEBT = `
async function main() {
  const ids: string[] = []
  let cursor: string | null = null
  do {
    const res = await fetch("/customers/active-debt", {
      method: "POST",
      body: { currency: "ARS", activeDebtGtCents: 100_000_000, cursor, limit: 100 },
    })
    const page: CustomersListActiveDebtOutput = await res.json()
    for (const c of page.items) ids.push(c.customerId)
    cursor = page.nextCursor
  } while (cursor !== null)
  return { output: ids, err: null }
}`

describe("execute", () => {
  test("ejecuta un programa paginado e inyecta JWT y tenant sin exponerlos", async () => {
    const { runtime, backend, storage } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "clientes con deuda activa")
    const r = await runtime.execute(s, { source: LIST_DEBT })
    expect(r.kind).toBe("executed")
    if (r.kind !== "executed") return
    expect(r.status).toBe("ok")
    expect(r.result.output).toEqual({ output: ["C03", "C04", "C06", "C07"], err: null })
    expect(r.result.completed.length).toBe(2) // dos páginas
    expect(backend.transport.calls[0]?.jwt).toBe(JWT)
    expect(backend.transport.calls[0]?.identity.tenantId).toBe("tenant-a")
    // Dos filas en code_runs: inicio y fin.
    const rows = await storage.runsOf(s.requestId)
    expect(rows.map((x) => x.phase)).toEqual(["start", "end"])
    expect(rows[1]?.status).toBe("ok")
  })

  test("el programa no puede ver el JWT ni el puente del host", async () => {
    const { runtime } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT })
    const r = await runtime.execute(s, {
      source: `async function main() {
        const g = globalThis as unknown as Record<string, unknown>
        return Object.keys(g).filter((k) => k.startsWith("__host") || k === "process" || k === "Bun").concat(JSON.stringify(g).includes("${JWT.slice(0, 12)}") ? ["jwt"] : [])
      }`,
    })
    expect(r.kind === "executed" && r.result.output).toEqual([])
  })

  test("rechaza URLs fuera del catálogo y headers", async () => {
    const { runtime } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "clientes con deuda activa")
    const src = (url: string, extra = "") => `async function main() {
      const f = fetch as unknown as (u: string, i: unknown) => Promise<unknown>
      await f(${JSON.stringify(url)}, { method: "POST", body: { currency: "ARS", activeDebtGtCents: 1, cursor: null, limit: 1 }${extra} })
      return 1
    }`
    for (const [url, extra, code] of [
      ["https://evil.example/x", "", "NOT_IN_CATALOG"],
      ["/admin/delete-all", "", "NOT_IN_CATALOG"],
      ["/customers/active-debt", `, headers: { authorization: "x" }`, "HEADERS_NOT_ALLOWED"],
    ] as const) {
      const r = await runtime.execute(s, { source: src(url, extra) })
      expect(r.kind === "executed" && r.result.err?.code).toBe(code)
    }
  })

  test("valida la entrada en el host aunque el código esquive los tipos", async () => {
    const { runtime, backend } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "clientes con deuda activa")
    const r = await runtime.execute(s, {
      source: `async function main() {
        const f = fetch as unknown as (u: string, i: unknown) => Promise<unknown>
        await f("/customers/active-debt", { method: "POST", body: { currency: "USD", activeDebtGtCents: 1, cursor: null, limit: 1 } })
        return 1
      }`,
    })
    expect(r.kind === "executed" && r.result.err?.code).toBe("VALIDATION")
    expect(backend.transport.calls.length).toBe(0)
  })

  test("corta por timeout un bucle infinito", async () => {
    const { runtime } = makeRuntime({ limits: { timeoutMs: 300 } })
    const s = runtime.createSession({})
    const r = await runtime.execute(s, { source: `async function main() { while (true) {} }` })
    expect(r.kind === "executed" && r.status).toBe("timeout")
    expect(r.kind === "executed" && r.result.err?.code).toBe("TIMEOUT")
  })

  test("corta por memoria", async () => {
    const { runtime } = makeRuntime({ limits: { memoryMb: 16 } })
    const s = runtime.createSession({})
    const r = await runtime.execute(s, {
      source: `async function main() { const a: string[] = []; for (;;) a.push("x".repeat(100000) + a.length) }`,
    })
    expect(r.kind === "executed" && r.result.err?.code).toBe("MEMORY_LIMIT")
  })

  test("limita la cantidad de fetch por programa", async () => {
    const { runtime } = makeRuntime({ limits: { maxFetchCalls: 3 } })
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID")
    const r = await runtime.execute(s, {
      source: `async function main() { for (let i = 0; i < 10; i++) await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" }); return 1 }`,
    })
    expect(r.kind === "executed" && r.result.err?.code).toBe("CALL_LIMIT")
    expect(r.kind === "executed" && r.result.completed.length).toBe(3)
  })

  test("resultado estructurado: completed y err con el paso que falló", async () => {
    const { runtime } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "crear usuario", "crear billetera", "acreditar importe en billetera transacción")
    const r = await runtime.execute(s, {
      source: `async function main() {
        const u = await (await fetch("/users/create", { method: "POST", body: { email: "a@b.example" } })).json()
        const w = await (await fetch("/wallets/create", { method: "POST", body: { userId: u.userId } })).json()
        await fetch("/transactions/create", { method: "POST", body: { walletId: "NO-EXISTE", amountCents: 100 } })
        return { output: w, err: null }
      }`,
    })
    if (r.kind !== "executed") throw new Error("no ejecutó")
    expect(r.result.completed.map((c) => c.endpoint)).toEqual(["POST /users/create", "POST /wallets/create"])
    expect(r.result.err).toMatchObject({ step: 3, endpoint: "POST /transactions/create", status: 404, code: "API_ERROR" })
  })

  test("reejecución con caché: las escrituras confirmadas no se repiten", async () => {
    const { runtime, backend } = makeRuntime()
    const s = runtime.createSession({ jwt: JWT, conversationId: "conv-1" })
    await discover(runtime, s, "crear usuario", "crear billetera", "acreditar importe en billetera transacción")
    const program = (amount: number, wallet: string) => `async function main() {
      const u = await (await fetch("/users/create", { method: "POST", body: { email: "a@b.example" } })).json()
      const w = await (await fetch("/wallets/create", { method: "POST", body: { userId: u.userId } })).json()
      const t = await (await fetch("/transactions/create", { method: "POST", body: { walletId: ${wallet}, amountCents: ${amount} } })).json()
      return { output: { u, w, t }, err: null }
    }`
    const first = await runtime.execute(s, { source: program(100, `"MAL"`) })
    expect(first.kind === "executed" && first.result.err?.code).toBe("API_ERROR")
    const second = await runtime.execute(s, { source: program(100, "w.walletId") })
    if (second.kind !== "executed") throw new Error("no ejecutó")
    expect(second.result.err).toBeNull()
    expect(second.result.completed.map((c) => Boolean(c.cached))).toEqual([true, true, false])
    expect(backend.state.users).toEqual(["U1"])
    expect(backend.state.wallets).toEqual(["W1"])
    expect(backend.state.transactions.length).toBe(1)
  })

  test("aprobación: sin aprobador se rechaza; con aprobador se ejecuta", async () => {
    const program = `async function main() {
      const r = await (await fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: 1000 } })).json()
      return { output: r, err: null }
    }`
    const denied = makeRuntime()
    const s1 = denied.runtime.createSession({ jwt: JWT })
    await discover(denied.runtime, s1, "registrar pago de un cliente")
    const r1 = await denied.runtime.execute(s1, { source: program })
    expect(r1.kind === "executed" && r1.result.err?.code).toBe("APPROVAL_REQUIRED")
    expect(denied.backend.state.payments.length).toBe(0)

    const seen: string[] = []
    const allowed = makeRuntime({ approve: (req) => (seen.push(req.fingerprint), { approved: true as const, jwt: JWT }) })
    const s2 = allowed.runtime.createSession({ jwt: JWT })
    await discover(allowed.runtime, s2, "registrar pago de un cliente")
    const r2 = await allowed.runtime.execute(s2, { source: program })
    expect(r2.kind === "executed" && r2.result.err).toBeNull()
    expect(seen[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(allowed.backend.state.payments.length).toBe(1)
  })

  test("modo debug: escribe <runId>.ts con el código exacto", async () => {
    const dir = await mkdtemp(join(tmpdir(), "s42-debug-"))
    const { runtime } = makeRuntime({ debugDir: dir })
    const s = runtime.createSession({})
    const source = `async function main() { return { output: 42, err: null } }`
    const r = await runtime.execute(s, { source })
    if (r.kind !== "executed") throw new Error("no ejecutó")
    expect(await readdir(dir)).toEqual([`${r.runId}.ts`])
    expect(await readFile(join(dir, `${r.runId}.ts`), "utf8")).toBe(source)
  })

  test("modo debug: guarda los intentos fallidos con su error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "s42-debug-"))
    const { runtime } = makeRuntime({ debugDir: dir })
    const s = runtime.createSession({})
    const bad = "async function main() { return nope }"
    const a = await runtime.execute(s, { source: bad })
    expect(a.kind).toBe("validation_error")
    const failing = `async function main() { throw new Error("falla a propósito") }`
    const r = await runtime.execute(s, { source: failing })
    if (r.kind !== "executed") throw new Error("no ejecutó")
    expect((await readdir(dir)).sort()).toEqual(
      [`${s.requestId}.attempt-1.json`, `${s.requestId}.attempt-1.ts`, `${r.runId}.error.json`, `${r.runId}.ts`].sort(),
    )
    expect(await readFile(join(dir, `${s.requestId}.attempt-1.ts`), "utf8")).toBe(bad)
    const attempt = JSON.parse(await readFile(join(dir, `${s.requestId}.attempt-1.json`), "utf8"))
    expect(attempt.attempt).toBe(1)
    expect(attempt.diagnostics.length).toBeGreaterThan(0)
    const runErr = JSON.parse(await readFile(join(dir, `${r.runId}.error.json`), "utf8"))
    expect(runErr.err.message).toContain("falla a propósito")
  })

  test("agota los intentos de validación", async () => {
    const { runtime } = makeRuntime({ limits: { maxValidationAttempts: 2 } })
    const s = runtime.createSession({})
    const a = await runtime.execute(s, { source: "async function main() { return nope }" })
    expect(a.kind).toBe("validation_error")
    const b = await runtime.execute(s, { source: "async function main() { return nope }" })
    expect(b.kind).toBe("blocked")
  })
})

describe("consumo por ejecución", () => {
  test("mide CPU, memoria máxima y cercanía a los límites, y lo guarda en code_runs", async () => {
    const { runtime, storage } = makeRuntime({ limits: { maxFetchCalls: 10 } })
    const s = runtime.createSession({})
    const source = `async function main() {
  const big = Array.from({ length: 20000 }, (_, i) => ({ i, s: "x".repeat(10) }))
  // Mantiene la memoria ocupada un rato: el muestreo es periódico.
  const t = Date.now()
  let n = 0
  while (Date.now() - t < 80) n += big.length
  return { output: n > 0 ? big.length : 0, err: null }
}`
    const r = await runtime.execute(s, { source })
    if (r.kind !== "executed") throw new Error("no ejecutó")
    expect(r.usage.cpuMs).toBeGreaterThan(0)
    expect(r.usage.peakMemoryBytes).toBeGreaterThan(500_000)
    expect(r.usage.fetchCalls).toBe(0)
    expect(r.usage.limits.memory).toBeGreaterThan(0)
    expect(r.usage.limits.memory).toBeLessThan(1)
    expect(r.usage.limits.timeout).toBeGreaterThanOrEqual(0)
    const rows = await storage.runsOf(s.requestId)
    const end = rows.find((x) => x.phase === "end")!
    expect(JSON.parse(String(end.usage)).peakMemoryBytes).toBe(r.usage.peakMemoryBytes)
  })
})
