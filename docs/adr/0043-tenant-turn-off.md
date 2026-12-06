# ADR-0043: Turning an organization's own feature off and on again

- **Status:** tentative (implemented on `wp/tenant-turn-off`; policy and roles not yet reviewed)
- **Date:** 2026-12-06
- **Spec refs:** adaptive experience plan §7.3, §11.2; ADR-0008 (kill switch), ADR-0027 (publish
  policy), ADR-0031 (regions), ADR-0033 (tenant-owned features), ADR-0041 (navigation profiles)

## Context

An organization's admin makes features of their own in Studio (ADR-0033). A layout of a page
(ADR-0031) and an arrangement of a menu (ADR-0041) are such features too. Until now an admin could
undo one only by publishing something else, such as the usual order or another layout. Management
could not disable an organization's own feature either: `eachform disable` looked up provider
features only. An admin who wants a customization gone for a while ("we're not lending tools this
month") had nothing to press.

The installation already has the state for this: `desired_state` is `enabled` or `disabled`, and
snapshots carry only enabled installations, so the runtime needs no change. What was missing is
who may switch it, what review it needs, what it frees, and how both sides see it.

## Decision

**Who turned it off decides who turns it on.** An installation that is off records who turned it
off: `turned_off_by` is `tenant` or `provider`, with `turned_off_at` and the actor (migration
`2026_12_14_000000_add_installation_turn_off`). A CHECK constraint keeps these present exactly
while the installation is disabled. The protocol's `installation-state` carries `turnedOffBy`.

- **The organization** (Studio, through the host's relay and session) turns its own features off
  and on: `POST studio/features/{id}/turn-off|turn-on`. The body has only the revision the admin
  saw (`expectedArtifactDigest`). The relay requires a publisher. Another organization's
  feature, or one that does not exist, answers the same 404. A provider feature is refused
  (`provider_feature`).
- **The provider** (`eachform disable|enable`, Console) can turn off any installation, including
  an organization's own feature. On a feature the tenant already turned off, that takes the
  turn-off over: it becomes the provider's, and only the provider turns it on again. The provider
  cannot turn on what the tenant turned off (`turned_off_by_tenant`). The tenant cannot turn on
  what the provider turned off (`turned_off_by_provider`), because that is the provider's kill
  switch. The provider still cannot install or roll back an organization's own feature.

**Policy: switching is not publishing.** Turning off and on does not go through the publish
policy:

- **Turning off** your own feature needs no review, always. It only removes what the
  organization added. It makes any request still waiting for review stale, since that request
  was based on a live revision.
- **Turning on again** needs no review either. It brings back the same artifact the organization
  already ran, which was approved or permitted when it went live. The control plane re-checks
  what could have changed meanwhile:
  - the artifact is still approved for the environment;
  - it still fits the active contract;
  - its places are still free.

  It records the earlier approval as evidence in the audit entry (`priorApproval`: the request,
  who approved it and when).

- While a feature is off, Studio does not change it. A new conversation, a publish (stale base)
  and a restore are refused with "Turn it on again first."

**Occupancy counts enabled installations only.** A region's layout and a menu's arrangement
belong to the installations that are on. Turning one off frees the place. Install, publish,
rollback, restore and turn-on all ask the same question (`region_occupancy::conflict`). So
turning the first one on again is refused while another holds the place. The refusal names the
other feature as people see it:

> “Crew layout” already rearranges the job page for your organization, since you published it.
> Turn “Crew layout” off first, or change the layout there.

This replaces ADR-0031's and ADR-0041's "disabled installations count". Then, a disabled
installation could never come back as a second occupant, because nothing could turn it on past
the check. Now turning on re-checks, so a disabled installation need not hold its place.

**What the admin sees** (Studio, on the row in Home, in page-aware Home and in History):

- The row button reads "Turn off". The confirmation says what changes, using the places the
  feature shows in:

  > Turn off Loaner tools for your team? Your team stops seeing Loaner tools on the job page and on
  > its pages “Loaner tools” and “Tools on loan”. The job page goes back to FieldOps’s layout. Its
  > records are kept; turning it on again brings everything back.

  It then says no review is needed.

- The status reads "Turning off…" until the app runs it, then "Off": "You turned this off for
  your team on Dec 6, 2026. Its records are kept."
- A turned-off row rests: its title is muted and its "Off" pill has a hollow dot. Its line
  says who turned it off and when ("Version 1.1.0, from your Studio draft 1. Turned off by you
  on Dec 6, 2026."). The row offers "Turn on again", and no "Change".
- History lists when it was turned off and on, and by whom ("By your organization in Studio,
  on Dec 6, 2026."), marks the current version "Off now", and has no Restore while it is off.
- The page behind the drawer follows in place. Studio tells the host when an installation
  changes state, and again once the app runs it.

**What the provider sees:**

- The Console's installs cell says "Turned off by Acme in Studio, 2 minutes ago. They turn it on
  again there." Its one action is "Keep it off yourself", which takes the turn-off over.
- A provider turn-off reads "Turned off by Ada Lovelace" and offers "Turn back on".
- The audit log records the tenant actor (hashed, as for Studio publishes) with "Acme turned off
  Loaner tools for their team in Studio".
- `eachform features` prints "(turned off by the tenant in Studio)".

**"Hide for my team" for provider features: proposed, not built.** An organization might want to
hide a provider feature it doesn't use. No coherent operation exists for it yet:

- a provider feature can carry guards the provider requires (compliance), which a tenant must not
  switch off;
- there is no provider-declared opt-out;
- it would need a change fact (`feature.turned_off`) the publish policy can permit or send to
  review, per feature.

Proposed shape: the provider marks a feature `optional` in its offer. The policy gets a
`turn-off-optional` rule (permit by default). Turning off reuses this ADR's tenant turn-off with
`turned_off_by = tenant`. Required guards stay on regardless, because they run outside the
feature's UI.

## Alternatives considered

- **Through the publish policy, as a change fact.** Turning off removes only what the
  organization added, so review would add delay and catch nothing. Turning on again with
  review would re-review an approved artifact. We keep the evidence instead, and a later
  ADR can add a `feature.enabled` fact if providers want a say.
- **Disabled installations keep their place.** That is safe, and it is what ADR-0031 and
  ADR-0041 did. But an admin who turned a layout off could then not lay the page out another
  way, and nothing they can see explains why. Freeing the place and re-checking at turn-on is the
  same safety with a clear refusal.
- **One shared on/off switch for tenant and provider.** Either side could undo the other's
  decision, and a provider's incident kill switch would not hold.
- **Deleting the installation.** Records would be orphaned, and turning on would need a new
  publish.

## Consequences

- Turning off never deletes records. Pages of a turned-off feature answer 404, and menus,
  layouts and panels fall back to the host's own.
- A provider who takes over a tenant's turn-off owns it: the organization sees "FieldOps turned
  this off for your organization. Only they can turn it on again."
- `priorApproval` is evidence, not a second approval. If the artifact's approval is withdrawn,
  turn-on is refused (`turn_on_unavailable`).
- A layout published while another is off wins the place; the first stays off until the admin
  frees it.

## Verification

- `apps/management/tests/studio_turn_off.rs`:
  - off and on again, with history and audit;
  - cross-tenant 404, and a provider feature refused;
  - who turned it off decides;
  - a turned-off layout frees the page, and turning it on is refused by name.
- `region_occupancy.rs` and `navigation_occupancy.rs`: a provider-disabled holder lets go, and
  enabling it is refused.
- Studio unit and DOM tests: `turn-off-words.test.ts`, `turn-off.test.tsx`.
- Relay: `studio-publishing.test.ts`.
- CLI: `operate.test.ts`.
- End to end, `tests/e2e/src/studio-turn-off.e2e.ts`:
  - menu, layout and pages off, with the supervisor's defaults at once;
  - the refusal naming “Crew layout”;
  - the Console state and the audit entry;
  - the records back after turning on;
  - another organization unaffected and kept out.
