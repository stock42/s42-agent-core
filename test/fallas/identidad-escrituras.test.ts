import { describe, expect, test } from "bun:test"
import { agentCore, httpTransport, loadFunctions, memoryBackend, sqliteStorage, type AgentCoreOptions, type AgentEvent, type ApprovalDecision, type ApprovalRequest, type ChatContext } from "../../src/index.ts"
import { canonicalJson, sha256 } from "../../src/util.ts"
import { discover, fakeJwt, scriptedLLM, toolCall } from "../helpers.ts"
import { executed } from "./helpers.ts"

const token = (sub: string, tenant = "org", roles: string[] = []) => fakeJwt({ sub, tenant, roles })
const sender = token("a")
const supervisor = token("b", "org", ["supervisor"])
const publicChat: ChatContext = { visibility: "public", tenantId: "org", participantIds: ["a", "b", "c"] }
const privateChat: ChatContext = { visibility: "private", tenantId: "org", creatorId: "a" }
const scope = { conversationId: "room", taskId: "task" }
const write = (id = "1") => `await fetch("/items/:id", { method: "POST", params: { id: ${JSON.stringify(id)} }, body: { active: true } })`
const program = (body = write()) => `async function main() { ${body}; return 1 }`

function setup(opts: Partial<AgentCoreOptions> = {}, version = 1) {
  const store = opts.storage ?? sqliteStorage({ path: ":memory:" })
  const backend = memoryBackend({
    "GET /items": () => ({}),
    "POST /items/:id": () => ({ receipt: "receipt-1" }),
  })
  const agent = new agentCore({
    name: "items", version: "1", agentId: "assistant", serviceId: "inventory",
    functionsMap: loadFunctions([
      { function_name: "items.list", function_description: "items", endpoint: { method: "GET", path: "/items" }, function_mode: "read", version },
      {
        function_name: "items.update", function_description: "items", endpoint: { method: "POST", path: "/items/:id" },
        function_mode: "write", requires_approval: true, version,
        function_input: { type: "object", required: ["active"], properties: { active: { type: "boolean" } } },
        function_output: { type: "object", required: ["receipt"], properties: { receipt: { type: "string" } } },
      },
    ]),
    storage: store, transport: backend, approve: () => ({ approved: true, jwt: sender }), ...opts,
  })
  const runtime = agent.runtime
  const run = async (options: Parameters<typeof runtime.createSession>[0] = {}, source = program(), events?: AgentEvent[]) => {
    const s = runtime.createSession({ jwt: sender, ...scope, ...options })
    await discover(runtime, s, "items")
    return executed(runtime.execute(s, { source }, events && runtime.emitterFor(s, [event => { events.push(event) }])))
  }
  return { agent, runtime, backend, store, run }
}

