import OpenAI from "openai"
import type { ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam } from "openai/resources/chat/completions"
import type { LLMMessage, LLMProvider, LLMResponse } from "./types.ts"

// Chat con herramientas sobre el SDK de OpenAI. Lo usan deepseek() y llamaCpp(): los dos
// exponen una API compatible y sólo cambian baseURL, modelo y parámetros propios.
// No es una interfaz para terceros (libreria.md#proveedor-de-llm).

export type OpenAIChatConfig = {
  name: string
  client: OpenAI
  model: string
  /** Parámetros extra del proveedor que se agregan al cuerpo de cada pedido (por ejemplo, `thinking`). */
  extraBody?: Record<string, unknown>
  temperature?: number
  timeoutMs?: number
}

export function openAIChat(cfg: OpenAIChatConfig): LLMProvider {
  return {
    name: cfg.name,
    model: cfg.model,
    async chat({ messages, tools, signal }): Promise<LLMResponse> {
      const params = {
        model: cfg.model,
        messages: messages.map(toWire),
        tools: tools.map((t) => ({ type: "function" as const, function: t })),
        tool_choice: "auto" as const,
        ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
        ...cfg.extraBody,
      } as ChatCompletionCreateParamsNonStreaming
      let completion
      try {
        completion = await cfg.client.chat.completions.create(params, { signal, timeout: cfg.timeoutMs ?? 120_000 })
      } catch (e) {
        const status = (e as { status?: number }).status
        throw Object.assign(new Error(`${cfg.name} chat ${status ?? ""}: ${(e as Error).message}`.slice(0, 600)), { code: "PROVIDER_ERROR", status })
      }
      const msg = (completion.choices[0]?.message ?? {}) as {
        content?: string | null
        reasoning_content?: string | null
        tool_calls?: Array<{ id: string; type: string; function?: { name: string; arguments: string } }>
      }
      return {
        content: msg.content ?? null,
        reasoning: msg.reasoning_content ?? null,
        toolCalls: (msg.tool_calls ?? [])
          .filter((c) => c.type === "function" && c.function)
          .map((c) => ({ id: c.id, name: c.function!.name, arguments: c.function!.arguments })),
        usage: { inputTokens: completion.usage?.prompt_tokens, outputTokens: completion.usage?.completion_tokens },
      }
    },
  }
}

/**
 * Pasa un mensaje al formato de Chat Completions. Conserva `reasoning_content` del asistente:
 * DeepSeek en modo razonador con herramientas exige devolverlo en cada pedido (si falta, responde 400).
 */
function toWire(m: LLMMessage): ChatCompletionMessageParam {
  if (m.role === "assistant") {
    const out: Record<string, unknown> = { role: "assistant", content: m.content ?? "" }
    if (m.reasoning_content) out.reasoning_content = m.reasoning_content
    if (m.tool_calls?.length)
      out.tool_calls = m.tool_calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
    return out as unknown as ChatCompletionMessageParam
  }
  return m as ChatCompletionMessageParam
}
