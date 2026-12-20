# Design, status and pending work

[README](../../README.md) · [Español](../es/diseno.md)

References to "the standard" point to `estandares/agentes/code-mode/` in Stock42's knowledge-base repository, outside this one.

## Implementation status

| Module | File | Status |
| --- | --- | --- |
| Orchestrator (`agentCore.run`, global and per-agent limits) | `src/agent.ts` | Done |
| Three-layer prompts, with version and hashes in `code_runs` and an audited emergency override | `src/prompts.ts` | Done |
| `deepseek()` (with `thinking` and `reasoningEffort`) and `llamaCpp()` providers on the OpenAI SDK | `src/llm/` | Tested against a fake server; DeepSeek chat was tested against the real API before the switch to the SDK |
| Catalog in a JSON file, JSON Schema → Zod and → TypeScript | `src/catalog/` | Done |
| Search | `src/catalog/catalog.ts` | Keywords and exact filters; no embeddings |
| Verifier (virtual project, policy, strict types, transpilation) | `src/verifier.ts` | Done |
| QuickJS sandbox with time, memory and call limits, and usage metering | `src/sandbox.ts` | Done, in the same process |
| `fetch` bridge (catalog, JWT and tenant, validation, approval, cache, bounded) | `src/runtime.ts` | Done |
| Approvals with fingerprint, expiry and single use | `src/runtime.ts` | Synchronous approval through the `approve` callback |
| `code_runs` log (start and end, with usage), attempts, calls, approvals | `src/storage/` | SQLite (`bun:sqlite`) by default and optional MongoDB |
| `onEvent` events with `requestId`, `runId` and `seq` | `src/events.ts` | Done |
| Publishing to Redis Streams | `src/events-redis.ts` | Done, tested against Redis |
| Console monitor | `bin/s42-monitor.ts`, `src/monitor/` | Done |
| Debug mode | `src/runtime.ts` | Done |
| HTTP transport and in-memory fake backend | `src/transport/` | Done |

## Decisions made in the POC

These are implementation decisions, not changes to the standard.

- **TypeScript 6.0.3 for the verifier.** TypeScript 7 (the `latest` version on 2026-12-18)
  does not expose the compiler API in JavaScript (`createProgram`, `transpileModule`).
- **Per-endpoint type aliases** (adopted in standard 1.2 on 2026-12-18). Without annotating
  the page, a pagination loop does not compile in strict mode (error TS7022). The guide the
  model receives says so.
- **Peak memory** sampled from QuickJS's interrupt handler (every ~2 ms) and between
  segments, with `computeMemoryUsage`. It is an approximate measurement.
- Values not set by the standard: `memoryMb` 64, `maxFetchCalls` 200, `maxResponseBytes`
  1 MB, `maxResultBytes` 16 KB, `maxLlmTurns` 20, approval expiry 5 minutes. Headers
  `x-tenant-id` and `x-user-id` (configurable).
- The identity is read from the JWT payload (`sub`, `tenant`, `roles`) without verifying
  the signature, because the agent's API already validated it; replace it with
  `resolveIdentity`.
- `authorize(identity, entry)` filters `explore` and every `fetch`; by default it allows the
  whole catalog.
- OCR, vision and web search are not part of the library (standard 1.2). OCR and vision are
  in document ingestion (`estandares/ingesta/documentos/`) and web search in its own
  document (`estandares/busqueda-web/`).

## Comparison with similar projects

According to each project's pages, checked on 2026-12-18:

| Project | What it does | What s42-agent-core adds |
| --- | --- | --- |
| [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/) | Presents MCP tools as a TypeScript API the model programs, and runs the code in a sandbox. It is the standard's design reference. | Runs on any server with Bun and QuickJS, without depending on Cloudflare. |
| [UTCP Code-Mode](https://github.com/universal-tool-calling-protocol/code-mode) | Open library for an agent to call MCP and UTCP tools by writing TypeScript, with generated interfaces and tool search. Runs in a Node.js VM sandbox. | Credentials and tenant injected by the host, fingerprinted write approval, idempotent write cache and a log of every run. Its page does not mention human approvals. |
| [TanStack AI](https://tanstack.com/ai/latest/docs/getting-started/overview) | TypeScript SDK for chat with streaming and tools, with per-provider adapters and tool-call approval. | The model doesn't call tools one by one: it writes a verified program that combines them. |
| [Vercel AI SDK](https://ai-sdk.dev/docs/introduction) | TypeScript SDK to call models from many providers, with tools and streaming. | Same as against TanStack AI, plus logging and monitoring of every run. |

What is specific to this library is the combination: JWT and tenant injected by the host,
write approval bound to the content, retries with an idempotency cache and a full audit in
`code_runs`.

## Pending

- Test `deepseek()` on the OpenAI SDK against the real API.
- Bun Worker for the sandbox (today it runs in the host process).
- Semantic search with `sqlite-vec` and HTTP, MongoDB and Qdrant catalog drivers.
- Asynchronous approval (a pending request resumed in another call) and recovery of
  `pending`/`uncertain` writes after a crash.
- Pinning the catalog version per task and `CONTRACT_CHANGED`.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
