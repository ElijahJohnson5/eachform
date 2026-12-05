# Eachform — Final implementation plan revisions

The overall architecture and product direction are approved. Before advancing beyond the initial implementation milestones, revise the existing plan to address the following two strategic priorities.

## 1. Preserve the full adaptive software vision

Eachform must ultimately enable customers to reshape existing software experiences, rather than only adding functionality alongside them.

Additive customization is a reasonable starting point, but it is not the complete product vision.

For example, a customer should eventually be able to replace an existing job details interface with one that better fits their business, while retaining the host application's underlying data, permissions and business operations.

Explicitly document the following capabilities in the long-term roadmap.

| Capability                     | Purpose                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Replaceable regions            | Replace designated portions of existing application interfaces with customer-created experiences.          |
| Navigation customization       | Reorganize, group, rename and customize available navigation within provider-defined boundaries.           |
| Events                         | Allow customer-created functionality to react to business events and execute approved workflows.           |
| Transforms                     | Customize existing calculations, derived values and supported business decisions.                          |
| Reusable components            | Allow customers to create and reuse components across their own features.                                  |
| Feature dependencies           | Allow independently created features to depend on and communicate with other approved features.            |
| More expressive isolated code  | Support complex functionality beyond the initial declarative FeaturePlan representation.                   |
| Existing feature customization | Modify and extend previously created features without rebuilding them from scratch.                        |
| Experience-level customization | Eventually support replacing entire exposed pages and workflows while preserving host-owned functionality. |

These capabilities should not be implemented indiscriminately in the MVP. However, they must influence foundational architectural decisions.

### Architecture implications

Review whether the current protocol, manifest, capability catalog, renderer, feature ownership model and runtime can evolve toward these capabilities without fundamental rewrites.

Specifically consider:

- Extension points that support additive, exclusive and replacement semantics.
- Stable identifiers for pages, regions, navigation entries, components and feature dependencies.
- Versioned capability contracts.
- Explicit composition and conflict resolution.
- Dependency-aware feature installation, upgrades, suspension and rollback.
- Separate execution semantics for guards, transforms, events and actions.
- Permission propagation across composed features without privilege escalation.
- Preservation of the original host experience when a customization is disabled.
- Compatibility testing for replacements and dependent features.

Do not implement speculative abstractions solely for future capabilities. Document the intended extension path and avoid decisions that would unnecessarily prevent it.

Consider a small replaceable-region technical experiment once the basic page and rendering primitives are available. This should validate architectural feasibility without turning full experience replacement into an MVP requirement.

## 2. Treat SDK integration and setup as a primary product

The current integration plan is technically sound, but there are still too many concepts that an adopting developer may need to understand.

We need to actively reduce the integration surface, deployment requirements, configuration burden and learning curve.

Do not simply document the existing complexity more thoroughly. Identify opportunities to eliminate it.

The ideal experience should approach:

1. Install the SDK.
2. Connect existing authentication.
3. Expose application capabilities.
4. Mount Eachform Studio.
5. Let customers begin customizing.

Review the current implementation against that target.

### 2.1 Audit existing integration friction

Trace the complete experience of integrating Eachform into an ordinary application outside this monorepo.

Identify every:

- Required package.
- Configuration file.
- Environment variable.
- Credential.
- Infrastructure service.
- Authentication adapter.
- Route handler.
- Database migration.
- Component mapping.
- Runtime deployment step.
- Tenant provisioning step.
- Contract registration step.
- Manual publishing or activation operation.
- Required concept a developer must learn.

For each requirement, determine whether it is essential, automatable, optional, redundant or unnecessarily exposed to the developer.

Produce a concrete before-and-after integration proposal.

### 2.2 Simplify the public SDK

Review whether the current SDK APIs are more complex than necessary.

Aim for a small, coherent public integration surface covering:

- Application initialization.
- Authentication and tenant context.
- Resource registration.
- Action registration.
- UI extension points.
- Custom page registration.
- Optional behavioral hooks.
- Embedded Studio.
- Integration diagnostics.

Reuse existing schemas, application services and authorization functions wherever possible.

Avoid requiring developers to duplicate types, permission definitions or domain descriptions unnecessarily.

Keep advanced configuration available without making it necessary for basic integrations.

### 2.3 Guided initialization and local development

Design a first-class CLI onboarding experience.

The proposed target experience is:

`npx eachform init`

Where possible, initialization should:

- Detect the supported application framework.
- Install compatible SDK packages.
- Scaffold server and React integration modules.
- Create required route handlers.
- Configure the embedded Studio entry point.
- Set up a working default component library.
- Generate environment configuration templates.
- Scaffold contract export.
- Provide a clear authentication integration point.
- Generate an example capability.
- Explain the remaining developer-owned decisions.

A subsequent development command should start or connect the necessary development infrastructure, validate configuration and make Studio accessible.

Provide a diagnostic command that checks the complete integration and produces actionable remediation instructions.

These commands are proposed target experiences, not a requirement to preserve any particular naming or implementation.

Never automatically expose sensitive resources, infer authorization policy without review, overwrite existing application code without confirmation or place secrets into source control.

### 2.4 Reduce deployment and infrastructure friction