describe("identidad de las interacciones", () => {
  test("en un chat privado sólo participa y aprueba quien lo creó, incluso ante un supervisor del mismo tenant", async () => {
    const { runtime, run, backend } = setup({ approve: () => ({ approved: true, jwt: supervisor }) })
    expect(() => runtime.createSession({ chat: privateChat, jwt: supervisor })).toThrow("remitente")
    expect((await run({ chat: privateChat })).result.err?.code).toBe("APPROVAL_FORBIDDEN")
    expect((await run()).result.err?.code).toBe("APPROVAL_FORBIDDEN")
    expect(backend.calls).toHaveLength(0)
  })

  test("en privado se usa el JWT actualizado del creador al responder", async () => {
    const fresh = token("a", "org", ["new"])
    const { run, backend } = setup({ approve: () => ({ approved: true, jwt: fresh }) })
    expect((await run({ chat: privateChat })).status).toBe("ok")
    expect(backend.calls[0]?.jwt).toBe(fresh)
    expect(backend.calls[0]?.identity.roles).toEqual(["new"])
  })

  test("resolveIdentity identifica por separado al remitente y al aprobador", async () => {
    const { run, backend } = setup({
      resolveIdentity: jwt => ({ tenantId: "org", userId: jwt === "message" ? "a" : jwt === "response" ? "b" : null, roles: [] }),
      approve: () => ({ approved: true, jwt: "response" }),
      authorize: (identity, _entry, action) => identity.userId === (action === "request" ? "a" : "b"),
    })
    expect((await run({ chat: publicChat, jwt: "message" })).status).toBe("ok")
    expect(backend.calls[0]?.jwt).toBe("response")
    expect(backend.calls[0]?.identity.userId).toBe("b")
  })

  test("el host rechaza remitentes sin pertenencia o de otro tenant antes de entrar al chat", () => {
    const { runtime } = setup()
    for (const jwt of [token("outsider"), token("a", "elsewhere"), null]) {
      expect(() => runtime.createSession({ chat: publicChat, jwt })).toThrow("remitente")
    }
  })

  test.each([
    ["otro tenant", token("b", "another", ["supervisor"])],
    ["no participante", token("outside", "org", ["supervisor"])],
    ["participante sin permiso de aprobación", token("c")],
    ["identidad sin tenant", fakeJwt({ sub: "b", roles: ["supervisor"] })],
  ])("no despacha una aprobación de %s", async (_, jwt) => {
    const { run, backend } = setup({
      approve: () => ({ approved: true, jwt }),
      authorize: (id, _e, action) => action === "request" || id.roles.includes("supervisor"),
    })
    expect((await run({ chat: publicChat })).result.err?.code).toBe("APPROVAL_FORBIDDEN")
    expect(backend.calls).toHaveLength(0)
  })

  test("sin identidad de respuesta, un true antiguo no ejecuta con las credenciales del solicitante", async () => {
    for (const value of [true, { approved: true }, { approved: true, jwt: " " }]) {
      const { run, backend } = setup({ approve: () => value as ApprovalDecision })
      expect((await run()).result.err?.code).toBe("APPROVAL_IDENTITY_REQUIRED")
      expect(backend.calls).toHaveLength(0)
    }
  })

  test("la pertenencia al chat público por sí sola no concede permiso para aprobar", async () => {
    const { run, backend } = setup({ approve: () => ({ approved: true, jwt: supervisor }) })
    expect((await run({ chat: publicChat })).result.err?.code).toBe("APPROVAL_FORBIDDEN")
    expect(backend.calls).toHaveLength(0)
  })

  test("sin JWT de mensaje o sin tenant se rechaza la escritura", async () => {
    const { run, backend } = setup()
    for (const jwt of [null, fakeJwt({ sub: "a" })])
      expect((await run({ jwt })).result.err?.code).toBe("IDENTITY_REQUIRED")
    expect(backend.calls).toHaveLength(0)
  })

  test("la huella cubre el destino y los argumentos antes de despachar", async () => {
    const seen: string[] = []
    const { run, backend } = setup({
      approve: (req) => {
        seen.push(req.fingerprint)
        expect(req.summary).toContain(req.operation.path)
        if (seen.length === 2) req.operation.path = "/items/1"
        return { approved: true, jwt: sender }
      },
    })
    expect((await run({ operationId: "p" })).status).toBe("ok")
    const changed = await run({ operationId: "p" }, program(write("2")))
    expect(changed.result.err?.code).toBe("APPROVAL_MISMATCH")
    expect(new Set(seen).size).toBe(2)
    expect(backend.calls).toHaveLength(1)
  })

  test("una nota larga no oculta el destinatario ni el importe y el monitor sólo recibe el título", async () => {
    const requests: ApprovalRequest[] = []
    const events: AgentEvent[] = []
    const backend = memoryBackend({ "POST /items/:id": () => ({}) })
    const { run, store } = setup({
      functionsMap: loadFunctions([{
        function_name: "items.send", function_description: "items", endpoint: { method: "POST", path: "/items/:id" },
        function_mode: "write", requires_approval: true, version: 5, function_input: { type: "object", additionalProperties: true },
      }]),
      transport: backend, approve: req => { requests.push(req); return { approved: true, jwt: sender } },
    })
    const body = { note: "nota".repeat(5000), recipient: "destino-42", amountCents: 98765 }
    const source = program(`await fetch("/items/:id", { method: "POST", params: { id: 17 }, body: ${JSON.stringify(body)} })`)
    const result = await run({}, source, events)
    expect(result.status).toBe("ok")
    const req = requests[0]!
    expect(req.summary).toContain("POST /items/17")
    expect(req.summary).toContain("inventory")
    expect(req.summary).toContain("tenant org")
    expect(req.summary).toContain("solicitado por a")
    expect(req.summary).toContain("v5")
    expect(req.summary).toContain(body.note)
    expect(req.summary).toContain(body.recipient)
    expect(req.summary).toContain(String(body.amountCents))
    expect(req.args).toEqual(body)
    expect(backend.calls[0]?.body).toEqual(body)
    const [call] = await store.callsOf(result.runId)
    expect(JSON.parse(String(call!.args))).toEqual(body)
    expect(JSON.parse(String(call!.audit)).operation).toEqual(req.operation)
    const notice = events.find(e => e.type === "approval.required")!
    expect(JSON.stringify(notice.data)).not.toContain(body.recipient)
    await store.close()
  })

  test("una escritura sin cuerpo llega al aprobador y se envía sin agregar un cuerpo", async () => {
    const requests: ApprovalRequest[] = []
    const backend = memoryBackend({ "DELETE /items/:id": () => ({}) })
    const { run, store } = setup({
      functionsMap: loadFunctions([{
        function_name: "items.remove", function_description: "items", endpoint: { method: "DELETE", path: "/items/:id" },
        function_mode: "write", requires_approval: true, version: 1,
      }]),
      transport: backend, approve: req => { requests.push(req); return { approved: true, jwt: sender } },
    })
    const result = await run({}, program('await fetch("/items/:id", { method: "DELETE", params: { id: 42 } })'))
    expect(result.status).toBe("ok")
    expect(requests[0]?.summary).toContain("DELETE /items/42")
    expect(requests[0]?.summary).toContain("Sin cuerpo")
    expect(requests[0]?.args).toBeUndefined()
    expect(backend.calls).toHaveLength(1)
    expect(backend.calls[0]?.body).toBeUndefined()
    await store.close()
  })

  test("si cambia el texto mostrado al aprobador se invalida la aprobación", async () => {
    const { run, backend, store } = setup({
      approve: req => { req.summary = "otra operación"; return { approved: true, jwt: sender } },
    })
    expect((await run()).result.err?.code).toBe("APPROVAL_MISMATCH")
    expect(backend.calls).toHaveLength(0)
    await store.close()
  })

  test("run por HTTP envía cada JWT sólo en su interacción y audita los tres actores sin guardar tokens", async () => {
    const hits: Array<[string | null, string | null, string | null]> = []
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        hits.push([req.headers.get("authorization"), req.headers.get("x-user-id"), req.headers.get("x-tenant-id")])
        return Response.json(req.method === "GET" ? {} : { receipt: "ok" })
      },
    })
    const events: AgentEvent[] = []
    const { agent, store } = setup({
      transport: httpTransport({ baseUrl: server.url.href }),
      approve: () => ({ approved: true, jwt: supervisor }),
      authorize: (id, _entry, action) => action === "approve" ? id.roles.includes("supervisor") : id.userId === "a",
    })
    try {
      const read = 'await fetch("/items", { method: "GET" })'
      const llm = scriptedLLM([
        () => toolCall("explore", { queries: [{ key: "i", query: "items" }] }),
        () => toolCall("execute", { source: program([read, write(), read].join("; ")) }),
        () => ({ content: "ok", toolCalls: [] }),
      ])
      const result = await agent.run({
        llm, system_prompting: "", user_prompting: "", user_jwt: sender, chat: publicChat,
        conversation_id: "room", task_id: "order", operation_id: "change",
        onEvent: e => { events.push(e) },
      })
      expect(hits).toEqual([
        [`Bearer ${sender}`, "a", "org"],
        [`Bearer ${supervisor}`, "b", "org"],
        [`Bearer ${sender}`, "a", "org"],
      ])
      const calls = await store.callsOf(result.runIds[0]!)
      expect(JSON.parse(String(calls[1]!.audit))).toEqual({
        requestedBy: "a", approvedBy: "b", executedBy: "b",
        operation: { tenantId: "org", agentId: "assistant", serviceId: "inventory", conversationId: "room", visibility: "public", taskId: "order", operationId: "change", path: "/items/1", version: 1 },
      })
      const recorded = JSON.stringify([events, llm.seen, await store.runsOf(result.requestId), calls])
      for (const jwt of [sender, supervisor]) expect(recorded).not.toContain(jwt)
    } finally {
      server.stop(true)
      await store.close()
    }
  })
})

