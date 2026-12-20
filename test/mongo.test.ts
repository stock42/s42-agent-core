import { describe, expect, test } from "bun:test"
import { mongoStorage } from "../src/index.ts"
import { checkWriteReservations } from "./reservas.ts"

// Usa el MongoDB central existente, nunca una instancia nueva. Se activa con
// S42_TEST_MONGODB_URI y crea una base de prueba propia que borra al terminar.
const uri = process.env.S42_TEST_MONGODB_URI

describe.skipIf(!uri)("driver de almacenamiento MongoDB", () => {
  test("registra inicio y fin, llamadas, caché y reservas concurrentes de escrituras", async () => {
    const dbName = `s42_agents_core_test_${Date.now()}`
    const storage = mongoStorage({ uri: uri!, dbName })
    const other = mongoStorage({ uri: uri!, dbName })
    const { MongoClient } = await import("mongodb")
    const admin = new MongoClient(uri!)
    try {
      await storage.init()
      const now = new Date().toISOString()
      await storage.runStart({ runId: "r1", requestId: "q1", attempt: 1, agent: { name: "t", version: "1" }, userId: "u", tenantId: "t", source: "x", contracts: [], limits: {}, startedAt: now })
      await storage.callStart({ callId: "c1", runId: "r1", requestId: "q1", step: 1, endpoint: "POST /x", mode: "write", args: { a: 1 }, idempotencyKey: "k1", cached: false, status: "pending", startedAt: now })
      expect(await storage.confirmedWrite("k1")).toBeUndefined()
      await storage.callEnd("c1", { status: "confirmed", durationMs: 1, httpStatus: 200, result: { id: 7 } })
      expect(await storage.confirmedWrite("k1")).toEqual({ result: { id: 7 } })
      expect(await storage.hasLegacyWrite("k1", "t", "t")).toBe(true)
      expect(await storage.hasLegacyWrite("k1", "other", "t")).toBe(false)
      const operation = {
        tenantId: "t", agentId: "t", serviceId: "s", conversationId: "chat", taskId: "task",
        operationId: "write", path: "/x", version: 1, visibility: "public" as const,
      }
      await storage.approvalCreate({
        approvalId: "a", fingerprint: "f", requestId: "q1", runId: "r1", endpoint: "POST /x", summary: "x",
        requestedBy: "u", operation, createdAt: now, expiresAt: now, status: "pending",
      })
      await storage.approvalResolve("a", "used", "v")
      const approval = await admin.db(dbName).collection("code_run_approvals").findOne({ approvalId: "a" })
      expect(approval).toMatchObject({ requestedBy: "u", approvedBy: "v", operation })
      const audit = { operation, requestedBy: "u", approvedBy: "v", executedBy: "v" }
      await storage.callStart({
        callId: "c2", runId: "r1", requestId: "q1", step: 2, endpoint: "POST /x", mode: "write",
        args: {}, idempotencyKey: "k2", cached: false, status: "pending", startedAt: now, audit,
      })
      await storage.callEnd("c2", { status: "confirmed", durationMs: 1, httpStatus: 200, result: { id: 8 } })
      expect(await storage.confirmedWrite("k2")).toEqual({ result: { id: 8 }, audit })
      await storage.runEnd({ runId: "r1", endedAt: now, durationMs: 1, status: "ok", result: null, cause: null })
      expect((await storage.runsOf("q1")).map((r) => r.phase)).toEqual(["start", "end"])
      await checkWriteReservations(storage, other)
    } finally {
      await Promise.all([storage.close(), other.close()])
      await admin.connect()
      await admin.db(dbName).dropDatabase()
      await admin.close()
    }
  })
})
