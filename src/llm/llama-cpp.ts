import OpenAI from "openai"
import { openAIChat } from "./openai-chat.ts"
import type { LLMProvider } from "./types.ts"

// llama.cpp (`llama-server`) expone una API compatible con Chat Completions. Para que el
// modelo pueda llamar a explore y execute, el servidor tiene que iniciarse con `--jinja` y un
// modelo cuya plantilla soporte herramientas (documentación de llama.cpp consultada el 2026-12-18).

export type LlamaCppOptions = {
  /** Dirección del servidor, con /v1. Por ejemplo, http://localhost:8080/v1. */
  baseURL: string
  /** Nombre del modelo; llama-server atiende el modelo cargado aunque el nombre no coincida. */
  model: string
  /** Sólo si el servidor se inició con --api-key. */
  apiKey?: string
  temperature?: number
  timeoutMs?: number
}

export function llamaCpp(opts: LlamaCppOptions): LLMProvider {
  if (!opts.baseURL) throw new Error("llamaCpp: falta baseURL")
  const client = new OpenAI({ baseURL: opts.baseURL, apiKey: opts.apiKey ?? "sin-clave", maxRetries: 0 })
  return openAIChat({ name: "llama.cpp", client, model: opts.model, temperature: opts.temperature ?? 0.2, timeoutMs: opts.timeoutMs })
}
