// 02 — Writes with approval and idempotency / Escrituras con aprobación e idempotencia
//
// A staff member requests a refund and a supervisor approves in a public chat.
// An explicit task ID lets the host retry the same order in a later run.
// Una persona solicita el reembolso, otra aprueba con su propio JWT y el agente
// conserva el resultado de la operación para los reintentos autorizados.
//
// Run / Correr:  bun examples/02-write-with-approval.ts
import { agentCore, loadFunctions, memoryBackend, sqliteStorage, type Approver, type CatalogEntry } from "s42-agent-core"
import { callTool, demoJwt, lastToolResult, pickProvider, say } from "./shared.ts"

const catalog: CatalogEntry[] = [
  {
    function_name: "refunds.create",
    function_description: "Refund an order. Amount in cents of USD. Requires human approval.",
    endpoint: { method: "POST", path: "/refunds" },
    function_mode: "write",
    requires_approval: true,
    function_input: {
      type: "object",
      required: ["orderId", "amountCents", "reason"],
      properties: { orderId: { type: "string" }, amountCents: { type: "integer", minimum: 1 }, reason: { type: "string" } },
    },
    function_output: {
      type: "object",
      required: ["refundId", "status"],
      properties: { refundId: { type: "string" }, status: { type: "string" } },
    },
    tags: ["refunds"],
    version: 1,
  },
]

const refunds: Array<{ refundId: string; orderId: string; amountCents: number }> = []
const backend = memoryBackend({
  "POST /refunds": ({ body }) => {
    const b = body as { orderId: string; amountCents: number }
    const refund = { refundId: `R${refunds.length + 1}`, orderId: b.orderId, amountCents: b.amountCents }
    refunds.push(refund)
    return { refundId: refund.refundId, status: "created" }
  },
})

// Synthetic credentials only. The application authenticates each message and approval.
const sender = demoJwt({ sub: "agent-7", tenant: "shop-a", roles: ["support"] })
const supervisor = demoJwt({ sub: "supervisor-2", tenant: "shop-a", roles: ["supervisor"] })
const approve: Approver = async (req) => {
  console.log(`  approval requested: ${req.summary} (expires ${req.expiresAt})`)
  return { approved: true, jwt: supervisor }
}

const agent = new agentCore({
  name: "Support agent (example)",
  version: "0.1.0",
  functionsMap: loadFunctions(catalog),
  storage: sqliteStorage({ path: ":memory:" }),
  transport: backend,
  approve,
  agentId: "support",
  serviceId: "refunds",
  authorize: (identity, _entry, action) => action === "approve"
    ? identity.roles.includes("supervisor")
    : identity.roles.includes("support"),
  authorizeCachedWrite: ({ identity, requestedBy }) => identity.userId === requestedBy,
})

const PROGRAM = `async function main() {
  const res = await fetch("/refunds", { method: "POST", body: { orderId: "O-1001", amountCents: 2500, reason: "damaged item" } })
  const refund: RefundsCreateOutput = await res.json()
  return { output: refund, err: null }
}`

const script = () =>
  pickProvider([
    () => callTool("explore", { queries: [{ key: "r", query: "refund an order", effect: "write", detail: "contract" }] }),
    () => callTool("execute", { source: PROGRAM }),
    (m) => {
      const r = lastToolResult(m)
      return say(`Refund ${r.result.output.output.refundId} created.\n\n[evidencia: ${r.evidence}]`)
    },
  ])

const conversation_id = "conv-example-02"
const ask = (llm = script()) =>
  agent.run({
    llm,
    system_prompting: "You are a support agent. Answer briefly, in English.",
    user_prompting: "Refund USD 25.00 for order O-1001, the item arrived damaged.",
    user_jwt: sender,
    chat: { visibility: "public", tenantId: "shop-a", participantIds: ["agent-7", "supervisor-2"] },
    task_id: "refund-request-1",
    conversation_id,
  })

console.log("first run:")
const first = await ask()
console.log(" ", first.status, "|", first.answer)

console.log("retrying the same task in the same conversation:")
const second = await ask()
console.log(" ", second.status, "|", second.answer)

console.log("refunds actually created in the backend:", refunds.length) // 1 with the scripted provider
console.log("executed by:", backend.calls[0]?.identity.userId)
