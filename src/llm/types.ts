// Interfaz interna: los proveedores son deepseek() y llamaCpp(), los dos sobre el SDK de OpenAI.

export type ToolCall = { id: string; name: string; arguments: string }

export type LLMMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; reasoning_content?: string | null }
  | { role: "tool"; tool_call_id: string; content: string }

export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> }

export type LLMResponse = {
  content: string | null
  toolCalls: ToolCall[]
  reasoning?: string | null
  usage?: { inputTokens?: number; outputTokens?: number }
}

export interface LLMProvider {
  readonly name: string
  readonly model: string
  chat(req: { messages: LLMMessage[]; tools: ToolDefinition[]; signal?: AbortSignal }): Promise<LLMResponse>
}
