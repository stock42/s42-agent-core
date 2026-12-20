import { newQuickJSWASMModule, type QuickJSDeferredPromise, type QuickJSWASMModule } from "quickjs-emscripten"
import { errorMessage } from "./util.ts"

// Sandbox: QuickJS en WebAssembly. El programa sólo ve lo que el host inyecta:
// fetch y console (log, con error, warn, info y debug como alias; estándar 1.2: el fetch es la única función hacia el host).
// Pendiente respecto del estándar: correrlo dentro de un worker de Bun.

// Módulo propio (no el singleton de getQuickJS): si un runtime no se puede liberar, el
// módulo se descarta de verdad y la próxima ejecución carga uno nuevo.
let quickjs: Promise<QuickJSWASMModule> | null = null
const loadQuickJS = () => (quickjs ??= newQuickJSWASMModule())

/** Reloj de la ejecución. */
export class Clock {
  private readonly start = performance.now()
  constructor(readonly timeoutMs: number) {}
  elapsed(): number {
    return performance.now() - this.start
  }
  expired(): boolean {
    return this.elapsed() > this.timeoutMs
  }
  wallMs(): number {
    return performance.now() - this.start
  }
}

export type HostFunctions = {
  fetch: (arg: { url: unknown; init: unknown }) => Promise<{ status: number; data: unknown }>
}

/** Consumo medido de una ejecución en QuickJS. */
export type SandboxMetrics = {
  /** Memoria máxima usada por el runtime de QuickJS (memory_used_size), muestreada durante la ejecución. */
  peakMemoryBytes: number
  /** Tiempo de CPU dentro de QuickJS: evaluación y trabajos pendientes, sin la espera de los fetch. */
  cpuMs: number
}

export type SandboxOutcome =
  | { status: "ok"; value: unknown }
  | { status: "cancelled" }
  | { status: "error"; message: string; code: string | null }
  | { status: "timeout" }
  | { status: "memory" }

const PRELUDE = `(() => {
  const call = globalThis.__host_call; const log = globalThis.__host_log; const done = globalThis.__host_done;
  delete globalThis.__host_call; delete globalThis.__host_log; delete globalThis.__host_done;
  const invoke = async (name, arg) => {
    const r = JSON.parse(await call(name, JSON.stringify(arg === undefined ? null : arg)));
    if (!r.ok) { const e = new Error(r.error.message); e.code = r.error.code; e.hostError = true; throw e }
    return r.value;
  };
  globalThis.fetch = async (url, init) => {
    const v = await invoke("fetch", { url, init: init === undefined ? null : init });
    return { ok: true, status: v.status, json: async () => v.data };
  };
  const consoleLog = (...a) => log(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" "));
  // error, warn, info y debug son alias de log: los modelos los usan seguido y no deben costar un intento.
  globalThis.console = { log: consoleLog, error: consoleLog, warn: consoleLog, info: consoleLog, debug: consoleLog };
  globalThis.__start = () => {
    let p;
    try { p = main(); } catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(
      (v) => { let s; try { s = JSON.stringify(v === undefined ? null : v); } catch (e) { s = JSON.stringify({ __notSerializable: String(e) }); } done(JSON.stringify({ ok: true, value: s })); },
      (e) => done(JSON.stringify({ ok: false, message: String(e && e.message !== undefined ? e.message : e), code: e && e.code ? String(e.code) : null })),
    );
  };
})();`

