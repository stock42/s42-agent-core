import { describe, expect, test } from "bun:test"
import { fetchDeclaration, loadFunctions, schemaToTs, searchEntries, toZod } from "../src/index.ts"
import { CATALOG } from "./helpers.ts"

describe("catálogo en archivo JSON", () => {
  test("carga el mapa de endpoints con file://", async () => {
    const entries = await loadFunctions(CATALOG).load()
    expect(entries.map((e) => e.function_name)).toContain("customers.listActiveDebt")
  })

  test("rechaza entradas inválidas", () => {
    expect(() => loadFunctions([{ function_name: "x" } as never])).toThrow()
  })

  test("JSON Schema se convierte a Zod y valida", async () => {
    const [e] = await loadFunctions(CATALOG).load()
    const schema = toZod(e!.function_input)
    expect(schema.safeParse({ currency: "ARS", activeDebtGtCents: 1, cursor: null, limit: 10 }).success).toBe(true)
    expect(schema.safeParse({ currency: "USD", activeDebtGtCents: 1, cursor: null, limit: 10 }).success).toBe(false)
    expect(schema.safeParse({ currency: "ARS", activeDebtGteCents: 1, cursor: null, limit: 10 }).success).toBe(false)
  })

  test("genera tipos y la sobrecarga tipada de fetch", async () => {
    const entries = await loadFunctions(CATALOG).load()
    expect(schemaToTs({ type: ["string", "null"] })).toBe("string | null")
    const get = entries.find((e) => e.function_name === "customers.get")!
    expect(fetchDeclaration(get)).toContain('url: "/customers/:customerId"')
    expect(fetchDeclaration(get)).toContain("params: { customerId: string | number }")
    const debt = entries.find((e) => e.function_name === "customers.listActiveDebt")!
    const decl = fetchDeclaration(debt)
    expect(decl).toContain('url: "/customers/active-debt"')
    expect(decl).toContain('currency: "ARS"')
    expect(decl).toContain("type CustomersListActiveDebtOutput =")
    expect(decl).toContain("nextCursor: string | null")
  })
})

describe("buscador", () => {
  test("encuentra por intención y filtra por efecto", async () => {
    const entries = await loadFunctions(CATALOG).load()
    const debt = searchEntries(entries, { key: "a", query: "clientes con deuda activa", effect: "read" })
    expect(debt[0]?.function_name).toBe("customers.listActiveDebt")
    const email = searchEntries(entries, { key: "b", query: "notificar deuda por email", effect: "write" })
    expect(email[0]?.function_name).toBe("notifications.enqueueDebtEmail")
    expect(email.every((e) => e.function_mode === "write")).toBe(true)
  })

  test("filtros exactos por etiqueta", async () => {
    const entries = await loadFunctions(CATALOG).load()
    const r = searchEntries(entries, { key: "c", query: "", tags: ["customer"], effect: "read", limit: 50 })
    expect(r.map((e) => e.function_name).sort()).toEqual(["customers.get", "customers.listActiveDebt", "customers.search"])
  })
})
