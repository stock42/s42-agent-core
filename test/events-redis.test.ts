import { describe, expect, test } from "bun:test"
import { RedisClient } from "bun"
import { agentCore, loadFunctions, redisEventStream, sqliteStorage, type AgentEvent } from "../src/index.ts"
import { createCobranzasBackend } from "../fixtures/cobranzas/backend.ts"
import { CATALOG, JWT, scriptedLLM, toolCall } from "./helpers.ts"

const PROGRAM = `async function main() {
  const res = await fetch("/customers/active-debt", { method: "POST", body: { currency: "ARS", activeDebtGtCents: 300_000_000, cursor: null, limit: 100 } })
  const page = await res.json()
  return { output: page.items.map((c) => c.customerId), err: null }
}`

type XaddCall = { key: string; args: Array<string | number> }

function agentWith(eventStream: ConstructorParameters<typeof agentCore>[0]["eventStream"]) {
  return new agentCore({
    name: "Agente de prueba",
    version: "0.0.1",
    functionsMap: loadFunctions(CATALOG),
    storage: sqliteStorage({ path: ":memory:" }),
    transport: createCobranzasBackend().transport,
    eventStream,
  })
}

const llm = () =>
  scriptedLLM([
    () => toolCall("explore", { queries: [{ key: "debt", query: "clientes con deuda activa", effect: "read", detail: "contract" }] }),
    () => toolCall("execute", { source: PROGRAM }),
    () => ({ content: "listo", toolCalls: [] }),
  ])

const run = (agent: agentCore, onEvent?: (e: AgentEvent) => void) =>
  agent.run({ llm: llm(), system_prompting: "x", user_prompting: "¿Quién debe más de 3 millones?", user_jwt: JWT, onEvent })

const flush = () => new Promise((r) => setTimeout(r, 30))

/** Lee los campos de una entrada XADD (pares nombre, valor después de MAXLEN ~ n *). */
const fields = (c: XaddCall) => {
  const i = c.args.indexOf("*")
  const out: Record<string, string> = {}
  for (let j = i + 1; j < c.args.length; j += 2) out[String(c.args[j])] = String(c.args[j + 1])
  return out
}

describe("eventos en Redis Streams", () => {
  test("publica cada evento con XADD, en orden y sin el JWT", async () => {
    const calls: XaddCall[] = []
    const client = { xadd: async (key: unknown, ...args: Array<string | number>) => (calls.push({ key: String(key), args }), `${calls.length}-0`) }
    const seen: AgentEvent[] = []
    const result = await run(agentWith({ client, stream: "test:events", maxLen: 500 }), (e) => void seen.push(e))
    await flush()
    expect(result.status).toBe("ok")
    expect(calls.length).toBe(seen.length)
    expect(calls.every((c) => c.key === "test:events")).toBe(true)
    expect(calls[0]!.args.slice(0, 4)).toEqual(["MAXLEN", "~", 500, "*"])
    const entries = calls.map(fields)
    expect(entries.map((e) => JSON.parse(e.event!).seq)).toEqual(seen.map((e) => e.seq))
    expect(entries[0]!.type).toBe("run.start")
    expect(entries.at(-1)!.type).toBe("run.end")
    expect(entries.every((e) => e.requestId === result.requestId && e.agent === "Agente de prueba@0.0.1")).toBe(true)
    expect(JSON.stringify(calls)).not.toContain(JWT)
  })

  test("si Redis falla, la ejecución sigue", async () => {
    const client = { xadd: async () => Promise.reject(new Error("redis caído")) }
    const originalError = console.error
    console.error = () => {}
    try {
      const result = await run(agentWith({ client }))
      await flush()
      expect(result.status).toBe("ok")
    } finally {
      console.error = originalError
    }
  })

  test("sin eventStream no se crea ningún cliente de Redis", async () => {
    const result = await run(agentWith(undefined))
    expect(result.status).toBe("ok")
  })
})

// Prueba contra un Redis real. Se activa con S42_TEST_REDIS_URL y borra su stream al terminar.
const redisUrl = process.env.S42_TEST_REDIS_URL

describe.skipIf(!redisUrl)("eventos en Redis Streams (Redis real)", () => {
  test("un lector retoma desde el último ID leído", async () => {
    const stream = `s42:test:events:${Date.now()}`
    const redis = new RedisClient(redisUrl!)
    try {
      const publish = redisEventStream({ url: redisUrl, stream })
      const result = await run(agentWith({ url: redisUrl, stream }))
      await flush()
      const all = (await redis.send("XRANGE", [stream, "-", "+"])) as Array<[string, string[]]>
      expect(all.length).toBeGreaterThan(5)
      expect(JSON.parse(all[0]![1][all[0]![1].indexOf("event") + 1]!).requestId).toBe(result.requestId)
      // Un panel que se desconectó retoma con XREAD desde el último ID que había leído.
      const lastSeen = all.at(-1)![0]
      await publish({ type: "run.end", requestId: "otro", seq: 1, timestamp: new Date().toISOString(), agent: { name: "a", version: "1" }, data: null })
      const next = (await redis.send("XREAD", ["COUNT", "10", "STREAMS", stream, lastSeen])) as unknown
      expect(JSON.stringify(next)).toContain('"otro"')
    } finally {
      await redis.send("DEL", [stream])
      redis.close()
    }
  })
})
