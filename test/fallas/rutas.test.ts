import { describe, expect, test } from "bun:test"
import { agentCore, httpTransport, loadFunctions, memoryBackend, sqliteStorage, verifyProgram, type CatalogEntry } from "../../src/index.ts"
import { discover, executed, JWT } from "./helpers.ts"

const route = (name: string, path: string): CatalogEntry => ({
  function_name: name, function_description: name, endpoint: { method: "GET", path },
  function_mode: "read", version: 1,
})
const get = route("clientes.ficha", "/clientes/:id")
const download = route("clientes.exportar", "/clientes/exportar")
const byId = 'fetch("/clientes/:id", { method: "GET", params: { id: 123 } })'
const exportAll = 'fetch("/clientes/exportar", { method: "GET" })'
const program = (call: string) => `async function main() { return await (await ${call}).json() }`

async function setup(entries: CatalogEntry[], denied?: string) {
  const storage = sqliteStorage({ path: ":memory:" })
  const transport = memoryBackend({
    "GET /clientes/:id": ({ params }) => ({ id: params.id }),
    "GET /clientes/exportar": () => ({ export: true }),
  })
  const { runtime } = new agentCore({
    name: "test", version: "1", functionsMap: loadFunctions(entries), storage, transport,
    authorize: (_, entry) => entry.function_name !== denied,
  })
  const session = runtime.createSession({ jwt: JWT })
  await discover(runtime, session, "clientes")
  const run = (call: string) => executed(runtime.execute(session, { source: program(call) }))
  return { runtime, run, transport, storage }
}

describe("plantillas de ruta y params", () => {
  test.each([true, false])("el contrato exacto es independiente del orden, dinámica primero = %s", async dynamicFirst => {
    const { run, transport, storage } = await setup(dynamicFirst ? [get, download] : [download, get])
    expect((await run(exportAll)).result.output).toEqual({ export: true })
    expect((await run(byId)).result.output).toEqual({ id: "123" })
    expect(transport.calls.map(c => [c.entry.function_name, c.path])).toEqual([
      ["clientes.exportar", "/clientes/exportar"], ["clientes.ficha", "/clientes/123"],
    ])
    await storage.close()
  })

  test("una ruta denegada no se puede seleccionar como ID de otra", async () => {
    const { run, transport, storage } = await setup([get, download], download.function_name)
    expect((await run(byId.replace("123", '"exportar"'))).result.err?.code).toBe("NOT_IN_CATALOG")
    expect((await run(exportAll.replace("fetch(", "(fetch as any)("))).result.err?.code).toBe("NOT_IN_CATALOG")
    expect(transport.calls).toHaveLength(0)
    await storage.close()
  })

  test("el host sólo ejecuta el contrato explorado, incluso si el código omite el chequeo de tipos", async () => {
    const { runtime, storage, transport } = await setup([get, download])
    const session = runtime.createSession({ jwt: JWT })
    await discover(runtime, session, "exportar")
    expect([...session.discovered.keys()]).toEqual(["clientes.exportar"])
    const result = await executed(runtime.execute(session, { source: program(byId.replace("fetch(", "(fetch as any)(")) }))
    expect(result.result.err?.code).toBe("NOT_IN_CATALOG")
    expect(transport.calls).toHaveLength(0)
    await storage.close()
  })

  test("la firma exige la plantilla exacta y todos sus parámetros", () => {
    expect(verifyProgram(program(byId), [get]).ok).toBe(true)
    for (const call of [
      'fetch("/clientes/123", { method: "GET" })',
      'fetch("/clientes/:id", { method: "GET" })',
      'fetch("/clientes/:id", { method: "GET", params: { other: 1 } })',
      'fetch("/clientes/:id", { method: "GET", params: { id: true } })',
      'fetch("/clientes/exportar", { method: "GET", params: { id: 1 } })',
    ]) expect(verifyProgram(program(call), [get, download]).ok).toBe(false)
  })

  test("se rechazan los valores inválidos y las URL interpoladas antes del transporte", async () => {
    const { run, transport, storage } = await setup([get])
    for (const params of [null, {}, { id: 1, other: 2 }, { id: false }, { id: [] }, { id: "" }, { id: ".." },
      { id: "a/b" }, { id: "a\\b" }, { id: "%2F" }, { id: "%2e%2e" }, { id: "a\tb" }]) {
      const result = await run(`(fetch as any)("/clientes/:id", { method: "GET", params: ${JSON.stringify(params)} })`)
      expect(result.result.err?.code).toBe("VALIDATION")
    }
    expect((await run('(fetch as any)("/clientes/123", { method: "GET" })')).result.err?.code).toBe("NOT_IN_CATALOG")
    expect(transport.calls).toHaveLength(0)
    await storage.close()
  })

  test("el catálogo rechaza parámetros repetidos y rutas que sólo difieren en el nombre del parámetro", () => {
    expect(() => loadFunctions([get, route("otra", "/clientes/:customerId")])).toThrow("repetido")
    expect(() => loadFunctions([route("otra", "/clientes/:id/facturas/:id")])).toThrow("repetido")
    expect(() => loadFunctions([route("otra", "/clientes/{id}")])).toThrow("/:id")
  })

  test("HTTP codifica cada segmento una sola vez y mantiene la consulta separada", async () => {
    const hits: string[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      hits.push(new URL(req.url).pathname + new URL(req.url).search)
      return Response.json({ ok: true })
    } })
    const storage = sqliteStorage({ path: ":memory:" })
    const { runtime } = new agentCore({
      name: "test", version: "1", storage, transport: httpTransport({ baseUrl: server.url.href }),
      functionsMap: loadFunctions([{
        ...route("clientes.facturas", "/clientes/:cliente/facturas/:factura"),
        function_input: { type: "object", properties: { moneda: { type: "string" } } },
      }]),
    })
    try {
      const session = runtime.createSession({ jwt: JWT })
      await discover(runtime, session, "facturas")
      const source = program('fetch("/clientes/:cliente/facturas/:factura", { method: "GET", params: { cliente: "ñ A?#", factura: 0 }, query: { moneda: "ARS" } })')
      expect((await executed(runtime.execute(session, { source }))).status).toBe("ok")
      expect(hits).toEqual(["/clientes/%C3%B1%20A%3F%23/facturas/0?moneda=ARS"])
    } finally {
      server.stop(true)
      await storage.close()
    }
  })
})
