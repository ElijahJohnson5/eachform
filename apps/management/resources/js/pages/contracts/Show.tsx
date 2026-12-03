import type { ReactNode } from 'react';

import { ActivateContract } from '@/components/activate-contract.tsx';
import { CodeBlock, Digest, EmptyState, Facts, PageHeader, Section } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatTime } from '@/lib/format.ts';
import { exampleOf } from '@/lib/preview.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';

import type { ContractSummary } from './Index.tsx';

type Schemas = Record<string, Record<string, unknown>>;

interface Operation {
  version: string;
  description: string;
  input?: string;
  output?: string;
  context?: string;
  props?: string;
  mode?: string;
  failurePolicy?: string;
  deadlineMs?: number;
  permissions?: string[];
}

interface Bundle {
  protocolVersion: number;
  appId: string;
  environment: string;
  schemas: Schemas;
  permissions: Record<string, { description: string }>;
  slots: Record<string, Operation>;
  resources: Record<string, Operation>;
  actions: Record<string, Operation>;
  hooks: Record<string, Operation>;
  components: Record<string, Operation>;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  contract: ContractSummary;
  bundle: Bundle;
}

export default function Show({ org, app, environment, contract, bundle }: Props) {
  const env = environment.name;
  const schema = (key: string | undefined) => (key === undefined ? undefined : bundle.schemas[key]);
  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Contract"
      crumbs={[
        { label: 'Contracts', href: routes.contracts(org.slug, app.slug, env) },
        { label: contract.digest.slice(7, 19) },
      ]}
    >
      <PageHeader
        title={
          <>
            Contract{' '}
            {contract.active ? (
              <Badge variant="success">active</Badge>
            ) : (
              <Badge variant="secondary">inactive</Badge>
            )}
          </>
        }
        actions={
          !contract.active && org.can.activateContracts ? (
            <ActivateContract org={org.slug} app={app.slug} env={env} digest={contract.digest} />
          ) : undefined
        }
      />
      <Section title="Snapshot">
        <Facts
          items={[
            ['Digest', <Digest key="d" value={contract.digest} full />],
            ['Protocol', bundle.protocolVersion],
            ['App / environment', `${bundle.appId} / ${bundle.environment}`],
            ['Registered', formatTime(contract.registeredAt)],
          ]}
        />
      </Section>

      <Catalog
        title="Slots"
        description="Places in the host UI a feature panel can render into. The context is a hint the host re-checks."
        entries={bundle.slots}
        render={(name, slot) => (
          <>
            <SchemaExample
              label="Slot context"
              schemaKey={slot.context}
              schema={schema(slot.context)}
            />
            <CodeBlock
              code={`<FeatureSlot name="${name}" context={${JSON.stringify(exampleOf(schema(slot.context) ?? {}))}} />`}
            />
          </>
        )}
      />
      <Catalog
        title="Resources"
        description="Read-only data a panel can bind (`data.<key>` from a resource source)."
        entries={bundle.resources}
        render={(name, resource) => (
          <>
            <SchemaExample
              label="Input"
              schemaKey={resource.input}
              schema={schema(resource.input)}
            />
            <SchemaExample
              label="Output"
              schemaKey={resource.output}
              schema={schema(resource.output)}
            />
            <CodeBlock
              code={JSON.stringify(
                { resource: name, input: exampleOf(schema(resource.input) ?? {}) },
                null,
                2,
              )}
            />
          </>
        )}
      />
      <Catalog
        title="Actions"
        description="Host operations a form's thenAction or a button calls. The host authorizes, validates and audits each call."
        entries={bundle.actions}
        render={(name, action) => (
          <>
            <SchemaExample label="Input" schemaKey={action.input} schema={schema(action.input)} />
            <SchemaExample
              label="Output"
              schemaKey={action.output}
              schema={schema(action.output)}
            />
            <CodeBlock
              code={JSON.stringify({ name, input: exampleOf(schema(action.input) ?? {}) }, null, 2)}
            />
          </>
        )}
      />
      <Catalog
        title="Hooks"
        description="Guards a feature can add to host operations. All enabled guards must allow."
        entries={bundle.hooks}
        render={(_, hook) => (
          <>
            <p className="text-xs text-muted-foreground">
              Mode {hook.mode}, failure policy {hook.failurePolicy}, deadline {hook.deadlineMs} ms
            </p>
            <SchemaExample label="Input" schemaKey={hook.input} schema={schema(hook.input)} />
          </>
        )}
      />
      <Catalog
        title="Components"
        description="The host's component catalog the renderer maps UI nodes to."
        entries={bundle.components}
        render={(_, component) => (
          <SchemaExample
            label="Props"
            schemaKey={component.props}
            schema={schema(component.props)}
          />
        )}
      />
      <Section
        title="Permissions"
        description="What installations grant. A feature requests these; a publisher grants a subset per tenant."
      >
        {Object.keys(bundle.permissions).length === 0 ? (
          <EmptyState title="None declared" />
        ) : (
          <dl className="grid gap-2 text-sm">
            {Object.entries(bundle.permissions).map(([name, permission]) => (
              <div key={name}>
                <dt className="font-mono">{name}</dt>
                <dd className="text-muted-foreground">{permission.description}</dd>
              </div>
            ))}
          </dl>
        )}
      </Section>
    </AppLayout>
  );
}

function Catalog({
  title,
  description,
  entries,
  render,
}: {
  title: string;
  description: string;
  entries: Record<string, Operation>;
  render: (name: string, entry: Operation) => ReactNode;
}) {
  const names = Object.keys(entries).toSorted();
  return (
    <Section title={`${title} (${names.length})`} description={description}>
      {names.length === 0 ? (
        <EmptyState title={`No ${title.toLowerCase()}`} />
      ) : (
        <div className="grid gap-3">
          {names.map((name) => {
            const entry = entries[name];
            return (
              <details key={name} className="rounded-lg p-3 ring-1 ring-foreground/10">
                <summary className="cursor-pointer">
                  <span className="font-mono text-sm font-medium">{name}</span>{' '}
                  <Badge variant="outline">{entry.version}</Badge>{' '}
                  {(entry.permissions ?? []).map((permission) => (
                    <Badge key={permission} variant="secondary" className="ml-1">
                      {permission}
                    </Badge>
                  ))}
                  <p className="mt-1 text-sm text-muted-foreground">{entry.description}</p>
                </summary>
                <div className="mt-3 grid gap-3">{render(name, entry)}</div>
              </details>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function SchemaExample({
  label,
  schemaKey,
  schema,
}: {
  label: string;
  schemaKey: string | undefined;
  schema: Record<string, unknown> | undefined;
}) {
  if (schemaKey === undefined) return null;
  return (
    <div className="grid gap-1">
      <p className="text-xs font-medium text-muted-foreground">
        {label}: <span className="font-mono">{schemaKey}</span>
      </p>
      {schema === undefined ? (
        <p className="text-sm text-destructive">Schema missing from the bundle.</p>
      ) : (
        <div className="grid gap-2 lg:grid-cols-2">
          <CodeBlock code={JSON.stringify(schema, null, 2)} className="max-h-72 overflow-auto" />
          <CodeBlock
            code={JSON.stringify(exampleOf(schema), null, 2)}
            className="max-h-72 overflow-auto"
          />
        </div>
      )}
    </div>
  );
}