export async function runInSandbox(opts: {
  js: string
  host: HostFunctions
  memoryMb: number
  clock: Clock
  signal?: AbortSignal
  logs: string[]
  maxLogLines?: number
}): Promise<SandboxOutcome & { metrics: SandboxMetrics }> {
  const QJS = await loadQuickJS()
  const rt = QJS.newRuntime()
  rt.setMemoryLimit(Math.floor(opts.memoryMb * 1024 * 1024))
  rt.setMaxStackSize(1024 * 1024)
  // El manejador de interrupción corre periódicamente mientras QuickJS ejecuta código: ahí se
  // corta por tiempo y se muestrea la memoria para captar picos dentro de un tramo.
  rt.setInterruptHandler(() => {
    sampleMemory()
    return opts.signal?.aborted || opts.clock.expired()
  })
  const ctx = rt.newContext()
  const pending = new Set<QuickJSDeferredPromise>()
  let disposed = false
  let finish!: (o: SandboxOutcome) => void
  const finished = new Promise<SandboxOutcome>((r) => (finish = r))
  const metrics: SandboxMetrics = { peakMemoryBytes: 0, cpuMs: 0 }
  // computeMemoryUsage recorre el heap, así que se mide con un intervalo que se adapta a su
  // costo: medir no ocupa más del ~5 % del tiempo (y nunca más seguido que cada 10 ms).
  let nextSample = 0
  const sampleMemory = (force = false) => {
    const now = performance.now()
    if (!force && now < nextSample) return
    measureMemory()
    nextSample = performance.now() + Math.max(10, (performance.now() - now) * 20)
  }
  const measureMemory = () => {
    if (disposed) return
    try {
      const h = rt.computeMemoryUsage()
      const used = (ctx.dump(h) as { memory_used_size?: number }).memory_used_size ?? 0
      h.dispose()
      if (used > metrics.peakMemoryBytes) metrics.peakMemoryBytes = used
    } catch {
      // Sin memoria para medir: el límite de QuickJS ya informa el corte.
    }
  }
  /** Mide el tiempo de CPU de cada tramo sincrónico dentro de QuickJS. */
  const timedSync = <T>(fn: () => T): T => {
    const t0 = performance.now()
    try {
      return fn()
    } finally {
      metrics.cpuMs += performance.now() - t0
    }
  }

  const pump = () => {
    if (disposed) return
    const r = timedSync(() => rt.executePendingJobs())
    sampleMemory()
    if (r.error) {
      const err = ctx.dump(r.error) as unknown
      r.error.dispose()
      finish(classify(err))
    }
  }

  const hostCall = ctx.newFunction("__host_call", (nameH, argH) => {
    const name = ctx.getString(nameH)
    const arg = JSON.parse(ctx.getString(argH)) as unknown
    const deferred = ctx.newPromise()
    pending.add(deferred)
    const fn = name === "fetch" ? (opts.host.fetch as (a: unknown) => Promise<unknown>) : undefined
    const work = fn ? Promise.resolve().then(() => fn(arg)) : Promise.reject(Object.assign(new Error(`${name} no está disponible`), { code: "NOT_AVAILABLE" }))
    work.then(
      (value) => settle(deferred, JSON.stringify({ ok: true, value })),
      (e: unknown) =>
        settle(
          deferred,
          JSON.stringify({ ok: false, error: { message: errorMessage(e), code: (e as { code?: string })?.code ?? "HOST_ERROR" } }),
        ),
    )
    return deferred.handle
  })
  const settle = (deferred: QuickJSDeferredPromise, payload: string) => {
    if (disposed || !pending.has(deferred)) return
    const h = ctx.newString(payload)
    deferred.resolve(h)
    h.dispose()
    pending.delete(deferred)
    deferred.dispose()
    pump()
  }
  const hostLog = ctx.newFunction("__host_log", (h) => {
    if (opts.logs.length < (opts.maxLogLines ?? 200)) opts.logs.push(ctx.getString(h).slice(0, 2000))
  })
  const hostDone = ctx.newFunction("__host_done", (h) => {
    const r = JSON.parse(ctx.getString(h)) as { ok: boolean; value?: string; message?: string; code?: string | null }
    if (r.ok) finish({ status: "ok", value: JSON.parse(r.value ?? "null") as unknown })
    else finish(classify({ message: r.message, code: r.code }))
  })
  ctx.setProp(ctx.global, "__host_call", hostCall)
  ctx.setProp(ctx.global, "__host_log", hostLog)
  ctx.setProp(ctx.global, "__host_done", hostDone)
  hostCall.dispose()
  hostLog.dispose()
  hostDone.dispose()

  const watch = setInterval(() => {
    if (opts.clock.expired()) finish({ status: "timeout" })
    else sampleMemory()
  }, 20)

  const evalStep = (code: string, file: string): boolean => {
    const r = timedSync(() => ctx.evalCode(code, file))
    sampleMemory()
    if (r.error) {
      const err = ctx.dump(r.error) as unknown
      r.error.dispose()
      finish(classify(err))
      return false
    }
    r.value.dispose()
    return true
  }

  const cancel = () => finish({ status: "cancelled" })
  opts.signal?.addEventListener("abort", cancel, { once: true })
  try {
    if (opts.signal?.aborted) cancel()
    else if (evalStep(PRELUDE, "prelude.js") && evalStep(opts.js, "program.js") && evalStep("__start()", "start.js")) pump()
    const outcome = await finished
    sampleMemory(true)
    return { ...outcome, metrics: { peakMemoryBytes: metrics.peakMemoryBytes, cpuMs: Math.round(metrics.cpuMs * 10) / 10 } }
  } finally {
    opts.signal?.removeEventListener("abort", cancel)
    disposed = true
    clearInterval(watch)
    for (const d of pending) d.dispose()
    pending.clear()
    try {
      ctx.dispose()
      rt.dispose()
    } catch {
      // Si QuickJS queda en un estado inconsistente, se descarta el módulo para la próxima ejecución.
      quickjs = null
    }
  }
}

function classify(err: unknown): SandboxOutcome {
  const e = (err ?? {}) as { message?: unknown; name?: unknown; code?: unknown }
  const message = typeof e.message === "string" ? e.message : String(err)
  if (/interrupted/i.test(message)) return { status: "timeout" }
  if (/out of memory/i.test(message)) return { status: "memory" }
  return { status: "error", message, code: typeof e.code === "string" ? e.code : null }
}
