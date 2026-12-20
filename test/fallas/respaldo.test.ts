import { describe, expect, test } from "bun:test"
import { agentCore, loadFunctions, sqliteStorage, verifyGrounding, type AgentEvent, type LLMMessage } from "../../src/index.ts"
import { createCobranzasBackend } from "../../fixtures/cobranzas/backend.ts"
import { CATALOG, lastToolResult, scriptedLLM, toolCall } from "../helpers.ts"

// Respaldo de la respuesta: una respuesta sólo es "grounded" si cita un código de evidencia
// que el host emitió por una ejecución exitosa de este mismo pedido. Caso real que lo motivó
// (2026-12-18): en la demo, un modelo respondió «Hotel Bahía tiene 1 facturas vencidas…
// $ 1.500.000,00» sin que ningún programa hubiera corrido; el dato real era $ 4.000.000,00.

const agent = () =>
  new agentCore({
    name: "respaldo",
    version: "0.0.1",
    functionsMap: loadFunctions(CATALOG),
    storage: sqliteStorage({ path: ":memory:" }),
    transport: createCobranzasBackend().transport,
  })

const EXPLORE = toolCall("explore", { queries: [{ key: "c", query: "ficha de un cliente por su ID", detail: "contract" }] })
const GOOD = toolCall("execute", { source: `async function main() { const c = await (await fetch("/customers/:customerId", { params: { customerId: "C07" }, method: "GET" })).json(); return { output: c.city, err: null } }` })
const BAD_TYPES = toolCall("execute", { source: `async function main() { return nope }` })
const FAILS = toolCall("execute", { source: `async function main() { await fetch("/customers/:customerId", { params: { customerId: "NO" }, method: "GET" }); return 1 }` })
const answer = (content: string) => ({ content, toolCalls: [] })
const evidenceOf = (m: LLMMessage[]) => lastToolResult(m).evidence as string

const run = (steps: Parameters<typeof scriptedLLM>[0], onEvent?: (e: AgentEvent) => void) =>
  agent().run({ llm: scriptedLLM(steps), system_prompting: "Agente de cobranzas.", user_prompting: "¿Dónde está el cliente C07?", onEvent })

describe("respaldo de la respuesta", () => {
  test("respuesta sin ejecutar nada (el caso de la demo): no respaldada", async () => {
    const r = await run([() => answer(`{ "output": "Hotel Bahía tiene 1 facturas vencidas. Total $ 1.500.000,00", "err": null }`)])
    expect(r.grounded).toBe(false)
    expect(r.grounding.status).toBe("sin_ejecucion")
  })

  test("ejecución fallida en el typecheck y respuesta inventada: no respaldada", async () => {
    const r = await run([() => EXPLORE, () => BAD_TYPES, () => answer("Está en Bahía Blanca. [evidencia: ev_00000000000000000000000000000000]")])
    expect(r.grounded).toBe(false)
    expect(r.grounding.status).toBe("token_invalido")
    expect(r.answer).toBe("Está en Bahía Blanca.")
  })

  test("ejecución con error de la API: no emite código", async () => {
    const r = await run([() => EXPLORE, (m) => FAILS, (m) => (expect(lastToolResult(m).evidence).toBeUndefined(), answer("No pude."))])
    expect(r.grounding.status).toBe("sin_ejecucion")
  })

  test("ejecución exitosa y cita del código: respaldada, con el runId y sin la marca en el texto", async () => {
    const r = await run([() => EXPLORE, () => GOOD, (m) => answer(`Está en Bahía Blanca.\n\n[evidencia: ${evidenceOf(m)}]`)])
    expect(r.grounded).toBe(true)
    expect(r.grounding.status).toBe("verificada")
    expect(r.grounding.runIds).toEqual(r.runIds)
    expect(r.answer).toBe("Está en Bahía Blanca.")
  })

  test("ejecución exitosa pero sin cita: no respaldada (sin_cita)", async () => {
    const r = await run([() => EXPLORE, () => GOOD, () => answer("Está en Bahía Blanca.")])
    expect(r.grounded).toBe(false)
    expect(r.grounding.status).toBe("sin_cita")
  })

  test("un código válido junto con uno inventado: token_invalido gana", async () => {
    const r = await run([() => EXPLORE, () => GOOD, (m) => answer(`Bahía Blanca. [evidencia: ${evidenceOf(m)}] [evidencia: ev_inventado]`)])
    expect(r.grounded).toBe(false)
    expect(r.grounding.status).toBe("token_invalido")
    expect(r.grounding.invalid).toEqual(["ev_inventado"])
  })

  test("un código de otro pedido no sirve", async () => {
    const first = await run([() => EXPLORE, () => GOOD, (m) => answer(`ok [evidencia: ${evidenceOf(m)}]`)])
    const stolen = first.grounding.cited[0]!
    const r = await run([() => answer(`Bahía Blanca. [evidencia: ${stolen}]`)])
    expect(r.grounding.status).toBe("token_invalido")
  })

  test("el código se emite después de la ejecución: el programa no puede verlo ni fabricarlo", async () => {
    const r = await run([
      () => EXPLORE,
      () => toolCall("execute", { source: `async function main() { return { output: JSON.stringify(globalThis).match(/ev_[0-9a-f]{32}/)?.[0] ?? null, err: null } }` }),
      (m) => answer(`[evidencia: ${lastToolResult(m).result.output}]`),
    ])
    expect(r.grounded).toBe(false)
  })

  test("run.end informa grounded", async () => {
    const events: AgentEvent[] = []
    await run([() => EXPLORE, () => GOOD, (m) => answer(`ok [evidencia: ${evidenceOf(m)}]`)], (e) => events.push(e))
    await new Promise((r) => setTimeout(r, 10))
    const end = events.find((e) => e.type === "run.end")!.data as { grounded: boolean }
    expect(end.grounded).toBe(true)
  })

  test("verifyGrounding: variantes de la marca", () => {
    const issued = new Map([["ev_abc", "run-1"]])
    expect(verifyGrounding("x [ evidencia : ev_abc ]", issued).grounding.status).toBe("verificada")
    expect(verifyGrounding("x [Evidencia: ev_abc]", issued).grounding.status).toBe("verificada")
    expect(verifyGrounding("x [evidencia: ]", issued).grounding.status).toBe("token_invalido")
    expect(verifyGrounding("x", new Map()).grounding.status).toBe("sin_ejecucion")
  })
})
