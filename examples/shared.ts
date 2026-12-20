// Helpers shared by the examples / Utilidades compartidas por los ejemplos.
//
// Each example uses a real model when one is configured in the environment, and a scripted
// provider otherwise, so every example runs offline with `bun examples/<file>.ts`.
// Cada ejemplo usa un modelo real si hay uno configurado en el entorno y, si no, un
// proveedor guionado, así todos corren sin red.
//
//   DEEPSEEK_API_KEY (+ DEEPSEEK_MODEL)      -> deepseek()
//   LLAMACPP_URL (+ LLAMACPP_MODEL)          -> llamaCpp()
//   neither / ninguno                         -> scripted provider / proveedor guionado
import { deepseek, llamaCpp, type LLMMessage, type LLMProvider, type LLMResponse } from "s42-agent-core"

export type Step = (messages: LLMMessage[]) => LLMResponse

/** Real provider from the environment, or undefined. */
export function providerFromEnv(): LLMProvider | undefined {
  if (process.env.DEEPSEEK_API_KEY) return deepseek({ apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL })
  if (process.env.LLAMACPP_URL) return llamaCpp({ baseURL: process.env.LLAMACPP_URL, model: process.env.LLAMACPP_MODEL ?? "local" })
  return undefined
}

/**
 * Scripted provider: each step receives the conversation so far and returns what the
 * "model" says next. It implements the same LLMProvider interface as deepseek()/llamaCpp().
 */
export function scripted(steps: Step[]): LLMProvider {
  let i = 0
  return {
    name: "scripted",
    model: "example",
    async chat({ messages }) {
      const step = steps[i++]
      return step ? step(messages) : { content: "(end of script)", toolCalls: [] }
    },
  }
}

/** Picks the real provider when available, otherwise the script. */
export const pickProvider = (steps: Step[]): LLMProvider => providerFromEnv() ?? scripted(steps)

let callId = 0
/** A model turn that calls a tool (explore or execute). */
export const callTool = (name: "explore" | "execute", args: unknown): LLMResponse => ({
  content: null,
  toolCalls: [{ id: `call_${++callId}`, name, arguments: JSON.stringify(args) }],
})

/** A final model turn with text for the user. */
export const say = (content: string): LLMResponse => ({ content, toolCalls: [] })

/** Last tool result the host sent back to the model, parsed. */
export function lastToolResult(messages: LLMMessage[]): any {
  const m = [...messages].reverse().find((x) => x.role === "tool")
  return m && m.role === "tool" ? JSON.parse(m.content) : null
}

/** Demo JWT. The host only reads the payload (sub, tenant, roles); your API validates it first. */
export function demoJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${enc({ alg: "none", typ: "JWT" })}.${enc(payload)}.demo-signature`
}
