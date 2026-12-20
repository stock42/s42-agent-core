import { AgentRuntime, DEFAULT_LIMITS, loadFunctions, sqliteStorage, type Limits, type LLMProvider, type LLMResponse, type LLMMessage, type Approver } from "../src/index.ts"
import { createCobranzasBackend } from "../fixtures/cobranzas/backend.ts"

export const CATALOG = new URL("../fixtures/cobranzas/functionsmap.json", import.meta.url).href

/** JWT de prueba (sin firma válida: el host sólo lee el payload, la API del agente ya lo validó). */
export function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${enc({ alg: "none", typ: "JWT" })}.${enc(payload)}.firma-de-prueba`
}

export const JWT = fakeJwt({ sub: "user-42", tenant: "tenant-a", roles: ["cobranzas"] })

export function makeRuntime(opts: { limits?: Partial<Limits>; approve?: Approver; debugDir?: string } = {}) {
  const backend = createCobranzasBackend()
  const storage = sqliteStorage({ path: ":memory:" })
  const runtime = new AgentRuntime({
    agent: { name: "test", version: "0.0.1" },
    catalog: loadFunctions(CATALOG),
    storage,
    transport: backend.transport,
    limits: { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) },
    approve: opts.approve,
    debug: opts.debugDir ? { dir: opts.debugDir } : undefined,
  })
  return { runtime, backend, storage }
}

/** Descubre endpoints por nombre, como si el modelo hubiera llamado a explore. */
export async function discover(runtime: AgentRuntime, session: ReturnType<AgentRuntime["createSession"]>, ...queries: string[]) {
  await runtime.explore(session, { queries: queries.map((q, i) => ({ key: `k${i}`, query: q, detail: "contract" as const, limit: 10 })) })
}

/** Proveedor de LLM guionado: cada paso recibe los mensajes y devuelve la respuesta. */
export function scriptedLLM(steps: Array<(messages: LLMMessage[]) => LLMResponse>): LLMProvider & { seen: LLMMessage[][] } {
  let i = 0
  const seen: LLMMessage[][] = []
  return {
    name: "scripted",
    model: "test",
    seen,
    async chat({ messages }) {
      seen.push(messages.map((m) => ({ ...m })))
      const step = steps[i++]
      if (!step) return { content: "fin del guion", toolCalls: [] }
      return step(messages)
    },
  }
}

export const toolCall = (name: string, args: unknown, id = `call_${Math.random().toString(36).slice(2)}`): LLMResponse => ({
  content: null,
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
})

export const lastToolResult = (messages: LLMMessage[]): any => {
  const m = [...messages].reverse().find((x) => x.role === "tool")
  return m && m.role === "tool" ? JSON.parse(m.content) : null
}
