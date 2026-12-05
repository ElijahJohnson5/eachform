# @eachform/authoring

Server-only Studio authoring: the conversational draft authoring engine and its model adapters
(ADR-0023, ADR-0024, ADR-0025), the FeaturePlanV1 checker and lowering (ADR-0015, ADR-0017,
ADR-0022, ADR-0026), and plan operations (ADR-0029). The host server runs it in its own process, next to its contract and catalog.
The `eachform` CLI uses the plan compiler for `eachform plan check|build`. Hosts import this
package, never `@eachform/cli`.

## Exports

| Path                       | What                                                                                                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@eachform/authoring`      | `createAuthoringEngine` (the host's `StudioAuthoring` of `@eachform/server/studio`), `adapterFromEnv`, the scripted, Anthropic and OpenAI adapters, the brief and self-contained plan schema, the system prompt, the result parser, `runTurn`       |
| `@eachform/authoring/plan` | `checkPlan` (diagnostics with a code, a JSON Pointer and an alternative), `lowerPlan` (pages into a declarative bundle), `lowerGuards` (guards, and pages, into a source bundle), `loweredSource` (a lowered bundle as a `source-bundle`)           |
| `@eachform/authoring/ops`  | `parsePlanOps` (an untrusted batch), `applyOps` (atomic, checked, with changelog lines), `invertOps` (undo), `rebaseOps` (onto a newer draft, conflicts in product language), `planOpsSchema` (the batch JSON Schema), `normalizePlan`, `blankPlan` |

```ts
import { adapterFromEnv, createAuthoringEngine } from '@eachform/authoring';

const adapter = adapterFromEnv(process.env); // undefined unless EACHFORM_AUTHORING_MODEL is set
const engine = adapter
  ? createAuthoringEngine({ catalog, contract, plans, fixtures, adapter })
  : undefined;
```

## Adapters

Authoring is off unless `EACHFORM_AUTHORING_MODEL` names an adapter: `scripted` (the deterministic
adapter, reading `EACHFORM_AUTHORING_SCRIPT`), `anthropic` (`ANTHROPIC_API_KEY`) or `openai`
(`OPENAI_API_KEY`). Anything else is a configuration error. The engine sees the catalog, the
provider plans and synthetic preview fixtures only: never records, sessions or tokens. Model output
is untrusted. Every proposed plan goes through the checker, and the host still owns identity,
authorization and commits.

## Plan operations

Studio edits a draft with small typed operations (`PlanOp` v1, ADR-0029) addressed by stable IDs
(page ids, view ids, collection and field names, step ids, choice values), never by labels. A batch
applies atomically: if any operation fails, or the result fails the checker or storage
compatibility with the published revision, nothing changes and each problem names the operation
that caused it.

```ts
import { applyOps, parsePlanOps } from '@eachform/authoring/ops';

const parsed = parsePlanOps(untrustedBatch);
if (parsed.ok) {
  const result = applyOps(draft, parsed.batch.ops, { catalog, contract, published });
  // result.ok, result.plan, result.problems (op index, code, message, alternative), result.changelog
}
```

## Evals

`evals/cases.json` holds synthetic administrator requests over the reference catalog (create,
refine, clarify, unsupported, adversarial), each with held-out structural assertions on the
resulting plan; `evals/scripted.json` holds the scripted answers (operation batches) CI runs
(`src/evals/evals.test.ts`). To measure a real model (manual or nightly, never in the gate):

```sh
EACHFORM_AUTHORING_MODEL=anthropic ANTHROPIC_API_KEY=… \
  node --conditions=@eachform/source packages/authoring/src/evals/cli.ts --author env \
  --input-price <usd per Mtok> --output-price <usd per Mtok>
```

It reports the success rate per category, tool calls, whole-plan replacements, latency and tokens
(and a cost when prices are given). Today's single-shot engine answers with one `replacePlan`; the
E3-b tool loop will answer with operation batches.

## Tests

```sh
pnpm exec vitest run packages/authoring
```

The tests read the reference app's committed catalog, contract, plans and previews
(`apps/reference-field-service/eachform/`). `src/plan/regressions/` holds verbatim authoring
inputs used as checker regression fixtures.
