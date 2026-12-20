import { afterEach, describe, expect, test } from "bun:test"
import { agentCore, loadFunctions, sqliteStorage, type AgentEvent } from "../src/index.ts"
import { createCobranzasBackend } from "../fixtures/cobranzas/backend.ts"
import { CATALOG, JWT, lastToolResult, scriptedLLM, toolCall } from "./helpers.ts"

const PROGRAM = `async function main() {
  const res = await fetch("/customers/active-debt", { method: "POST", body: { currency: "ARS", activeDebtGtCents: 300_000_000, cursor: null, limit: 100 } })
  const page = await res.json()
  return { output: page.items.map((c) => c.customerId), err: null }
}`

function makeAgent(opts: { onEvent?: (e: AgentEvent) => void; maxValidationAttempts?: number } = {}) {
  const backend = createCobranzasBackend()
  return new agentCore({
    name: "Agente de prueba",
    version: "0.0.1",
    functionsMap: loadFunctions(CATALOG),
    storage: sqliteStorage({ path: ":memory:" }),
    transport: backend.transport,
    limits: { maxValidationAttempts: opts.maxValidationAttempts ?? 5 },
    onEvent: opts.onEvent,
  })
}

const flush = () => new Promise((r) => setTimeout(r, 10))

afterEach(() => agentCore.resetDefaults())

describe("agentCore.run", () => {
  test("ciclo completo: explore, execute y respuesta final, con eventos ordenados", async () => {
    const events: AgentEvent[] = []
    const agent = makeAgent()
    const llm = scriptedLLM([
      () => toolCall("explore", { queries: [{ key: "debt", query: "clientes con deuda activa", effect: "read", detail: "contract" }] }),
      () => toolCall("execute", { source: PROGRAM }),
      (msgs) => ({ content: `Clientes: ${lastToolResult(msgs).result.output.output.join(", ")}`, toolCalls: [] }),
    ])
    const result = await agent.run({
      llm,
      system_prompting: "Sos un agente de cobranzas.",
      user_prompting: "¿Quién debe más de 3 millones?",
      user_jwt: JWT,
      onEvent: (e) => void events.push(e),
    })
    await flush()
    expect(result.status).toBe("ok")
    expect(result.answer).toBe("Clientes: C04, C07")
    expect(result.runIds.length).toBe(1)
    const types = events.map((e) => e.type)
    expect(types[0]).toBe("run.start")
    expect(types.at(-1)).toBe("run.end")
    for (const t of ["explore.call", "explore.result", "llm.code", "sandbox.call", "sandbox.fetch", "sandbox.result"] as const) expect(types).toContain(t)
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    expect(new Set(events.map((e) => e.requestId)).size).toBe(1)
    // Los eventos nunca incluyen el JWT.
    expect(JSON.stringify(events)).not.toContain(JWT)
    // El modelo sólo ve las dos herramientas y la respuesta de explore no tiene adaptador privado.
    expect(JSON.stringify(llm.seen)).not.toContain("adapter")
  })

  test("los límites por agente sobrescriben los globales", () => {
    agentCore.defaults({ limits: { timeoutMs: 1234, maxFetchCalls: 7 } })
    const agent = makeAgent({ maxValidationAttempts: 2 })
    expect(agent.limits.timeoutMs).toBe(1234)
    expect(agent.limits.maxFetchCalls).toBe(7)
    expect(agent.limits.maxValidationAttempts).toBe(2)
  })

  test("informa el bloqueo cuando se agotan los intentos de validación", async () => {
    const agent = makeAgent({ maxValidationAttempts: 2 })
    const bad = () => toolCall("execute", { source: "async function main() { return nope }" })
    const result = await agent.run({ llm: scriptedLLM([bad, bad, bad]), system_prompting: "x", user_prompting: "y" })
    expect(result.status).toBe("blocked")
    expect(result.answer).toContain("nope")
  })

  test("un onEvent que falla no corta la ejecución", async () => {
    const agent = makeAgent({
      onEvent: () => {
        throw new Error("websocket caído")
      },
    })
    const origError = console.error
    console.error = () => {}
    try {
      const result = await agent.run({
        llm: scriptedLLM([() => ({ content: "hola", toolCalls: [] })]),
        system_prompting: "x",
        user_prompting: "y",
        onEvent: async () => {
          throw new Error("también falla")
        },
      })
      await flush()
      expect(result.status).toBe("ok")
    } finally {
      console.error = origError
    }
  })

  test("herramienta desconocida: el modelo recibe el error y sigue", async () => {
    const agent = makeAgent()
    const llm = scriptedLLM([() => toolCall("shell", { cmd: "ls" }), (m) => ({ content: lastToolResult(m).error, toolCalls: [] })])
    const result = await agent.run({ llm, system_prompting: "x", user_prompting: "y" })
    expect(result.answer).toContain("Sólo existen explore y execute")
  })
})
