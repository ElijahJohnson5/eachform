import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

// Mirrors `ShowProps` in src/http/handlers/organizations.rs (serde camelCase); nothing generates
// it, so tests/inertia.rs asserts the wire shape this type relies on.
interface Organization {
  id: string;
  name: string;
  slug: string;
}

interface HostApplication {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
}

interface Props {
  organization: Organization;
  applications: HostApplication[];
  applicationCount: number;
}

export default function Show({ organization, applications, applicationCount }: Props) {
  return (
    <main className="mx-auto grid max-w-3xl gap-4 p-6">
      <h1 className="text-xl font-medium">{organization.name}</h1>
      <Card>
        <CardHeader>
          <CardTitle>Applications ({applicationCount})</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="grid gap-1 text-sm">
            {applications.map((application) => (
              <li key={application.id}>
                {application.name} <span className="text-muted-foreground">{application.slug}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </main>
  );
}