Critically evaluate whether every customization level actually requires the same runtime infrastructure.

A company that only wants custom pages, interfaces, data and approved actions should not be forced to adopt the operational complexity associated with mandatory business logic guards unless it is genuinely necessary.

Investigate:

- The minimum viable architecture for read-only and UI extensions.
- The minimum infrastructure for feature-owned collections and approved actions.
- Whether some execution can be handled directly through the host SDK.
- Where a managed runtime could reduce adoption friction.
- When a customer-adjacent runtime becomes necessary.
- Whether runtime provisioning and configuration can be automated.
- Whether development can use a simplified local environment.

Preserve the security and operational guarantees of deeper behavioral customization. Do not remove enforcement mechanisms merely to simplify onboarding.

Document the infrastructure requirements for each integration level separately.

### 2.5 Make progressive adoption genuinely independent

The four existing integration levels are approved:

1. UI and read-only resources.
2. Application extensions and persistent data.
3. Approved business actions.
4. Behavioral customization.

However, each level must deliver meaningful standalone value.

A developer adopting Level 1 should not have to complete Level 4 setup.

Provide separate quickstarts, requirements, deployment configurations and acceptance tests for each level.

A provider should be able to progressively expose additional capabilities without reinstalling Eachform or migrating existing customer-created features.

### 2.6 Make capability exposure easy

The Capability Catalog is central to the product, but maintaining it must not become a second engineering project for the provider.

Derive catalog information from existing registrations, schemas and application metadata wherever possible.

Investigate safe tooling that can:

- Discover existing API definitions.
- Import OpenAPI and supported schema definitions.
- Scaffold resource and action adapters.
- Suggest capability descriptions.
- Identify missing semantic information.
- Generate initial synthetic fixtures.
- Detect mismatches between registered capabilities and runtime support.
- Help developers expose additional capabilities incrementally.

Generated bindings must still be reviewed and explicitly authorized by the provider.

The goal is to minimize the work required to expose a rich application capability surface.

### 2.7 Simplify native UI integration

Provide an attractive, functional default component library that works without custom mappings.

Allow providers to progressively integrate their own components, theme tokens and design system.

Developers should not need to register a comprehensive component library before their customers can create useful functionality.

Define how default components, custom components, theme inheritance and renderer capability discovery interact.

Ensure Studio's preview accurately reflects the published experience.

### 2.8 Design integration for coding agents

Many developers will ask coding agents to integrate Eachform into their existing applications.

This should be a supported developer workflow.

Provide:

- Official agent-oriented integration instructions.
- Machine-readable SDK and capability documentation.
- Framework-specific integration examples.
- CLI commands with structured diagnostic output.
- Clear integration boundaries and security requirements.
- Automated integration verification.
- Actionable errors when configuration or authorization is incomplete.

A coding agent should be able to inspect an application, propose an Eachform integration, implement the approved changes and verify that they work without requiring extensive manual guidance.

### 2.9 Measure actual integration friction

Do not evaluate developer experience using only the reference application.

Use an independently developed application and packages installed outside the monorepo.

Measure:

| Metric                                                         | Initial target                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| First rendered extension                                       | 15 minutes                                                        |
| First embedded Studio experience                               | 30 minutes                                                        |
| First useful customer-created page                             | 45 minutes                                                        |
| First approved business action                                 | 60 minutes                                                        |
| First guarded operation                                        | 60 minutes for a suitably prepared host                           |
| Limited external integration                                   | Within one engineering day                                        |
| Handwritten integration code                                   | Aim for fewer than 100 lines, excluding domain adapters and tests |
| Additional host changes per supported customer-created feature | Zero                                                              |
| Additional feature-specific authorization policies             | Zero                                                              |

These are targets to validate, not assumed results.

Measure full elapsed onboarding time, infrastructure setup, manual configuration, developer decisions, documentation usage, domain adapter work, generated code and support interventions separately.

Include both cold and prepared development environments. Do not hide setup friction by beginning the stopwatch after difficult prerequisites have already been completed.

Repeat the integration tests with someone unfamiliar with Eachform, and separately with a coding agent.

## 3. Update implementation sequencing

Revise the existing milestones to incorporate:

- Early SDK installation and developer experience experiments.
- Independent application integration before the complete platform is built.
- Simplified onboarding and progressive integration levels.
- Early synthetic AI authoring experiments alongside capability development.
- Architectural consideration for future experience replacement.
- Explicit long-term roadmap commitments.

Do not unnecessarily expand the initial implementation scope.

M0 and M1 remain the first approved implementation milestones. SDK packaging, integration design and isolated product experiments can proceed early where their dependencies permit.

The complete implementation should continue to be delivered through small, independently verifiable milestones.

## 4. Product acceptance principle

Eachform succeeds when:

A SaaS provider integrates a reusable capability surface once, and its customers can subsequently create, modify, operate and maintain meaningful application functionality without contacting the provider's engineering team for every customization.

The provider should not need to become an expert in Eachform's internal architecture to adopt it.

The customer should not need to become a software engineer to use it.

Update the existing implementation plan with these requirements. Identify concrete changes to the current SDK and onboarding architecture rather than simply adding aspirational requirements. Preserve existing working functionality wherever possible.
