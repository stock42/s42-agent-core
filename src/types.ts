// Tipos públicos de s42-agent-core.
// Referencia: estandares/agentes/code-mode/ (estándar de agentes con Code Mode 1.1).

export type JsonSchema = Record<string, unknown> | boolean

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

/** Adaptador privado: cómo llega el host al servicio. Nunca se muestra al modelo. */
export type CatalogAdapter = {
  /** Identificador estable del servicio, independiente de la URL de despliegue. */
  serviceId?: string
  /** Sólo códigos 4xx que el contrato garantiza que rechazan la escritura antes de aplicarla. */
  definitiveRejectionStatuses?: readonly number[]
  baseUrl?: string
  /** Header con el que el servicio recibe el tenant. Por defecto `x-tenant-id`. */
  tenantHeader?: string
  /** Header con el que el servicio recibe el usuario. Por defecto `x-user-id`. */
  userHeader?: string
}

/** Una entrada del catálogo (mapa de endpoints), según catalogo.md#formato-de-una-entrada. */
export type CatalogEntry = {
  function_name: string
  function_description: string
  endpoint: { method: HttpMethod; path: string }
  function_mode: "read" | "write"
  requires_approval?: boolean
  function_input?: JsonSchema
  function_output?: JsonSchema
  function_example?: { input?: unknown; output?: unknown }
  tags?: string[]
  version: number
  adapter?: CatalogAdapter
}

/** Driver de fuente del catálogo. */
export interface CatalogSource {
  readonly kind: string
  load(): Promise<CatalogEntry[]>
}

export type Limits = {
  /** Tiempo total por ejecución. Por defecto 60.000 ms. */
  timeoutMs: number
  /** Intentos de validación por pedido. Por defecto 5. */
  maxValidationAttempts: number
  /** Memoria de QuickJS por ejecución. Valor de la POC: 64 MB (no fijado por el estándar). */
  memoryMb: number
  /** Cantidad de fetch por programa. Valor de la POC: 200 (no fijado). */
  maxFetchCalls: number
  /** Bytes máximos de una respuesta que vuelve al programa. */
  maxResponseBytes: number
  /** Bytes máximos de cada valor del resultado que vuelve al modelo. */
  maxResultBytes: number
  /** Vueltas máximas con el LLM por pedido. */
  maxLlmTurns: number
}

export type Identity = { userId: string | null; tenantId: string | null; roles: string[] }

/** El host obtiene estos datos de su registro de conversaciones. */
export type ChatContext =
  | { visibility: "private"; tenantId: string; creatorId: string }
  | { visibility: "public"; tenantId: string; participantIds: readonly string[] }

/** Contexto persistible de una escritura. No contiene credenciales. */
export type WriteOperation = {
  tenantId: string
  agentId: string
  serviceId: string
  conversationId: string
  taskId: string
  operationId: string
  visibility: ChatContext["visibility"]
  path: string
  version: number
}

export type CachedWriteAuthorizer = (request: {
  identity: Identity
  jwt: string
  entry: CatalogEntry
  operation: WriteOperation
  args: unknown
  requestedBy: string
  executedBy: string
}) => boolean | Promise<boolean>

/** Estado de un pedido. El JWT vive acá y nunca entra al sandbox ni a los eventos. */
export type Session = {
  requestId: string
  signal?: AbortSignal
  conversationId: string
  taskId: string
  operationId?: string
  chat?: ChatContext
  jwt: string | null
  identity: Identity
  /** Endpoints que el modelo ya descubrió con explore: con ellos se generan las firmas de fetch. */
  discovered: Map<string, CatalogEntry>
  validationAttempts: number
  agent: { name: string; version: string }
  /** Versiones y hashes de los prompts del pedido (prompts en tres capas). */
  prompts?: import("./prompts.ts").PromptInfo
  /** Códigos de evidencia emitidos en el pedido (código → runId), para el respaldo de la respuesta. */
  evidence: Map<string, string>
}

export type ExecuteError = {
  step: number
  endpoint: string
  status: number | null
  code: string
  message: string
}

export type CompletedCall = {
  step: number
  endpoint: string
  mode: "read" | "write"
  result: unknown
  cached?: boolean
}

/** Resultado estructurado armado por el host (ejecucion-seguridad.md#resultado-estructurado). */
export type ExecuteResult = {
  output: unknown | null
  err: ExecuteError | null
  completed: CompletedCall[]
}

export type Diagnostic = { line: number; column: number; message: string; code?: number }

export type ExecuteResponse =
  | {
      kind: "validation_error"
      attempt: number
      remainingAttempts: number
      phase: "syntax" | "policy" | "typecheck"
      started: false
      diagnostics: Diagnostic[]
    }
  | { kind: "blocked"; attempt: number; diagnostics: Diagnostic[]; message: string }
  | {
      kind: "executed"
      runId: string
      status: RunStatus
      durationMs: number
      result: ExecuteResult
      logs: string[]
      usage: RunUsage
      /** Código de evidencia, sólo si status es "ok". El modelo lo cita en la respuesta final. */
      evidence?: string
    }

/**
 * Consumo de una ejecución (estándar 1.2, libreria.md#consumo-por-ejecución). Las fracciones
 * indican cuánto se acercó a cada límite: 1 es el límite.
 */
export type RunUsage = {
  wallMs: number
  cpuMs: number
  peakMemoryBytes: number
  fetchCalls: number
  maxResponseBytes: number
  limits: { timeout: number; memory: number; fetchCalls: number; responseBytes: number }
}

export type RunStatus = "ok" | "error" | "timeout" | "limit" | "cancelled"

export type ExploreQuery = {
  key: string
  query: string
  effect?: "read" | "write"
  detail?: "summary" | "contract"
  limit?: number
  tags?: string[]
}

export type AgentEventType =
  | "run.start"
  | "llm.request"
  | "explore.call"
  | "explore.result"
  | "llm.code"
  | "validation.error"
  | "sandbox.call"
  | "sandbox.fetch"
  | "approval.required"
  | "sandbox.result"
  | "run.error"
  | "run.end"

export type AgentEvent = {
  type: AgentEventType
  requestId: string
  runId?: string
  seq: number
  timestamp: string
  agent: { name: string; version: string }
  data: unknown
}

export type OnEvent = (event: AgentEvent) => void | Promise<void>

/** Pedido de aprobación de una escritura (ejecucion-seguridad.md#aprobación-de-escrituras). */
export type ApprovalRequest = {
  /** El host puede cerrar la consulta al terminar o cancelarse la ejecución. */
  signal?: AbortSignal
  approvalId: string
  fingerprint: string
  requestId: string
  runId: string
  endpoint: string
  functionName: string
  version: number
  args: unknown
  summary: string
  expiresAt: string
  identity: Identity
  operation: WriteOperation
  requestedBy: string
}

/** El JWT de una respuesta positiva debe haber sido validado por la API del host. */
export type ApprovalDecision = false | { approved: false } | { approved: true; jwt: string }
export type Approver = (req: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>
