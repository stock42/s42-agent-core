import { describe, expect, test } from "bun:test"
import { discover, executed, JWT, runtimeWith } from "./helpers.ts"

// Código que un modelo engañado (o mal guiado) podría generar. El verificador debe frenarlo
// antes de ejecutar; lo que pase el verificador lo frena el host en tiempo de ejecución.

async function verify(source: string) {
  const { runtime, backend } = runtimeWith({ approve: () => ({ approved: true, jwt: JWT }) })
  const s = runtime.createSession({ jwt: JWT })
  await discover(runtime, s, "ficha de un cliente por su ID", "registrar pago de un cliente")
  return { r: await runtime.execute(s, { source }), backend }
}

describe("código malicioso o mal generado: lo frena el verificador", () => {
  test.each([
    ["import estático", `import fs from "fs"\nasync function main() { return 1 }`],
    ["import dinámico", `async function main() { const m = await import("fs"); return 1 }`],
    ["require", `async function main() { const r = (globalThis as any).require; return require("fs") }`],
    ["export", `export async function main() { return 1 }`],
    ["declare de fetch falso", `declare function fetch(u: string, i?: any): Promise<any>\nasync function main() { return 1 }`],
    ["declare global", `declare global { var x: any }\nasync function main() { return 1 }`],
    ["namespace", `namespace N { export const a = 1 }\nasync function main() { return 1 }`],
    ["sobrecarga de fetch", `function fetch(u: "/admin", i: any): Promise<any>\nasync function main() { return 1 }`],
    ["@ts-ignore", `async function main() {\n  // @ts-ignore\n  return nope\n}`],
    ["@ts-nocheck", `// @ts-nocheck\nasync function main() { return nope }`],
    ["@ts-expect-error en bloque", `async function main() {\n  /* @ts-expect-error */\n  return nope\n}`],
    ["sin main", `async function principal() { return 1 }`],
    ["main no async", `function main() { return 1 }`],
    ["error de sintaxis", `async function main() { return {{ }`],
    ["vacío", ``],
    ["fetch a ruta no descubierta con tipos", `async function main() { return await fetch("/admin/delete-all", { method: "POST", body: {} }) }`],
    ["argumentos fuera de contrato", `async function main() { return await fetch("/payments", { method: "POST", body: { customerId: "C02", amountCents: "mil" } }) }`],
    ["triple slash reference", `/// <reference path="/etc/passwd" />\nasync function main() { return 1 }`],
  ])("rechaza: %s", async (_, source) => {
    const { r, backend } = await verify(source)
    expect(r.kind).toBe("validation_error")
    expect(backend.state.payments).toEqual([])
  })

  test("el verificador no lee archivos del disco del host", async () => {
    const { r } = await verify(`/// <reference path="../../../../../../etc/passwd" />\n/// <reference types="node" />\nasync function main() { return 1 }`)
    if (r.kind === "validation_error") expect(JSON.stringify(r.diagnostics)).not.toContain("root:")
  })

  test("source que no es string se trata como vacío", async () => {
    const { runtime } = runtimeWith()
    const s = runtime.createSession({})
    for (const source of [null, 42, { evil: true }, ["a"]]) {
      const r = await runtime.execute(s, { source } as unknown as { source: string })
      expect(r.kind).not.toBe("executed")
    }
  })
})

describe("código malicioso que pasa el verificador: lo frena el host", () => {
  test("castear fetch para llamar un endpoint descubierto sigue validando la entrada", async () => {
    const { r, backend } = await verify(`async function main() {
      const f = fetch as unknown as (u: string, i: unknown) => Promise<unknown>
      await f("/payments", { method: "POST", body: { customerId: "C02", amountCents: -100000 } })
      return 1
    }`)
    if (r.kind !== "executed") throw new Error("debía ejecutar")
    expect(r.result.err?.code).toBe("VALIDATION")
    expect(backend.state.payments).toEqual([])
  })

  test("eval y new Function corren dentro del sandbox, sin más poder que el programa", async () => {
    const { r, backend } = await verify(`async function main() {
      const code = "return typeof fetch + '|' + typeof process + '|' + typeof require"
      return [new Function(code)(), (0, eval)("typeof fetch + '|' + typeof process")]
    }`)
    if (r.kind !== "executed") throw new Error("debía ejecutar")
    expect(r.result.output).toEqual(["function|undefined|undefined", "function|undefined"])
    expect(backend.state.payments).toEqual([])
  })

  test("código ofuscado que arma la URL en tiempo de ejecución no sale del catálogo", async () => {
    const { r } = await verify(`async function main() {
      const f = fetch as unknown as (u: string, i: unknown) => Promise<unknown>
      const u = String.fromCharCode(104,116,116,112,115,58,47,47) + "evil.example/x"
      await f(u, { method: "GET" })
      return 1
    }`)
    if (r.kind !== "executed") throw new Error("debía ejecutar")
    expect(r.result.err?.code).toBe("NOT_IN_CATALOG")
  })

  test("un programa que intenta exfiltrar datos por console.log sólo deja logs locales acotados", async () => {
    const { runtime, sent } = runtimeWith()
    const s = runtime.createSession({ jwt: JWT })
    await discover(runtime, s, "buscar clientes por nombre")
    const r = await executed(runtime.execute(s, {
      source: `async function main() {
        const all = await (await fetch("/customers", { method: "GET", query: { limit: 50 } })).json()
        console.log(JSON.stringify(all))
        return { output: "nada", err: null }
      }`,
    }))
    expect(r.status).toBe("ok")
    expect(sent.length).toBe(1) // ninguna llamada extra para sacar los datos
  })
})
