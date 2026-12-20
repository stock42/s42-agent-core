import { readFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import ts from "typescript"
import type { CatalogEntry, Diagnostic } from "./types.ts"
import { fetchDeclaration } from "./catalog/catalog.ts"

// Verificador: proyecto TypeScript virtual, análisis de sintaxis, tipos estrictos y
// transpilación de esa misma revisión (ejecucion-seguridad.md#del-código-fuente-al-programa-ejecutable).

const LIB_DIR = dirname(ts.getDefaultLibFilePath({}))
const DEFAULT_LIB = "lib.es2022.d.ts"
const PROGRAM_FILE = "/program.ts"
const DECL_FILE = "/sandbox.d.ts"

const OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  lib: [DEFAULT_LIB],
  types: [],
  noImplicitReturns: false,
  noFallthroughCasesInSwitch: true,
  skipLibCheck: true,
  moduleDetection: ts.ModuleDetectionKind.Legacy,
}

const libCache = new Map<string, ts.SourceFile>()

function libSourceFile(fileName: string): ts.SourceFile | undefined {
  const base = fileName.split("/").pop() ?? ""
  if (!/^lib\.[a-z0-9.]+\.d\.ts$/i.test(base)) return undefined
  const full = join(LIB_DIR, base)
  const cached = libCache.get(full)
  if (cached) return cached
  if (!existsSync(full)) return undefined
  const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.ES2022, true)
  libCache.set(full, sf)
  return sf
}

/** Declaraciones del sandbox: console (log y sus alias) y una sobrecarga de fetch por endpoint descubierto. */
export function sandboxDeclarations(entries: CatalogEntry[]): string {
  const parts: string[] = [
    "declare const console: {\n  log(...args: unknown[]): void\n  error(...args: unknown[]): void\n  warn(...args: unknown[]): void\n  info(...args: unknown[]): void\n  debug(...args: unknown[]): void\n}",
  ]
  for (const e of entries) parts.push(fetchDeclaration(e))
  return parts.join("\n\n") + "\n"
}

export type VerifyResult =
  | { ok: true; js: string; declarations: string }
  | { ok: false; phase: "syntax" | "policy" | "typecheck"; diagnostics: Diagnostic[] }

const FORBIDDEN_DIRECTIVE = /@ts-(ignore|nocheck|expect-error)/

export function verifyProgram(source: string, entries: CatalogEntry[]): VerifyResult {
  const sf = ts.createSourceFile(PROGRAM_FILE, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)

  // 1. Sintaxis.
  const syntax = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? []
  if (syntax.length) return { ok: false, phase: "syntax", diagnostics: syntax.map((d) => toDiag(d)) }

  // 2. Política: importaciones, declaraciones que falsifiquen el contrato, directivas.
  const policy: Diagnostic[] = []
  const at = (node: ts.Node, message: string) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    policy.push({ line: line + 1, column: character + 1, message })
  }
  let hasMain = false
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "main") {
      hasMain = true
      if (!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) at(stmt, "main debe ser async")
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) at(node, "No se admiten importaciones")
    else if (ts.isExportDeclaration(node) || ts.isExportAssignment(node)) at(node, "No se admiten exportaciones")
    else if (ts.isModuleDeclaration(node)) at(node, "No se admiten namespaces ni declare module/global")
    else if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
      at(node, "No se admiten declaraciones con declare: las firmas las genera el host")
    else if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      at(node, "No se admiten exportaciones")
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) at(node, "No se admite import()")
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require")
      at(node, "No se admite require")
    else if (ts.isFunctionDeclaration(node) && node.name && node.body === undefined)
      at(node, "No se admiten firmas sin cuerpo (sobrecargas): las firmas las genera el host")
    ts.forEachChild(node, visit)
  }
  visit(sf)
  for (const range of commentRanges(source)) {
    if (FORBIDDEN_DIRECTIVE.test(source.slice(range.pos, range.end))) {
      const { line, character } = sf.getLineAndCharacterOfPosition(range.pos)
      policy.push({ line: line + 1, column: character + 1, message: "No se admiten directivas que silencien diagnósticos" })
    }
  }
  if (!hasMain) policy.push({ line: 1, column: 1, message: "El programa debe declarar async function main()" })
  if (policy.length) return { ok: false, phase: "policy", diagnostics: policy }

  // 3. Tipos estrictos contra las declaraciones generadas.
  const declarations = sandboxDeclarations(entries)
  const declSf = ts.createSourceFile(DECL_FILE, declarations, ts.ScriptTarget.ES2022, true)
  const files = new Map<string, ts.SourceFile>([
    [PROGRAM_FILE, sf],
    [DECL_FILE, declSf],
  ])
  const host: ts.CompilerHost = {
    getSourceFile: (name) => files.get(name) ?? libSourceFile(name),
    getDefaultLibFileName: () => join(LIB_DIR, DEFAULT_LIB),
    getDefaultLibLocation: () => LIB_DIR,
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (name) => files.has(name) || libSourceFile(name) !== undefined,
    readFile: () => undefined, // sólo archivos virtuales autorizados
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  }
  const program = ts.createProgram({ rootNames: [DECL_FILE, PROGRAM_FILE], options: OPTIONS, host })
  const diags = [
    ...program.getSyntacticDiagnostics(sf),
    ...program.getSemanticDiagnostics(sf),
    ...program.getGlobalDiagnostics(),
  ]
  if (diags.length) return { ok: false, phase: "typecheck", diagnostics: diags.slice(0, 20).map((d) => toDiag(d)) }

  // 4. Transpilar esa misma revisión.
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, removeComments: false },
    reportDiagnostics: false,
  }).outputText
  return { ok: true, js, declarations }
}

function toDiag(d: ts.Diagnostic): Diagnostic {
  const message = ts.flattenDiagnosticMessageText(d.messageText, "\n")
  if (d.file && d.start !== undefined) {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
    return { line: line + 1, column: character + 1, message, code: d.code }
  }
  return { line: 0, column: 0, message, code: d.code }
}

function commentRanges(source: string): ts.CommentRange[] {
  const out: ts.CommentRange[] = []
  const scanner = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, source)
  for (let k = scanner.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = scanner.scan()) {
    if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia)
      out.push({ pos: scanner.getTokenStart(), end: scanner.getTokenEnd(), kind: k })
  }
  return out
}
