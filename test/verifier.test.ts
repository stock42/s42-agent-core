import { describe, expect, test } from "bun:test"
import { loadFunctions, verifyProgram } from "../src/index.ts"
import { CATALOG } from "./helpers.ts"

const entries = await loadFunctions(CATALOG).load()
const debt = entries.filter((e) => e.function_name === "customers.listActiveDebt")

const VALID = `
async function main() {
  const res = await fetch("/customers/active-debt", {
    method: "POST",
    body: { currency: "ARS", activeDebtGtCents: 100_000_000, cursor: null, limit: 100 },
  })
  const page = await res.json()
  return { output: page.items.map((c) => c.customerId), err: null }
}`

describe("verificador", () => {
  test("acepta un programa válido y lo transpila", () => {
    const r = verifyProgram(VALID, debt)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.js).not.toContain(": string")
  })

  test("un campo fuera del contrato falla al compilar", () => {
    const r = verifyProgram(VALID.replace("activeDebtGtCents", "activeDebtGteCents"), debt)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.phase).toBe("typecheck")
      expect(r.diagnostics[0]?.message).toContain("activeDebtGteCents")
    }
  })

  test("un endpoint no descubierto falla al compilar", () => {
    const r = verifyProgram(VALID, [])
    expect(r.ok).toBe(false)
  })

  test("rechaza importaciones, declare y directivas", () => {
    for (const bad of [
      `import fs from "fs"\nasync function main() { return 1 }`,
      `declare function fetch(url: string): any\nasync function main() { return 1 }`,
      `async function main() {\n  // @ts-ignore\n  return 1\n}`,
      `async function main() { return require("fs") }`,
      `function main() { return 1 }`,
      `async function other() { return 1 }`,
    ]) {
      const r = verifyProgram(bad, debt)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.phase).toBe("policy")
    }
  })

  test("no hay OCR, visión ni búsqueda web en el sandbox (estándar 1.2)", () => {
    for (const src of [
      `async function main() { const r = await web.search({ query: "x" }); return r }`,
      `async function main() { const r = await ai.ocr({ file: "att_1" }); return r }`,
      `async function main() { const r = await ai.vision({ images: ["att_1"], prompt: "x" }); return r }`,
    ])
      expect(verifyProgram(src, []).ok).toBe(false)
  })

  test("sin lib DOM: no hay APIs del runtime a la vista", () => {
    const r = verifyProgram(`async function main() { return typeof window + typeof process + typeof Bun }`, [])
    expect(r.ok).toBe(false)
  })
})
