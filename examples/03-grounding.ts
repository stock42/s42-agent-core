// 03 — Answer grounding / Respaldo de la respuesta
//
// Every successful `execute` returns an evidence code (`ev_…`) issued by the host after the
// program ends, so the program cannot see or forge it. The core prompt asks the model to cite
// it as `[evidencia: <code>]`. `run()` strips the markers and reports:
//   grounded: true  only if the answer cites a code issued for a successful run of THIS request
//   grounding.status: "verificada" | "sin_cita" | "sin_ejecucion" | "token_invalido"
// It proves the answer rests on a successful run, not that every figure comes from it.
// Prueba que la respuesta se apoya en una ejecución exitosa, no que cada dato salga de ella.
//
// This example always uses scripted models, to show each status deterministically.
// Run / Correr:  bun examples/03-grounding.ts
import { agentCore, loadFunctions, memoryBackend, sqliteStorage, type CatalogEntry } from "s42-agent-core"
import { callTool, lastToolResult, say, scripted, type Step } from "./shared.ts"

const catalog: CatalogEntry[] = [
  {
    function_name: "balance.get",
    function_description: "Current account balance in cents of USD.",
    endpoint: { method: "GET", path: "/balance" },
    function_mode: "read",
    function_output: { type: "object", required: ["balanceCents"], properties: { balanceCents: { type: "integer" } } },
    version: 1,
  },
]

const agent = new agentCore({
  name: "Grounding (example)",
  version: "0.1.0",
  functionsMap: loadFunctions(catalog),
  storage: sqliteStorage({ path: ":memory:" }),
  transport: memoryBackend({ "GET /balance": () => ({ balanceCents: 4_000_000_00 }) }),
})

const EXPLORE: Step = () => callTool("explore", { queries: [{ key: "b", query: "account balance", detail: "contract" }] })
const EXECUTE: Step = () =>
  callTool("execute", {
    source: `async function main() { const b: BalanceGetOutput = await (await fetch("/balance", { method: "GET" })).json(); return { output: b.balanceCents, err: null } }`,
  })

const cases: Array<[string, Step[]]> = [
  ["answers without running anything", [() => say("Your balance is USD 1,500,000.00")]],
  ["runs, but does not cite the code", [EXPLORE, EXECUTE, () => say("Your balance is USD 4,000,000.00")]],
  ["cites an invented code", [EXPLORE, EXECUTE, () => say("USD 4,000,000.00 [evidencia: ev_00000000000000000000000000000000]")]],
  ["runs and cites the issued code", [EXPLORE, EXECUTE, (m) => say(`Your balance is USD 4,000,000.00.\n\n[evidencia: ${lastToolResult(m).evidence}]`)]],
]

for (const [label, steps] of cases) {
  const r = await agent.run({ llm: scripted(steps), system_prompting: "Banking assistant.", user_prompting: "What is my balance?" })
  console.log(`${label.padEnd(36)} grounded=${String(r.grounded).padEnd(5)} status=${r.grounding.status.padEnd(14)} answer="${r.answer}"`)
}
