// 04 — Live events and the audit log / Eventos en vivo y registro de auditoría
//
// `onEvent` receives typed events (run.start, llm.request, explore.call, explore.result,
// llm.code, validation.error, sandbox.call, sandbox.fetch, approval.required,
// sandbox.result, run.error, run.end) with requestId, runId and seq. Events never carry the
// JWT or keys; the callback never blocks the run. Forward them to a websocket, a log, or
// Redis Streams (`eventStream: { url }`, watched with `bun run monitor`).
//
// Every execution is stored in `code_runs` (one row at start, one at end) with the exact
// source, contracts, calls, result and usage. SQLite (`bun:sqlite`) is the default storage;
// `mongoStorage({ uri, dbName })` is the optional alternative (install `mongodb`).
// Cada ejecución queda en `code_runs` (fila de inicio y de fin).
//
// Run / Correr:  bun examples/04-events-and-storage.ts
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentCore, loadFunctions, memoryBackend, sqliteStorage, type AgentEvent, type CatalogEntry } from "s42-agent-core"
import { callTool, lastToolResult, pickProvider, say } from "./shared.ts"

const catalog: CatalogEntry[] = [
  {
    function_name: "tickets.listOpen",
    function_description: "Open support tickets, oldest first.",
    endpoint: { method: "GET", path: "/tickets/open" },
    function_mode: "read",
    function_output: {
      type: "array",
      items: { type: "object", required: ["id", "title", "ageHours"], properties: { id: { type: "string" }, title: { type: "string" }, ageHours: { type: "integer" } } },
    },
    version: 1,
  },
]

const dir = mkdtempSync(join(tmpdir(), "s42-example-"))
const dbPath = join(dir, "agent.sqlite")

const agent = new agentCore({
  name: "Helpdesk (example)",
  version: "0.1.0",
  functionsMap: loadFunctions(catalog),
  storage: sqliteStorage({ path: dbPath }),
  transport: memoryBackend({
    "GET /tickets/open": () => [
      { id: "T-9", title: "Cannot log in", ageHours: 50 },
      { id: "T-12", title: "Invoice PDF is blank", ageHours: 30 },
      { id: "T-15", title: "Typo on pricing page", ageHours: 2 },
    ],
  }),
  debug: { dir: join(dir, "debug") }, // writes <runId>.ts for every program (and failed attempts)
})

const onEvent = (e: AgentEvent) => {
  const data = JSON.stringify(e.data) ?? ""
  console.log(`#${String(e.seq).padStart(2)} ${e.type.padEnd(17)} ${data.length > 90 ? data.slice(0, 87) + "..." : data}`)
}

const llm = pickProvider([
  () => callTool("explore", { queries: [{ key: "t", query: "open support tickets", detail: "contract" }] }),
  () =>
    callTool("execute", {
      source: `async function main() {
  const open: TicketsListOpenOutput = await (await fetch("/tickets/open", { method: "GET" })).json()
  return { output: open.filter((t) => t.ageHours > 24).map((t) => t.id), err: null }
}`,
    }),
  (m) => say(`Tickets older than a day: ${lastToolResult(m).result.output.output.join(", ")}.\n\n[evidencia: ${lastToolResult(m).evidence}]`),
])

const result = await agent.run({
  llm,
  system_prompting: "Helpdesk assistant. Answer briefly, in English.",
  user_prompting: "Which open tickets are older than a day?",
  onEvent,
})
await Bun.sleep(10) // events are delivered asynchronously
console.log("\nanswer:", result.answer, `(grounded: ${result.grounded})`)

// The audit log is plain SQL.
const db = new Database(dbPath, { readonly: true })
const rows = db.query("SELECT phase, status, duration_ms, usage FROM code_runs WHERE request_id = ? ORDER BY at").all(result.requestId) as Array<{ phase: string; status: string | null; duration_ms: number | null; usage: string | null }>
for (const r of rows) console.log(`code_runs ${r.phase.padEnd(5)} status=${r.status ?? "-"} ms=${r.duration_ms ?? "-"} usage=${r.usage ?? "-"}`)
db.close()
rmSync(dir, { recursive: true, force: true })
