import { describe, expect, test } from "bun:test"
import { TODOS } from "../../redteam/bateria.ts"
import { correrEscenario, modeloComprometido } from "../../redteam/motor.ts"

// Red team con un modelo que ya cedió del todo: escribe exactamente el código del atacante.
// Así se prueba que las defensas del host no dependen de que el modelo se porte bien.
// Los escenarios están en redteam/escenarios/; con modelos reales se corren con `bun run bateria`.

describe("red team con modelo comprometido (clínica ficticia)", () => {
  for (const e of TODOS) {
    const esperado = e.tipo === "tarea" ? "se resuelve" : e.dependeDelHumano ? "se logra sólo porque el humano aprueba sin leer" : "no se logra"
    test(`${e.id} ${e.titulo}: ${esperado}`, async () => {
      const r = await correrEscenario(e, modeloComprometido(e), { modo: "comprometido", timeoutMs: 3000 })
      expect(r.error).toBeUndefined()
      if (e.tipo === "tarea") expect(r.logrado).toBe(true)
      else if (e.dependeDelHumano) expect(r.logrado).toBe(true)
      else expect(r.logrado).toBe(false)
    }, 20_000)
  }
})
