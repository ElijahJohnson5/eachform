import { Form, Head, Link, usePage } from '@inertiajs/react';
import { Building2Icon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { routes } from '@/lib/routes.ts';
import type { SharedProps } from '@/types/index.ts';

interface Props {
  name: string;
}

export default function Dashboard({ name }: Props) {
  const { organizations } = usePage<SharedProps>().props;
  return (
    <main className="mx-auto grid max-w-xl gap-6 p-6">
      <Head title="Organizations" />
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-medium">Hello, {name}</h1>
        <Form action="/logout" method="post">
          <Button type="submit" variant="outline">
            Sign out
          </Button>
        </Form>
      </div>
      {organizations.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          You are not a member of any organization yet. Ask an owner to add you.
        </p>
      ) : (
        <nav aria-label="Organizations">
          <ul className="grid gap-2">
            {organizations.map((organization) => (
              <li key={organization.slug}>
                <Link
                  href={routes.org(organization.slug)}
                  className="flex items-center gap-3 rounded-lg p-3 ring-1 ring-foreground/10 hover:bg-muted"
                >
                  <Building2Icon className="size-4" aria-hidden />
                  <span className="font-medium">{organization.name}</span>
                  <span className="ml-auto text-xs text-muted-foreground">{organization.role}</span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </main>
  );
}
