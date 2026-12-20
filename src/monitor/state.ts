import type { AgentEvent } from "../types.ts"

// Estado del monitor: una fila por pedido (requestId), armada con los eventos del stream.

export type Phase =
  | "iniciando"
  | "pensando"
  | "buscando herramientas"
  | "validando código"
  | "corrigiendo código"
  | "ejecutando código"
  | "esperando aprobación"
  | "respondiendo"
  | "terminado"
  | "bloqueado"
  | "error"
  | "sin vueltas"

/** Estado según el último evento recibido. */
export function phaseOf(e: AgentEvent): Phase {
  const d = (e.data ?? {}) as Record<string, unknown>
  switch (e.type) {
    case "run.start": return "iniciando"
    case "llm.request": return "pensando"
    case "explore.call": return "buscando herramientas"
    case "explore.result": return "pensando"
    case "llm.code": return "validando código"
    case "validation.error": return "corrigiendo código"
    case "sandbox.call":
    case "sandbox.fetch": return "ejecutando código"
    case "approval.required": return "esperando aprobación"
    case "sandbox.result": return "respondiendo"
    case "run.error": return "error"
    case "run.end":
      return d.status === "ok" ? "terminado" : d.status === "blocked" ? "bloqueado" : d.status === "max_turns" ? "sin vueltas" : "error"
  }
}

export const FINISHED: ReadonlySet<Phase> = new Set(["terminado", "bloqueado", "error", "sin vueltas"])

export type RequestRow = {
  requestId: string
  agent: string
  phase: Phase
  startedAt: number
  updatedAt: number
  endedAt?: number
  model?: string
  llmTurns: number
  explores: number
  executes: number
  fetches: number
  errors: number
  /** Suma del tiempo de CPU de las ejecuciones del pedido, en QuickJS. */
  cpuMs: number
  /** Memoria máxima de QuickJS entre las ejecuciones del pedido. */
  peakMemoryBytes: number
  /** Mayor cercanía a un límite (1 = el límite) y cuál fue. */
  limitRatio: number
  limitName?: string
  lastDetail: string
}

export type LogLine = { at: number; requestId: string; type: AgentEvent["type"]; detail: string }

export class MonitorState {
  readonly rows = new Map<string, RequestRow>()
  readonly log: LogLine[] = []
  total = 0
  /** Marcas de tiempo de los últimos eventos, para calcular eventos por segundo. */
  private recent: number[] = []

  constructor(private readonly limits = { rows: 300, log: 300 }) {}

  apply(e: AgentEvent, now = Date.now()): void {
    this.total++
    this.recent.push(now)
    const at = Date.parse(e.timestamp) || now
    let r = this.rows.get(e.requestId)
    if (!r) {
      r = {
        requestId: e.requestId,
        agent: `${e.agent?.name ?? "?"} ${e.agent?.version ?? ""}`.trim(),
        phase: "iniciando",
        startedAt: at,
        updatedAt: at,
        llmTurns: 0,
        explores: 0,
        executes: 0,
        fetches: 0,
        errors: 0,
        cpuMs: 0,
        peakMemoryBytes: 0,
        limitRatio: 0,
        lastDetail: "",
      }
      this.rows.set(e.requestId, r)
    }
    const d = (e.data ?? {}) as Record<string, any>
    r.updatedAt = at
    r.phase = phaseOf(e)
    if (e.type === "llm.request") {
      r.llmTurns++
      if (d.model) r.model = String(d.model)
    }
    if (e.type === "run.start" && d.provider?.model) r.model = String(d.provider.model)
    if (e.type === "explore.call") r.explores++
    if (e.type === "sandbox.call") r.executes++
    if (e.type === "sandbox.fetch") r.fetches++
    if (e.type === "validation.error" || e.type === "run.error" || (e.type === "sandbox.fetch" && d.error) || (e.type === "sandbox.result" && d.result?.err)) r.errors++
    if (e.type === "sandbox.result" && d.usage) {
      const u = d.usage as { cpuMs?: number; peakMemoryBytes?: number; limits?: Record<string, number> }
      r.cpuMs += u.cpuMs ?? 0
      r.peakMemoryBytes = Math.max(r.peakMemoryBytes, u.peakMemoryBytes ?? 0)
      for (const [name, v] of Object.entries(u.limits ?? {}))
        if (typeof v === "number" && v > r.limitRatio) {
          r.limitRatio = v
          r.limitName = name
        }
    }
    if (FINISHED.has(r.phase)) r.endedAt = at
    r.lastDetail = detailOf(e)
    this.log.push({ at, requestId: e.requestId, type: e.type, detail: r.lastDetail })
    if (this.log.length > this.limits.log) this.log.splice(0, this.log.length - this.limits.log)
    if (this.rows.size > this.limits.rows) this.prune()
  }

