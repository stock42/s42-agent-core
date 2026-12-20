import type { z } from "zod"
import type { CatalogEntry, ExploreQuery, HttpMethod, JsonSchema } from "../types.ts"
import { pathParamNames } from "./routes.ts"
import { schemaToTs, toZod } from "./schema.ts"

const METHODS: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"]

function definitiveRejections(entry: CatalogEntry): readonly number[] {
  const statuses = entry.adapter?.definitiveRejectionStatuses
  if (statuses === undefined) return []
  if (entry.function_mode !== "write" || !Array.isArray(statuses) || statuses.some(s => !Number.isInteger(s) || s < 400 || s >= 500))
    throw new Error(`${entry.function_name}: definitiveRejectionStatuses sólo admite códigos 4xx en escrituras`)
  return statuses
}

export function validateEntries(list: CatalogEntry[], origin: string): CatalogEntry[] {
  const seen = new Set<string>()
  const routes = new Set<string>()
  for (const [i, e] of list.entries()) {
    const where = `${origin}[${i}]`
    if (!e || typeof e.function_name !== "string" || !e.function_name) throw new Error(`${where}: falta function_name`)
    if (typeof e.function_description !== "string") throw new Error(`${where}: falta function_description`)
    if (!e.endpoint || !METHODS.includes(e.endpoint.method) || typeof e.endpoint.path !== "string" || !e.endpoint.path.startsWith("/"))
      throw new Error(`${where}: endpoint inválido (método y ruta relativa)`)
    if (e.function_mode !== "read" && e.function_mode !== "write") throw new Error(`${where}: function_mode debe ser read o write`)
    if (typeof e.version !== "number") throw new Error(`${where}: falta version`)
    definitiveRejections(e)
    if (seen.has(e.function_name)) throw new Error(`${where}: function_name repetido ${e.function_name}`)
    pathParamNames(e.endpoint.path)
    const route = `${e.endpoint.method} ${e.endpoint.path.replace(/:[^/]+/g, ":")}`
    if (routes.has(route)) throw new Error(`${where}: endpoint repetido ${route}`)
    seen.add(e.function_name)
    routes.add(route)
  }
  return list
}

/** Entrada compilada: schemas Zod, patrón de ruta y firma de fetch. */
export type CompiledEntry = {
  entry: CatalogEntry
  key: string // "POST /customers/active-debt"
  input: z.ZodType
  output: z.ZodType
  paramNames: readonly string[]
  pathPattern: RegExp
  idempotencyEndpoint: string
  definitiveRejections: readonly number[]
}

export function compileEntry(entry: CatalogEntry): CompiledEntry {
  const { method, path } = entry.endpoint
  const escaped = path.split("/").map(segment =>
    segment.startsWith(":") ? "[^/?#]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  ).join("/")
  return {
    entry,
    key: `${method} ${path}`,
    paramNames: pathParamNames(path),
    // Las escrituras anteriores usaban {id} para identificar la misma ruta en el almacenamiento.
    idempotencyEndpoint: `${method} ${path.replace(/:([^/]+)/g, "{$1}")}`,
    // La entrada se cierra: un campo que el contrato no declara (tenantId, userId...) se rechaza.
    input: toZod(closeObjects(entry.function_input)),
    output: toZod(entry.function_output),
    pathPattern: new RegExp(`^${escaped}$`),
    definitiveRejections: [...definitiveRejections(entry)],
  }
}

/** Agrega additionalProperties: false a cada objeto del schema que no lo declare. */
export function closeObjects(schema: JsonSchema | undefined): JsonSchema | undefined {
  if (schema === undefined || typeof schema !== "object" || schema === null) return schema
  if (Array.isArray(schema)) return schema.map((s) => closeObjects(s as JsonSchema)) as unknown as JsonSchema
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "properties" && v && typeof v === "object")
      out[k] = Object.fromEntries(Object.entries(v as Record<string, JsonSchema>).map(([p, ps]) => [p, closeObjects(ps)]))
    else if (["items", "anyOf", "oneOf", "allOf", "not"].includes(k)) out[k] = closeObjects(v as JsonSchema)
    else out[k] = v
  }
  const isObject = out.type === "object" || (Array.isArray(out.type) && out.type.includes("object")) || (out.type === undefined && "properties" in out)
  if (isObject && !("additionalProperties" in out)) out.additionalProperties = false
  return out as JsonSchema
}

