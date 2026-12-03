import { Form, Link } from '@inertiajs/react';
import { useState } from 'react';

import { ActivateContract } from '@/components/activate-contract.tsx';
import { Digest, EmptyState, FieldError, PageHeader, Section } from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatTime } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';

export interface ContractSummary {
  id: string;
  digest: string;
  protocolVersion: number;
  active: boolean;
  registeredAt: string;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  contracts: ContractSummary[];
}

export default function Index({ org, app, environment, contracts }: Props) {
  const env = environment.name;
  const [bundle, setBundle] = useState('');
  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Contracts"
      crumbs={[{ label: 'Contracts' }]}
    >
      <PageHeader
        title="Contracts"
        description="Immutable snapshots of what the host offers features: slots, resources, actions, hooks, components and permissions. One is active."
      />
      <Section title="Registered snapshots">
        {contracts.length === 0 ? (
          <EmptyState title="No contract registered">
            Export the host contract in CI and push it, or paste it below.
          </EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Digest</TableHead>
                <TableHead>Protocol</TableHead>
                <TableHead>Registered</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {contracts.map((contract) => (
                <TableRow key={contract.id}>
                  <TableCell>
                    <Link
                      href={routes.contract(org.slug, app.slug, env, contract.digest)}
                      className="hover:underline"
                    >
                      <Digest value={contract.digest} />
                    </Link>
                  </TableCell>
                  <TableCell>{contract.protocolVersion}</TableCell>
                  <TableCell className="text-xs">{formatTime(contract.registeredAt)}</TableCell>
                  <TableCell>
                    {contract.active ? (
                      <Badge variant="success">active</Badge>
                    ) : (
                      <Badge variant="secondary">inactive</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-2">
                      <Link
                        href={routes.contract(org.slug, app.slug, env, contract.digest)}
                        className="text-sm hover:underline"
                      >
                        View
                      </Link>
                      {!contract.active && org.can.activateContracts && (
                        <ActivateContract
                          org={org.slug}
                          app={app.slug}
                          env={env}
                          digest={contract.digest}
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Alert>
        <AlertTitle>Diff and compatibility come in Phase 4</AlertTitle>
        <AlertDescription>
          Comparing a candidate contract with the active one, and checking the installed features
          against it, is the compatibility work of Phase 4. Until then, activation checks each
          installation's requirements when it is next installed.
        </AlertDescription>
      </Alert>

      {org.can.registerContracts && (
        <Section
          title="Register a contract"
          description="Paste the bundle (adaptive contracts export) or choose its file. Nothing is activated."
        >
          <Form
            action={routes.contracts(org.slug, app.slug, env)}
            method="post"
            className="grid gap-3"
          >
            {({ errors, processing }) => (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="contract-file">Bundle file</Label>
                  <input
                    id="contract-file"
                    type="file"
                    accept="application/json,.json"
                    className="text-sm"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file !== undefined && file.size <= 1_048_576)
                        void file.text().then(setBundle);
                    }}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="contract-bundle">Bundle JSON</Label>
                  <Textarea
                    id="contract-bundle"
                    name="bundle"
                    required
                    rows={8}
                    className="font-mono text-xs"
                    value={bundle}
                    onChange={(event) => setBundle(event.target.value)}
                    aria-invalid={errors['bundle'] !== undefined}
                  />
                  <FieldError message={errors['bundle']} />
                </div>
                <Button
                  type="submit"
                  className="w-fit"
                  disabled={processing || bundle.trim() === ''}
                >
                  Register
                </Button>
              </>
            )}
          </Form>
        </Section>
      )}
    </AppLayout>
  );
}
