# Eachform workflow and UI platform plan

## Decision

Eachform should let a SaaS customer create a workflow the provider never implemented, using the provider's existing integration and policies. The next product proof is a new tenant-owned feature authored from a blank Studio workspace. The author should see the result in context and a provider publisher should be able to take it live from Console.

Fix the approval workflow and prepare the generated UI experiment as separate work. Keep the current plan compiler, signed artifacts, managed runtime, and authorization. Delay the M5 capability freeze until we have evidence from a new workflow and a second, independently chosen request.

This audit is based on main at `4d521e8`, the FieldOps and Console walkthrough, and the source and managed test setup. The command counts below are from the documented or implemented workflow. They are not fresh timing measurements.

## Workflow audit

| Workflow                             | What the product asks today                                                                                                                                                                                                                                                     | Change                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect a developer environment      | The managed stack starts services and seeds accounts. An operator still connects the contract, Studio broker, tenant, authoring adapter, and first installed feature. The Studio E2E setup automates that path separately.                                                      | Reuse setup code without requiring a test harness. Show readiness by environment and Studio tenant in Console. Use a repeatable developer setup command and keep integration choices explicit.                                                                                                              |
| Select an app and environment        | `config.ts` stores the endpoint and credential. Managed commands repeat `--app` and `--env`. Plan commands repeat paths to the contract and catalog. `eachform.dev.json` is a separate local kit configuration.                                                                 | Resolve a checked-in, non-secret project context once. Use it for app, environment, contract and catalog paths. Make engineer and publisher credential profiles easy to select using the existing secure config mechanism. Preserve explicit flag overrides. Preview the resolved target before a mutation. |
| Validate and submit a provider plan  | The common path is plan check/build, feature push, build start, then approval and tenant installation. Build also checks the plan.                                                                                                                                              | Add a single submit-for-review workflow over the existing calls. Report the build ID and review URL. Preserve explicit approvals, grants, and installation decisions. Keep the lower-level commands available for CI and debugging.                                                                         |
| Prepare a provider offer             | `studio offer` takes a build ID, repeats its artifact digest, and takes the preview fixture file.                                                                                                                                                                               | Resolve the build's artifact internally and show the selected build and fixture summary. Keep a way for CI to pin an expected digest. Keep the fixture choice an authored input.                                                                                                                            |
| Approve an artifact                  | `release approve` requires a build ID and artifact digest. Console has a build approval action. Approval makes the artifact eligible for installation.                                                                                                                          | Give the CLI an interactive build review that looks up the digest and submits the reviewed value automatically. Keep explicit expected digests and evidence for non-interactive callers. Label build approval as eligibility in Console.                                                                    |
| Approve a Studio publication         | The CLI requires the request ID, artifact digest, binding digest, app, and environment. The test and user both had to carry values from list output to approval. The provider API already handles signing and installation for the tenant. Console has no Studio request inbox. | Approve by request ID in an interactive CLI or Console. Fetch and display the stored review, then submit the exact displayed binding. Expose the same scoped status in Console, Studio, and CLI.                                                                                                            |
| Review evidence and roll out a guard | Provider suites, evidence lookup, artifact approval, and host rollout are distinct CLI operations.                                                                                                                                                                              | Show current eligible evidence on the review and preselect it for confirmation. Link required rollout steps and status without marking a mandatory guard live ahead of host enforcement.                                                                                                                    |
| Diagnose what is live                | Feature releases show artifact approval. Environment Installations shows desired against observed state, while Studio shows tenant requests and status. A scoped draft artifact can appear on the feature page and be absent from the general install picker.                   | Give Features a direct navigation link. Put **Live**, **Requested**, and **Deploying** on the feature page for the selected tenant and environment. Link to the pending request, exact review, and affected host surface. Expose the same view as one readable CLI status command.                          |

Audit references include the [CLI config](../../packages/cli/src/config.ts), [CLI commands](../../packages/cli/src/usage.ts), [publication client](../../packages/cli/src/publication-commands.ts), [provider approval actions](../../apps/management/src/actions/publication_requests.rs), [managed stack](../phase3/managed-stack.md), and [Studio setup fixture](../../tests/e2e/src/studio-draft-publish/stack.ts).

### Approval by ID

The artifact digest pins what will ship. The binding pins what the provider was asked to approve, including tenant scope, build and contract, preview fixtures, and proposed operations. `publication_binding.rs` already derives that binding and the approval action checks it against the current state. Humans can review that binding without typing either digest.

Proposed CLI shape after project context is configured:

```text
eachform publication show <request-id>
eachform publication approve <request-id>
eachform status
```

The interactive approval loads one provider-scoped request. Display tenant, environment, feature, current and proposed revisions, what changed, requested data and actions, and applicable evidence. Show full digests on demand. Confirm and submit the exact values from that review. If the request becomes stale, show why and link to the next review. Use the existing server comparison on every approval.

For non-interactive use, keep the existing digest and binding flags. A later review-file option can transport the same pinned values if CI users need it. Preserve existing command names and behavior. Approval output should say that deployment was requested and give the status link or generation. Report **Live** after the runtime acknowledgment required by the existing lifecycle.

## UI architecture audit

