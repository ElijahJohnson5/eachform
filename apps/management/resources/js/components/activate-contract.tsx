import { Form } from '@inertiajs/react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { routes } from '@/lib/routes.ts';

/** Activates a registered contract snapshot (publishers), after a confirmation. */
export function ActivateContract({
  org,
  app,
  env,
  digest,
}: {
  org: string;
  app: string;
  env: string;
  digest: string;
}) {
  return (
    <Form
      action={routes.activation(org, app, env, digest)}
      method="post"
      onBefore={() =>
        window.confirm(
          `Activate contract ${digest} for ${env}? Builds and installations check against it, and a new generation is published.`,
        )
      }
    >
      {({ processing, errors }) => (
        <>
          <Button type="submit" size="xs" variant="seal" disabled={processing}>
            Activate
          </Button>
          <FieldError message={errors['contract']} />
        </>
      )}
    </Form>
  );
}
