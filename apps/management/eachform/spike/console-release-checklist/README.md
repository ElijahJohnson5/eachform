# console-release-checklist (DF-1 spike fixture)

A declarative bundle (ADR-0017): `manifest.json` pins `ui/sidebar.json` by its canonical digest.
It fills the Console's `feature.details.sidebar` slot (`../../contracts/console.contract.json`)
with static text and reads nothing. See `docs/dogfood/spike.md`; ship it to an organization as in
`docs/dogfood/console-host.md`.
