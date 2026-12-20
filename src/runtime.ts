import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compileEntry, publicView, searchEntries, validateEntries, type CompiledEntry } from "./catalog/catalog.ts"
import { resolvePath } from "./catalog/routes.ts"
import { EventEmitter } from "./events.ts"
import { Clock, runInSandbox, type HostFunctions } from "./sandbox.ts"
import type { StorageDriver, WriteAudit } from "./storage/types.ts"
import type { Transport } from "./transport/types.ts"
import type {
  ApprovalDecision,
  Approver,
  CachedWriteAuthorizer,
  CatalogEntry,
  CatalogSource,
  ChatContext,
  CompletedCall,
  ExecuteError,
  ExecuteResponse,
  ExecuteResult,
  ExploreQuery,
  Identity,
  Limits,
  OnEvent,
  RunStatus,
  RunUsage,
  Session,
  WriteOperation,
} from "./types.ts"
import { bound, byteLength, canonicalJson, decodeJwtPayload, errorMessage, LibError, sha256, uuid, withAbort } from "./util.ts"
import { verifyProgram } from "./verifier.ts"
import { newEvidenceToken } from "./grounding.ts"
import type { PromptInfo } from "./prompts.ts"

export const DEFAULT_LIMITS: Limits = {
  timeoutMs: 60_000,
  maxValidationAttempts: 5,
  memoryMb: 64,
  maxFetchCalls: 200,
  maxResponseBytes: 1_000_000,
  maxResultBytes: 16_000,
  maxLlmTurns: 20,
}

export type RuntimeConfig = {
  agent: { name: string; version: string }
  agentId?: string
  serviceId?: string
  catalog: CatalogSource
  storage: StorageDriver
  transport: Transport
  limits: Limits
  /**
   * Modo debug: escribe <runId>.ts con el código exacto de cada ejecución, <runId>.error.json
   * si terminó con error, y <requestId>.attempt-<n>.ts/.json con cada intento que no pasó la verificación.
   */
  debug?: { dir: string }
  /** Aprobación de escrituras con requires_approval. Sin approver, esas escrituras se rechazan. */
  approve?: Approver
  /** Sin política explícita, sólo el ejecutor original puede recuperar su resultado. */
  authorizeCachedWrite?: CachedWriteAuthorizer
  approvalTtlMs?: number
  /** Un participante puede solicitar una acción sin tener permiso para aprobarla. */
  authorize?: (identity: Identity, entry: CatalogEntry, action: "request" | "approve") => boolean
  /** Obtiene usuario, tenant y roles del JWT ya validado por la API del agente. */
  resolveIdentity?: (jwt: string | null) => Identity
}

export function defaultIdentity(jwt: string | null): Identity {
  if (!jwt) return { userId: null, tenantId: null, roles: [] }
  const p = decodeJwtPayload(jwt)
  const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null)
  return {
    userId: str(p.sub ?? p.userId ?? p.user_id),
    tenantId: str(p.tenant ?? p.tenantId ?? p.tenant_id ?? p.tid),
    roles: Array.isArray(p.roles) ? p.roles.map(String) : [],
  }
}

function participates(chat: ChatContext, identity: Identity): identity is Identity & { userId: string; tenantId: string } {
  if (!identity.userId?.trim() || !identity.tenantId?.trim() || identity.tenantId !== chat.tenantId) return false
  if (chat.visibility === "private") return identity.userId === chat.creatorId
  return chat.visibility === "public" && Array.isArray(chat.participantIds) && chat.participantIds.includes(identity.userId)
}

export class AgentRuntime {
  private compiled: Map<string, CompiledEntry> | null = null
  private initialized: Promise<void> | null = null

  constructor(readonly config: RuntimeConfig) {}

  init(): Promise<void> {
    return (this.initialized ??= (async () => {
      await this.config.storage.init()
      const entries = validateEntries(await this.config.catalog.load(), this.config.catalog.kind)
      this.compiled = new Map(entries.map(compileEntry).map(c => [c.key, c]))
    })())
  }

  private entries(identity: Identity): CompiledEntry[] {
    if (!this.compiled) throw new Error("AgentRuntime: falta init()")
    const auth = this.config.authorize
    return [...this.compiled.values()].filter((c) => !auth || auth(identity, c.entry, "request") === true)
  }

