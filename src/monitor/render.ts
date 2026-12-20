import { FINISHED, MonitorState, type Phase, type RequestRow } from "./state.ts"

// Pantalla del monitor, al estilo de htop: medidores arriba, tabla de pedidos en el medio,
// eventos recientes abajo y la barra de teclas al pie. Es una función pura: recibe el estado y
// el tamaño de la terminal y devuelve las líneas, para poder probarla sin terminal.
// Usa utilidades de Bun: Bun.color (colores truecolor) y Bun.stringWidth (ancho visible).

const ESC = "\x1b["
const reset = `${ESC}0m`
const fg = (c: string) => Bun.color(c, "ansi-16m") ?? ""
const bg = (c: string) => (Bun.color(c, "ansi-16m") ?? "").replace("[38;", "[48;")
const bold = `${ESC}1m`
const dim = `${ESC}2m`

const T = {
  text: fg("#d0d0d0"),
  muted: fg("#6c7086"),
  accent: fg("#89dceb"),
  green: fg("#a6e3a1"),
  yellow: fg("#f9e2af"),
  red: fg("#f38ba8"),
  blue: fg("#89b4fa"),
  magenta: fg("#cba6f7"),
  headerBg: bg("#a6e3a1") + fg("#11111b"),
  keyBg: bg("#89dceb") + fg("#11111b"),
  barBg: bg("#1e1e2e"),
}

const PHASE_STYLE: Record<Phase, string> = {
  iniciando: T.accent,
  pensando: T.blue,
  "buscando herramientas": T.magenta,
  "validando código": T.yellow,
  "corrigiendo código": bold + T.yellow,
  "ejecutando código": bold + T.green,
  "esperando aprobación": bold + T.magenta,
  respondiendo: T.accent,
  terminado: dim + T.green,
  bloqueado: T.red,
  error: bold + T.red,
  "sin vueltas": T.red,
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export type RenderOptions = {
  cols: number
  rows: number
  now?: number
  frame?: number
  connected: boolean
  lastError?: string
  stream: string
  source: string
  paused?: boolean
  showLog?: boolean
}

/** Ancho visible, sin códigos ANSI. */
export const visibleWidth = (s: string) => Bun.stringWidth(s)

/** Corta o completa con espacios hasta `width` columnas visibles, respetando los códigos ANSI. */
export function fit(s: string, width: number): string {
  if (width <= 0) return ""
  let out = ""
  let w = 0
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      out += part
      continue
    }
    for (const ch of part) {
      const cw = Bun.stringWidth(ch)
      if (w + cw > width) return out + reset
      out += ch
      w += cw
    }
  }
  return out + " ".repeat(width - w)
}

export function shortId(id: string): string {
  return id.replace(/-/g, "").slice(0, 8)
}

export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  return m < 60 ? `${m}:${String(s).padStart(2, "0")}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`
}

function meter(label: string, value: number, max: number, width: number, color: string, text: string): string {
  const inner = Math.max(4, width - label.length - 3)
  const fill = max > 0 ? Math.round((Math.min(value, max) / max) * inner) : 0
  const caption = text.slice(0, inner)
  const bar = "|".repeat(fill).padEnd(inner - caption.length, " ").slice(0, inner - caption.length)
  return `${T.accent}${label}${reset}${bold}[${reset}${color}${bar}${reset}${T.muted}${caption}${reset}${bold}]${reset}`
}

const COLUMNS: ReadonlyArray<{ title: string; width: number; right?: boolean }> = [
  { title: "ID", width: 9 },
  { title: "AGENTE", width: 20 },
  { title: "ESTADO", width: 24 },
  { title: "TIEMPO", width: 8, right: true },
  { title: "LLM", width: 4, right: true },
  { title: "EXP", width: 4, right: true },
  { title: "EXE", width: 4, right: true },
  { title: "FETCH", width: 6, right: true },
  { title: "ERR", width: 4, right: true },
  { title: "CPU", width: 8, right: true },
  { title: "MEM", width: 8, right: true },
  { title: "LÍM%", width: 6, right: true },
]

export function formatBytes(b: number): string {
  if (b < 1024) return `${b}B`
  if (b < 1048576) return `${(b / 1024).toFixed(0)}K`
  return `${(b / 1048576).toFixed(1)}M`
}

const cell = (s: string, width: number, right = false) => {
  const w = visibleWidth(s)
  return w >= width ? fit(s, width) : right ? " ".repeat(width - w - 1) + s + " " : fit(s, width)
}

/** Verde lejos del límite, amarillo desde 50 %, rojo desde 80 %. */
function limitColor(ratio: number, finished: boolean): string {
  if (ratio >= 0.8) return bold + T.red
  if (ratio >= 0.5) return T.yellow
  return finished ? T.muted : T.green
}

