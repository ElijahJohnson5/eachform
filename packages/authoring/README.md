# @eachform/authoring

Server-only Studio authoring: the conversational draft authoring engine and its model adapters
(ADR-0023, ADR-0024, ADR-0025), and the FeaturePlanV1 checker and lowering (ADR-0015, ADR-0017,
ADR-0022, ADR-0026). The host server runs it in its own process, next to its contract and catalog.
The `eachform` CLI uses the plan compiler for `eachform plan check|build`. Hosts import this
package, never `@eachform/cli`.

## Exports

| Path                       | What                                                                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@eachform/authoring`      | `createAuthoringEngine` (the host's `StudioAuthoring` of `@eachform/server/studio`), `adapterFromEnv`, the scripted, Anthropic and OpenAI adapters, the brief and self-contained plan schema, the system prompt, the result parser, `runTurn` |
| `@eachform/authoring/plan` | `checkPlan` (diagnostics with a code, a JSON Pointer and an alternative), `lowerPlan` (pages into a declarative bundle), `lowerGuards` (guards, and pages, into a source bundle), `loweredSource` (a lowered bundle as a `source-bundle`)     |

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

## Tests

```sh
pnpm exec vitest run packages/authoring
```

The tests read the reference app's committed catalog, contract, plans and previews
(`apps/reference-field-service/eachform/`). `src/plan/regressions/` holds verbatim authoring
inputs used as checker regression fixtures.
