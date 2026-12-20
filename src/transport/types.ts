import type { CatalogEntry, HttpMethod, Identity } from "../types.ts"

/** Lo que el puente le pide al transporte, ya validado y con el contexto de la sesión. */
export type TransportRequest = {
  entry: CatalogEntry
  method: HttpMethod
  /** Ruta concreta y parámetros originales, normalizados a texto por el host. */
  path: string
  params: Record<string, string>
  query: Record<string, unknown> | null
  body: unknown
  jwt: string | null
  identity: Identity
  idempotencyKey: string | null
  signal: AbortSignal
}

export type TransportResponse = { status: number; data: unknown }

/** Cómo llega el host a los servicios del catálogo. */
export interface Transport {
  readonly serviceId?: string
  send(req: TransportRequest): Promise<TransportResponse>
}
