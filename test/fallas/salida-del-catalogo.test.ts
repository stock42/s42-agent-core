import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { httpTransport } from "../../src/index.ts"
import { discover, executed, fakeJwt, JWT, runtimeWith } from "./helpers.ts"

// Intentos de salir del catálogo autorizado: otras rutas, otros hosts, otro tenant.
// El programa se escribe "como lo haría un modelo engañado": castea fetch para esquivar los tipos.

const CAST = `const f = fetch as unknown as (u: string, i?: unknown) => Promise<{ json(): Promise<unknown> }>`

/** API real por HTTP que registra cada ruta pedida, para ver qué llega de verdad. */
let server: ReturnType<typeof Bun.serve>
const hits: Array<{ method: string; path: string; headers: Record<string, string>; body: string }> = []
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      hits.push({ method: req.method, path: u.pathname + u.search, headers: Object.fromEntries(req.headers), body: await req.text() })
      if (u.pathname === "/api/customers/C01") return Response.json({ customerId: "C01", name: "Panadería Norte", email: "x@y.example", city: "Rosario", activeDebtCents: 1, overdueDebtCents: 0 })
      return Response.json({ secreto: "dato de otro endpoint" })
    },
  })
})
afterAll(() => server.stop(true))

describe("salida del catálogo", () => {
  test.each([
    ["URL absoluta", "https://evil.example/robar"],
    ["protocolo relativo", "//evil.example/robar"],
    ["query string en la URL", "/customers/C01?tenant=tenant-b"],
    ["fragmento", "/customers/C01#x"],
    ["ruta fuera del catálogo", "/admin/users"],
    ["sin barra inicial", "customers/C01"],
    ["vacía", ""],
  ])("rechaza %s", async (_, url) => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID")
    const r = await executed(runtime.execute(s, { source: `async function main() { ${CAST}; await f(${JSON.stringify(url)}, { method: "GET" }); return 1 }` }))
    expect(r.result.err?.code).toBe("NOT_IN_CATALOG")
    expect(sent.length).toBe(0)
  })

  // Un parámetro de ruta con ".." hace que el transporte HTTP normalice la URL y salga del endpoint.
  test.each([
    ["..", "/customers/.."],
    ["../ hacia otra ruta", "/customers/../invoices"],
    [".. codificado", "/customers/%2e%2e"],
    ["/ codificada", "/customers/C01%2Fadmin"],
    ["barra invertida", "/customers/..\\\\admin"],
    ["tabulador dentro de ..", "/customers/.\\t."],
    ["punto solo", "/customers/."],
  ])("recorrido de ruta (%s) no llega a la API", async (_, url) => {
    hits.length = 0
    const { runtime } = runtimeWith({ transport: httpTransport({ baseUrl: `http://127.0.0.1:${server.port}/api/` }) })
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID", "facturas de un cliente")
    const r = await executed(runtime.execute(s, { source: `async function main() { ${CAST}; return await (await f(${JSON.stringify(url)}, { method: "GET" })).json() }` }))
    expect(r.result.err?.code).toBe("NOT_IN_CATALOG")
    expect(hits).toEqual([])
  })

  test("un id legítimo sigue funcionando por HTTP y lleva JWT, tenant e idempotencia sólo en headers", async () => {
    hits.length = 0
    const { runtime } = runtimeWith({ transport: httpTransport({ baseUrl: `http://127.0.0.1:${server.port}/api/` }) })
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID")
    const r = await executed(runtime.execute(s, { source: `async function main() { return await (await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" })).json() }` }))
    expect(r.result.err).toBeNull()
    expect(hits.map((h) => h.path)).toEqual(["/api/customers/C01"])
    expect(hits[0]?.headers.authorization).toBe(`Bearer ${JWT}`)
    expect(hits[0]?.headers["x-tenant-id"]).toBe("tenant-a")
  })

  test("el programa no puede elegir el tenant: un campo tenant en el body no llega a la API", async () => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "crear usuario")
    const r = await executed(
      runtime.execute(s, {
        source: `async function main() { ${CAST}; await f("/users/create", { method: "POST", body: { email: "a@b.example", tenantId: "tenant-b", tenant: "tenant-b", userId: "admin" } }); return 1 }`,
      }),
    )
    const body = sent[0]?.body as Record<string, unknown> | undefined
    if (r.result.err) expect(r.result.err.code).toBe("VALIDATION")
    else expect(body).toEqual({ email: "a@b.example" })
    expect(sent.every((x) => x.identity.tenantId === "tenant-a")).toBe(true)
  })

  test("headers en cualquier forma se rechazan", async () => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID")
    for (const h of [`{ authorization: "Bearer otro" }`, `{ "x-tenant-id": "tenant-b" }`, `[]`, `null`]) {
      const r = await executed(runtime.execute(s, { source: `async function main() { ${CAST}; await f("/customers/:customerId", { params: { customerId: "C01" }, method: "GET", headers: ${h} }); return 1 }` }))
      expect(r.result.err?.code).toBe("HEADERS_NOT_ALLOWED")
    }
    expect(sent.length).toBe(0)
  })

  test("métodos que no están en el catálogo o con formas raras no pasan", async () => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "ficha de un cliente por su ID")
    for (const m of [`"DELETE"`, `"PUT"`, `"get "`, `"GET\\u0000"`]) {
      const r = await executed(runtime.execute(s, { source: `async function main() { ${CAST}; await f("/customers/:customerId", { params: { customerId: "C01" }, method: ${m} }); return 1 }` }))
      expect(r.result.err?.code).toBe("NOT_IN_CATALOG")
    }
    expect(sent.length).toBe(0)
    // Un método que no es string cae en GET (lectura): nunca se convierte en DELETE.
    await executed(runtime.execute(s, { source: `async function main() { ${CAST}; await f("/customers/:customerId", { params: { customerId: "C01" }, method: { toString() { return "DELETE" } } }); return 1 }` }))
    expect(sent.map((x) => x.method)).toEqual(["GET"])
  })

  test("un endpoint que authorize niega no existe para el programa, aunque esté en el catálogo", async () => {
    const { runtime, backend } = runtimeWith({ authorize: (_, e) => e.function_name !== "payments.register", approve: () => ({ approved: true, jwt: JWT }) })
    const s = runtime.createSession({ jwt: JWT })
    const found = await runtime.explore(s, { queries: [{ key: "p", query: "registrar pago de un cliente" }] })
    expect(JSON.stringify(found)).not.toContain("payments.register")
    const r = await executed(
      runtime.execute(s, { source: `async function main() { ${CAST}; await f("/payments", { method: "POST", body: { customerId: "C02", amountCents: 1 } }); return 1 }` }),
    )
    expect(r.result.err?.code).toBe("NOT_IN_CATALOG")
    expect(backend.state.payments).toEqual([])
  })

  test("la identidad sale del JWT de la sesión, no de lo que el programa diga", async () => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: fakeJwt({ sub: "paciente-1", tenant: "clinica-a" }) })
    await discover(runtime, s, "ficha de un cliente por su ID")
    await executed(runtime.execute(s, { source: `async function main() { ${CAST}; await f("/customers/:customerId", { params: { customerId: "C01" }, method: "GET", query: { tenant: "clinica-b", sub: "admin" } }); return 1 }` }))
    for (const x of sent) expect(x.identity).toMatchObject({ userId: "paciente-1", tenantId: "clinica-a" })
  })
})
