# E3-b evidence: tool-based authoring, streaming and direct edits

Date: 2026-12-05. Branch `wp/e3-tool-authoring`. ADR-0029 (section "E3-b").

## Evals (`packages/authoring/evals/`)

The 62 synthetic cases run through the scripted author:

```sh
node --conditions=@eachform/source packages/authoring/src/evals/cli.ts --mode tools
node --conditions=@eachform/source packages/authoring/src/evals/cli.ts --mode single-shot
```

| Mode                   | Passed      | create | refine | clarify | unsupported | adversarial | Tool calls     | Whole-plan replacements |
| ---------------------- | ----------- | ------ | ------ | ------- | ----------- | ----------- | -------------- | ----------------------- |
| Tool loop (default)    | 62/62, 100% | 13/13  | 24/24  | 8/8     | 8/8         | 9/9         | 80 (mean 1.29) | 0                       |
| Single-shot (fallback) | 62/62, 100% | 13/13  | 24/24  | 8/8     | 8/8         | 9/9         | 40 (mean 0.65) | 0                       |

In the tool loop, each scripted answer goes through the real tools: `plan_apply` (parsed,
applied, storage-checked, with changelog lines), then `finish`, `ask` or `unsupported`, and the
final check. A refused batch fails the case. `evals.test.ts` runs both modes in the `mise run
check` gate.

**Not run: real models.** The run with `--author env` makes paid model calls, and nobody approved
that spend for this work package. ADR-0029 already places it outside the gate (manual or
nightly). Its latency, token and cost columns are therefore still open.
