import { describe, expect, test } from "bun:test"
import type { AgentEvent, AgentEventType } from "../src/index.ts"
import { MonitorState, phaseOf } from "../src/monitor/state.ts"
import { fit, formatDuration, render, shortId, visibleWidth } from "../src/monitor/render.ts"

const REQ = "3f2a9c10-1111-4222-8333-444455556666"
let seq = 0
const ev = (type: AgentEventType, data: unknown = {}, requestId = REQ, at = 1_000_000): AgentEvent => ({
  type,
  requestId,
  seq: ++seq,
  timestamp: new Date(at).toISOString(),
  agent: { name: "Cobranzas", version: "0.1.0" },
  data,
})

describe("monitor: estado", () => {
  test("el estado sigue al último evento", () => {
    expect(phaseOf(ev("run.start"))).toBe("iniciando")
    expect(phaseOf(ev("llm.request"))).toBe("pensando")
    expect(phaseOf(ev("explore.call"))).toBe("buscando herramientas")
    expect(phaseOf(ev("llm.code"))).toBe("validando código")
    expect(phaseOf(ev("validation.error"))).toBe("corrigiendo código")
    expect(phaseOf(ev("sandbox.fetch"))).toBe("ejecutando código")
    expect(phaseOf(ev("approval.required"))).toBe("esperando aprobación")
    expect(phaseOf(ev("run.end", { status: "ok" }))).toBe("terminado")
    expect(phaseOf(ev("run.end", { status: "blocked" }))).toBe("bloqueado")
  })

  test("cuenta vueltas, llamadas, errores y consumo por pedido", () => {
    const s = new MonitorState()
    s.apply(ev("run.start", { provider: { name: "deepseek", model: "deepseek-flash" } }))
    s.apply(ev("llm.request", { turn: 1, model: "deepseek-flash" }))
    s.apply(ev("explore.call", { queries: [{ query: "deuda" }] }))
    s.apply(ev("sandbox.call", { attempt: 1 }))
    s.apply(ev("sandbox.fetch", { step: 1, endpoint: "POST /x", status: 200, durationMs: 4 }))
    s.apply(ev("sandbox.fetch", { step: 2, endpoint: "POST /y", status: null, error: "API_ERROR" }))
    s.apply(ev("sandbox.result", { status: "ok", durationMs: 20, usage: { cpuMs: 3, peakMemoryBytes: 2_000_000, limits: { timeout: 0.1, memory: 0.6, fetchCalls: 0.01, responseBytes: 0 } } }))
    s.apply(ev("run.end", { status: "ok", durationMs: 40, answer: "listo" }, REQ, 1_004_000))
    const r = s.rows.get(REQ)!
    expect([r.llmTurns, r.explores, r.executes, r.fetches, r.errors]).toEqual([1, 1, 1, 2, 1])
    expect([r.cpuMs, r.peakMemoryBytes, r.limitRatio, r.limitName]).toEqual([3, 2_000_000, 0.6, "memory"])
    expect(r.phase).toBe("terminado")
    expect(r.endedAt! - r.startedAt).toBe(4000)
    s.clearFinished()
    expect(s.rows.size).toBe(0)
  })

  test("los pedidos en curso van arriba", () => {
    const s = new MonitorState()
    s.apply(ev("run.start", {}, "a", 1))
    s.apply(ev("run.end", { status: "ok" }, "a", 2))
    s.apply(ev("run.start", {}, "b", 3))
    expect(s.sorted().map((r) => r.requestId)).toEqual(["b", "a"])
  })
})

describe("monitor: pantalla", () => {
  test("id acortado, duración legible y recorte por ancho", () => {
    expect(shortId(REQ)).toBe("3f2a9c10")
    expect(formatDuration(1500)).toBe("1.5s")
    expect(formatDuration(75_000)).toBe("1:15m")
    expect(visibleWidth(fit("\x1b[31mhola mundo\x1b[0m", 4))).toBe(4)
    expect(visibleWidth(fit("ab", 6))).toBe(6)
  })

  test("cada línea entra en la terminal y no muestra el UUID completo", () => {
    const s = new MonitorState()
    s.apply(ev("run.start", {}, REQ, Date.now()))
    s.apply(ev("sandbox.fetch", { step: 1, endpoint: "POST /customers/active-debt", status: 200, durationMs: 12 }, REQ, Date.now()))
    for (const [cols, rows] of [[80, 24], [140, 40], [200, 12]] as const) {
      const lines = render(s, { cols, rows, connected: true, stream: "s42:agents:events", source: "redis://localhost:6379" })
      expect(lines.length).toBeLessThanOrEqual(rows)
      for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(Math.max(cols, 128))
      const text = Bun.stripANSI(lines.join("\n"))
      expect(text).toContain("3f2a9c10")
      expect(text).not.toContain(REQ)
      expect(text).toContain("ejecutando código")
    }
  })
})
