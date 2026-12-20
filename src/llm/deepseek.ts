import OpenAI from "openai"
import { openAIChat } from "./openai-chat.ts"
import type { LLMProvider } from "./types.ts"

// Proveedor por defecto: DeepSeek, con el SDK de OpenAI y baseURL https://api.deepseek.com.
// Según la documentación de DeepSeek consultada el 2026-12-18: chat con `deepseek-flash`;
// modo razonador (guía "Thinking Mode") con `thinking: { type: "enabled" | "disabled" }`
// (activado por defecto en la API) y `reasoning_effort`: "low" | "high" | "max" (por defecto "high").
// OCR, visión y búsqueda web no son parte de la librería (estándar 1.2).

export type DeepSeekOptions = {
  apiKey: string | undefined
  model?: string
  baseURL?: string
  /** Modo razonador. Sin valor, se usa el de la API (activado). */
  thinking?: boolean
  /** Nivel de razonamiento con el modo razonador. Sin valor, se usa el de la API ("high"). */
  reasoningEffort?: "low" | "high" | "max"
  /** No tiene efecto con el modo razonador activado, según la guía de DeepSeek. */
  temperature?: number
  /** Tiempo máximo de cada llamada de chat. */
  timeoutMs?: number
}

export function deepseek(opts: DeepSeekOptions): LLMProvider {
  const apiKey = opts.apiKey
  if (!apiKey) throw new Error("deepseek: falta apiKey (DEEPSEEK_API_KEY)")
  const extraBody: Record<string, unknown> = {}
  if (opts.thinking !== undefined) extraBody.thinking = { type: opts.thinking ? "enabled" : "disabled" }
  if (opts.reasoningEffort !== undefined) extraBody.reasoning_effort = opts.reasoningEffort

  return openAIChat({
    name: "deepseek",
    client: new OpenAI({ baseURL: (opts.baseURL ?? "https://api.deepseek.com").replace(/\/$/, ""), apiKey, maxRetries: 0 }),
    model: opts.model ?? "deepseek-flash",
    extraBody,
    temperature: opts.temperature ?? 0.2,
    timeoutMs: opts.timeoutMs,
  })
}
