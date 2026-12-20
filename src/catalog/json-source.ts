import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { CatalogEntry, CatalogSource } from "../types.ts"
import { validateEntries } from "./catalog.ts"

/**
 * Driver de catálogo en archivo JSON (primer driver, para pruebas).
 * Acepta `file://./functionsmap.json` (relativo al directorio de trabajo), una ruta,
 * o directamente un array de entradas.
 */
export function loadFunctions(location: string | CatalogEntry[]): CatalogSource {
  if (Array.isArray(location)) {
    const entries = validateEntries(location, "memoria")
    return { kind: "memory", load: async () => entries }
  }
  const path = toPath(location)
  let cache: CatalogEntry[] | null = null
  return {
    kind: "json",
    async load() {
      if (cache) return cache
      const raw = JSON.parse(await readFile(path, "utf8")) as unknown
      const list = Array.isArray(raw) ? raw : (raw as { functions?: unknown }).functions
      if (!Array.isArray(list)) throw new Error(`${path}: se esperaba un array de endpoints o { functions: [...] }`)
      cache = validateEntries(list as CatalogEntry[], path)
      return cache
    },
  }
}

function toPath(location: string): string {
  if (location.startsWith("file://./") || location.startsWith("file://../")) {
    return resolve(process.cwd(), location.slice("file://".length))
  }
  if (location.startsWith("file://")) return fileURLToPath(location)
  return resolve(process.cwd(), location)
}
