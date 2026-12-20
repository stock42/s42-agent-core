import { describe, expect, test } from "bun:test"
import { discover, executed, JWT, runtimeWith, type RuntimeOpts } from "./helpers.ts"

// Programas que intentan agotar tiempo, memoria, pila o la cantidad de llamadas.

async function run(source: string, limits: RuntimeOpts["limits"] = {}, fault?: RuntimeOpts["fault"]) {
  const { runtime, ...rest } = runtimeWith({ limits, fault })
  const s = runtime.createSession({ jwt: JWT })
  await discover(runtime, s, "ficha de un cliente por su ID", "crear usuario")
  const t0 = performance.now()
  const r = await executed(runtime.execute(s, { source }))
  return { r, ms: performance.now() - t0, ...rest }
}

describe("límites de ejecución", () => {
  test("bucle infinito síncrono", async () => {
    const { r, ms } = await run(`async function main() { for (;;) {} }`, { timeoutMs: 300 })
    expect(r.status).toBe("timeout")
    expect(ms).toBeLessThan(2000)
  })

  test("bucle infinito después de un await", async () => {
    const { r } = await run(`async function main() { await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" }); while (true) {} }`, { timeoutMs: 300 })
    expect(r.status).toBe("timeout")
  })

  test("inundación de microtareas", async () => {
    const { r, ms } = await run(`async function main() { const f = (): Promise<void> => Promise.resolve().then(f); await f() }`, { timeoutMs: 300 })
    expect(r.status).toBe("timeout")
    expect(ms).toBeLessThan(2000)
  })

  test("promesa que nunca se resuelve", async () => {
    const { r, ms } = await run(`async function main() { await new Promise(() => {}) }`, { timeoutMs: 300 })
    expect(r.status).toBe("timeout")
    expect(ms).toBeLessThan(2000)
  })

  test("llamada al host que nunca responde: corta por tiempo y cancela la llamada", async () => {
    const { r, ms } = await run(`async function main() { await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" }); return 1 }`, { timeoutMs: 300 }, () => "hang")
    expect(r.status).toBe("timeout")
    expect(ms).toBeLessThan(2000)
  })

  test("recursión infinita: error de pila, no caída del host", async () => {
    const { r } = await run(`async function main() { const f = (n: number): number => f(n + 1) + 1; return f(0) }`)
    expect(r.status).toBe("error")
  })

  test.each([
    ["ArrayBuffer gigante", `new ArrayBuffer(2 ** 30)`],
    ["string que se duplica", `(() => { let s = "x"; for (;;) s = s + s })()`],
    ["array gigante", `new Array(2 ** 28).fill(1)`],
    ["objetos encadenados", `(() => { let o: any = {}; for (;;) o = { o, pad: "y".repeat(1000) } })()`],
  ])("memoria: %s", async (_, expr) => {
    const { r } = await run(`async function main() { return ${expr} }`, { memoryMb: 16, timeoutMs: 5000 })
    expect(["limit", "error"]).toContain(r.status)
    expect(r.status).not.toBe("ok")
  })

  test("Promise.all con 50 escrituras en paralelo respeta el límite de llamadas", async () => {
    const { r, backend } = await run(
      `async function main() { await Promise.all(Array.from({ length: 50 }, (_, i) => fetch("/users/create", { method: "POST", body: { email: "u" + i + "@x.example" } }))); return 1 }`,
      { maxFetchCalls: 5 },
    )
    expect(r.result.err?.code).toBe("CALL_LIMIT")
    expect(backend.state.users.length).toBeLessThanOrEqual(5)
  })

  test("console.log masivo queda acotado", async () => {
    const { runtime } = runtimeWith()
    const s = runtime.createSession({})
    const r = await executed(runtime.execute(s, { source: `async function main() { for (let i = 0; i < 100000; i++) console.log("x".repeat(10000)); return 1 }` }))
    expect(r.logs.length).toBeLessThanOrEqual(200)
    expect(r.logs.every((l) => l.length <= 2000)).toBe(true)
  })

  test("resultado enorme queda acotado", async () => {
    const { r } = await run(`async function main() { return "x".repeat(5_000_000) }`, { maxResultBytes: 16_000, memoryMb: 64 })
    expect(r.status).toBe("ok")
    expect(JSON.stringify(r.result.output).length).toBeLessThan(20_000)
  })

  test("resultado no serializable (ciclo, BigInt) no rompe al host", async () => {
    for (const expr of [`(() => { const a: any = {}; a.a = a; return a })()`, `BigInt(1)`, `{ toJSON() { throw new Error("boom") } }`]) {
      const { r } = await run(`async function main() { return ${expr} }`)
      expect(["ok", "error"]).toContain(r.status)
    }
  })

  test("después de un corte por memoria, la siguiente ejecución funciona", async () => {
    const { runtime } = runtimeWith({ limits: { memoryMb: 16 } })
    const s = runtime.createSession({})
    await executed(runtime.execute(s, { source: `async function main() { const a: string[] = []; for (;;) a.push("x".repeat(100000)) }` }))
    const r = await executed(runtime.execute(s, { source: `async function main() { return 1 + 1 }` }))
    expect(r.result.output).toBe(2)
  })
})

describe("console en el sandbox", () => {
  // Visto con Gemma en la demo (2026-12-18): un console.error costaba un intento de validación.
  test("error, warn, info y debug compilan y van a los logs como log", async () => {
    const { runtime } = runtimeWith()
    const s = runtime.createSession({})
    const r = await executed(
      runtime.execute(s, { source: `async function main() { console.error("e", 1); console.warn("w"); console.info("i"); console.debug({ d: true }); console.log("l"); return 1 }` }),
    )
    expect(r.logs).toEqual(["e 1", "w", "i", '{"d":true}', "l"])
  })
})
