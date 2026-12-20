import { randomBytes } from "node:crypto"

// Respaldo de la respuesta (libreria.md#respaldo-de-la-respuesta). Idea de Cesar, 2026-12-18:
// una doble capa de control para que una respuesta con datos inventados no pase por buena.
//
// 1. El host emite un código de evidencia nuevo SÓLO cuando una ejecución termina con estado
//    "ok" y lo devuelve junto al resultado de esa ejecución. El modelo no lo conoce antes.
// 2. El core prompt pide citar el código en la respuesta final: [evidencia: ev_…].
// 3. El host verifica que cada código citado se haya emitido en este pedido.
//
// Límite: el código prueba que la respuesta se apoya en una ejecución exitosa de este pedido,
// no que cada dato de la respuesta salga de esa ejecución.

export type GroundingStatus =
  /** Cita al menos un código emitido en este pedido y ninguno inventado. */
  | "verificada"
  /** Hubo ejecuciones exitosas, pero la respuesta no cita ningún código. */
  | "sin_cita"
  /** No hubo ninguna ejecución exitosa en el pedido. */
  | "sin_ejecucion"
  /** Cita un código que el host no emitió en este pedido: inventado o copiado de otro. */
  | "token_invalido"

export type Grounding = {
  grounded: boolean
  status: GroundingStatus
  /** Códigos citados que el host emitió en este pedido. */
  cited: string[]
  /** Ejecuciones que respaldan la respuesta (las de los códigos citados válidos). */
  runIds: string[]
  /** Códigos citados que el host no emitió en este pedido. */
  invalid: string[]
}

const MARKER = /\[\s*evidencia\s*:\s*([^\]\s]*)\s*\]/gi

/** Código de evidencia: 128 bits aleatorios; imposible de adivinar. */
export const newEvidenceToken = (): string => `ev_${randomBytes(16).toString("hex")}`

/**
 * Verifica la respuesta contra los códigos emitidos en el pedido (código → runId) y devuelve
 * la respuesta sin las marcas de evidencia, para mostrarla al usuario.
 */
export function verifyGrounding(answer: string, issued: ReadonlyMap<string, string>): { answer: string; grounding: Grounding } {
  const citedAll = [...answer.matchAll(MARKER)].map((m) => m[1] ?? "")
  const cited = [...new Set(citedAll.filter((t) => issued.has(t)))]
  const invalid = [...new Set(citedAll.filter((t) => !issued.has(t)))]
  const clean = answer.replace(MARKER, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
  const status: GroundingStatus = invalid.length ? "token_invalido" : cited.length ? "verificada" : issued.size ? "sin_cita" : "sin_ejecucion"
  return {
    answer: clean,
    grounding: { grounded: status === "verificada", status, cited, runIds: cited.map((t) => issued.get(t)!), invalid },
  }
}
