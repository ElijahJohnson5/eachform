# @eachform/studio

Studio for a SaaS customer's administrator, mounted by the host app. Admins use it to change how
the app works for their organization, preview the change (with their own data, read only, or on
sample data), and publish it.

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
| `draftPagePath`        | Where your feature pages live, e.g. `/custom/{slug}`: Studio links a draft's page there.         |

## Previews with your organization's data

When the environment's publish policy says `preview.data: live-read-only` (the default) and the
relay has a preview source (`createStudioHandlers({ preview: eachform.studioPreview })`), Studio
shows a draft with the organization's own records first ("Real data · nothing you do here is
saved"). The relay reads the draft from the control plane and your server resolves its pages
with your own resources, as the admin; nothing is written, actions are dry runs, and the data
goes only to the admin's browser. Sample roles always use sample data. Decision record:
[ADR-0030](../../docs/adr/0030-live-preview.md).

In the drawer, your own pages that the draft has show the draft in place (a "Previewing draft"
ribbon) until the drawer closes, in that tab only. For a page that isn't published yet, render
`StudioDraftPage` on your page route when `?eachform-preview=<conversation>` is there, for people
who may use Studio, and your 404 for everyone else:

```tsx
import { DRAFT_PREVIEW_PARAM, StudioDraftPage } from '@eachform/studio';

if (query[DRAFT_PREVIEW_PARAM]) {
  if (!isAdmin) notFound();
  return (
    <StudioDraftPage
      conversation={query[DRAFT_PREVIEW_PARAM]}
      slug={slug}
      pageContext={pageContext}
      components={hostComponents}
    />
  );
}
```

## Who may draft and publish

The relay's `resolveAuthor` returns the trusted context, or `{ context, canDraft, canPublish }`.
With `canPublish: false`, Studio shows "Ask an admin to publish" instead of Publish and Restore.
With `canDraft: false`, Studio has no prompt and no **Change**; someone who may still publish
gets **Drafts waiting to be published** on Home: what teammates saved (which draft, when, and
whether it is theirs), each opened read only with its changes and preview, and **Publish**,
which checks exactly that draft version first. The relay refuses each of these operations
itself, on every request.

## Theming

Set these custom properties on `.ef-root`:

- Type and shape: `--ef-font`, `--ef-font-size`, `--ef-radius`.
- Accent: `--ef-color-accent`, `--ef-color-accent-ink`.
- Surfaces and text: `--ef-color-canvas`, `--ef-color-surface`, `--ef-color-ink`,
  `--ef-color-muted`, `--ef-color-line`.
- Status colors: `--ef-color-marker` (drafts), `--ef-color-success`, `--ef-color-attention`,
  `--ef-color-danger`.

Dark mode follows `prefers-color-scheme` unless `theme` pins it.
