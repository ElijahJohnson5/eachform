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

## Tests

On the branch after merging `main` at `93e73a8`:

| What                                                          | Result                                                                       |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `mise run check`                                              | passes: TS 166 files, 4318 tests passed (109 skipped); Rust 418 tests passed |
| Management (`cargo nextest run -p management`, own databases) | 219 tests run: 219 passed, 0 skipped                                         |
| `mise run e2e:managed -- src/studio` (8 Studio specs)         | 8 files, 50 tests passed                                                     |

The Studio specs include the new `studio-edit.e2e.ts`. It goes from blank, renames a field, hides
one, adds one, undoes the addition and publishes; a supervisor then sees exactly the edited list.
`studio-draft-publish` runs the single-shot fallback, and the other Studio specs run the tool
loop.

## Screenshots

Light, dark and 390 px; page and drawer. They were reviewed against the Studio design guidance,
and the review led to two fixes:

- The audience picker's roles are short names, and each role's description is a hint.
- "Studio's last change wasn't saved" quotes the request that Retry sends.
