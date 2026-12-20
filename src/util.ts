import { createHash, randomUUID } from "node:crypto"

export const uuid = (): string => randomUUID()

/** Interrumpe la espera aun cuando el proveedor no atienda la señal. */
export async function withAbort<T>(signal: AbortSignal | undefined, start: () => T | Promise<T>): Promise<T> {
  if (!signal) return start()
  signal.throwIfAborted()
  const interrupted = Promise.withResolvers<never>()
  const cancel = () => interrupted.reject(signal.reason)
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const work = new Promise<T>(resolve => resolve(start()))
    return await Promise.race([work, interrupted.promise])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

/** JSON canónico: claves ordenadas, para huellas y claves de idempotencia. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

export const byteLength = (text: string): number => Buffer.byteLength(text, "utf8")

/** Acota un valor para devolverlo al modelo o a un evento. */
export function bound(value: unknown, maxBytes: number): unknown {
  let text: string
  try {
    text = JSON.stringify(value) ?? "null"
  } catch {
    return { truncated: true, reason: "NOT_SERIALIZABLE" }
  }
  if (byteLength(text) <= maxBytes) return value
  return { truncated: true, bytes: byteLength(text), preview: text.slice(0, Math.max(0, maxBytes - 200)) }
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

/** Decodifica el payload de un JWT sin verificarlo: la API del agente ya lo validó. */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1]
  if (!part) return {}
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>
  } catch {
    return {}
  }
}

export class LibError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number | null = null,
  ) {
    super(message)
  }
}
