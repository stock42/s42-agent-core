/** Cada parámetro ocupa un segmento completo de la plantilla del catálogo. */
export function pathParamNames(path: string): string[] {
  const names = new Set<string>()
  for (const segment of path.split("/")) {
    if (!/[:{}]/.test(segment)) continue
    if (!/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment))
      throw new Error(`Ruta inválida ${path}. Usá segmentos como /:id`)
    const name = segment.slice(1)
    if (names.has(name)) throw new Error(`Parámetro de ruta repetido en ${path}`)
    names.add(name)
  }
  return [...names]
}

/** Los parámetros son valores sin codificar. Nunca se interpretan como parte de la plantilla. */
export function resolvePath(template: string, names: readonly string[], input: unknown) {
  if (input === undefined && !names.length) return { path: template, params: {} }
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== names.length)
    return null
  const params: Record<string, string> = Object.create(null)
  for (const name of names) {
    if (!Object.hasOwn(input, name)) return null
    const value = (input as Record<string, unknown>)[name]
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return null
    const text = String(value)
    if (!text.trim() || /%[0-9a-f]{2}/i.test(text)) return null
    params[name] = text
  }
  try {
    const path = template.split("/").map(segment =>
      segment.startsWith(":") ? encodeURIComponent(params[segment.slice(1)]!) : segment,
    ).join("/")
    return { path, params }
  } catch {
    // encodeURIComponent rechaza cadenas con sustitutos Unicode aislados.
    return null
  }
}