[The React SDK renderer](../../packages/react-sdk/src/render.tsx) dispatches a fixed set of UI node types to `HostComponents`. [The component interface](../../packages/react-sdk/src/component-props.ts) lets a provider replace the implementation of nodes Eachform already knows, such as a badge, list, form control, or link. The renderer defaults to a string conversion for scalar display values. A formatter can improve labels, but neither a formatter nor a themed list adds authorable dialogs or empty states.

[Plan lowering](../../packages/authoring/src/plan/lower.ts) turns typed resource and record views into that fixed vocabulary. [Catalog export](../../packages/server-sdk/src/catalog.ts) describes host capabilities and permissions, but it does not expose a catalog of custom UI components for authors to compose. [Studio preview](../../packages/react-sdk/src/preview-pages.ts) already uses the live page renderer with a simulated browser client. Preserve that separation between sample data and live effects.

The product needs two related capabilities. The host can contribute components that look and behave like its app. Studio can generate layouts and interactions that put those components together in new ways. A larger fixed inventory helps with common requests. New workflow-specific behavior should not require a new Eachform node for every interaction.

| Approach                                               | Role                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current host component overrides                       | Give existing features the host's colors, controls, and conventions. Keep this as the compatibility path.                                                                                                                                                            |
| Host-registered components with typed props and events | Let a provider expose reusable building blocks to Studio with descriptions, previews, and versions. A trusted renderer resolves them by ID.                                                                                                                          |
| Generated feature components                           | Give a feature its own composition, local state and interactions. Prototype a bounded component module that uses a small approved UI kit and the same capability contracts. Compare it with a typed declarative composition before committing to the representation. |

### What a host supplies

Start with one FieldOps kit and an Eachform default kit. Reuse the existing React component conventions and add only the building blocks needed for the proof, such as a table, a status badge, an empty state, and a dialog with a form inside it.

Each exposed component has a stable ID and version, prop and event shapes, a description and example, and declared surface availability. Model-facing metadata includes these definitions and synthetic examples. The host registers implementations separately. Keep existing host modules private unless the provider explicitly packages them for the isolated rendering surface. A second host should be able to supply a different implementation with the same declared interface without changing the feature.

### What a generated feature controls

Keep `FeaturePlan` as the feature's authority contract. It declares placement, storage, resources, actions, permissions, and the component dependencies. A generated module can own layout, presentation logic, and transient state. Persistent effects are typed requests through the existing host authorization path. Preview and live use the same reviewed presentation artifact and equivalent component versions. Preview routes effects to synthetic fixtures.

For the internal code experiment, use the existing isolated build worker to compile pinned input and produce a separately identified UI asset in the reviewed artifact. Test a dedicated sandboxed browser surface with a narrow message interface for data and actions. Keep host credentials and the parent page outside that surface. Validate message scope and shape before the host acts. Establish the frame origin, sandbox settings, resource policy, and message authentication explicitly. Signed bytes give provenance. Browser containment and host-side authorization still need independent tests.

Browser references include the [MDN iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox) and [MDN postMessage security guidance](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage#security_concerns).

## Implementation order

### 1. Browser and CLI publication

- Add a provider-scoped read endpoint for one publication and a Console review inbox. Route browser and CLI decisions through the existing approval action.
- Add interactive `publication show` and `publication approve <request-id>`. Test successful approval, stale binding, changed scope, denied publisher, and non-interactive behavior. Keep all signed artifact, evidence, and tenant checks.
- Add a Features entry point. Put the selected tenant's live revision and pending request on the same feature screen. Link from Studio to the changed page after it becomes live.
- The first slice is complete when a tenant author and provider publisher can complete the release in the browser. An operator should be able to do the same in the CLI with an ID and confirmation, with zero digest copy-paste.

### 2. New feature proof and generated UI experiment

- Give internal Studio a **New feature** path. Reuse the tenant-owned draft and approved installation lifecycle. Prove that a new feature can obtain its own scoped identity, page, and collection. Keep host capabilities and permissions explicit.
- Spend up to two engineering days comparing a typed host component composition and an isolated generated component against the same brief:

  > Build an Equipment Service Desk in FieldOps. Give supervisors a queue of out-of-service equipment. Let them add an item in a dialog, see a useful empty state and readable statuses, record repairs, and add an internal job note.

- Use existing authorized records and actions when available. Track any one-time reusable host adapter as an integration cost. Freeze the resulting host catalog, then repeat with a second request chosen by someone other than the implementer. Record every per-feature host edit, policy exception, or renderer change.
- The preview opens on the affected page in the host's navigation. Let a reviewer try the empty list, add an item, see the updated table, and inspect the same feature in the live host after approval. Check denied roles and a second tenant using the same access paths.
- Compare time to usable preview, capability coverage, per-feature engineering changes, fidelity of preview to live, bundle cost, and accessibility. If the typed approach covers both requests with reusable primitives, ship it first. If generated components handle meaningful new behavior with fewer platform changes, continue that lane and keep external authoring gated on isolation evidence.

### 3. Developer onboarding and M5 entry

- Add project context and consolidate the setup steps with the biggest impact on time to a working Studio. Use the existing managed setup and local kit. Keep a Console readiness view for missing contract, broker, runtime, tenant mapping, or authoring provider so operators know where to act.
- Measure setup with one developer unfamiliar with Eachform. Count commands, secrets handled manually, and support interventions. Record the time from first instruction to the first usable preview.
- Run the frozen M5 suite after the new-feature proof and the independent request. Keep mixed pages and guards on the existing release path and preserve the independence of ordinary UI features from mandatory guards.