describe("aislamiento de escrituras", () => {
  test("un nuevo pedido inicia otra tarea y una orden nueva dentro de la misma tarea también se ejecuta", async () => {
    const { run, backend } = setup()
    for (const taskId of [undefined, undefined, "task", "task"]) await run({ taskId })
    await run({ operationId: "next" })
    expect(backend.calls).toHaveLength(4)
    expect(new Set(backend.calls.map(c => c.idempotencyKey)).size).toBe(4)
  })

  test("dos escrituras iguales del mismo programa son independientes y se recuperan en orden al repetirlo", async () => {
    const { run, backend } = setup()
    const source = program([write(), write()].join("; "))
    await run({}, source)
    const again = await run({}, source)
    expect(again.result.completed.map(c => c.cached)).toEqual([true, true])
    expect(backend.calls).toHaveLength(2)
    expect(backend.calls[0]?.idempotencyKey).not.toBe(backend.calls[1]?.idempotencyKey)
  })

  test("otro participante necesita permiso de consulta y nunca repite una escritura confirmada", async () => {
    let allow = false
    const { run, backend, store } = setup({
      approve: () => ({ approved: true, jwt: supervisor }),
      authorize: (id, _entry, action) => action === "request" || id.roles.includes("supervisor"),
      authorizeCachedWrite: ({ jwt, identity, operation, requestedBy, executedBy }) =>
        allow && jwt === token("c") && identity.userId === "c" && operation.path === "/items/1" && requestedBy === "a" && executedBy === "b",
    })
    const first = await run({ chat: publicChat })
    const other = { chat: publicChat, jwt: token("c") }
    const denied = await run(other)
    expect(denied.result.err?.code).toBe("CACHED_WRITE_FORBIDDEN")
    expect(JSON.stringify(denied)).not.toContain("receipt-1")
    allow = true
    const hit = await run(other)
    expect(hit.result.completed[0]?.cached).toBe(true)
    expect((await store.callsOf(hit.runId))[0]?.audit).toEqual((await store.callsOf(first.runId))[0]?.audit)
    expect(backend.calls).toHaveLength(1)
  })

  test("por defecto sólo el ejecutor recupera la respuesta y se vuelve a comprobar authorize", async () => {
    let enabled = true
    const { run, backend, runtime } = setup({ approve: () => ({ approved: true, jwt: supervisor }), authorize: () => enabled })
    await run({ chat: publicChat })
    expect((await run({ chat: publicChat, jwt: token("c") })).result.err?.code).toBe("CACHED_WRITE_FORBIDDEN")
    expect((await run({ chat: publicChat, jwt: supervisor })).result.completed[0]?.cached).toBe(true)
    const session = runtime.createSession({ ...scope, chat: publicChat, jwt: supervisor })
    await discover(runtime, session, "items")
    enabled = false
    const denied = await executed(runtime.execute(session, { source: program() }))
    expect(denied.result.err?.code).toBe("NOT_IN_CATALOG")
    expect(backend.calls).toHaveLength(1)
  })

  test("usuarios privados, tenants, agentes, destinos y conversaciones no comparten resultados", async () => {
    const storage = sqliteStorage({ path: ":memory:" })
    const keys = new Set<string | null>()
    for (const [jwt, agentId, serviceId, conversationId] of [
      [sender, "a", "s", "c"], [supervisor, "a", "s", "c"], [token("a", "org2"), "a", "s", "c"],
      [sender, "b", "s", "c"], [sender, "a", "other", "c"], [sender, "a", "s", "other"],
    ] as const) {
      const { run, backend } = setup({ storage, agentId, serviceId, approve: () => ({ approved: true, jwt }) })
      expect((await run({ jwt, conversationId })).status).toBe("ok")
      expect(backend.calls).toHaveLength(1)
      keys.add(backend.calls[0]!.idempotencyKey)
    }
    expect(keys.size).toBe(6)
    await storage.close()
  })

  test("un cambio de versión no reutiliza ni reenvía el resultado previo", async () => {
    const { run, store } = setup()
    await run()
    const updated = setup({ storage: store }, 2)
    expect((await updated.run()).result.err?.code).toBe("WRITE_CONTRACT_CHANGED")
    expect(updated.backend.calls).toHaveLength(0)
  })

  test("una escritura incierta sigue bloqueada al cambiar el participante, sin bloquear otro tenant", async () => {
    const failed = setup({
      authorize: () => true,
      transport: { async send() { throw new Error("se perdió la respuesta") } },
    })
    expect((await failed.run({ chat: publicChat })).result.err?.code).toBe("NETWORK_ERROR")
    const other = token("a", "other")
    const { run, backend } = setup({
      storage: failed.store, authorize: () => true, approve: () => ({ approved: true, jwt: other }),
    })
    expect((await run({ chat: publicChat, jwt: supervisor })).result.err?.code).toBe("WRITE_UNCERTAIN")
    expect(backend.calls).toHaveLength(0)
    const chat: ChatContext = { visibility: "public", tenantId: "other", participantIds: ["a"] }
    expect((await run({ chat, jwt: other })).status).toBe("ok")
    expect(backend.calls).toHaveLength(1)
  })

  test("una clave heredada se concilia sin exponer el resultado ni enviar una segunda escritura", async () => {
    const { run, backend, store } = setup()
    await store.init()
    const endpoint = "POST /items/{id}"
    const args = { active: true }
    const oldKey = sha256(canonicalJson({ c: scope.conversationId, e: endpoint, p: "/items/1", a: args }))
    await store.callStart({
      callId: "prior", runId: "old", requestId: "prior", step: 1, endpoint, args, idempotencyKey: oldKey,
      mode: "write", cached: false, startedAt: new Date().toISOString(), status: "pending",
    })
    expect((await run()).result.err?.code).toBe("LEGACY_WRITE_UNSCOPED")
    await store.callEnd("prior", { status: "confirmed", durationMs: 1, httpStatus: 200, result: "previous" })
    const r = await run()
    expect(r.result.err?.code).toBe("LEGACY_WRITE_UNSCOPED")
    expect(JSON.stringify(r)).not.toContain("previous")
    expect(backend.calls).toHaveLength(0)
  })
})
