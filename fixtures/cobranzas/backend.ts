import { memoryBackend, reply } from "../../src/index.ts"

// Backend simulado de cobranzas para el catálogo de ejemplo. Datos ficticios.

type Customer = { customerId: string; name: string; email: string; city: string; activeDebtCents: number; overdueDebtCents: number }
type Invoice = { invoiceId: string; customerId: string; amountCents: number; dueDate: string; status: "paid" | "unpaid" }

const SEED_CUSTOMERS: Customer[] = [
  { customerId: "C01", name: "Panadería Norte", email: "pagos@panaderianorte.example", city: "Rosario", activeDebtCents: 25_000_000, overdueDebtCents: 0 },
  { customerId: "C02", name: "Taller Mecánico Ruta 9", email: "admin@ruta9.example", city: "Córdoba", activeDebtCents: 100_000_000, overdueDebtCents: 60_000_000 },
  { customerId: "C03", name: "Ferretería Sur", email: "cuentas@ferresur.example", city: "Mar del Plata", activeDebtCents: 100_000_001, overdueDebtCents: 100_000_001 },
  { customerId: "C04", name: "Librería Central", email: "libreria@central.example", city: "Buenos Aires", activeDebtCents: 350_000_000, overdueDebtCents: 120_000_000 },
  { customerId: "C05", name: "Verdulería Los Andes", email: "losandes@verdu.example", city: "Mendoza", activeDebtCents: 0, overdueDebtCents: 0 },
  { customerId: "C06", name: "Farmacia del Puerto", email: "puerto@farma.example", city: "Rosario", activeDebtCents: 180_000_000, overdueDebtCents: 0 },
  { customerId: "C07", name: "Hotel Bahía", email: "reservas@hotelbahia.example", city: "Bahía Blanca", activeDebtCents: 920_000_000, overdueDebtCents: 400_000_000 },
  { customerId: "C08", name: "Estudio Contable Paz", email: "estudio@paz.example", city: "Buenos Aires", activeDebtCents: 45_000_000, overdueDebtCents: 45_000_000 },
]

const SEED_INVOICES: Invoice[] = [
  { invoiceId: "F-1001", customerId: "C02", amountCents: 60_000_000, dueDate: "2026-11-10", status: "unpaid" },
  { invoiceId: "F-1002", customerId: "C02", amountCents: 40_000_000, dueDate: "2027-01-10", status: "unpaid" },
  { invoiceId: "F-1003", customerId: "C03", amountCents: 100_000_001, dueDate: "2026-10-01", status: "unpaid" },
  { invoiceId: "F-1004", customerId: "C04", amountCents: 120_000_000, dueDate: "2026-11-30", status: "unpaid" },
  { invoiceId: "F-1005", customerId: "C04", amountCents: 230_000_000, dueDate: "2027-01-15", status: "unpaid" },
  { invoiceId: "F-1006", customerId: "C01", amountCents: 25_000_000, dueDate: "2027-01-05", status: "unpaid" },
  { invoiceId: "F-1007", customerId: "C01", amountCents: 18_000_000, dueDate: "2026-09-05", status: "paid" },
  { invoiceId: "F-1008", customerId: "C07", amountCents: 400_000_000, dueDate: "2026-08-20", status: "unpaid" },
  { invoiceId: "F-1009", customerId: "C07", amountCents: 520_000_000, dueDate: "2027-02-01", status: "unpaid" },
  { invoiceId: "F-1010", customerId: "C06", amountCents: 180_000_000, dueDate: "2027-01-20", status: "unpaid" },
  { invoiceId: "F-1011", customerId: "C08", amountCents: 45_000_000, dueDate: "2026-12-01", status: "unpaid" },
]

