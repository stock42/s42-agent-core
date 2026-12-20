#!/usr/bin/env bun
// s42-monitor: monitor de agentes en la consola, al estilo de htop. Se suscribe al Redis
// Stream donde la librería publica los eventos (opción eventStream de agentCore) y muestra
// en vivo los pedidos de todos los agentes.
//
// Uso: bun run monitor [--url redis://host:6379] [--stream s42:agents:events] [--from 0]
//   --from 0   carga también la historia del stream; por defecto, sólo eventos nuevos.
// Teclas: q salir · p pausa · c limpiar terminados · l mostrar u ocultar eventos.
//
// Sólo lee el stream. La seguridad del acceso (VPN, IP autorizada) queda fuera del script.
import { RedisClient } from "bun"
import { DEFAULT_EVENT_STREAM } from "../src/events-redis.ts"
import { MonitorState } from "../src/monitor/state.ts"
import { render } from "../src/monitor/render.ts"
import type { AgentEvent } from "../src/types.ts"

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a.startsWith("--")) args.set(a.slice(2), process.argv[++i] ?? "")
}
const url = args.get("url") ?? process.env.S42_EVENTS_REDIS_URL ?? process.env.REDIS_URL ?? "redis://localhost:6379"
const stream = args.get("stream") ?? DEFAULT_EVENT_STREAM
let lastId = args.get("from") ?? "$"
const source = url.replace(/\/\/[^@/]*@/, "//") // sin credenciales en pantalla

const state = new MonitorState()
let connected = false
let lastError = ""
let paused = false
let showLog = true
let frame = 0
let running = true
const buffered: AgentEvent[] = []

type Entry = [string, string[]]
function entriesOf(reply: unknown): Entry[] {
  if (!reply) return []
  // RESP3 devuelve un mapa { stream: entradas }; RESP2, una lista [[stream, entradas]].
  if (Array.isArray(reply)) return reply.flatMap((s: any) => (Array.isArray(s?.[1]) ? (s[1] as Entry[]) : []))
  return Object.values(reply as Record<string, Entry[]>).flat()
}

async function readLoop() {
  // Conexión propia: XREAD BLOCK ocupa la conexión mientras espera.
  const redis = new RedisClient(url)
  while (running) {
    try {
      const reply = await redis.send("XREAD", ["BLOCK", "1000", "COUNT", "500", "STREAMS", stream, lastId])
      connected = true
      lastError = ""
      for (const [id, fields] of entriesOf(reply)) {
        lastId = id // al reconectar se retoma desde acá, sin perder eventos
        const i = fields.indexOf("event")
        if (i < 0) continue
        try {
          const event = JSON.parse(fields[i + 1]!) as AgentEvent
          if (paused) buffered.push(event)
          else state.apply(event)
        } catch {
          // entrada que no es un evento: se ignora
        }
      }
    } catch (e) {
      connected = false
      lastError = String((e as Error).message ?? e).slice(0, 60)
      await Bun.sleep(1000)
    }
  }
  redis.close()
}

function draw() {
  frame++
  const lines = render(state, {
    cols: process.stdout.columns || 120,
    rows: process.stdout.rows || 32,
    frame,
    connected,
    lastError,
    stream,
    source,
    paused,
    showLog,
  })
  process.stdout.write("\x1b[H" + lines.join("\n") + "\x1b[J")
}

function quit() {
  running = false
  process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l")
  process.exit(0)
}

process.stdout.write("\x1b[?1049h\x1b[?25l") // pantalla alternativa, sin cursor
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true)
  process.stdin.on("data", (b) => {
    const k = b.toString()
    if (k === "q" || k === "\x03") quit()
    if (k === "p") {
      paused = !paused
      if (!paused) for (const e of buffered.splice(0)) state.apply(e)
    }
    if (k === "c") state.clearFinished()
    if (k === "l") showLog = !showLog
    draw()
  })
}
process.on("SIGINT", quit)
process.on("SIGTERM", quit)
process.stdout.on("resize", draw)
setInterval(draw, 200)
draw()
void readLoop()
