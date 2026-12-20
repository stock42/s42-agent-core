import type { Db, MongoClient } from "mongodb"
import type { ApprovalRow, AttemptRow, CallEnd, CallRow, RunEndRow, RunStartRow, StorageDriver, WriteStatus } from "./types.ts"

/**
 * Driver de almacenamiento opcional en MongoDB, para productos que ya centralizan sus datos ahí.
 * Recibe la URI y la base; no crea instancias de MongoDB.
 */
export function mongoStorage(opts: { uri: string; dbName: string; client?: MongoClient }): StorageDriver {
  let client: MongoClient | null = opts.client ?? null
  let db: Db | null = null
  const get = (): Db => {
    if (!db) throw new Error("mongoStorage: falta init()")
    return db
  }
  const operations = () => get().collection<{
    _id: string; callId: string; status: WriteStatus; approvalExpiresAt: number | null
  }>("code_write_operations")
  return {
    kind: "mongodb",
    async init() {
      if (db) return
      if (!client) {
        const { MongoClient } = await import("mongodb")
        client = new MongoClient(opts.uri)
      }
      await client.connect()
      db = client.db(opts.dbName)
      await db.collection("code_runs").createIndex({ runId: 1, phase: 1 }, { unique: true })
      await db.collection("code_runs").createIndex({ requestId: 1 })
      await db.collection("code_run_calls").createIndex({ idempotencyKey: 1, status: 1 })
      await db.collection("code_run_calls").createIndex({ runId: 1, step: 1 })
    },
    async runStart(r: RunStartRow) {
      await get().collection("code_runs").insertOne({ ...r, phase: "start", at: r.startedAt })
    },
    async runEnd(r: RunEndRow) {
      const start = await get().collection("code_runs").findOne({ runId: r.runId, phase: "start" }, { projection: { requestId: 1 } })
      await get()
        .collection("code_runs")
        .insertOne({ ...r, phase: "end", at: r.endedAt, requestId: start?.requestId ?? null })
    },
    async validationAttempt(r: AttemptRow) {
      await get().collection("code_run_attempts").insertOne({ ...r })
    },
    async callStart(r: CallRow) {
      await get().collection("code_run_calls").insertOne({ ...r })
    },
    async callEnd(callId: string, e: CallEnd) {
      await get().collection("code_run_calls").updateOne({ callId }, { $set: { ...e } })
    },
    async reserveWrite(key, callId, approvalExpiresAt) {
      const status = approvalExpiresAt === null ? "executing" : "awaiting_approval"
      try {
        // Si la operación existe y no se puede tomar, el upsert choca con el índice único de _id.
        const claim = await operations().updateOne(
          { _id: key, $or: [
            { status: { $in: ["rejected", "failed"] } },
            { status: "awaiting_approval", approvalExpiresAt: { $lte: Date.now() } },
          ] },
          { $set: { callId, status, approvalExpiresAt } },
          { upsert: true },
        )
        if (!claim.acknowledged) throw new Error("MongoDB debe confirmar la reserva de escritura")
        return "reserved"
      } catch (error) {
        if ((error as { code?: number })?.code !== 11000) throw error
        const row = await operations().findOne({ _id: key }, { projection: { status: 1 } })
        return row?.status === "confirmed" || row?.status === "uncertain" ? row.status : "in_progress"
      }
    },
    async transitionWrite(key, callId, from, to) {
      const updated = await operations().updateOne(
        { _id: key, callId, status: from }, { $set: { status: to, approvalExpiresAt: null } },
      )
      return updated.matchedCount === 1
    },
    async confirmedWrite(key: string) {
      const row = await get()
        .collection("code_run_calls")
        .findOne({ idempotencyKey: key, status: "confirmed", cached: false }, { sort: { startedAt: 1 } })
      return row ? { result: row.result as unknown, ...(row.audit ? { audit: row.audit } : {}) } : undefined
    },
    async hasLegacyWrite(key, tenantId, agentName, definitiveRejections = []) {
      const calls = get().collection("code_run_calls").find(
        { idempotencyKey: key, cached: false, $or: [
          { status: { $in: ["confirmed", "pending", "uncertain"] } },
          { status: "failed", httpStatus: { $gte: 400, $nin: definitiveRejections } },
        ] },
        { projection: { runId: 1 } },
      )
      for await (const call of calls) {
        const start = await get().collection("code_runs").findOne(
          { runId: call.runId, phase: "start" }, { projection: { tenantId: 1, "agent.name": 1 } },
        )
        if ((!start?.tenantId || start.tenantId === tenantId) && (!start?.agent?.name || start.agent.name === agentName)) return true
      }
      return false
    },
    async unresolvedWrite(key, definitiveRejections = []) {
      return (await get().collection("code_run_calls").countDocuments({
        idempotencyKey: key, cached: false, $or: [
          { status: { $in: ["pending", "uncertain"] } },
          { status: "failed", httpStatus: { $gte: 400, $nin: definitiveRejections } },
        ],
      }, { limit: 1 })) > 0
    },
    async approvalCreate(r: ApprovalRow) {
      await get().collection("code_run_approvals").insertOne({ ...r })
    },
    async approvalResolve(approvalId, status, approvedBy) {
      await get().collection("code_run_approvals").updateOne({ approvalId }, { $set: { status, approvedBy: approvedBy ?? null, resolvedAt: new Date().toISOString() } })
    },
    async runsOf(requestId: string) {
      return (await get().collection("code_runs").find({ requestId }, { projection: { _id: 0 } }).sort({ at: 1 }).toArray()) as Array<Record<string, unknown>>
    },
    async callsOf(runId: string) {
      return (await get().collection("code_run_calls").find({ runId }, { projection: { _id: 0 } }).sort({ step: 1 }).toArray()) as Array<Record<string, unknown>>
    },
    async close() {
      if (!opts.client) await client?.close()
      db = null
    },
  }
}
