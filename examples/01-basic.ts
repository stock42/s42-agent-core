// 01 — Basic agent / Agente básico
//
// A two-endpoint catalog, an in-memory backend and one question. The model only sees the
// tools `explore` and `execute`: it discovers the endpoints, writes a TypeScript program
// that calls them through `fetch`, and the host runs it in the QuickJS sandbox.
// Un catálogo de dos endpoints, un backend en memoria y una pregunta.
//
// Run / Correr:  bun examples/01-basic.ts
import { agentCore, loadFunctions, memoryBackend, reply, sqliteStorage, type CatalogEntry } from "s42-agent-core"
import { callTool, demoJwt, lastToolResult, pickProvider, say } from "./shared.ts"

// 1. Catalog: what the model may call. Inputs/outputs are JSON Schema; the library turns
//    them into TypeScript types, so a misspelled field fails at compile time.
const catalog: CatalogEntry[] = [
  {
    function_name: "products.search",
    function_description: "Search products by text. Prices in cents of USD.",
    endpoint: { method: "GET", path: "/products" },
    function_mode: "read",
    function_input: {
      type: "object",
      required: ["q"],
      properties: { q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } },
    },
    function_output: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "name", "priceCents", "stock"],
            properties: { id: { type: "string" }, name: { type: "string" }, priceCents: { type: "integer" }, stock: { type: "integer" } },
          },
        },
      },
    },
    tags: ["products"],
    version: 1,
  },
  {
    function_name: "products.get",
    function_description: "One product by id.",
    endpoint: { method: "GET", path: "/products/:id" },
    function_mode: "read",
    function_output: {
      type: "object",
      required: ["id", "name", "priceCents", "stock"],
      properties: { id: { type: "string" }, name: { type: "string" }, priceCents: { type: "integer" }, stock: { type: "integer" } },
    },
    tags: ["products"],
    version: 1,
  },
]

// 2. Backend: in production this is your HTTP API (httpTransport, the default). Here it is
//    an in-memory fake with fictitious data. The host adds tenant and user to every call.
const products = [
  { id: "P1", name: "Yerba mate 1kg", priceCents: 450_00, stock: 12 },
  { id: "P2", name: "Mate de calabaza", priceCents: 1_800_00, stock: 0 },
  { id: "P3", name: "Bombilla de acero", priceCents: 950_00, stock: 30 },
]
const backend = memoryBackend({
  "GET /products": ({ query }) => {
    const q = String(query?.q ?? "").toLowerCase()
    return { items: products.filter((p) => p.name.toLowerCase().includes(q)).slice(0, Number(query?.limit ?? 50)) }
  },
  "GET /products/:id": ({ params }) => products.find((p) => p.id === params.id) ?? reply(404, { message: "not found" }),
})

// 3. The agent.
const agent = new agentCore({
  name: "Store assistant (example)",
  version: "0.1.0",
  functionsMap: loadFunctions(catalog),
  storage: sqliteStorage({ path: ":memory:" }),
  transport: backend,
})

// 4. Without a real model, this script plays the model's part.
const llm = pickProvider([
  () => callTool("explore", { queries: [{ key: "p", query: "search products", detail: "contract" }] }),
  () =>
    callTool("execute", {
      source: `async function main() {
  const res = await fetch("/products", { method: "GET", query: { q: "mate" } })
  const page: ProductsSearchOutput = await res.json()
  return { output: page.items.filter((p) => p.stock > 0).map((p) => p.name), err: null }
}`,
    }),
  (m) => {
    // result.output is what main() returned: { output, err }. The evidence code is issued
    // by the host only for a successful run; citing it makes the answer "grounded".
    const r = lastToolResult(m)
    return say(`In stock: ${(r.result.output.output as string[]).join(", ")}.\n\n[evidencia: ${r.evidence}]`)
  },
])

const result = await agent.run({
  llm,
  system_prompting: "You are a store assistant. Answer briefly, in English.",
  user_prompting: "Which mate products are in stock?",
  user_jwt: demoJwt({ sub: "user-1", tenant: "store-a", roles: ["staff"] }),
})

console.log("provider:", llm.name, llm.model)
console.log("status:  ", result.status)
console.log("answer:  ", result.answer)
console.log("grounded:", result.grounded, `(${result.grounding.status})`)
console.log("backend calls:", backend.calls.map((c) => `${c.entry.endpoint.method} ${c.path}`))
