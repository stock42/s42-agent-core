import type { Transport, TransportRequest, TransportResponse } from "./types.ts"
import { sha256 } from "../util.ts"

/**
 * Transporte HTTP: resuelve la dirección base desde el adaptador privado de la entrada,
 * agrega el JWT y fija tenant y usuario como headers. El programa nunca ve nada de esto.
 * Nombres de headers por defecto (pendiente de definir en el estándar): x-tenant-id y x-user-id.
 */
export function httpTransport(opts: { baseUrl?: string; tenantHeader?: string; userHeader?: string; extraHeaders?: Record<string, string> } = {}): Transport {
  return {
    serviceId: opts.baseUrl ? sha256(opts.baseUrl.replace(/\/$/, "")) : undefined,
    async send(req: TransportRequest): Promise<TransportResponse> {
      const base = req.entry.adapter?.baseUrl ?? opts.baseUrl
      if (!base) throw Object.assign(new Error(`Sin baseUrl para ${req.entry.function_name}`), { code: "NO_ADAPTER" })
      const url = new URL(req.path.replace(/^\//, ""), base.endsWith("/") ? base : base + "/")
      if (url.origin !== new URL(base).origin) throw Object.assign(new Error("Destino fuera del adaptador"), { code: "NOT_IN_CATALOG" })
      for (const [k, v] of Object.entries(req.query ?? {})) {
        if (v !== undefined && v !== null) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v))
      }
      const headers: Record<string, string> = { accept: "application/json", ...(opts.extraHeaders ?? {}) }
      if (req.jwt) headers.authorization = `Bearer ${req.jwt}`
      const tenantHeader = req.entry.adapter?.tenantHeader ?? opts.tenantHeader ?? "x-tenant-id"
      const userHeader = req.entry.adapter?.userHeader ?? opts.userHeader ?? "x-user-id"
      if (req.identity.tenantId) headers[tenantHeader] = req.identity.tenantId
      if (req.identity.userId) headers[userHeader] = req.identity.userId
      if (req.idempotencyKey) headers["idempotency-key"] = req.idempotencyKey
      let body: string | undefined
      if (req.method !== "GET" && req.body !== undefined) {
        headers["content-type"] = "application/json"
        body = JSON.stringify(req.body)
      }
      const res = await fetch(url, { method: req.method, headers, body, redirect: "manual", signal: req.signal })
      if (res.status >= 300 && res.status < 400) throw Object.assign(new Error("Redirección no permitida"), { code: "REDIRECT" })
      const text = await res.text()
      let data: unknown = text
      try {
        data = text ? (JSON.parse(text) as unknown) : null
      } catch {
        // respuesta no JSON: se devuelve el texto
      }
      return { status: res.status, data }
    },
  }
}
