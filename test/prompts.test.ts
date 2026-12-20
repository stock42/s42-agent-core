import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { agentCore, CORE_PROMPT, CORE_PROMPT_HASH, CORE_PROMPT_VERSION, loadFunctions, promptHash, sqliteStorage, type AgentEvent, type StorageDriver } from "../src/index.ts"
import { createCobranzasBackend } from "../fixtures/cobranzas/backend.ts"
import { CATALOG, JWT, scriptedLLM, toolCall } from "./helpers.ts"

const PROGRAM = `async function main() {
  const res = await fetch("/customers/active-debt", { method: "POST", body: { currency: "ARS", activeDebtGtCents: 300_000_000, cursor: null, limit: 100 } })
  const page = await res.json()
  return { output: page.items.length, err: null }
}`
const SYSTEM = "Sos un agente de cobranzas."

function setup(override?: string) {
  const storage: StorageDriver = sqliteStorage({ path: ":memory:" })
  const agent = new agentCore({
    name: "Agente de prueba",
    version: "0.0.1",
    functionsMap: loadFunctions(CATALOG),
    storage,
    transport: createCobranzasBackend().transport,
    dangerouslyOverrideCorePrompt: override,
  })
  return { agent, storage }
}

async function runOnce(agent: agentCore) {
  const events: AgentEvent[] = []
  const llm = scriptedLLM([
    () => toolCall("explore", { queries: [{ key: "debt", query: "clientes con deuda activa", effect: "read", detail: "contract" }] }),
    () => toolCall("execute", { source: PROGRAM }),
    () => ({ content: "listo", toolCalls: [] }),
  ])
  const result = await agent.run({ llm, system_prompting: SYSTEM, user_prompting: "¿Quién debe?", user_jwt: JWT, onEvent: (e) => void events.push(e) })
  await new Promise((r) => setTimeout(r, 10))
  return { result, events, llm }
}

const warn = spyOn(console, "warn").mockImplementation(() => {})
afterEach(() => warn.mockClear())

describe("prompts en tres capas", () => {
  test("el core vive en la librería y cada ejecución guarda versión y hashes", async () => {
    const { agent, storage } = setup()
    const { result, events, llm } = await runOnce(agent)
    const system = (llm.seen[0] as Array<{ role: string; content: string }>)[0]!.content
    expect(system.startsWith(SYSTEM)).toBe(true)
    expect(system).toContain(CORE_PROMPT.trim())
    const expected = { coreVersion: CORE_PROMPT_VERSION, coreHash: CORE_PROMPT_HASH, coreOverridden: false, systemHash: promptHash(SYSTEM) }
    expect(events[0]!.type).toBe("run.start")
    expect((events[0]!.data as any).prompts).toMatchObject(expected)
    const start = (await storage.runsOf(result.requestId)).find((r) => r.phase === "start")!
    expect(JSON.parse(String(start.prompts))).toMatchObject({ ...expected, provider: "scripted" })
    // Sólo hashes: el texto de los prompts no va al registro ni a los eventos.
    expect(JSON.stringify(events)).not.toContain(SYSTEM)
    expect(warn).not.toHaveBeenCalled()
  })

  test("el override de emergencia avisa al arrancar y marca cada ejecución", async () => {
    const custom = "## Reglas propias\n- Usá explore y execute."
    const { agent, storage } = setup(custom)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain("dangerouslyOverrideCorePrompt")
    const { result, events, llm } = await runOnce(agent)
    const system = (llm.seen[0] as Array<{ role: string; content: string }>)[0]!.content
    expect(system).toContain(custom)
    expect(system).not.toContain(CORE_PROMPT.trim())
    const start = (await storage.runsOf(result.requestId)).find((r) => r.phase === "start")!
    const prompts = JSON.parse(String(start.prompts))
    expect(prompts).toMatchObject({ coreOverridden: true, coreHash: promptHash(custom), coreVersion: `${CORE_PROMPT_VERSION}+override` })
    expect((events.find((e) => e.type === "run.start")!.data as any).prompts.coreOverridden).toBe(true)
    expect(events.find((e) => e.type === "sandbox.call")!.data).toMatchObject({ coreOverridden: true, coreHash: promptHash(custom) })
  })
})
