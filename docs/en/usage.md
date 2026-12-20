# Usage and API

[README](../../README.md) · [Español](../es/uso.md)

References to "the standard" point to `estandares/agentes/code-mode/` in Stock42's knowledge-base repository, outside this one.

## Usage

Complete, runnable examples are in [`examples/`](../../examples) (see the
[README](../../README.md#examples)).

`loadFunctions` accepts `file://./path.json` (relative to the working directory), a path, or
an array of catalog entries. Without `storage`, the library uses `sqliteStorage()` (a SQLite
file via `bun:sqlite`; `{ path: ":memory:" }` for tests); the alternative is
`mongoStorage({ uri, dbName })`, which requires installing `mongodb`. Without `transport`, it
uses `httpTransport()`. To test without a network, `memoryBackend({ "GET /path/:id": handler })`
fakes the API and `reply(status, data)` builds responses with an explicit status. Inside
`execute`, the program declares `async function main()` and returns `{ output, err }`; the
execution result carries that value in `result.output`, plus `completed` (every `fetch`) and,
when it succeeded, `evidence`.

```ts
import { agentCore, loadFunctions, deepseek } from "s42-agent-core"

const myAgent = new agentCore({
  name: "Collections agent",
  version: "0.0.1",
  functionsMap: loadFunctions("file://./functionsmap.json"),
  limits: { timeoutMs: 60_000, maxValidationAttempts: 5 }, // override the global defaults
  debug: { dir: "./debug/agent-code" },
  approve: async (req) => askTheUser(req),                // writes with requires_approval
  eventStream: { url: process.env.REDIS_URL },            // optional: monitoring via Redis Streams
})

const result = await myAgent.run({
  llm: deepseek({ apiKey: process.env.DEEPSEEK_API_KEY }),
  system_prompting: "You are an expert agent...",
  user_prompting: "Who owes more than one million?",
  user_jwt: userJwt, // used by the host; the program never sees it
  onEvent: (event) => socket.send(JSON.stringify(event)),
})
// result: { requestId, status, answer, runIds, turns, grounded, grounding }
```

`run` also accepts `context` (data appended to the user's request), `history` (previous
`user`/`assistant` messages, to continue a chat), `conversation_id`, `chat`, `task_id`,
`operation_id` and `signal` (`AbortSignal`). `status` is `ok`, `blocked` (no valid
program within the allowed attempts), `error` or `max_turns`.

Low level, without the LLM loop: `new AgentRuntime(config)`, `runtime.createSession()`,
`runtime.explore(session, { queries })` and `runtime.execute(session, { source })`.

Global limits for every agent in the process:

```ts
agentCore.defaults({ limits: { timeoutMs: 60_000, maxValidationAttempts: 5, memoryMb: 64, maxFetchCalls: 200 } })
```

## Identity and retries

The application authenticates each message and approval reply. The host extracts identity
from validated JWTs using `resolveIdentity` or the default decoder. Supply conversation
metadata from the application's trusted records. Keep identity, membership, task IDs
and operation IDs under host control.

Pass `user_jwt`, `conversation_id` and the appropriate `chat` to `run`.

| Chat | `chat` metadata | Who can approve |
| --- | --- | --- |
| Private | `{ visibility: "private", tenantId, creatorId }` | Only the creator, even when another user is an administrator. |
| Public | `{ visibility: "public", tenantId, participantIds }` | A participant in the same tenant with explicit approval permission. |

The runtime checks the sender when creating a session. Invalid membership raises
`CHAT_FORBIDDEN` before the model is called. Omitting `chat` selects a private scope
for the sender. Always supply recorded metadata for an existing chat. Writes require
a JWT, user and tenant. The target API still enforces resource authorization.

`authorize(identity, entry, action)` receives `"request"` for discovery and calls,
or `"approve"` for the approver. Public chat approvals require an explicit `true`
from `authorize`. When accepting a reply, check current membership and match the
decision to the displayed `approvalId` and fingerprint.

```ts
const approve: Approver = async (req) => {
  const reply = await waitForAuthenticatedReply(req)
  if (!reply.approved) return false
  return { approved: true, jwt: reply.jwt }
}
```

**Breaking change.** A bare `true` is rejected. Only the approved call uses the
responder's JWT, even when the creator refreshed their session. Other calls retain
the sender's identity. Changing the concrete path or arguments requires a new approval.
The call's `audit` field records `operation`, `requestedBy`, `approvedBy` and `executedBy`
as JSON in SQLite and an object in MongoDB. Credentials stay out of these fields.

Display the full `summary` from `approve` as plain text. It includes the method,
concrete path, version, service, tenant, requester and unabridged arguments.
It explicitly indicates when the body is absent. The UI can also highlight
important fields from `args` separately. The fingerprint binds the displayed
text and data to the operation. The `approval.required` event only announces
the title in `summary`. Use the approval callback for the actual decision.

### Cancelling a request

Pass `signal` to `run` or `createSession`. The agent propagates cancellation to the
model, sandbox, approver (`req.signal`) and transport. A cancelled request returns
`status: "cancelled"`. Before dispatch, pending or accepted approvals become
`cancelled` and the reservation is released. A late response cannot reactivate it.

After dispatch, the approval is `used`. Cancellation without confirmation leaves
the write `uncertain` and the agent asks the user to verify the outcome. Cancelling
a request does not undo operations that have already taken effect.

### Continuing a task

- Each `run` starts a new task by default. To retry across messages, keep the same
  `conversation_id`, `task_id` and, if supplied, `operation_id`. The low-level API
  uses `conversationId`, `taskId`, `operationId` and `jwt`.
- Use a new task or another `operation_id` for a new identical order. Identical calls
  within a program are distinguished by occurrence and retrieved in that order
  when the whole program is retried. The destination and arguments also contribute to the key.
- Set `agentId` (defaults to `name`) and a stable `serviceId` per destination. The
  entry's `adapter.serviceId` or a fingerprint of `adapter.baseUrl` takes precedence,
  followed by the agent's `serviceId` setting, the transport's ID and finally `default`.
- A public task shares its key across participants in the tenant. By default only the
  original executor can retrieve the result. Use `authorizeCachedWrite` with the current
  JWT to check access to the resource at `operation.path` for other participants. Denial
  prevents both disclosure and resending. See the [refund example](../../examples/02-write-with-approval.ts).
- SQLite adds columns at initialization. Custom drivers must implement `hasLegacyWrite`,
  preserve `audit` and record the approver in `approvalResolve`. Matching an older confirmed,
  pending or uncertain key returns `LEGACY_WRITE_UNSCOPED`. An incompatible cached result
  returns `WRITE_CONTRACT_CHANGED`. Reconcile with the backend before issuing a new order.

### Concurrent writes

Once all instances are updated and share the same database, only one can reserve a
key before requesting approval or sending the write. Other executions immediately
receive `OPERATION_IN_PROGRESS` in `execute`'s `result.err.code`. The agent reports
that the operation is in progress. After confirmation, an authorized retry retrieves
the stored result.

SQLite and MongoDB keep one row or document per key in `code_write_operations` and
record individual attempts in `code_run_calls`. Custom drivers must implement atomic
`reserveWrite` per key and check both the owning `callId` and previous state in
`transitionWrite`. The transaction ends before waiting for human approval.

- An `awaiting_approval` reservation can be replaced when the approval expires.
  A `rejected` or `failed` operation allows another attempt.
- An `executing` reservation never expires. After a crash, verify that the process
  stopped and check the backend with the same idempotency key. Reconcile the
  reservation and the attempt before allowing another send. If the outcome is
  unknown, keep the operation blocked as `uncertain` (`WRITE_UNCERTAIN`).
- A `confirmed` operation without a retrievable result also remains blocked.

### HTTP write errors

All `5xx` responses and any `4xx` without a rejection guarantee leave the operation
`uncertain`. The initial `WRITE_UNCERTAIN` retains the HTTP status in `result.err.status`.
A retry of the same operation stops before approval or dispatch. Check the service
using the original idempotency key from `code_run_calls` to reconcile the outcome.
Sending the header alone does not guarantee deduplication.

If an endpoint guarantees that specific `4xx` responses precede any change, declare
them in the private adapter, for example
`adapter: { definitiveRejectionStatuses: [422] }`. Only these HTTP rejections leave a
write `failed` and allow a retry. Reads retain `API_ERROR`. Custom drivers must also
check historical `failed` HTTP errors in `unresolvedWrite` and `hasLegacyWrite`,
excluding only guaranteed rejections.

## Three-layer prompts

The system message is built from the **project system prompt** (`system_prompting`: domain,
tone, rules) followed by the library's **core prompt** (`src/prompts.ts`: how to use
`explore`, `execute` and `fetch`). The **end user's prompt** goes separately. The core is
versioned with the library (`CORE_PROMPT_VERSION`). The core prompt is written in Spanish.

Every run stores, in the `start` row of `code_runs` and in the `run.start` event, the core's
version and hash, the hash of the project system prompt, the provider and the model. Hashes
only, never the text. This lets you compare battery runs across versions of the core, the
project prompt or the model.

```ts
import { CORE_PROMPT_VERSION, CORE_PROMPT_HASH } from "s42-agent-core"
```

**Emergency exit:** `dangerouslyOverrideCorePrompt: "..."` in the constructor replaces the
core. The library warns when the agent is created and marks every run as core-modified
(`coreOverridden`, hash of the text used and version `<version>+override`) in `code_runs`
and in the `run.start` and `sandbox.call` events. Normally you don't use it: the domain goes
in `system_prompting`.

## Model providers

Two closed providers on the same `openai` SDK client, changing the `baseURL` (standard,
`libreria.md#proveedor-de-llm`):

```ts
import { deepseek, llamaCpp } from "s42-agent-core"

const ds = deepseek({
  apiKey: process.env.DEEPSEEK_API_KEY,
  model: "deepseek-flash", // default
  thinking: true,          // reasoning mode; unset means the API default (on)
  reasoningEffort: "high", // "low" | "high" | "max"
})

// llama-server started with --jinja and a model that supports tools
const local = llamaCpp({ baseURL: "http://localhost:8080/v1", model: "model-name" })
```

With DeepSeek's reasoning mode, the library sends back the `reasoning_content` of previous
turns, as the API requires when tools are involved.

## Catalog

A JSON map of endpoints (for example `fixtures/cobranzas/functionsmap.json`). Each entry has
`function_name`, description, method and path, `read`/`write` mode, `requires_approval`,
input and output JSON Schemas, example, `tags` and version. The private adapter (service
and how the tenant is injected) is never shown to the model. Full format in the standard
(`catalogo.md#formato-de-una-entrada`).

### Path parameters

Templates use Express-style segments such as `/customers/:id`. The model copies the
exact path returned by `explore` and supplies unencoded values in `params`.

```ts
await fetch("/customers/:id", { method: "GET", params: { id: 123 } })
await fetch("/customers/:id/invoices", {
  method: "GET", params: { id: 123 }, query: { status: "unpaid" },
})
```

Each `:name` requires a finite number or a nonempty string. The host validates the
names and encodes each value as one segment. The `query` and `body` contracts stay
separate. The transport receives the concrete path (`/customers/123`) and the
`params` values as strings. Approvals and write keys include the actual destination.

**Breaking change.** Replace `/{id}` with `/:id` in catalogs and `memoryBackend`
keys. Update saved programs to use `params`. The write key stays the same given
the same parameter name, concrete path and other operation inputs. Call static paths
such as `/customers/export` by their own template. The host rejects an ID that would
produce that path, even when permissions hide the static operation.

## Events

`onEvent` receives typed events with `requestId`, `runId` and `seq`: `run.start`,
`llm.request`, `explore.call`, `explore.result`, `llm.code`, `validation.error`,
`sandbox.call`, `sandbox.fetch`, `approval.required`, `sandbox.result`, `run.error` and
`run.end`. The callback doesn't block the run, its errors don't stop it, and events never
include the JWT or keys.

## Monitoring: Redis Streams and console monitor

With `eventStream`, every event is appended with `XADD` to the `s42:agents:events` stream
(or the one given), using Bun's native Redis client. It is a stream, not pub/sub, so a
reader that disconnects resumes from the last ID read.

```bash
bun run monitor --url redis://localhost:6379             # new events only
bun run monitor --url redis://localhost:6379 --from 0    # also the stream's history
```

The monitor (`bin/s42-monitor.ts`) shows, `htop`-style, one row per request: short ID,
agent, state (starting, thinking, looking for tools, validating or fixing code, running
code, waiting for approval, done), time, LLM turns, explorations, executions, `fetch`
calls, errors, CPU, peak memory and the percentage of the most-used limit. The latest
events go below. Keys: `q` quit, `p` pause, `c` clear finished and `l` show/hide events.
Access security (VPN, allowed IPs) is outside the script.

## Usage per run

Every `execute` measures `cpuMs` (CPU inside QuickJS), `peakMemoryBytes`, `fetchCalls`,
`maxResponseBytes` and, in `limits`, the fraction used of each limit (1 is the limit). It is
stored in the `end` row of `code_runs` and travels in the `sandbox.result` event. The model
doesn't receive it.

## Debug mode

With `debug: { dir }`, the library writes `<runId>.ts` with every executed program,
`<runId>.error.json` if it ended with an error, and `<requestId>.attempt-<n>.ts` and `.json`
with every attempt that failed verification and its diagnostics.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
