# M2 synthetic authoring experiment (draft only)

Internal, time-boxed (60 minutes, about 15 used) experiment from M2 slice 4: give a model only the
scoped Capability Catalog and a synthetic request, validate its draft plan, and record what it can
express, what it gets wrong and which diagnostics it receives. Nothing here is installed, and it is
separate from the two trusted fixtures (Equipment Management, Customer Issue Tracking).

## Setup

- Catalog: `apps/reference-field-service/eachform/contracts/fieldservice.catalog.json` at the slice 4
  freeze (`8f2c924`; catalog v2, `sha256:d471ba85…bdcdbe8`), and
  `protocol/schemas/feature-plan.schema.json`. Both were copied outside the repo; the model was
  told to read only those two files (no shell, no other files, no web). Neither file mentions
  either fixture.
- Model: Claude Sonnet (Claude Code subagent), one conversation, revised with the validator's
  verbatim output after each round.
- Validator: `eachform plan check --catalog … --contract … <plan>` (lead-run, frozen CLI).
- Synthetic request: a site safety log. Crews record hazards on a job (description, severity
  low/medium/high, resolved); supervisors get a main-menu page of unresolved high-severity hazards
  across jobs and mark them resolved; technicians see only the hazards they reported; text the
  customer automatically when a high-severity hazard is logged.

## Result

Five rounds to a plan that passes `plan check`
([site-safety.draft.plan.json](m2-synthetic-authoring/site-safety.draft.plan.json)). It lowers with
`eachform plan build` to six files (manifest `sha256:949d35a6…7d8811`: manifest, storage and four
page trees). It was not installed.

| Round | Diagnostic                                                                                                                 | Cause                                                                                                          |
| ----- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1     | `plan.schema` … `/pages/safety/navigation: must have required property 'order'`                                            | Model: guessed the navigation entry shape                                                                      |
| 2     | `plan.schema` … `/pages/safety/navigation: must NOT have additional properties`                                            | Model: kept a guessed `placement`; the diagnostic did not name the property                                    |
| 3     | `plan.schema` … `/collections/hazards/record/properties/severity: must have required property 'type'` (printed five times) | Input gap: the record-schema subset is defined in schemas the plan schema refers to but the model did not have |
| 4     | `plan.pin.stale_catalog` … `set pins.catalog to sha256:d471ba85…`                                                          | Input gap: the catalog file does not state its own digest; the model used the contract digest for both pins    |
| 5     | `plan ok`                                                                                                                  |                                                                                                                |

Verbatim output: [validator-rounds.txt](m2-synthetic-authoring/validator-rounds.txt). The model's
own notes per round: [model-notes.md](m2-synthetic-authoring/model-notes.md).

## What it expressed

- A `hazards` collection on the `job-anchored` access class, anchored by `jobId`, with
  `description`, `severity` (enum) and `resolved`; indexes on `jobId`, `severity`, `resolved`.
- A "Site safety" navigation page listing jobs (`jobs.list`) that links to a per-job page with the
  job's hazards (list, `where jobId = context`) and a create form.
- An "Unresolved hazards" navigation page: a cross-job list `where severity = high and
  resolved = false`, linking to a hazard page with a detail view and an edit view that changes only
  `resolved` ("mark resolved").

## What it left out, correctly

- **Texting the customer:** the catalog has no authorable action, event or notification
  capability. The model omitted it and said so instead of inventing one.
- **Technicians see only their own hazards:** records carry no actor field and `where` cannot bind
  the actor. Omitted and reported. As built, anyone who may read the job sees all its hazards.

## What it got wrong or could not know

- **Roles.** "Supervisors only" was not expressed: the catalog exposes no roles, so the model could
  not write an `audience`, and the edit view lets anyone with access to the job mark a hazard
  resolved. Separately, FieldOps's `custom.page` rule admits only supervisors and admins, so the
  crew (technicians) could not log hazards at all once installed. The catalog does not show the host
  rule's roles, so neither the model nor the validator could see that the request's main actor is
  excluded.
- **Shapes it had to guess:** navigation entry fields, id/slug formats, record-schema subset rules
  (`type` required with `enum`), whether `where` takes boolean constants, whether a record field may
  feed a link. Each guess cost a round or remained unverified.
- **Pins:** it used the contract digest as the catalog pin.

## Findings for the catalog and validator

1. Report every schema error, each once, with the property name: today the checker stops at the
   first schema error, repeats it (five times in round 3), and "must NOT have additional
   properties" does not say which property.
2. The schema-stage `instead` text is stale ("pages with one list or detail view each"); slice 4
   pages have several views and collections.
3. Give the author a self-contained interface: the plan schema with its referenced definitions
   (record-schema subset, navigation, audience) inlined or bundled, and the catalog's own digest
   stated by whatever serves the catalog.
4. Expose the roles available on each surface and access class (plan §5.2, "roles available in
   context"), so a plan can set an `audience` and a checker can warn when the host rule excludes the
   request's actors (slice 3 open question).
5. Unsupported parts of a request never reach the validator: the plan just omits them. Studio needs
   its own "what you asked for that is unavailable" report, as plan §5.2 describes; here only the
   model's notes said it.
6. An actor-bound filter or an author field ("my records") is a reusable gap, already listed in
   `m2-slice4-collections.md`.
