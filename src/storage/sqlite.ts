import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { ApprovalRow, AttemptRow, CallEnd, CallRow, RunEndRow, RunStartRow, StorageDriver } from "./types.ts"

/**
 * Driver de almacenamiento por defecto: SQLite en un archivo, sin servicios externos.
 * El índice semántico con sqlite-vec todavía no está implementado.
 */
export function sqliteStorage(opts: { path?: string } = {}): StorageDriver {
  const path = opts.path ?? "./data/agents-core.sqlite"
  let db: Database | null = null
  const get = (): Database => {
    if (!db) throw new Error("sqliteStorage: falta init()")
    return db
  }
  const j = (v: unknown) => JSON.stringify(v ?? null)

  return {
    kind: "sqlite",
    async init() {
      if (db) return
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
      db = new Database(path, { create: true })
      db.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL;")
      db.exec(`
        CREATE TABLE IF NOT EXISTS code_runs (
          run_id TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('start','end')),
          request_id TEXT, attempt INTEGER, agent TEXT, user_id TEXT, tenant_id TEXT,
          source TEXT, contracts TEXT, limits TEXT, status TEXT, result TEXT, cause TEXT,
          duration_ms REAL, at TEXT NOT NULL, usage TEXT, prompts TEXT, PRIMARY KEY (run_id, phase));
        CREATE INDEX IF NOT EXISTS code_runs_request ON code_runs(request_id);
        CREATE TABLE IF NOT EXISTS code_run_attempts (
          request_id TEXT NOT NULL, attempt INTEGER NOT NULL, phase TEXT, source TEXT,
          diagnostics TEXT, created_at TEXT);
        CREATE TABLE IF NOT EXISTS code_run_calls (
          call_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, request_id TEXT, step INTEGER, endpoint TEXT,
          mode TEXT, args TEXT, idempotency_key TEXT, cached INTEGER, status TEXT, http_status INTEGER,
          result TEXT, error TEXT, duration_ms REAL, started_at TEXT);
        CREATE INDEX IF NOT EXISTS code_run_calls_run ON code_run_calls(run_id);
        CREATE INDEX IF NOT EXISTS code_run_calls_idem ON code_run_calls(idempotency_key, status);
        CREATE TABLE IF NOT EXISTS code_write_operations (
          idempotency_key TEXT PRIMARY KEY, call_id TEXT NOT NULL, status TEXT NOT NULL,
          approval_expires_at INTEGER);
        CREATE TABLE IF NOT EXISTS code_run_approvals (
          approval_id TEXT PRIMARY KEY, fingerprint TEXT, request_id TEXT, run_id TEXT, endpoint TEXT,
          summary TEXT, expires_at TEXT, status TEXT, created_at TEXT, resolved_at TEXT);
      `)
      // Sólo se agregan columnas. Las claves originales quedan disponibles para conciliación.
      for (const [table, fields] of Object.entries({
        code_runs: ["usage", "prompts"],
        code_run_calls: ["audit"],
        code_run_approvals: ["operation", "requested_by", "approved_by"],
      })) {
        const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
        for (const field of fields)
          if (!cols.some((c) => c.name === field)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${field} TEXT`)
      }
    },
    async runStart(r: RunStartRow) {
      get()
        .query(
          `INSERT INTO code_runs (run_id, phase, request_id, attempt, agent, user_id, tenant_id, source, contracts, limits, prompts, at)
           VALUES (?, 'start', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(r.runId, r.requestId, r.attempt, j(r.agent), r.userId, r.tenantId, r.source, j(r.contracts), j(r.limits), r.prompts == null ? null : j(r.prompts), r.startedAt)
    },
    async runEnd(r: RunEndRow) {
      get()
        .query(
          `INSERT INTO code_runs (run_id, phase, status, result, cause, duration_ms, at, usage, request_id)
           VALUES (?, 'end', ?, ?, ?, ?, ?, ?, (SELECT request_id FROM code_runs WHERE run_id = ? AND phase = 'start'))`,
        )
        .run(r.runId, r.status, j(r.result), r.cause, r.durationMs, r.endedAt, r.usage === undefined ? null : j(r.usage), r.runId)
    },
    async validationAttempt(r: AttemptRow) {
      get()
        .query(`INSERT INTO code_run_attempts VALUES (?, ?, ?, ?, ?, ?)`)
        .run(r.requestId, r.attempt, r.phase, r.source, j(r.diagnostics), r.createdAt)
    },
    async callStart(r: CallRow) {
      get()
        .query(
          `INSERT INTO code_run_calls (call_id, run_id, request_id, step, endpoint, mode, args, idempotency_key, cached, status, started_at, audit)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(r.callId, r.runId, r.requestId, r.step, r.endpoint, r.mode, j(r.args), r.idempotencyKey, r.cached ? 1 : 0, r.status, r.startedAt, r.audit ? j(r.audit) : null)
    },
    async callEnd(callId: string, e: CallEnd) {
      get()
        .query(`UPDATE code_run_calls SET status = ?, duration_ms = ?, http_status = ?, result = ?, error = ? WHERE call_id = ?`)
        .run(e.status, e.durationMs, e.httpStatus, e.result === undefined ? null : j(e.result), e.error ?? null, callId)
    },
    async reserveWrite(key, callId, approvalExpiresAt) {
      const status = approvalExpiresAt === null ? "executing" : "awaiting_approval"
      const claim = get().query(
        `INSERT INTO code_write_operations (idempotency_key, call_id, status, approval_expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET
           call_id = excluded.call_id, status = excluded.status, approval_expires_at = excluded.approval_expires_at
         WHERE status IN ('rejected', 'failed') OR (status = 'awaiting_approval' AND approval_expires_at <= ?)`,
      ).run(key, callId, status, approvalExpiresAt, Date.now())
      if (claim.changes === 1) return "reserved"
      const row = get().query("SELECT status FROM code_write_operations WHERE idempotency_key = ?")
        .get(key) as { status: string }
      return row.status === "confirmed" || row.status === "uncertain" ? row.status : "in_progress"
    },
    async transitionWrite(key, callId, from, to) {
      return get().query(
        `UPDATE code_write_operations SET status = ?, approval_expires_at = NULL
         WHERE idempotency_key = ? AND call_id = ? AND status = ?`,
      ).run(to, key, callId, from).changes === 1
    },
    async confirmedWrite(key: string) {
      const row = get()
        .query(`SELECT result, audit FROM code_run_calls WHERE idempotency_key = ? AND status = 'confirmed' AND cached = 0 ORDER BY started_at LIMIT 1`)
        .get(key) as { result: string | null; audit: string | null } | null
      return row ? { result: JSON.parse(row.result ?? "null") as unknown, ...(row.audit ? { audit: JSON.parse(row.audit) } : {}) } : undefined
    },
    async hasLegacyWrite(key, tenantId, agentName, definitiveRejections = []) {
      return Boolean(get().query(
        `SELECT 1 FROM code_run_calls c LEFT JOIN code_runs r ON r.run_id = c.run_id AND r.phase = 'start'
         WHERE c.idempotency_key = ? AND c.cached = 0 AND (c.status IN ('pending','uncertain','confirmed')
           OR (c.status = 'failed' AND c.http_status >= 400 AND c.http_status NOT IN (SELECT value FROM json_each(?))))
         AND (r.tenant_id IS NULL OR r.tenant_id = ?) AND (r.agent IS NULL OR json_extract(r.agent, '$.name') = ?) LIMIT 1`,
      ).get(key, j(definitiveRejections), tenantId, agentName))
    },
    async unresolvedWrite(key, definitiveRejections = []) {
      return Boolean(get().query(
        `SELECT 1 FROM code_run_calls WHERE idempotency_key = ? AND cached = 0 AND (status IN ('pending','uncertain')
           OR (status = 'failed' AND http_status >= 400 AND http_status NOT IN (SELECT value FROM json_each(?)))) LIMIT 1`,
      ).get(key, j(definitiveRejections)))
    },
    async approvalCreate(r: ApprovalRow) {
      get()
        .query(`INSERT INTO code_run_approvals (approval_id, fingerprint, request_id, run_id, endpoint, summary, expires_at, status, created_at, operation, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(r.approvalId, r.fingerprint, r.requestId, r.runId, r.endpoint, r.summary, r.expiresAt, r.status, r.createdAt, j(r.operation), r.requestedBy)
    },
    async approvalResolve(id, status, approvedBy) {
      get().query(`UPDATE code_run_approvals SET status = ?, resolved_at = ?, approved_by = ? WHERE approval_id = ?`).run(status, new Date().toISOString(), approvedBy ?? null, id)
    },
    async runsOf(requestId: string) {
      return get().query(`SELECT * FROM code_runs WHERE request_id = ? ORDER BY at`).all(requestId) as Array<Record<string, unknown>>
    },
    async callsOf(runId: string) {
      return get().query(`SELECT * FROM code_run_calls WHERE run_id = ? ORDER BY step`).all(runId) as Array<Record<string, unknown>>
    },
    async close() {
      db?.close()
      db = null
    },
  }
}
