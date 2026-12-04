import { Form, Link } from '@inertiajs/react';
import { InfoIcon } from 'lucide-react';
import { useState } from 'react';

import { ActivateContract } from '@/components/activate-contract.tsx';
import {
  Digest,
  EmptyState,
  FieldError,
  PageHeader,
  RelativeTime,
  Section,
  StateLabel,
} from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { plural } from '@/lib/format.ts';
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
        description="Immutable snapshots of what the host offers features: slots, resources, actions, hooks, components and permissions. Builds and installations check against the active one."
        meta={<span className="text-graphite">{plural(contracts.length, 'snapshot')}</span>}
      />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <div className="grid min-w-0 gap-6">
          <Section title="Registered snapshots">
            {contracts.length === 0 ? (
              <EmptyState title="No contract registered">
                Export the host contract in CI and push it, or paste it here.
              </EmptyState>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Digest</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Protocol</TableHead>
                    <TableHead>Registered</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {contracts.map((contract) => (
                    <TableRow
                      key={contract.id}
                      className={contract.active ? 'bg-synced-soft/40' : undefined}
                    >
                      <TableCell>
                        <Digest value={contract.digest} />
                      </TableCell>
                      <TableCell>
                        {contract.active ? (
                          <StateLabel tone="ok">active</StateLabel>
                        ) : (
                          <StateLabel tone="idle">inactive</StateLabel>
                        )}
                      </TableCell>
                      <TableCell className="font-mono">v{contract.protocolVersion}</TableCell>
                      <TableCell className="text-sm">
                        <RelativeTime value={contract.registeredAt} />
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-3">
                          {!contract.active && org.can.activateContracts && (
                            <ActivateContract
                              org={org.slug}
                              app={app.slug}
                              env={env}
                              digest={contract.digest}
                            />
                          )}
                          <Link
                            href={routes.contract(org.slug, app.slug, env, contract.digest)}
                            className="text-sm font-semibold hover:underline hover:underline-offset-4"
                          >
                            View catalog
                          </Link>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Alert>
            <InfoIcon />
            <AlertTitle>Diff and compatibility come in Phase 4</AlertTitle>
            <AlertDescription>
              Comparing a candidate contract with the active one, and checking the installed
              features against it, is the compatibility work of Phase 4. Until then, activation
              checks each installation's requirements when it is next installed.
            </AlertDescription>
          </Alert>
        </div>

        {org.can.registerContracts && (
          <Section
            title="Register a contract"
            description="Paste the contract bundle exported by your host backend or choose its file. Activate the bundle after registering it."
          >
            <Form
              action={routes.contracts(org.slug, app.slug, env)}
              method="post"
              className="grid gap-4"
            >
              {({ errors, processing }) => (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor="contract-file">Bundle file</Label>
                    <input
                      id="contract-file"
                      type="file"
                      accept="application/json,.json"
                      className="text-sm text-graphite file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-rule-strong file:bg-surface file:px-2.5 file:py-1 file:text-sm file:font-semibold file:text-ink hover:file:bg-sunken"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file !== undefined && file.size <= 1_048_576)
                          void file.text().then(setBundle);
                      }}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="contract-bundle">Bundle JSON</Label>
                    <Textarea
                      id="contract-bundle"
                      name="bundle"
                      required
                      rows={10}
                      spellCheck={false}
                      className="font-mono text-xs"
                      placeholder='{ "protocolVersion": 1, "appId": "…" }'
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
                    Register contract
                  </Button>
                </>
              )}
            </Form>
          </Section>
        )}
      </div>
    </AppLayout>
  );
}
