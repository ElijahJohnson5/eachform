# Notes (draft 1)

- Log hazards per job (description, severity low/medium/high, resolved): collection `hazards` on the `job-anchored` access class, anchor `jobId`; `create` view on page `job-hazards` (?jobId=). Reached from page `site-safety` (main nav), which lists jobs via `jobs.list` and links with jobId.
- Supervisor main-menu page of unresolved high-severity hazards: page `unresolved-hazards`, main nav, collection list where severity=high and resolved=false. Open links to page `hazard` (detail + edit view with only the `resolved` checkbox) = mark resolved.
- Supervisors-only: NOT expressed. The shape of `audience`/`navigationEntry` is not in the files given (common.schema not provided), and the catalog has no role concept. The nav entry `{label, placement:"main"}` is a guess.
- Technicians see only own reports: NOT expressible. The job-anchored class shows records to anyone who can see the job; system fields are only id/createdAt/updatedAt, so there is no reporter field and no per-actor filter. Technicians therefore see all hazards on their assigned jobs.
- Text the customer on high severity: NOT expressible. No authorable action/hook/SMS/notification capability exists; the only actions/hooks are non-authorable.
- Risk: the cross-job list on `unresolved-hazards` has no jobId context; the job-anchored class may require an anchor to list, so it may be refused or return nothing.
- Assumptions: record schema is JSON-Schema-like (feature-storage.schema not provided); permissions `["jobs.read"]` (only one the catalog lists); create form includes `resolved`; record limits chosen arbitrarily; ids/slugs chosen to look valid.
- Ambiguities: the catalog has no separate catalog digest, only `contract`; I used the contract digest for both pins. Unverified: page id/slug formats, `where` const types, whether a record field (`jobId`) is usable via `field` in a link, whether edit forms must include required fields. The edit view lets any job viewer, not only supervisors, flip `resolved`.

## Round 2 (draft-2.plan.json)

- Diagnostic: `/pages/safety/navigation: must have required property 'order'`. Fix: added integer `order` to every navigation entry (`site-safety` order 10, `unresolved-hazards` order 20; the second would have failed the same way). The `order` value and its semantics (integer, lower first) are a guess; the catalog and plan schema don't define it. Nothing else changed.

## Round 3 (draft-3.plan.json)

- Diagnostic: `/pages/safety/navigation: must NOT have additional properties`. Fix: removed `placement` from both navigation entries (the catalog's "(placement `main`)" is a property of the capability, not a plan field). Entries are now `{label, order}`. Whether `label` is allowed is still a guess; I could not see `navigationEntry`.
- Re-checked every other object against the plan schema in the two input files (feature, pins, collection, page, views, fields, links, bindings): no other disallowed or missing properties found. Properties defined only in common/feature-storage schemas (navigation, record schema, ids) remain unverifiable.

## Round 4 (draft-4.plan.json)

- Diagnostic: `/collections/hazards/record/properties/severity: must have required property 'type'`. Fix: `severity` now `{"type":"string","enum":["low","medium","high"]}`. Every other record field already had `type`. Nothing else changed.

## Round 5 (draft-5.plan.json)

- Diagnostic: `plan.pin.stale_catalog at /pins/catalog`. Fix: set `pins.catalog` to the validator-supplied `sha256:d471ba85...dcbe8`; `pins.contract` unchanged. This confirms the catalog digest is distinct from the catalog file's `contract` field (my earlier use of the contract value for both pins was wrong; the real catalog digest is not in the input files). I did not re-review the plan against a changed catalog since I only have the one catalog file; nothing else changed.
- Process note: I mistakenly attempted a shell command to write files (denied); files were written with the Write tool instead. No JSON syntax check was run.
