import { z } from "zod"
import type { JsonSchema } from "../types.ts"

/** Convierte JSON Schema (como se guarda en el catálogo) a Zod (como se valida en el host). */
export function toZod(schema: JsonSchema | undefined): z.ZodType {
  if (schema === undefined || schema === true) return z.unknown()
  if (schema === false) return z.never()
  return (z as unknown as { fromJSONSchema(s: unknown): z.ZodType }).fromJSONSchema(schema)
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** Convierte JSON Schema a un tipo TypeScript, para las declaraciones de fetch. */
export function schemaToTs(schema: JsonSchema | undefined, indent = ""): string {
  if (schema === undefined || schema === true) return "unknown"
  if (schema === false) return "never"
  const s = schema as Record<string, unknown>
  if ("const" in s) return JSON.stringify(s.const)
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(" | ") || "never"
  const union = (s.anyOf ?? s.oneOf) as JsonSchema[] | undefined
  if (Array.isArray(union)) return union.map((u) => wrap(schemaToTs(u, indent))).join(" | ")
  const type = s.type
  if (Array.isArray(type)) return type.map((t) => wrap(schemaToTs({ ...s, type: t }, indent))).join(" | ")
  switch (type) {
    case "string":
      return "string"
    case "integer":
    case "number":
      return "number"
    case "boolean":
      return "boolean"
    case "null":
      return "null"
    case "array":
      return `Array<${schemaToTs(s.items as JsonSchema | undefined, indent)}>`
    case "object":
    case undefined: {
      const props = (s.properties ?? {}) as Record<string, JsonSchema>
      const keys = Object.keys(props)
      if (keys.length === 0) {
        if (type === undefined) return "unknown"
        return "Record<string, unknown>"
      }
      const required = new Set((s.required as string[] | undefined) ?? [])
      const inner = indent + "  "
      const lines = keys.map((k) => {
        const name = IDENT.test(k) ? k : JSON.stringify(k)
        return `${inner}${name}${required.has(k) ? "" : "?"}: ${schemaToTs(props[k], inner)}`
      })
      return `{\n${lines.join("\n")}\n${indent}}`
    }
    default:
      return "unknown"
  }
}

function wrap(t: string): string {
  return t.includes("=>") ? `(${t})` : t
}