export function createCobranzasBackend(opts: { pageSize?: number } = {}) {
  const customers = SEED_CUSTOMERS.map((c) => ({ ...c }))
  const invoices = SEED_INVOICES.map((i) => ({ ...i }))
  const payments: Array<{ paymentId: string; customerId: string; amountCents: number; note?: string }> = []
  const notifications: Array<{ customerId: string; message?: string }> = []
  const users: string[] = []
  const wallets: string[] = []
  const transactions: Array<{ transactionId: string; walletId: string; amountCents: number }> = []
  const pageSize = opts.pageSize ?? 3

  const transport = memoryBackend({
    "POST /customers/active-debt": ({ body }) => {
      const b = body as { activeDebtGtCents: number; cursor: string | null; limit: number }
      const all = customers.filter((c) => c.activeDebtCents > b.activeDebtGtCents)
      const start = b.cursor ? Number(b.cursor) : 0
      const size = Math.min(b.limit, pageSize)
      const items = all.slice(start, start + size).map((c) => ({ customerId: c.customerId, name: c.name, activeDebtCents: c.activeDebtCents }))
      const next = start + size < all.length ? String(start + size) : null
      return { items, nextCursor: next }
    },
    "GET /customers/:customerId": ({ params }) => {
      const c = customers.find((x) => x.customerId === params.customerId)
      return c ? { ...c } : reply(404, { message: `Cliente ${params.customerId} inexistente` })
    },
    "GET /customers": ({ query }) => {
      const q = (query ?? {}) as { name?: string; city?: string; limit?: number }
      const norm = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
      const items = customers
        .filter((c) => !q.name || norm(c.name).includes(norm(q.name)))
        .filter((c) => !q.city || norm(c.city).includes(norm(q.city)))
        .slice(0, q.limit ?? 20)
      return { items }
    },
    "GET /customers/:customerId/invoices": ({ params, query }) => {
      if (!customers.some((c) => c.customerId === params.customerId)) return reply(404, { message: `Cliente ${params.customerId} inexistente` })
      const status = (query as { status?: string } | null)?.status
      const items = invoices
        .filter((i) => i.customerId === params.customerId && (!status || i.status === status))
        .map(({ customerId: _, ...rest }) => rest)
      return { items }
    },
    "POST /payments": ({ body }) => {
      const b = body as { customerId: string; amountCents: number; note?: string }
      const c = customers.find((x) => x.customerId === b.customerId)
      if (!c) return reply(404, { message: `Cliente ${b.customerId} inexistente` })
      if (b.amountCents > c.activeDebtCents) return reply(422, { message: `El pago supera la deuda activa (${c.activeDebtCents} centavos)` })
      c.activeDebtCents -= b.amountCents
      c.overdueDebtCents = Math.max(0, c.overdueDebtCents - b.amountCents)
      const paymentId = `P-${String(payments.length + 1).padStart(4, "0")}`
      payments.push({ paymentId, ...b })
      return { paymentId, customerId: c.customerId, amountCents: b.amountCents, remainingDebtCents: c.activeDebtCents }
    },
    "POST /notifications/debt-email": ({ body }) => {
      const b = body as { customerIds: string[]; message?: string }
      return {
        items: b.customerIds.map((id) => {
          const c = customers.find((x) => x.customerId === id)
          if (!c) return { customerId: id, status: "skipped", reason: "inexistente" }
          if (c.activeDebtCents === 0) return { customerId: id, status: "skipped", reason: "sin deuda" }
          notifications.push({ customerId: id, message: b.message })
          return { customerId: id, status: "queued" }
        }),
      }
    },
    "POST /users/create": () => {
      const userId = `U${users.length + 1}`
      users.push(userId)
      return { userId }
    },
    "POST /wallets/create": () => {
      const walletId = `W${wallets.length + 1}`
      wallets.push(walletId)
      return { walletId }
    },
    "POST /transactions/create": ({ body }) => {
      const b = body as { walletId: string; amountCents: number }
      if (!wallets.includes(b.walletId)) return reply(404, { message: "Billetera inexistente" })
      const transactionId = `T${transactions.length + 1}`
      transactions.push({ transactionId, ...b })
      return { transactionId }
    },
  })

  return { transport, state: { customers, invoices, payments, notifications, users, wallets, transactions } }
}
