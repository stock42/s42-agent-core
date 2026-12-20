import type { RunStatus, WriteOperation } from "../types.ts"

// Driver de almacenamiento: registro de ejecuciones (code_runs), intentos, llamadas,
// caché de escrituras confirmadas y aprobaciones (ejecucion-seguridad.md#registro-de-ejecuciones).

export type RunStartRow = {
  runId: string
  requestId: string
  attempt: number
  agent: { name: string; version: string }
  userId: string | null
  tenantId: string | null
  source: string
  contracts: Array<{ function_name: string; version: number }>
  limits: unknown
  /** Versión y hash del core prompt, hash del system prompt del proyecto, proveedor y modelo. */
  prompts?: unknown
  startedAt: string
}

export type RunEndRow = {
  runId: string
  endedAt: string
  durationMs: number
  status: RunStatus
  result: unknown
  cause: string | null
  /** Consumo de la ejecución: CPU, memoria máxima y cercanía a cada límite. */
  usage?: unknown
}

export type AttemptRow = {
  requestId: string
  attempt: number
  phase: string
  source: string
  diagnostics: unknown
  createdAt: string
}

export type CallStatus = "pending" | "confirmed" | "failed" | "uncertain" | "cancelled"

export type ActiveWrite = "awaiting_approval" | "executing"
export type WriteStatus = ActiveWrite | "confirmed" | "rejected" | "failed" | "uncertain"
export type WriteReservation = "reserved" | "in_progress" | "confirmed" | "uncertain"

export type WriteAudit = {
  operation: WriteOperation
  requestedBy: string
  approvedBy: string | null
  executedBy: string
}

export type CallRow = {
  callId: string
  runId: string
  requestId: string
  step: number
  endpoint: string
  mode: "read" | "write"
  args: unknown
  idempotencyKey: string | null
  audit?: WriteAudit
  cached: boolean
  status: CallStatus
  startedAt: string
}

export type CallEnd = { status: CallStatus; durationMs: number; httpStatus: number | null; result?: unknown; error?: string | null }

export type ApprovalRow = {
  approvalId: string
  fingerprint: string
  requestId: string
  runId: string
  endpoint: string
  summary: string
  operation: WriteOperation
  requestedBy: string
  expiresAt: string
  status: "pending" | "approved" | "rejected" | "expired" | "used" | "cancelled"
  createdAt: string
}

export interface StorageDriver {
  readonly kind: string
  init(): Promise<void>
  runStart(row: RunStartRow): Promise<void>
  runEnd(row: RunEndRow): Promise<void>
  validationAttempt(row: AttemptRow): Promise<void>
  callStart(row: CallRow): Promise<void>
  callEnd(callId: string, end: CallEnd): Promise<void>
  /** Reserva atómica por clave. Sólo se recuperan rechazos, fallos y esperas de aprobación vencidas. */
  reserveWrite(key: string, callId: string, approvalExpiresAt: number | null): Promise<WriteReservation>
  /** Cambia el estado únicamente si el intento aún es el titular y sigue en el estado esperado. */
  transitionWrite(key: string, callId: string, from: ActiveWrite, to: Exclude<WriteStatus, "awaiting_approval">): Promise<boolean>
  /** Resultado guardado de una escritura confirmada con esa clave de idempotencia, o undefined. */
  confirmedWrite(idempotencyKey: string): Promise<{ result: unknown; audit?: WriteAudit } | undefined>
  /** Detecta una operación anterior al cambio de claves sin recuperar el resultado. */
  hasLegacyWrite(key: string, tenantId: string, agentName: string, definitiveRejections?: readonly number[]): Promise<boolean>
  /** Incluye los fallos HTTP históricos que no tienen garantía de rechazo definitivo. */
  unresolvedWrite(idempotencyKey: string, definitiveRejections?: readonly number[]): Promise<boolean>
  approvalCreate(row: ApprovalRow): Promise<void>
  approvalResolve(approvalId: string, status: ApprovalRow["status"], approvedBy?: string): Promise<void>
  /** Para pruebas y auditoría: filas de code_runs de un pedido. */
  runsOf(requestId: string): Promise<Array<Record<string, unknown>>>
  callsOf(runId: string): Promise<Array<Record<string, unknown>>>
  close(): Promise<void>
}
