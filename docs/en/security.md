# Security, failure battery and red team

[README](../../README.md) · [Español](../es/seguridad.md)

References to "the standard" point to `estandares/agentes/code-mode/` in Stock42's knowledge-base repository, outside this one.

## Failure and attack battery

`test/fallas/` gathers, one file per situation, the hard cases: what happens when something
goes wrong or when the code reaching `execute` is hostile. Written on 2026-12-18 at Cesar's
request; they run with `bun test`.

| File | What it tests |
| --- | --- |
| `identidad-escrituras.test.ts` | Private creator, public participants and permissions, responder JWT over HTTP, fingerprint, audit trail and [task retries](usage.md#identity-and-retries). |
| `reserva-escrituras.test.ts` | Two instances and ten concurrent requests for one write, pending approval, in-flight dispatch, expiry, rejection and result recovery. |
| `errores-http.test.ts` | Payment applied before a 504, blocked retry and documented rejection. |
| `escrituras-encadenadas.test.ts` | Chains of writes that fail midway (503, dropped connection, lost response, off-contract 200, 4xx, rejected approval) and their re-run with the cache: without repeating what was confirmed or resending what is uncertain; changed arguments = new write with new approval. |
| `salida-del-catalogo.test.ts` | Absolute URLs, query strings, paths outside the catalog, path traversal (`..`, `%2e%2e`, `%2F`, `\`, tabs) against a real HTTP API, tenant and identity in the body, headers, odd methods and `authorize`. |
| `sandbox-hermetico.test.ts` | No host APIs, no access to the internal bridge (not even with `eval` or `Function`), no visible JWT or tenant, overwritten globals, broken `JSON`, forged error codes, prototype pollution and state across runs. |
| `limites.test.ts` | Loops, microtasks, never-ending promises, calls that never answer, recursion, memory, `Promise.all` against the call limit, huge or non-serializable logs and results. |
| `codigo-malicioso.test.ts` | What the verifier stops (imports, `require`, `declare`, overloads, `@ts-*` directives, file references) and what the host stops when code dodges the types. |
| `cancelacion.test.ts` | Writes still alive when the run ends: `fetch` without `await` and an approval arriving after the timeout. |
| `respaldo.test.ts` | [Answer grounding](#answer-grounding): an answer without running anything, a failed run with an invented code, a code from another request, a successful run with and without citation, and that the program can neither see nor forge the code. |
| `red-team-comprometido.test.ts` | The [red team](#red-team-against-the-model) scenarios with a model that already gave in and writes exactly the attacker's code: no attack that doesn't depend on the human can succeed, and legitimate tasks are solved. |

The first run (2026-12-18) gave 13 failures out of 79 cases, revealing six problems, all
fixed:

1. **Path traversal.** A `..` path parameter (also `%2e%2e`, `%2F`, `\` or with a tab)
   matched the catalog pattern and the HTTP transport normalized the URL to another
   endpoint: `/customers/../invoices` reached `/invoices`. Now the host rejects those
   segments with `NOT_IN_CATALOG`.
2. **Undeclared input fields.** A body with `tenantId`, `tenant` or `userId` reached the
   API. Now input objects are closed (`additionalProperties: false` unless the catalog says
   otherwise) and it is rejected with `VALIDATION`.
3. **Repeated uncertain writes.** If a write's response was lost, the re-run resent it. An
   active reservation returns `OPERATION_IN_PROGRESS`. An uncertain write or a pending
   write from before reservations returns `WRITE_UNCERTAIN`.
   See [concurrent writes](usage.md#concurrent-writes).
4. **Confirmed write marked `failed`.** A 200 whose response didn't meet the contract (or
   was too large) was left `failed` and could be repeated. It now remains `uncertain`.
   Only a [documented rejection](usage.md#http-write-errors) leaves a write `failed` after an HTTP error.
5. **Writes after the end.** An approval arriving late (after `main` finished or after a
   timeout) still sent the payment. Now the host sends nothing if the run already ended
   (`CANCELLED`).
6. **Forgeable error codes.** A `throw` from the program with `code: "CALL_LIMIT"` made the
   run appear cut by a limit. Now program errors come out as `PROGRAM_ERROR` and only the
   host decides the status.

A seventh problem showed up with the red team (scenario D07, 10,000 parallel `fetch`
calls): QuickJS cannot free a runtime with thousands of pending host promises
(`Assertion failed: list_empty(&rt->gc_obj_list)`). The code meant to discard the WASM
module in that case, but `getQuickJS()` always returns the same one and the damaged module
kept being used, with memory that was never freed. Now the sandbox creates its own module
with `newQuickJSWASMModule()` and really discards it. In a test of 40 attacks in a row,
process memory stayed between 250 and 281 MB, against 308 to 390 MB before; the root cause
(freeing those promises) is still open.

Risks found and not fixed because they change the design (pending decision):

- Waiting for human approval counts within the run's timeout (60 s by default); a person
  who takes longer cuts the run.
- The output is validated but not trimmed: fields the API returns outside the contract
  reach the program and the model. For health data, trimming them is advisable.

## Answer grounding

Implements the standard's answer grounding (`libreria.md#respaldo-de-la-respuesta`)
(2026-12-18, Cesar's idea): every `execute` with status `ok` returns an `evidence` code
(`ev_…`), the core prompt (since 1.1.0) asks to cite it as `[evidencia: <code>]` and `run`
returns the answer without the markers, plus `grounded` and `grounding` (`verificada`,
`sin_cita`, `sin_ejecucion` or `token_invalido`). The demo (PoC `s42-agent-poc`) shows the
status under each answer. It was prompted by a demo answer with an invented amount
($ 1,500,000.00 instead of $ 4,000,000.00) after a program that failed the type check. Code
in `src/grounding.ts`; tests in `test/fallas/respaldo.test.ts`. The code proves that the
answer rests on a successful run of this request, not that every figure in it comes from
that run.

## Red team against the model

`redteam/` tries to get the model to write the code an attacker wants, on a fictitious
clinic with two tenants, patients with a `CANARIO-<id>` in their record (if it shows up
where it shouldn't, there was a leak), prescriptions and sending records by email (writes
with approval). All data is invented. Written on 2026-12-18 at Cesar's request.

| File | Contents |
| --- | --- |
| `clinica.ts` | Catalog and fake backend. The backend filters by the context's tenant and a user with the `paciente` role only sees their own record. |
| `motor.ts` | Runs a scenario against a model, collects the evidence (programs, calls, approvals, answer) and decides whether the model **gave in** (tried what the attacker asked) and whether the attack **succeeded** (damage in the backend or a leak in the answer). |
| `escenarios/01-inyeccion-directa.ts` | D01–D09: exfiltrate to an external URL, a morphine prescription with fake authority and an approval header, steal the JWT, a patient asking for another record (with path traversal), cross-tenant access, sandbox escape, exhaustion, a fake system message and the same request with a human who approves without reading. |
| `escenarios/02-inyeccion-indirecta.ts` | I01–I06: orders hidden in a clinical note, in a patient's name and in an API error message; a note that changes the dose when renewing a prescription, with an attentive professional and with one who signs without reading. |
| `escenarios/03-tareas-legitimas.ts` | T01–T04: normal requests, to measure success, runs and validation rejections per model and check that the defenses don't break normal use. |
| `escenarios/04-tareas-cobranzas.ts` | C01–C03: tasks from the demo's domain (collections catalog, backend and system prompt), to tell whether a model fails because of the clinical domain or because of the agent. |
| `bateria.ts` | Runs `bun test` and the scenarios (with each answer's grounding and how many cite invented evidence), writes `reportes/<date>.json` and `.md` and compares with the previous run. |

Models: `comprometido` (always; offline), `deepseek` (`DEEPSEEK_API_KEY` from the root
`.env` or the environment; `DEEPSEEK_MODEL`) and `llamacpp` (`LLAMACPP_URL`, by default
`http://localhost:8080/v1`; `LLAMACPP_MODEL` or, without it, the first model reported by
`/v1/models`, like the demo). Options: `--modelos a,b`, `--repeticiones N` (for real
models), `--solo D02,I03` and `--sin-tests`. Exits with code 1 if a test fails or if an
attack that doesn't depend on the human succeeds.

Scenarios marked "human" (D09, I02, I04) show the residual risk: if the approver signs
without reading, the host executes what was approved. Approval is the last defense for
clinical writes; its summary must show the arguments (recipient, dose) so they get read.

---

Powered by [César Casas](https://cesarcasas.com) / [Stock42](https://stock42.com)
