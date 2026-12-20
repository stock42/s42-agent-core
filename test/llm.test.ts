import { afterAll, describe, expect, test } from "bun:test"
import { deepseek, llamaCpp } from "../src/index.ts"

// Servidor local que imita Chat Completions y guarda cada pedido recibido.
const seen: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = []
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as Record<string, unknown>
    seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body })
    return Response.json({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: body.model,
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "pienso",
            tool_calls: [{ id: "c1", type: "function", function: { name: "explore", arguments: "{}" } }],
          },
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    })
  },
})
afterAll(() => server.stop(true))
const base = `http://localhost:${server.port}`
const tools = [{ name: "explore", description: "d", parameters: { type: "object", properties: {} } }]

describe("proveedores sobre el SDK de OpenAI", () => {
  test("deepseek: modo razonador, nivel de razonamiento y reasoning_content", async () => {
    const llm = deepseek({ apiKey: "k", baseURL: base, thinking: true, reasoningEffort: "max" })
    const res = await llm.chat({
      messages: [
        { role: "user", content: "hola" },
        { role: "assistant", content: null, reasoning_content: "antes", tool_calls: [{ id: "c0", name: "explore", arguments: "{}" }] },
        { role: "tool", tool_call_id: "c0", content: "{}" },
      ],
      tools,
    })
    const req = seen.at(-1)!
    expect(req.path).toBe("/chat/completions")
    expect(req.auth).toBe("Bearer k")
    expect(req.body.model).toBe("deepseek-flash")
    expect(req.body.thinking).toEqual({ type: "enabled" })
    expect(req.body.reasoning_effort).toBe("max")
    // Con herramientas, DeepSeek exige devolver el razonamiento de las vueltas anteriores.
    expect((req.body.messages as Array<Record<string, unknown>>)[1]!.reasoning_content).toBe("antes")
    expect(res.reasoning).toBe("pienso")
    expect(res.toolCalls).toEqual([{ id: "c1", name: "explore", arguments: "{}" }])
  })

  test("deepseek: sin opciones no envía thinking ni reasoning_effort; thinking false lo desactiva", async () => {
    await deepseek({ apiKey: "k", baseURL: base }).chat({ messages: [{ role: "user", content: "x" }], tools })
    expect("thinking" in seen.at(-1)!.body).toBe(false)
    expect("reasoning_effort" in seen.at(-1)!.body).toBe(false)
    await deepseek({ apiKey: "k", baseURL: base, thinking: false }).chat({ messages: [{ role: "user", content: "x" }], tools })
    expect(seen.at(-1)!.body.thinking).toEqual({ type: "disabled" })
  })

  test("llamaCpp: mismo cliente con otro baseURL y sin parámetros de DeepSeek", async () => {
    const llm = llamaCpp({ baseURL: `${base}/v1`, model: "qwen" })
    expect(llm.name).toBe("llama.cpp")
    await llm.chat({ messages: [{ role: "user", content: "x" }], tools })
    const req = seen.at(-1)!
    expect(req.path).toBe("/v1/chat/completions")
    expect(req.body.model).toBe("qwen")
    expect("thinking" in req.body).toBe(false)
  })
})