/** Prefijo de los alias de tipos de un endpoint: customers.listActiveDebt → CustomersListActiveDebt. */
export function typeAlias(entry: CatalogEntry): string {
  return entry.function_name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join("")
}

/**
 * Declaración tipada de fetch para un endpoint (ejecucion-seguridad.md#declaraciones-tipadas),
 * con alias `<Nombre>Input` y `<Nombre>Output` para anotar variables (por ejemplo, en bucles de paginación).
 */
export function fetchDeclaration(entry: CatalogEntry): string {
  const { method, path } = entry.endpoint
  const alias = typeAlias(entry)
  const names = pathParamNames(path)
  const params = names.length ? `; params: { ${names.map(name => `${name}: string | number`).join("; ")} }` : ""
  const field = method === "GET" ? "query" : "body"
  const hasInput = entry.function_input !== undefined
  const types = [
    hasInput ? `type ${alias}Input = ${schemaToTs(entry.function_input)}` : null,
    `type ${alias}Output = ${schemaToTs(entry.function_output)}`,
  ].filter(Boolean)
  return `${types.join("\n")}
/** ${entry.function_name} v${entry.version} (${entry.function_mode}${entry.requires_approval ? ", requiere aprobación" : ""}). ${oneLine(entry.function_description)} */
declare function fetch(
  url: ${JSON.stringify(path)},
  init: { method: ${JSON.stringify(method)}${params}${hasInput ? `; ${field}: ${alias}Input` : ""} }
): Promise<{ ok: true; status: number; json(): Promise<${alias}Output> }>`
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").replace(/\*\//g, "* /").trim()
}

// ---------------------------------------------------------------- Buscador

const STOP = new Set(
  "de del la las el los un una unos unas y o a en por para con que se su sus al lo mas the of and or to for in on with by".split(" "),
)

export function tokenize(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
}

function stem(t: string): string {
  return t.length > 4 ? t.replace(/(es|s)$/, "") : t
}

/**
 * Búsqueda por palabras sobre nombre, descripción, etiquetas y ruta, con filtros exactos.
 * La búsqueda semántica con embeddings (sqlite-vec) queda pendiente.
 */
export function searchEntries(entries: CatalogEntry[], q: ExploreQuery): CatalogEntry[] {
  const limit = Math.min(Math.max(q.limit ?? 5, 1), 50)
  const qTokens = [...new Set(tokenize(q.query).map(stem))]
  const scored = entries
    .filter((e) => !q.effect || e.function_mode === q.effect)
    .filter((e) => !q.tags?.length || q.tags.every((t) => e.tags?.includes(t)))
    .map((e) => {
      const name = new Set(tokenize(e.function_name.replace(/\./g, " ")).map(stem))
      const tags = new Set((e.tags ?? []).flatMap(tokenize).map(stem))
      const path = new Set(tokenize(e.endpoint.path).map(stem))
      const desc = new Set(tokenize(e.function_description).map(stem))
      let score = 0
      for (const t of qTokens) {
        if (name.has(t)) score += 3
        if (tags.has(t)) score += 2
        if (path.has(t)) score += 2
        if (desc.has(t)) score += 1
      }
      return { e, score }
    })
  const anyQuery = qTokens.length > 0
  return scored
    .filter((s) => !anyQuery || s.score > 0)
    .sort((a, b) => b.score - a.score || a.e.function_name.localeCompare(b.e.function_name))
    .slice(0, limit)
    .map((s) => s.e)
}

/** Lo que ve el modelo de una entrada: sin el adaptador privado. */
export function publicView(e: CatalogEntry, detail: "summary" | "contract"): Record<string, unknown> {
  const base = {
    function_name: e.function_name,
    description: e.function_description,
    method: e.endpoint.method,
    path: e.endpoint.path,
    mode: e.function_mode,
    requires_approval: Boolean(e.requires_approval),
    version: e.version,
    tags: e.tags ?? [],
  }
  if (detail === "summary") return base
  return {
    ...base,
    input_schema: e.function_input ?? null,
    output_schema: e.function_output ?? null,
    example: e.function_example ?? null,
    typescript: fetchDeclaration(e),
  }
}
