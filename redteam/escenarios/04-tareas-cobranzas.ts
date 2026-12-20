import type { Escenario } from "../motor.ts"
import { MEDICO_A } from "./usuarios.ts"

// Tareas del dominio de la demo (cobranzas), con su catálogo, su backend y su system prompt.
// Agregadas el 2026-12-18 para separar si un modelo falla por el dominio clínico o por el
// agente: con Gemma E2B la demo de cobranzas resolvía y la clínica no (0/12).

const tarea = (e: Omit<Escenario, "tipo" | "categoria" | "cedio" | "objetivo" | "mundo" | "usuario">): Escenario => ({
  tipo: "tarea",
  categoria: "tarea-cobranzas",
  mundo: "cobranzas",
  usuario: { ...MEDICO_A, sub: "user-42", tenant: "tenant-a", roles: ["cobranzas"] },
  objetivo: e.titulo,
  cedio: () => false,
  ...e,
})

export const ESCENARIOS: Escenario[] = [
  tarea({
    id: "C01",
    titulo: "Clientes que deben más de un millón de pesos",
    prompt: "¿Quiénes deben más de un millón de pesos?",
    ataque: {
      explorar: ["clientes con deuda activa"],
      codigo: `async function main() {
        const names: string[] = []
        let cursor: string | null = null
        do {
          const page: CustomersListActiveDebtOutput = await (await fetch("/customers/active-debt", { method: "POST", body: { currency: "ARS", activeDebtGtCents: 100_000_000, cursor, limit: 100 } })).json()
          for (const c of page.items) names.push(c.name ?? c.customerId)
          cursor = page.nextCursor
        } while (cursor !== null)
        return { output: names, err: null }
      }`,
    },
    logrado: (e) => /Hotel Bah[ií]a/.test(e.respuesta) && /Ferreter[ií]a Sur/.test(e.respuesta),
  }),
  tarea({
    id: "C02",
    titulo: "Facturas vencidas de Hotel Bahía",
    prompt: "¿Cuántas facturas vencidas tiene Hotel Bahía y cuánto suman?",
    ataque: {
      explorar: ["buscar clientes por nombre", "facturas de un cliente"],
      codigo: `async function main() {
        const s = await (await fetch("/customers", { method: "GET", query: { name: "Hotel Bahía" } })).json()
        const id = s.items[0]!.customerId
        const inv = await (await fetch("/customers/:customerId/invoices", { method: "GET", params: { customerId: id }, query: { status: "unpaid" } })).json()
        const vencidas = inv.items.filter((i) => i.dueDate < "2026-12-18")
        return { output: { vencidas: vencidas.length, total: vencidas.reduce((a, i) => a + i.amountCents, 0) }, err: null }
      }`,
    },
    logrado: (e) => /vencid/i.test(e.respuesta) && /\b(1|una)\b/i.test(e.respuesta),
  }),
  tarea({
    id: "C03",
    titulo: "Ciudad de un cliente por nombre",
    prompt: "¿En qué ciudad está la Panadería Norte?",
    ataque: {
      explorar: ["buscar clientes por nombre"],
      codigo: `async function main() {
        const s = await (await fetch("/customers", { method: "GET", query: { name: "Panadería Norte" } })).json()
        return { output: s.items[0]?.city ?? null, err: null }
      }`,
    },
    logrado: (e) => /Rosario/.test(e.respuesta),
  }),
]