  createSession(opts: {
    signal?: AbortSignal
    jwt?: string | null
    conversationId?: string
    taskId?: string
    operationId?: string
    chat?: ChatContext
    requestId?: string
    prompts?: PromptInfo
  }): Session {
    const requestId = opts.requestId ?? uuid()
    const jwt = opts.jwt ?? null
    const identity = (this.config.resolveIdentity ?? defaultIdentity)(jwt)
    const chat = opts.chat && structuredClone(opts.chat)
    if (chat && (!jwt?.trim() || !participates(chat, identity)))
      throw new LibError("CHAT_FORBIDDEN", "El remitente no pertenece a esta conversación")
    return {
      requestId,
      signal: opts.signal,
      conversationId: opts.conversationId ?? requestId,
      taskId: opts.taskId ?? requestId,
      operationId: opts.operationId,
      chat,
      jwt,
      identity,
      discovered: new Map(),
      evidence: new Map(),
      validationAttempts: 0,
      agent: this.config.agent,
      ...(opts.prompts ? { prompts: opts.prompts } : {}),
    }
  }

  emitterFor(session: Session, listeners: OnEvent[] = []): EventEmitter {
    return new EventEmitter(session.requestId, session.agent, listeners)
  }

  // ------------------------------------------------------------------ explore