  /** Quita los pedidos terminados (tecla c). */
  clearFinished(): void {
    for (const [id, r] of this.rows) if (FINISHED.has(r.phase)) this.rows.delete(id)
  }

  /** Pedidos en curso primero (los más nuevos arriba), después los terminados más recientes. */
  sorted(): RequestRow[] {
    const all = [...this.rows.values()]
    const active = all.filter((r) => !FINISHED.has(r.phase)).sort((a, b) => b.startedAt - a.startedAt)
    const done = all.filter((r) => FINISHED.has(r.phase)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    return [...active, ...done]
  }

  eventsPerSecond(now = Date.now(), windowMs = 5000): number {
    this.recent = this.recent.filter((t) => now - t <= windowMs)
    return this.recent.length / (windowMs / 1000)
  }

  private prune(): void {
    const done = [...this.rows.values()].filter((r) => FINISHED.has(r.phase)).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    for (const r of done.slice(0, this.rows.size - this.limits.rows)) this.rows.delete(r.requestId)
  }
}

function oneLine(v: unknown, n = 80): string {
  const s = (typeof v === "string" ? v : JSON.stringify(v) ?? "").replace(/\s+/g, " ").trim()
  return s.length > n ? s.slice(0, n - 1) + "…" : s
}

export function detailOf(e: AgentEvent): string {
  const d = (e.data ?? {}) as Record<string, any>
  switch (e.type) {
    case "run.start": return oneLine(d.provider ? `${d.provider.name} ${d.provider.model}` : "")
    case "llm.request": return `vuelta ${d.turn ?? "?"}`
    case "explore.call": return oneLine((d.queries ?? []).map((q: any) => q?.query).join(" · "))
    case "explore.result": return oneLine(Object.values(d.groups ?? {}).flat().map((x: any) => x?.function_name).join(", ") || "sin resultados")
    case "llm.code": return `intento ${d.attempt ?? "?"}`
    case "validation.error": return oneLine(`${d.phase ?? ""}: ${d.diagnostics?.[0]?.message ?? ""} (quedan ${d.remainingAttempts ?? "?"})`)
    case "sandbox.call": return `intento ${d.attempt ?? "?"}`
    case "sandbox.fetch": return oneLine(`${d.endpoint} → ${d.error ?? d.status ?? "?"} ${d.durationMs ?? "?"}ms${d.cached ? " (caché)" : ""}`)
    case "approval.required": return oneLine(d.summary ?? d.endpoint ?? "")
    case "sandbox.result": {
      const u = d.usage
      const use = u ? ` cpu ${u.cpuMs}ms mem ${(u.peakMemoryBytes / 1048576).toFixed(1)}MB` : ""
      return oneLine(`${d.status} ${d.durationMs ?? "?"}ms${use}${d.result?.err ? ` ${d.result.err.code}: ${d.result.err.message}` : ""}`)
    }
    case "run.error": return oneLine(`${d.code ?? ""} ${d.message ?? ""}`)
    case "run.end": return oneLine(d.answer ?? d.status ?? "")
  }
}
