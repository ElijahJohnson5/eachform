# @eachform/studio

Studio for a SaaS customer's administrator, mounted by the host app. Admins use it to change how
the app works for their organization, preview the change on sample data, and publish it.

Studio is browser only. It talks to the host's same-origin Studio relay
(`@eachform/server/studio`), never to the control plane. It never sends a tenant or an actor: the
relay takes both from the host session. Decision record:
[ADR-0028](../../docs/adr/0028-studio-package-and-placement-modes.md).

## Mount it

Import the stylesheet once. Studio's markup uses `ef-` classes and needs no CSS framework:

```ts
import '@eachform/studio/styles.css';
```

As a page, for example a settings screen:

```tsx
import { EachformStudio } from '@eachform/studio';

<EachformStudio mode="page" provider="FieldOps" components={hostComponents} />;
```

As a drawer over any screen. Mount the drawer once in the authenticated layout, and put
launchers where admins work:

```tsx
import { EachformStudioDrawer, StudioLauncher, useStudio } from '@eachform/studio';

// layout
<EachformStudioDrawer provider="FieldOps" components={hostComponents} />

// a job page (renders nothing where no drawer is mounted)
<StudioLauncher surface="job.details.sidebar" context={{ jobId }} />

// or from your own control
const studio = useStudio();
studio.open({ surface: 'settings' });
```

Both placements take the same options:

| Prop                   | What it does                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `provider`             | Your product's name, as your customers know it.                                                  |
| `endpoint`             | The relay's path. Default `/api/eachform/studio`.                                                |
| `instance`             | `studioInstanceFor(context)`, if you render it into the page. Otherwise Studio uses the relay's. |
| `roles`                | How your roles read in sentences, e.g. `{ admin: 'administrators' }`.                            |
| `components`           | Your host components, so previews look like your app.                                            |
| `showTechnicalDetails` | Digests, bindings and generations under "Technical details". For your staff only.                |
| `theme`                | `system` (default), `light` or `dark`.                                                           |
| `title`                | Studio's heading. Default "Customize <provider>".                                                |
| `authoringFeatures`    | Only needed with an older relay: the features Studio may draft changes to.                       |

## Who may publish

The relay's `resolveAuthor` returns the trusted context, or `{ context, canPublish }`. With
`canPublish: false`, Studio shows "Ask an admin to publish" instead of Publish and Restore. The
relay also refuses those operations itself, on every request.

## Theming

Set these custom properties on `.ef-root`:

- Type and shape: `--ef-font`, `--ef-font-size`, `--ef-radius`.
- Accent: `--ef-color-accent`, `--ef-color-accent-ink`.
- Surfaces and text: `--ef-color-canvas`, `--ef-color-surface`, `--ef-color-ink`,
  `--ef-color-muted`, `--ef-color-line`.
- Status colors: `--ef-color-marker` (drafts), `--ef-color-success`, `--ef-color-attention`,
  `--ef-color-danger`.

Dark mode follows `prefers-color-scheme` unless `theme` pins it.