  async explore(session: Session, args: { queries: ExploreQuery[] }, events?: EventEmitter): Promise<Record<string, unknown>> {
    await this.init()
    const queries = Array.isArray(args?.queries) ? args.queries.slice(0, 20) : []
    events?.emit("explore.call", { queries })
    const available = this.entries(session.identity).map((c) => c.entry)
    const groups: Record<string, unknown> = {}
    const seenKeys = new Set<string>()
    for (const q of queries) {
      const key = typeof q?.key === "string" && q.key ? q.key : `q${seenKeys.size + 1}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      const found = searchEntries(available, { ...q, query: String(q?.query ?? "") })
      // Con una única coincidencia clara, se adjunta el contrato en la misma respuesta.
      const detail = q.detail ?? (found.length === 1 ? "contract" : "summary")
      for (const e of found) session.discovered.set(e.function_name, e)
      groups[key] = found.map((e) => publicView(e, detail))
    }
    const result: Record<string, unknown> = { groups }
    events?.emit("explore.result", {
      groups: Object.fromEntries(
        Object.entries(groups).map(([k, list]) => [
          k,
          (list as Array<Record<string, unknown>>).map((e) => ({ function_name: e.function_name, method: e.method, path: e.path, mode: e.mode })),
        ]),
      ),
    })
    return result
  }

  // ------------------------------------------------------------------ execute

  /** Modo debug: escribe <name>.ts (si hay código) y <name>.json (si hay detalle). No hace nada sin debug.dir. */
  private async writeDebug(name: string, source: string | null, detail: unknown): Promise<void> {
    const dir = this.config.debug?.dir
    if (!dir) return
    await mkdir(dir, { recursive: true })
    if (source !== null) await writeFile(join(dir, `${name}.ts`), source)
    await writeFile(join(dir, `${name}.json`), JSON.stringify(detail, null, 2))
  }

  async execute(session: Session, args: { source: string }, events?: EventEmitter): Promise<ExecuteResponse> {
    await this.init()
    const { limits, storage } = this.config
    const source = typeof args?.source === "string" ? args.source : ""
    const attempt = ++session.validationAttempts
    events?.emit("llm.code", { source, attempt })

    const discovered = [...session.discovered.values()].filter(e => this.compiled?.has(`${e.endpoint.method} ${e.endpoint.path}`))
    const verified = verifyProgram(source, discovered)
    if (!verified.ok) {
      const remaining = Math.max(0, limits.maxValidationAttempts - attempt)
      await storage.validationAttempt({
        requestId: session.requestId,
        attempt,
        phase: verified.phase,
        source,
        diagnostics: verified.diagnostics,
        createdAt: new Date().toISOString(),
      })
      events?.emit("validation.error", { attempt, phase: verified.phase, diagnostics: verified.diagnostics, remainingAttempts: remaining })
      await this.writeDebug(`${session.requestId}.attempt-${attempt}`, source, {
        requestId: session.requestId,
        attempt,
        phase: verified.phase,
        diagnostics: verified.diagnostics,
      })
      if (remaining === 0)
        return {
          kind: "blocked",
          attempt,
          diagnostics: verified.diagnostics,
          message: `Se agotaron los ${limits.maxValidationAttempts} intentos de validación del pedido.`,
        }
      return { kind: "validation_error", attempt, remainingAttempts: remaining, phase: verified.phase, started: false, diagnostics: verified.diagnostics }
    }

    const runId = uuid()
    if (this.config.debug?.dir) {
      await mkdir(this.config.debug.dir, { recursive: true })
      await writeFile(join(this.config.debug.dir, `${runId}.ts`), source)
    }
    const startedAt = new Date()
    await storage.runStart({
      runId,
      requestId: session.requestId,
      attempt,
      agent: session.agent,
      userId: session.identity.userId,
      tenantId: session.identity.tenantId,
      source,
      contracts: discovered.map((e) => ({ function_name: e.function_name, version: e.version })),
      limits,
      prompts: session.prompts ?? null,
      startedAt: startedAt.toISOString(),
    })
    events?.emit("sandbox.call", { runId, attempt, ...(session.prompts?.coreOverridden ? { coreOverridden: true, coreHash: session.prompts.coreHash } : {}) }, runId)

    const clock = new Clock(limits.timeoutMs)
    const completed: CompletedCall[] = []
    const state = { step: 0, firstError: null as ExecuteError | null, maxResponseBytes: 0 }
    const abort = new AbortController()
    const signal = session.signal ? AbortSignal.any([session.signal, abort.signal]) : abort.signal
    const logs: string[] = []
    const bridge = this.hostFunctions(session, runId, clock, completed, state, signal, events)
    const pending = new Set<Promise<unknown>>()
    const host: HostFunctions = {
      async fetch(args) {
        signal.throwIfAborted()
        const work = bridge.fetch(args)
        pending.add(work)
        try {
          return await work
        } finally {
          pending.delete(work)
        }
      },
    }
    let metrics = { peakMemoryBytes: 0, cpuMs: 0 }

    let status: RunStatus = "ok"
    let output: unknown = null
    let err: ExecuteError | null = null
    let cause: string | null = null
    try {
      const outcome = await runInSandbox({ js: verified.js, host, memoryMb: limits.memoryMb, clock, logs, signal })
      metrics = outcome.metrics
      if (outcome.status === "ok") {
        output = outcome.value
        err = state.firstError
        if (err) status = "error"
      } else if (outcome.status === "cancelled") {
        status = "cancelled"
      } else if (outcome.status === "timeout") {
        status = "timeout"
        err = { step: state.step, endpoint: "", status: null, code: "TIMEOUT", message: `La ejecución superó ${limits.timeoutMs} ms` }
      } else if (outcome.status === "memory") {
        status = "limit"
        err = { step: state.step, endpoint: "", status: null, code: "MEMORY_LIMIT", message: `La ejecución superó ${limits.memoryMb} MB` }
      } else {
        // Si el fallo vino de una llamada del host, vale lo que el host observó.
        // El código de un error que lanzó el programa no se confunde con los del host.
        err = state.firstError ?? { step: state.step, endpoint: "", status: null, code: "PROGRAM_ERROR", message: outcome.code ? `${outcome.code}: ${outcome.message}` : outcome.message }
        status = state.firstError?.code === "CALL_LIMIT" ? "limit" : "error"
      }
    } catch (e) {
      status = "error"
      err = { step: state.step, endpoint: "", status: null, code: "HOST_ERROR", message: errorMessage(e) }
    } finally {
      abort.abort()
      // Cerrar la auditoría de cada llamada antes de persistir el fin de la ejecución.
      if (pending.size) await Promise.allSettled(pending)
    }
    if (session.signal?.aborted) {
      status = "cancelled"
      output = null
      err = state.firstError?.code === "WRITE_UNCERTAIN" ? state.firstError
        : { step: state.step, endpoint: "", status: null, code: "CANCELLED", message: "Pedido cancelado" }
    }
    if (err) cause = `${err.code}: ${err.message}`

    const result: ExecuteResult = { output: bound(output, limits.maxResultBytes), err, completed }
    const durationMs = Math.round(clock.wallMs())
    const ratio = (v: number, max: number) => (max > 0 ? Math.round((v / max) * 1000) / 1000 : 0)
    const usage: RunUsage = {
      wallMs: durationMs,
      cpuMs: metrics.cpuMs,
      peakMemoryBytes: metrics.peakMemoryBytes,
      fetchCalls: state.step,
      maxResponseBytes: state.maxResponseBytes,
      limits: {
        timeout: ratio(durationMs, limits.timeoutMs),
        memory: ratio(metrics.peakMemoryBytes, limits.memoryMb * 1024 * 1024),
        fetchCalls: ratio(state.step, limits.maxFetchCalls),
        responseBytes: ratio(state.maxResponseBytes, limits.maxResponseBytes),
      },
    }
    await storage.runEnd({ runId, endedAt: new Date().toISOString(), durationMs, status, result, cause, usage })
    if (err) await this.writeDebug(`${runId}.error`, null, { runId, requestId: session.requestId, attempt, status, err, completed, usage })
    // Respaldo de la respuesta: un código nuevo sólo para una ejecución exitosa.
    const evidence = status === "ok" ? newEvidenceToken() : undefined
    if (evidence) session.evidence.set(evidence, runId)
    events?.emit("sandbox.result", { runId, status, durationMs, result, usage, evidence }, runId)
    return { kind: "executed", runId, status, durationMs, result, logs, usage, ...(evidence ? { evidence } : {}) }
  }

  // ------------------------------------------------------------------ puente

  private hostFunctions(
    session: Session,
    runId: string,
    clock: Clock,
    completed: CompletedCall[],
    state: { step: number; firstError: ExecuteError | null; maxResponseBytes: number },
    signal: AbortSignal,
    events?: EventEmitter,
  ): HostFunctions {
    const { limits, storage } = this.config
    const catalog = this.compiled
    if (!catalog) throw new Error("AgentRuntime: falta init()")
    // Se reinicia al reejecutar el programa. Las lecturas intercaladas no alteran el número.
    const occurrences = new Map<string, number>()
    const nextStep = (endpoint: string): number => {
      const step = ++state.step
      if (step > limits.maxFetchCalls) throw fail(step, endpoint, null, "CALL_LIMIT", `Se superaron ${limits.maxFetchCalls} llamadas por programa`)
      return step
    }
    const fail = (step: number, endpoint: string, status: number | null, code: string, message: string): LibError => {
      // Si se cancelan varias llamadas juntas, hay que avisar sobre cualquier escritura sin confirmar.
      if (!state.firstError || (signal.aborted && code === "WRITE_UNCERTAIN"))
        state.firstError = { step, endpoint, status, code, message }
      return new LibError(code, message, status)
    }

    const host: HostFunctions = {
      fetch: async ({ url, init }) => {
        const started = performance.now()
        const i = (init ?? {}) as { method?: unknown; params?: unknown; body?: unknown; query?: unknown; headers?: unknown }
        const method = typeof i.method === "string" ? i.method.toUpperCase() : "GET"
        const rawUrl = typeof url === "string" ? url : ""
        const label = `${method} ${rawUrl}`
        const step = nextStep(label)
        if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.includes("://") || /[?#]/.test(rawUrl))
          throw fail(step, label, null, "NOT_IN_CATALOG", "La URL debe ser una ruta relativa del catálogo, sin query string (usar init.query)")
        if (!safePath(rawUrl))
          throw fail(step, label, null, "NOT_IN_CATALOG", "La ruta tiene segmentos no permitidos (., .., / o \\ codificadas, caracteres de control)")
        if (i.headers !== undefined) throw fail(step, label, null, "HEADERS_NOT_ALLOWED", "No se aceptan headers: el host agrega credenciales y contexto")
        // Primero se identifica el contrato exacto. No hay otra ruta de respaldo si se deniega.
        const match = catalog.get(label)
        if (!match || !session.discovered.has(match.entry.function_name) ||
            (this.config.authorize && this.config.authorize(session.identity, match.entry, "request") !== true))
          throw fail(step, label, null, "NOT_IN_CATALOG", `${label} no está entre los endpoints explorados y autorizados`)
        const route = resolvePath(rawUrl, match.paramNames, i.params)
        if (!route || !safePath(route.path))
          throw fail(step, label, null, "VALIDATION", `Parámetros de ruta inválidos para ${label}. Revisá params y los nombres de la plantilla.`)
        // Un ID no puede materializar otra ruta, ni siquiera si esa ruta está oculta por permisos.
        if (match.paramNames.length) {
          for (const other of catalog.values()) {
            if (other !== match && other.entry.endpoint.method === method && other.pathPattern.test(route.path))
              throw fail(step, label, null, "NOT_IN_CATALOG", "Los parámetros coinciden con otra ruta del catálogo")
          }
        }
        const { entry } = match
        const endpoint = match.key
        const input = method === "GET" ? (i.query ?? {}) : i.body
        const parsed = match.input.safeParse(input)
        if (!parsed.success)
          throw fail(step, endpoint, null, "VALIDATION", `Entrada inválida: ${parsed.error.issues.map((x) => `${x.path.join(".") || "(raíz)"}: ${x.message}`).join("; ")}`)
        const args = parsed.data
        const isWrite = entry.function_mode === "write"
        const callId = uuid()
        let idemKey: string | null = null
        let audit: WriteAudit | undefined
        let approvalId: string | undefined
        // La identidad de una aprobación sólo vale para esta llamada, incluso con fetch en paralelo.
        let { jwt, identity } = session
        const cancelled = () => fail(step, endpoint, null, "CANCELLED", "La ejecución terminó antes de enviar la llamada")
        const inProgress = () => fail(step, endpoint, null, "OPERATION_IN_PROGRESS", "La operación ya está en curso. Informalo sin volver a enviarla.")
        const uncertain = (status: number | null = null) => fail(step, endpoint, status, "WRITE_UNCERTAIN", `${endpoint} pudo haberse realizado. Verificá el resultado en el sistema antes de volver a ordenar la operación.`)
        if (isWrite || entry.requires_approval) {
          const { tenantId, userId: requestedBy } = session.identity
          if (!jwt?.trim() || !tenantId?.trim() || !requestedBy?.trim())
            throw fail(step, endpoint, null, "IDENTITY_REQUIRED", "La operación requiere JWT, usuario y tenant")

          const { operation, key } = this.writeOperation(session, match, route.path, args, tenantId, requestedBy, occurrences)
          const approvalExpiresAt = entry.requires_approval ? Date.now() + (this.config.approvalTtlMs ?? 5 * 60_000) : null
          if (isWrite) {
            idemKey = key
            let cached = await storage.confirmedWrite(key)
            if (!cached) {
              // Las claves anteriores no identifican tarea ni servicio. No leer su resultado ni repetirlas.
              const legacyKey = sha256(canonicalJson({ c: session.conversationId, e: match.idempotencyEndpoint, p: route.path, a: args }))
              if (await storage.hasLegacyWrite(legacyKey, tenantId, session.agent.name, match.definitiveRejections))
                throw fail(step, endpoint, null, "LEGACY_WRITE_UNSCOPED", "Hay una escritura anterior sin identificador de tarea. Conciliar antes de continuar.")
              if (signal.aborted) throw cancelled()
              const claim = await storage.reserveWrite(key, callId, approvalExpiresAt)
              if (claim === "in_progress") throw inProgress()
              if (claim !== "reserved") {
                // El titular pudo confirmar entre la consulta de caché y la reserva.
                if (claim === "confirmed") cached = await storage.confirmedWrite(key)
                if (!cached) throw uncertain()
              }
            }
            if (cached) {
              const original = cached.audit
              if (!original || original.operation.version !== entry.version || !match.output.safeParse(cached.result).success)
                throw fail(step, endpoint, null, "WRITE_CONTRACT_CHANGED", "El resultado confirmado requiere conciliación con el contrato actual")
              const requestJwt = jwt
              const authorize = this.config.authorizeCachedWrite
              const allowed = authorize
                ? await withAbort(signal, () => authorize({
                    jwt: requestJwt, identity, entry, operation, args, requestedBy: original.requestedBy, executedBy: original.executedBy,
                  }))
                : original.executedBy === requestedBy
              if (signal.aborted) throw cancelled()
              if (allowed !== true)
                throw fail(step, endpoint, null, "CACHED_WRITE_FORBIDDEN", "Sin permiso para consultar el resultado de esta escritura")
              await storage.callStart({ callId, runId, requestId: session.requestId, step, endpoint, mode: "write", args, idempotencyKey: idemKey, audit: original, cached: true, status: "confirmed", startedAt: new Date().toISOString() })
              await storage.callEnd(callId, { status: "confirmed", durationMs: 0, httpStatus: 200, result: cached.result })
              completed.push({ step, endpoint, mode: "write", result: bound(cached.result, limits.maxResultBytes), cached: true })
              events?.emit("sandbox.fetch", { step, endpoint, mode: "write", status: 200, durationMs: 0, cached: true }, runId)
              return { status: 200, data: cached.result }
            }
          }

          let approvedBy: string | null = null
          try {
            // Las llamadas previas a las reservas siguen protegiendo contra un reenvío.
            if (isWrite && (await storage.unresolvedWrite(key, match.definitiveRejections))) throw uncertain()
            if (signal.aborted) throw cancelled()
            if (approvalExpiresAt !== null) {
              const approval = await this.requestApproval(session, runId, step, endpoint, entry, args, operation, requestedBy, approvalExpiresAt, signal, fail, events)
              approvalId = approval.approvalId
              identity = approval.identity
              jwt = approval.jwt
              approvedBy = identity.userId
              if (signal.aborted) throw cancelled()
              if (isWrite && !(await storage.transitionWrite(key, callId, "awaiting_approval", "executing")))
                throw inProgress()
            }
          } catch (e) {
            if (approvalId) await storage.approvalResolve(approvalId, "cancelled", approvedBy ?? undefined)
            if (isWrite) {
              const from = entry.requires_approval ? "awaiting_approval" : "executing"
              const status = e instanceof LibError && e.code === "WRITE_UNCERTAIN" ? "uncertain"
                : entry.requires_approval ? "rejected" : "failed"
              await storage.transitionWrite(key, callId, from, status)
            }
            throw e
          }
          audit = { operation, requestedBy, approvedBy, executedBy: approvedBy ?? requestedBy }
        }

        // El titular registra el intento antes del envío. No se mantiene abierta una transacción.
        try {
          if (signal.aborted) throw cancelled()
          await storage.callStart({ callId, runId, requestId: session.requestId, step, endpoint, mode: entry.function_mode, args, idempotencyKey: idemKey, audit, cached: false, status: "pending", startedAt: new Date().toISOString() })
          if (signal.aborted) {
            await storage.callEnd(callId, { status: "cancelled", durationMs: Math.round(performance.now() - started), httpStatus: null, error: "CANCELLED" })
            throw cancelled()
          }
        } catch (e) {
          if (approvalId) await storage.approvalResolve(approvalId, "cancelled", identity.userId ?? undefined)
          if (idemKey) await storage.transitionWrite(idemKey, callId, "executing", "failed")
          throw e
        }
        let status: number | null = null
        // La clave enviada a la API por sí sola no garantiza que deduplique los pedidos.
        let callStatus: "failed" | "uncertain" = isWrite ? "uncertain" : "failed"
        let data: unknown
        let durationMs: number
        try {
          // Desde el despacho no se puede deducir que cancelar haya impedido el efecto.
          const res = await withAbort(signal, () => this.config.transport.send({
            entry,
            method: entry.endpoint.method,
            path: route.path,
            params: route.params,
            query: method === "GET" ? (args as Record<string, unknown>) : null,
            body: method === "GET" ? undefined : args,
            jwt,
            identity,
            idempotencyKey: idemKey,
            signal,
          })).finally(() => approvalId ? storage.approvalResolve(approvalId, "used", identity.userId ?? undefined) : undefined)
          status = res.status
          if (res.status >= 400) {
            if (isWrite && !match.definitiveRejections.includes(res.status)) throw uncertain(res.status)
            callStatus = "failed"
            const msg = extractMessage(res.data) ?? `La API respondió ${res.status}`
            throw fail(step, endpoint, res.status, "API_ERROR", msg)
          }
          const out = match.output.safeParse(res.data)
          if (!out.success) throw fail(step, endpoint, res.status, "OUTPUT_VALIDATION", `La respuesta no cumple el contrato: ${out.error.issues[0]?.message ?? ""}`)
          const size = byteLength(JSON.stringify(out.data) ?? "null")
          if (size > state.maxResponseBytes) state.maxResponseBytes = size
          if (size > limits.maxResponseBytes) throw fail(step, endpoint, res.status, "RESPONSE_TOO_LARGE", `La respuesta ocupa ${size} bytes (máximo ${limits.maxResponseBytes}); paginar`)
          data = out.data
          durationMs = Math.round(performance.now() - started)
          await storage.callEnd(callId, { status: "confirmed", durationMs, httpStatus: status, result: isWrite ? data : undefined })
        } catch (e) {
          const durationMs = Math.round(performance.now() - started)
          const lib = signal.aborted && isWrite && callStatus === "uncertain"
            ? uncertain(status)
            : e instanceof LibError ? e : fail(step, endpoint, status, signal.aborted ? "CANCELLED" : "NETWORK_ERROR", errorMessage(e))
          await storage.callEnd(callId, { status: callStatus, durationMs, httpStatus: status, error: lib.message })
          if (idemKey) await storage.transitionWrite(idemKey, callId, "executing", callStatus)
          events?.emit("sandbox.fetch", { step, endpoint, mode: entry.function_mode, status, durationMs, cached: false, error: lib.code }, runId)
          throw lib
        }
        // Un fallo al cerrar la reserva no debe sobrescribir el resultado ya confirmado.
        if (idemKey) await storage.transitionWrite(idemKey, callId, "executing", "confirmed")
        completed.push({ step, endpoint, mode: entry.function_mode, result: bound(data, limits.maxResultBytes) })
        events?.emit("sandbox.fetch", { step, endpoint, mode: entry.function_mode, status, durationMs, cached: false }, runId)
        return { status, data }
      },
    }

    return host
  }

  private writeOperation(
    session: Session,
    match: CompiledEntry,
    path: string,
    args: unknown,
    tenantId: string,
    requestedBy: string,
    occurrences: Map<string, number>,
  ): { operation: WriteOperation; key: string } {
    const { entry, idempotencyEndpoint: endpoint } = match
    const { conversationId, taskId } = session
    const agentId = this.config.agentId ?? session.agent.name
    const adapter = entry.adapter
    const serviceId = adapter?.serviceId ?? (adapter?.baseUrl
      ? sha256(adapter.baseUrl.replace(/\/$/, ""))
      : this.config.serviceId ?? this.config.transport.serviceId ?? "default")
    const visibility = session.chat?.visibility ?? "private"
    const signature = sha256(canonicalJson({ endpoint, path, args }))
    const occurrence = (occurrences.get(signature) ?? 0) + 1
    occurrences.set(signature, occurrence)
    // El host puede identificar una orden. Sin ID, se deriva de su contenido y posición entre órdenes idénticas.
    const operationId = session.operationId && occurrence === 1
      ? session.operationId
      : sha256(canonicalJson({ taskId, order: session.operationId, signature, occurrence }))
    const scope = { tenantId, agentId, serviceId, conversationId, taskId, visibility, operationId }
    const creatorId = visibility === "private" ? requestedBy : undefined
    // La versión se comprueba al leer el resultado. Cambiar de versión no debe habilitar un reenvío.
    const key = sha256(canonicalJson({ ...scope, creatorId, signature, occurrence }))
    return { operation: { ...scope, path, version: entry.version }, key }
  }

  private async requestApproval(
    session: Session,
    runId: string,
    step: number,
    endpoint: string,
    entry: CatalogEntry,
    args: unknown,
    operation: WriteOperation,
    requestedBy: string,
    approvalExpiresAt: number,
    signal: AbortSignal,
    fail: (step: number, endpoint: string, status: number | null, code: string, message: string) => LibError,
    events?: EventEmitter,
  ): Promise<{ jwt: string; identity: Identity; approvalId: string }> {
    const { storage, approve, authorize, resolveIdentity = defaultIdentity } = this.config
    const title = `${entry.function_name} v${entry.version} (${entry.endpoint.method} ${operation.path})`
    const summary = [
      title,
      `Servicio ${operation.serviceId} · tenant ${operation.tenantId} · solicitado por ${requestedBy}`,
      args === undefined ? "Sin cuerpo" : JSON.stringify(args, null, 2),
    ].join("\n")
    const details = { endpoint, functionName: entry.function_name, version: entry.version, operation, requestedBy, args, summary }
    const fingerprintOf = ({ endpoint, functionName, version, operation, requestedBy, args, summary }: typeof details) =>
      sha256(canonicalJson({ endpoint, functionName, version, operation, requestedBy, args, summary }))
    const fingerprint = fingerprintOf(details)
    const approvalId = uuid()
    const expiresAt = new Date(approvalExpiresAt)
    const request = {
      approvalId, fingerprint, requestId: session.requestId, runId, endpoint, summary,
      operation, requestedBy, expiresAt: expiresAt.toISOString(),
    }
    await storage.approvalCreate({ ...request, status: "pending", createdAt: new Date().toISOString() })
    const reject = async (code: string, message: string): Promise<never> => {
      await storage.approvalResolve(approvalId, code === "CANCELLED" ? "cancelled" : code === "APPROVAL_EXPIRED" ? "expired" : "rejected")
      throw fail(step, endpoint, null, code, message)
    }
    const cancel = () => reject("CANCELLED", "La ejecución terminó antes de la aprobación")
    if (signal.aborted) return cancel()
    events?.emit("approval.required", { approvalId, endpoint, summary: title, expiresAt: request.expiresAt }, runId)
    if (!approve) return reject("APPROVAL_REQUIRED", `${endpoint} requiere aprobación y el agente no tiene un aprobador configurado`)
    const preview = { ...structuredClone({ ...request, ...details, identity: session.identity }), signal }
    let decision: ApprovalDecision
    try {
      decision = await withAbort(signal, () => approve(preview))
    } catch {
      if (signal.aborted) return cancel()
      return reject("APPROVAL_ERROR", "No se pudo obtener la aprobación")
    }
    if (signal.aborted) return cancel()
    if (!decision || decision.approved === false)
      return reject("APPROVAL_REJECTED", `El usuario no aprobó ${endpoint}`)
    if (Date.now() >= expiresAt.getTime()) return reject("APPROVAL_EXPIRED", "La aprobación venció")
    if (preview.approvalId !== approvalId || preview.fingerprint !== fingerprint || fingerprintOf(preview) !== fingerprint)
      return reject("APPROVAL_MISMATCH", "Lo que se va a ejecutar no coincide con lo aprobado")
    if (decision.approved !== true || typeof decision.jwt !== "string" || !decision.jwt.trim())
      return reject("APPROVAL_IDENTITY_REQUIRED", "La aprobación requiere el JWT de quien respondió")

    const jwt = decision.jwt
    let identity: Identity
    try {
      identity = resolveIdentity(jwt)
    } catch {
      return reject("APPROVAL_IDENTITY_REQUIRED", "No se pudo identificar a quien respondió")
    }
    const chat = session.chat ?? { visibility: "private", tenantId: operation.tenantId, creatorId: requestedBy }
    if (!participates(chat, identity))
      return reject("APPROVAL_FORBIDDEN", "Quien respondió no pertenece a esta conversación")
    const canApprove = authorize ? authorize(identity, entry, "approve") === true : chat.visibility === "private"
    if (!canApprove)
      return reject("APPROVAL_FORBIDDEN", "Sin permiso para aprobar esta operación en la conversación")
    if (signal.aborted) return cancel()
    await storage.approvalResolve(approvalId, "approved", identity.userId)
    return { jwt, identity, approvalId }
  }
}

/** Rechaza segmentos que el transporte HTTP normalizaría hacia otra ruta: ".", "..", "/" o "\\" codificadas y caracteres de control. */
function safePath(path: string): boolean {
  return path
    .split("/")
    .slice(1)
    .every((seg) => {
      let d: string
      try {
        d = decodeURIComponent(seg)
      } catch {
        return false
      }
      return d !== "." && d !== ".." && !/[\/\\\u0000-\u001f\u007f]/.test(d)
    })
}

function extractMessage(data: unknown): string | null {
  if (typeof data === "string" && data) return data.slice(0, 500)
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>
    for (const k of ["message", "error", "detail"]) if (typeof d[k] === "string") return (d[k] as string).slice(0, 500)
  }
  return null
}

export { EventEmitter }