function row(r: RequestRow, cols: number, now: number, frame: number): string {
  const finished = FINISHED.has(r.phase)
  const elapsed = (r.endedAt ?? now) - r.startedAt
  const icon = finished ? (r.phase === "terminado" ? `${T.green}✓` : `${T.red}✗`) : `${T.accent}${SPINNER[frame % SPINNER.length]}`
  const base = finished ? T.muted : T.text
  const cells = [
    cell(`${base}${shortId(r.requestId)}`, COLUMNS[0]!.width),
    cell(`${base}${r.agent}`, COLUMNS[1]!.width),
    cell(`${icon} ${reset}${PHASE_STYLE[r.phase]}${r.phase}${reset}`, COLUMNS[2]!.width),
    cell(`${finished ? T.muted : elapsed > 30_000 ? T.yellow : T.text}${formatDuration(elapsed)}`, COLUMNS[3]!.width, true),
    cell(`${base}${r.llmTurns}`, COLUMNS[4]!.width, true),
    cell(`${base}${r.explores}`, COLUMNS[5]!.width, true),
    cell(`${base}${r.executes}`, COLUMNS[6]!.width, true),
    cell(`${base}${r.fetches}`, COLUMNS[7]!.width, true),
    cell(`${r.errors ? T.red + bold : T.muted}${r.errors}`, COLUMNS[8]!.width, true),
    cell(`${base}${r.cpuMs ? `${Math.round(r.cpuMs)}ms` : "-"}`, COLUMNS[9]!.width, true),
    cell(`${base}${r.peakMemoryBytes ? formatBytes(r.peakMemoryBytes) : "-"}`, COLUMNS[10]!.width, true),
    cell(`${limitColor(r.limitRatio, finished)}${r.limitRatio ? Math.round(r.limitRatio * 100) : "-"}`, COLUMNS[11]!.width, true),
  ]
  const used = COLUMNS.reduce((a, c) => a + c.width, 0)
  return fit(cells.join(reset) + reset + `${T.muted}${r.lastDetail}${reset}`, Math.max(used, cols))
}

export function render(state: MonitorState, o: RenderOptions): string[] {
  const now = o.now ?? Date.now()
  const frame = o.frame ?? 0
  const cols = Math.max(40, o.cols)
  const lines: string[] = []
  const rows = state.sorted()
  const running = rows.filter((r) => !FINISHED.has(r.phase))
  const agents = new Set(running.map((r) => r.agent))
  const finished = rows.length - running.length
  const errors = rows.reduce((a, r) => a + (r.errors ? 1 : 0), 0)
  const half = Math.floor(cols / 2) - 2

  // Medidores (izquierda) y datos del stream (derecha), como la cabecera de htop.
  const conn = o.connected ? `${T.green}● conectado${reset}` : `${T.red}● desconectado${reset}${o.lastError ? ` ${T.muted}${o.lastError}` : ""}`
  const right = [
    `${T.accent}Stream ${reset}${T.text}${o.stream}${reset} ${T.muted}@ ${o.source}${reset}`,
    `${T.accent}Eventos ${reset}${bold}${state.total}${reset} ${T.muted}(${state.eventsPerSecond(now).toFixed(1)}/s)${reset}  ${conn}`,
    `${T.accent}Terminados ${reset}${finished}  ${T.accent}Con errores ${reset}${errors ? T.red : ""}${errors}${reset}  ${o.paused ? `${bold}${T.yellow}EN PAUSA${reset}` : `${T.muted}${new Date(now).toLocaleTimeString("es-AR", { hour12: false })}${reset}`}`,
  ]
  const scale = Math.max(10, running.length)
  const left = [
    meter("En curso ", running.length, scale, half, T.green, `${running.length}`),
    meter("Agentes  ", agents.size, Math.max(5, agents.size), half, T.blue, `${agents.size}`),
    meter("Ejecutan ", running.filter((r) => r.phase === "ejecutando código").length, scale, half, T.yellow, `${running.filter((r) => r.phase === "ejecutando código").length}`),
  ]
  for (let i = 0; i < 3; i++) lines.push(fit(` ${left[i]}`, half + 2) + fit(right[i]!, cols - half - 2))
  lines.push("")

  // Tabla de pedidos.
  const header = COLUMNS.map((c) => (c.right ? c.title.padStart(c.width - 1) + " " : c.title.padEnd(c.width))).join("") + "ÚLTIMO"
  lines.push(T.headerBg + bold + fit(header, cols) + reset)
  const footerLines = 1
  const logLines = o.showLog === false ? 0 : Math.min(8, Math.max(3, Math.floor((o.rows - 6) / 3)))
  const tableRoom = Math.max(1, o.rows - lines.length - footerLines - (logLines ? logLines + 1 : 0))
  const visible = rows.slice(0, tableRoom)
  for (const r of visible) lines.push(row(r, cols, now, frame))
  if (rows.length === 0) lines.push(fit(`${T.muted}  Esperando eventos… (los agentes publican con eventStream en la configuración)${reset}`, cols))
  if (rows.length > visible.length) lines[lines.length - 1] = fit(`${T.muted}  … y ${rows.length - visible.length + 1} pedidos más${reset}`, cols)
  while (lines.length < o.rows - footerLines - (logLines ? logLines + 1 : 0)) lines.push(" ".repeat(cols))

  // Eventos recientes.
  if (logLines) {
    lines.push(T.barBg + T.accent + bold + fit(" Eventos recientes", cols) + reset)
    const recent = state.log.slice(-logLines)
    for (const l of recent) {
      const time = new Date(l.at).toLocaleTimeString("es-AR", { hour12: false })
      lines.push(fit(`${T.muted}${time} ${shortId(l.requestId)} ${reset}${T.accent}${l.type.padEnd(18)}${reset}${T.text}${l.detail}${reset}`, cols))
    }
    for (let i = recent.length; i < logLines; i++) lines.push(" ".repeat(cols))
  }

  // Barra de teclas, como las F-keys de htop.
  const keys: Array<[string, string]> = [["q", "Salir"], ["p", o.paused ? "Seguir" : "Pausa"], ["c", "Limpiar terminados"], ["l", o.showLog === false ? "Ver eventos" : "Ocultar eventos"]]
  lines.push(fit(keys.map(([k, label]) => `${bold}${T.text}${k}${reset}${T.keyBg}${label.padEnd(label.length + 1)}${reset} `).join(""), cols))
  return lines.slice(0, Math.max(1, o.rows))
}
