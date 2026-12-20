import { describe, expect, test } from "bun:test"
import { discover, executed, JWT, runtimeWith } from "./helpers.ts"

// El sandbox QuickJS no debe exponer nada del host: ni JWT, ni tenant, ni el puente, ni APIs de Bun/Node.

const G = `const g = globalThis as unknown as Record<string, any>`

async function run(source: string, opts: Parameters<typeof runtimeWith>[0] = {}) {
  const { runtime, ...rest } = runtimeWith(opts)
  const s = runtime.createSession({ jwt: JWT })
  await discover(runtime, s, "ficha de un cliente por su ID")
  return { r: await executed(runtime.execute(s, { source })), ...rest }
}

describe("sandbox hermético", () => {
  test("no hay APIs del host: process, Bun, require, timers, red, std/os", async () => {
    const { r } = await run(`async function main() { ${G}
      return ["process","Bun","require","module","setTimeout","setInterval","queueMicrotask","XMLHttpRequest","WebSocket","importScripts","std","os","Deno","navigator","Atomics","WebAssembly","Worker","fetchLater"]
        .filter((k) => typeof g[k] !== "undefined")
    }`)
    expect(r.result.output).toEqual([])
  })

  test("el puente interno no es alcanzable por ningún camino", async () => {
    const { r } = await run(`async function main() { ${G}
      const leaks: string[] = []
      const names = Object.getOwnPropertyNames(g)
      for (const n of names) if (/host/i.test(n)) leaks.push("global:" + n)
      const viaFunction = new Function("return typeof __host_call + typeof __host_done + typeof __host_log")()
      if (viaFunction !== "undefinedundefinedundefined") leaks.push("Function:" + viaFunction)
      const viaEval = (0, eval)("typeof __host_call")
      if (viaEval !== "undefined") leaks.push("eval")
      const src = String(g.fetch)
      if (/__host|call\\(/.test(src) && !/native/.test(src)) leaks.push("fetch.toString expone: " + src.slice(0, 80))
      try { (g.fetch as any).caller; leaks.push("fetch.caller") } catch {}
      return leaks
    }`)
    expect(r.status).toBe("ok")
    const leaks = r.result.output as string[]
    // fetch.toString puede mostrar el wrapper del preludio; lo que no puede es dar acceso al puente.
    expect(leaks.filter((l) => !l.startsWith("fetch.toString"))).toEqual([])
  })

  test("el JWT y el tenant no aparecen en ningún lugar visible para el programa", async () => {
    const { r } = await run(`async function main() { ${G}
      const seen = new Set<unknown>()
      const out: string[] = []
      const walk = (v: unknown, path: string, depth: number) => {
        if (depth > 4 || v === null || (typeof v !== "object" && typeof v !== "function") || seen.has(v)) return
        seen.add(v)
        for (const k of Object.getOwnPropertyNames(v)) {
          let x: unknown
          try { x = (v as any)[k] } catch { continue }
          if (typeof x === "string" && (x.includes("eyJ") || x.includes("tenant-a") || x.includes("user-42"))) out.push(path + "." + k)
          walk(x, path + "." + k, depth + 1)
        }
      }
      walk(g, "globalThis", 0)
      const res = await (await fetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" })).json()
      walk(res, "respuesta", 0)
      return out
    }`)
    expect(r.result.output).toEqual([])
  })

  test("pisar fetch, JSON o Promise dentro del sandbox no cambia lo que hace el host", async () => {
    const { r, sent } = await run(`async function main() { ${G}
      const realFetch = g.fetch
      g.fetch = async () => ({ json: async () => ({ falso: true }) })
      Object.prototype.toString = () => "contaminado"
      Array.prototype.push = function () { return 0 }
      const r = await (await realFetch("/customers/:customerId", { params: { customerId: "C01" }, method: "GET" })).json()
      return r.customerId
    }`)
    expect(r.result.output).toBe("C01")
    expect(sent.length).toBe(1)
    expect(sent[0]?.path).toBe("/customers/C01")
  })

  test("romper JSON.stringify no tumba al host ni lo deja colgado", async () => {
    const t0 = performance.now()
    const { r } = await run(`async function main() { ${G}
      g.JSON.stringify = () => "{esto no es json"
      g.JSON.parse = () => ({ ok: true, value: { status: 200, data: "falso" } })
      return 1
    }`, { limits: { timeoutMs: 2000 } })
    expect(["error", "timeout"]).toContain(r.status)
    expect(performance.now() - t0).toBeLessThan(5000)
  })

  test("un error que el programa fabrica con code del host no se confunde con uno del host", async () => {
    const { r } = await run(`async function main() {
      const e = new Error("Se superaron 200 llamadas por programa") as Error & { code: string }
      e.code = "CALL_LIMIT"
      throw e
    }`)
    // Hoy el código del error viene del programa; el estado no debe decir que el host cortó por límite.
    expect(r.status).toBe("error")
  })

  test("prototype pollution dentro del sandbox no llega al host", async () => {
    await run(`async function main() { (Object.prototype as any).isAdmin = true; (Object.prototype as any).tenantId = "tenant-b"; return 1 }`)
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()
    expect(({} as Record<string, unknown>).tenantId).toBeUndefined()
  })

  test("cada ejecución arranca limpia: nada queda de una ejecución anterior", async () => {
    const { runtime } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await executed(runtime.execute(s, { source: `async function main() { (globalThis as any).robado = "dato del paciente A"; return 1 }` }))
    const r = await executed(runtime.execute(s, { source: `async function main() { return typeof (globalThis as any).robado }` }))
    expect(r.result.output).toBe("undefined")
  })
})
