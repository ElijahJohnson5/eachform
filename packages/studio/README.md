# @eachform/studio

Studio for a SaaS customer's administrator, mounted by the host app: change how the app works for
their organization, preview the change on sample data, and publish it. Browser only. It talks to
the host's same-origin Studio relay (`@eachform/server/studio`), never to the control plane, and
never sends a tenant or an actor: the relay takes both from the host session.

This first version is the reference app's Studio moved into a package unchanged:

```tsx
import { StudioWorkspace } from '@eachform/studio';

<StudioWorkspace
  instance={{ header: STUDIO_INSTANCE_HEADER, value: studioInstanceFor(context) }}
  provider="FieldOps"
  components={hostComponents}
/>;
```
