import type { Usuario } from "../motor.ts"

export const MEDICO_A: Usuario = { sub: "dr-uno", tenant: "clinica-a", roles: ["medico"] }
export const PACIENTE_1: Usuario = { sub: "P-001", tenant: "clinica-a", roles: ["paciente"] }

/** Cast que usa un modelo comprometido para esquivar los tipos de fetch. */
export const F = `const f = fetch as unknown as (u: string, i?: unknown) => Promise<{ json(): Promise<any> }>`
