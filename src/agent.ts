import type { LLMMessage, LLMProvider, ToolDefinition } from "./llm/types.ts"
import { AgentRuntime, DEFAULT_LIMITS, type RuntimeConfig } from "./runtime.ts"
import { EventEmitter } from "./events.ts"
import { redisEventStream, type EventStreamOptions } from "./events-redis.ts"
import { buildSystemPrompt, CORE_PROMPT, CORE_PROMPT_HASH, CORE_PROMPT_VERSION, promptHash, type PromptInfo } from "./prompts.ts"
import { sqliteStorage } from "./storage/sqlite.ts"
import type { StorageDriver } from "./storage/types.ts"
import { httpTransport } from "./transport/http.ts"
import type { Transport } from "./transport/types.ts"
import type { Approver, CachedWriteAuthorizer, CatalogSource, ChatContext, ExecuteResponse, Identity, Limits, OnEvent } from "./types.ts"
import { bound, errorMessage, withAbort } from "./util.ts"
import { verifyGrounding, type Grounding } from "./grounding.ts"

export const TOOLS: ToolDefinition[] = [
  {
    name: "explore",
    description:
      "Busca en el catálogo los endpoints disponibles para el usuario. Recibe un array de consultas, cada una con una clave única. " +
      "Con detail 'contract' devuelve schemas, ejemplo y la firma TypeScript de fetch para ese endpoint. Sólo podés usar en execute endpoints que exploraste.",
    parameters: {
      type: "object",
      required: ["queries"],
      properties: {
        queries: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["key", "query"],
            properties: {
              key: { type: "string", description: "Clave única de la consulta" },
              query: { type: "string", description: "Qué capacidad buscás, en lenguaje natural" },
              effect: { type: "string", enum: ["read", "write"] },
              detail: { type: "string", enum: ["summary", "contract"] },
              limit: { type: "integer", minimum: 1, maximum: 50 },
              tags: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
  },
  {
    name: "execute",
    description:
      "Verifica (tipos estrictos) y ejecuta un programa TypeScript en un sandbox. El programa declara `async function main()` y devuelve { output, err }. " +
      "Sólo dispone de fetch(ruta, { method, body | query }) hacia endpoints explorados y de las funciones del sandbox indicadas por explore. " +
      "Sin imports, sin headers, sin URLs absolutas. Devuelve el resultado estructurado armado por el host.",
    parameters: {
      type: "object",
      required: ["source"],
      properties: { source: { type: "string", description: "Código TypeScript completo del programa" } },
    },
  },
]


export type AgentCoreOptions = {
  name: string
  version: string
  agentId?: string
  serviceId?: string
  functionsMap: CatalogSource
  limits?: Partial<Limits>
  debug?: { dir: string }
  storage?: StorageDriver
  transport?: Transport
  onEvent?: OnEvent
  approve?: Approver
  authorizeCachedWrite?: CachedWriteAuthorizer
  authorize?: RuntimeConfig["authorize"]
  resolveIdentity?: (jwt: string | null) => Identity
  approvalTtlMs?: number
  /** Publica cada evento en Redis Streams para un panel de monitoreo. Apagado si no se indica. */
  eventStream?: EventStreamOptions
  /**
   * SALIDA DE EMERGENCIA. Reemplaza el core prompt de la librería por este texto. Avisa al
   * arrancar y marca cada ejecución como "core modificado" en code_runs y en los eventos.
   * Lo normal es no usarlo: el dominio va en system_prompting.
   */
  dangerouslyOverrideCorePrompt?: string
}

export type RunOptions = {
  llm: LLMProvider
  system_prompting: string
  user_prompting: string
  user_jwt?: string | null
  context?: unknown
  onEvent?: OnEvent
  /** Conversación previa (mensajes user/assistant), para continuar un chat. */
  history?: Array<{ role: "user" | "assistant"; content: string }>
  conversation_id?: string
  chat?: ChatContext
  /** Reutilizar al continuar una tarea. Por defecto cada pedido inicia una nueva. */
  task_id?: string
  operation_id?: string
  signal?: AbortSignal
}

export type RunResult = {
  requestId: string
  status: "ok" | "blocked" | "error" | "max_turns" | "cancelled"
  /** Respuesta para el usuario, sin las marcas [evidencia: …]. */
  answer: string
  runIds: string[]
  turns: number
  /** true sólo si la respuesta cita un código de evidencia emitido por una ejecución exitosa de este pedido. */
  grounded: boolean
  grounding: Grounding
}

let globalDefaults: { limits: Limits } = { limits: { ...DEFAULT_LIMITS } }

export class agentCore {
  /** Configuración global de la librería para todos los agentes del proceso. */
  static defaults(d: { limits?: Partial<Limits> }): void {
    globalDefaults = { limits: { ...globalDefaults.limits, ...(d.limits ?? {}) } }
  }
  static resetDefaults(): void {
    globalDefaults = { limits: { ...DEFAULT_LIMITS } }
  }

  readonly runtime: AgentRuntime
  private readonly agentOnEvent?: OnEvent
  private readonly streamOnEvent?: OnEvent

  constructor(readonly options: AgentCoreOptions) {
    const config: RuntimeConfig = {
      agent: { name: options.name, version: options.version },
      agentId: options.agentId,
      serviceId: options.serviceId,
      catalog: options.functionsMap,
      storage: options.storage ?? sqliteStorage(),
      transport: options.transport ?? httpTransport(),
      limits: { ...globalDefaults.limits, ...(options.limits ?? {}) },
      debug: options.debug,
      approve: options.approve,
      authorizeCachedWrite: options.authorizeCachedWrite,
      approvalTtlMs: options.approvalTtlMs,
      authorize: options.authorize,
      resolveIdentity: options.resolveIdentity,
    }
    this.runtime = new AgentRuntime(config)
    this.agentOnEvent = options.onEvent
    this.streamOnEvent = options.eventStream ? redisEventStream(options.eventStream) : undefined
    const override = options.dangerouslyOverrideCorePrompt
    this.core =
      override === undefined
        ? { text: CORE_PROMPT, version: CORE_PROMPT_VERSION, hash: CORE_PROMPT_HASH, overridden: false }
        : { text: override, version: `${CORE_PROMPT_VERSION}+override`, hash: promptHash(override), overridden: true }
    if (this.core.overridden)
      console.warn(
        `[s42-agent-core] ATENCIÓN: el agente "${options.name}" reemplaza el core prompt de la librería ` +
          `(dangerouslyOverrideCorePrompt, ${this.core.hash}). Cada ejecución queda marcada como "core modificado".`,
      )
  }

  /** Core prompt que usa este agente: el de la librería o el reemplazo de emergencia. */
  readonly core: { text: string; version: string; hash: string; overridden: boolean }

  get limits(): Limits {
    return this.runtime.config.limits
  }

  async run(opts: RunOptions): Promise<RunResult> {
    const started = performance.now()
    await this.runtime.init()
    const prompts: PromptInfo = {
      coreVersion: this.core.version,
      coreHash: this.core.hash,
      coreOverridden: this.core.overridden,
      systemHash: promptHash(opts.system_prompting.trim()),
      provider: opts.llm.name,
      model: opts.llm.model,
    }
    const session = this.runtime.createSession({
      jwt: opts.user_jwt ?? null,
      signal: opts.signal,
      conversationId: opts.conversation_id,
      chat: opts.chat,
      taskId: opts.task_id,
      operationId: opts.operation_id,
      prompts,
    })
    const listeners = [this.agentOnEvent, this.streamOnEvent, opts.onEvent].filter(Boolean) as OnEvent[]
    const events = new EventEmitter(session.requestId, session.agent, listeners)
    events.emit("run.start", {
      agent: session.agent,
      provider: { name: opts.llm.name, model: opts.llm.model },
      prompts,
    })

    const limits = this.limits
    const system = buildSystemPrompt(opts.system_prompting, this.core.text)
    const user = opts.context === undefined || opts.context === null
      ? opts.user_prompting
      : `${opts.user_prompting}\n\nContexto:\n${JSON.stringify(opts.context)}`
    const messages: LLMMessage[] = [{ role: "system", content: system }, ...(opts.history ?? []).map((m) => ({ ...m })), { role: "user", content: user }]
    const runIds: string[] = []

    const finish = (status: RunResult["status"], rawAnswer: string, turns: number): RunResult => {
      const durationMs = Math.round(performance.now() - started)
      const { answer, grounding } = verifyGrounding(rawAnswer, session.evidence)
      events.emit("run.end", { status, durationMs, answer, runIds, grounded: grounding.grounded, grounding })
      return { requestId: session.requestId, status, answer, runIds, turns, grounded: grounding.grounded, grounding }
    }

    let turns = 0
    const cancelled = (uncertain = false) => finish("cancelled", uncertain
      ? "Pedido cancelado. Se envió una operación sin confirmación. Verificá el resultado antes de repetirla."
      : "Pedido cancelado.", turns)
    try {
      for (let turn = 1; turn <= limits.maxLlmTurns; turn++) {
        if (opts.signal?.aborted) return cancelled()
        turns = turn
        events.emit("llm.request", { provider: opts.llm.name, model: opts.llm.model, turn })
        const res = await withAbort(opts.signal, () => opts.llm.chat({ messages, tools: TOOLS, signal: opts.signal }))
        if (opts.signal?.aborted) return cancelled()
        messages.push({ role: "assistant", content: res.content, tool_calls: res.toolCalls.length ? res.toolCalls : undefined, reasoning_content: res.reasoning ?? null })
        if (res.toolCalls.length === 0) return finish("ok", res.content ?? "", turn)

        for (const call of res.toolCalls) {
          if (opts.signal?.aborted) return cancelled()
          let payload: unknown
          let args: Record<string, unknown> = {}
          try {
            args = JSON.parse(call.arguments || "{}") as Record<string, unknown>
          } catch {
            payload = { error: "Los argumentos de la herramienta no son JSON válido" }
          }
          if (payload === undefined) {
            if (call.name === "explore") {
              payload = await this.runtime.explore(session, args as { queries: never[] }, events)
            } else if (call.name === "execute") {
              const r: ExecuteResponse = await this.runtime.execute(session, args as { source: string }, events)
              if (r.kind === "executed") runIds.push(r.runId)
              if (opts.signal?.aborted) return cancelled(r.kind === "executed" && r.result.err?.code === "WRITE_UNCERTAIN")
              if (r.kind === "blocked") {
                messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(r) })
                const diag = r.diagnostics.slice(0, 3).map((d) => `línea ${d.line}: ${d.message}`).join("; ")
                return finish("blocked", `No pude armar un programa válido para este pedido. ${r.message} Último diagnóstico: ${diag}`, turn)
              }
              // El consumo es para el registro y los eventos; el modelo no lo necesita.
              payload = r.kind === "executed" ? { ...r, usage: undefined } : r
            } else {
              payload = { error: `Herramienta desconocida: ${call.name}. Sólo existen explore y execute.` }
            }
          }
          if (opts.signal?.aborted) return cancelled()
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(bound(payload, 64_000)) })
        }
      }
      return finish("max_turns", "El pedido superó la cantidad máxima de vueltas con el modelo.", limits.maxLlmTurns)
    } catch (e) {
      if (opts.signal?.aborted) return cancelled()
      events.emit("run.error", { code: (e as { code?: string })?.code ?? "RUN_ERROR", message: errorMessage(e) })
      return finish("error", `Error: ${errorMessage(e)}`, 0)
    }
  }
}
