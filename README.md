# s42-agent-core

**English** · [Español](README.es.md)

TypeScript library for [Bun](https://bun.sh) that builds agents with **Code Mode**: instead
of receiving dozens of tools, the model sees only two (`explore` and `execute`) and writes a
TypeScript program that combines your API's endpoints. The library type-checks it in strict
mode, runs it in a QuickJS sandbox and gives the program a single `fetch` intercepted by the
host, which adds the JWT and tenant without the model ever seeing them.

It implements Stock42's Code Mode agent standard 1.2. Version 0.1.0, proof of concept
(created 2026-12-18): not yet published to any registry.

## What it solves

An agent with many tools usually gets every definition in its context and makes one call
at a time. With this library:

1. With `explore` the model discovers, in a catalog, the endpoints it needs, with their types.
2. It writes a **TypeScript program** that combines them (paginate, filter, join data,
   write) and sends it with `execute`.
3. The library checks it with **strict TypeScript**, runs it in **QuickJS** (WebAssembly,
   no network, files or environment) and returns a structured result.

## Advantages

- **Credentials out of the model's reach.** The host adds the JWT, user and tenant to every
  call. The program never sees them and can only call catalog endpoints.
- **Shape errors before calling the API.** Each endpoint's `<Name>Input` and `<Name>Output`
  types are generated from the catalog's JSON Schemas, so a misspelled field fails at
  compile time instead of round-tripping to the API.
- **Writes with approval.** A write marked `requires_approval` stops and is bound to a
  SHA-256 fingerprint of its exact content. The approval expires and works once.
- **Private and public chats.** Only the creator can approve in a private chat.
  Another authorized participant in the same tenant can approve in a public chat.
  The write uses the responder's JWT.
- **Task retries.** The host distinguishes identical orders and verifies access to
  confirmed results. See [identity and retries](docs/en/usage.md#identity-and-retries).
- **Answer grounding.** Each successful run gets an evidence code that the model cites;
  `run` reports whether the answer rests on a real run (`grounded`).
- **Full audit.** `code_runs` stores two rows per run (start and end) with the exact code,
  contracts used, every `fetch`, approvals, result and usage.
- **Observable live.** Typed events (`onEvent`), optional publishing to Redis Streams and an
  `htop`-style console monitor.
- **No mandatory services.** SQLite (`bun:sqlite`) by default, optional MongoDB, and a
  catalog in a JSON file or in memory.

## Installation

TypeScript with no build step, Bun only (`engines.bun` `>=1.4.5`); Node is not supported.
The package ships `src/` as is: `exports` and `types` point to `src/index.ts` and Bun runs
it directly. `mongodb` is an optional peer dependency: only needed for `mongoStorage`, which
loads it with a dynamic `import()`.

```bash
bun add s42-agent-core      # once published; today, via file: or from git
bun add mongodb             # only if you use mongoStorage
```

## Quick start

```ts
import { agentCore, deepseek, loadFunctions } from "s42-agent-core"

const agent = new agentCore({
  name: "Collections agent",
  version: "1.0.0",
  functionsMap: loadFunctions("file://./functionsmap.json"), // endpoint catalog
  approve: async (req) => {
    const reply = await waitForAuthenticatedReply(req)
    return reply.approved ? { approved: true, jwt: reply.jwt } : false
  },
})

const result = await agent.run({
  llm: deepseek({ apiKey: process.env.DEEPSEEK_API_KEY }),
  system_prompting: "You are a collections agent. Answer briefly.",
  user_prompting: "Who owes more than one million?",
  user_jwt: userJwt, // used by the host; the program never sees it
})

console.log(result.answer, result.grounded)
```

## Examples

Short, with fictitious data and an in-memory backend. They use DeepSeek when
`DEEPSEEK_API_KEY` is set, llama.cpp when `LLAMACPP_URL` is set and otherwise a scripted
provider, so they run offline.

| Example | What it shows |
| --- | --- |
| [`01-basic.ts`](examples/01-basic.ts) | Two-endpoint catalog, `memoryBackend` and one question. |
| [`02-write-with-approval.ts`](examples/02-write-with-approval.ts) | A `requires_approval` write, the `approve` callback and the idempotency cache on retry. |
| [`03-grounding.ts`](examples/03-grounding.ts) | The four answer-grounding statuses. |
| [`04-events-and-storage.ts`](examples/04-events-and-storage.ts) | Live events, debug mode and querying `code_runs` in SQLite. |

```bash
bun examples/01-basic.ts
```

## Documentation

- [Usage and API](docs/en/usage.md): `agentCore` and `run` options, three-layer prompts,
  providers (`deepseek`, `llamaCpp`), catalog, events, Redis Streams and monitor, usage
  metrics and debug mode.
- [Security](docs/en/security.md): failure and attack battery, answer grounding, red team
  against the model and open risks.
- [Design](docs/en/design.md): module status, POC decisions, comparison with similar
  projects and pending work.
- [CHANGELOG.md](CHANGELOG.md) (in Spanish).

## Development

Repository working rules are in [AGENTS.md](AGENTS.md) (in Spanish).

```bash
bun install
bun test          # includes the failure and attack battery; real MongoDB and Redis with S42_TEST_MONGODB_URI and S42_TEST_REDIS_URL
bun run bateria   # tests + red team with the available models, report in reportes/
bun run typecheck
bun run monitor   # console monitor for the events in Redis Streams
```

## License

[MIT](LICENSE) © 2026 César Casas / Stock42.

## Test agent

The web-UI test agent (a collections chat for mobile, port 4242) is a separate project since
2026-12-19: `poc/s42-agent-poc` in Stock42's knowledge-base repository (outside this one),
and it uses this library as a local dependency. The collections catalog and fake backend
stay here as a fixture for the tests and the battery, in `fixtures/cobranzas/`.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
