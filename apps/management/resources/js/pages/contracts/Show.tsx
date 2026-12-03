import { ChevronRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { ActivateContract } from '@/components/activate-contract.tsx';
import {
  CodeBlock,
  Digest,
  EmptyState,
  PageHeader,
  RelativeTime,
  Section,
  StateLabel,
} from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import { AppLayout } from '@/layouts/app-layout.tsx';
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

const KINDS = ['slots', 'resources', 'actions', 'hooks', 'components'] as const;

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
        title="Contract catalog"
        description="What this snapshot lets features use, with each schema and an example value."
        meta={
          <>
            {contract.active ? (
              <StateLabel tone="ok">active in {env}</StateLabel>
            ) : (
              <StateLabel tone="idle">inactive</StateLabel>
            )}
            <Digest value={contract.digest} />
            <span className="text-graphite">
              protocol v{bundle.protocolVersion}, {bundle.appId}/{bundle.environment}, registered{' '}
              <RelativeTime value={contract.registeredAt} />
            </span>
          </>
        }
        actions={
          !contract.active && org.can.activateContracts ? (
            <ActivateContract org={org.slug} app={app.slug} env={env} digest={contract.digest} />
          ) : undefined
        }
      />

      <div className="grid items-start gap-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Catalog" className="grid gap-px lg:sticky lg:top-20">
          {[...KINDS, 'permissions' as const].map((kind) => (
            <a
              key={kind}
              href={`#${kind}`}
              className="flex items-center justify-between rounded-md px-2.5 py-1.5 text-sm text-graphite capitalize hover:bg-sunken hover:text-ink"
            >
              {kind}
              <span className="font-mono text-xs">{Object.keys(bundle[kind]).length}</span>
            </a>
          ))}
        </nav>

        <div className="grid min-w-0 gap-6">
          <Catalog
            id="slots"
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
            id="resources"
            title="Resources"
            description="Read-only data a panel can bind (data.<key> from a resource source)."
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
            id="actions"
            title="Actions"
            description="Host operations a form's thenAction or a button calls. The host authorizes, validates and audits each call."
            entries={bundle.actions}
            render={(name, action) => (
              <>
                <SchemaExample
                  label="Input"
                  schemaKey={action.input}
                  schema={schema(action.input)}
                />
                <SchemaExample
                  label="Output"
                  schemaKey={action.output}
                  schema={schema(action.output)}
                />
                <CodeBlock
                  code={JSON.stringify(
                    { name, input: exampleOf(schema(action.input) ?? {}) },
                    null,
                    2,
                  )}
                />
              </>
            )}
          />
          <Catalog
            id="hooks"
            title="Hooks"
            description="Guards a feature can add to host operations. All enabled guards must allow."
            entries={bundle.hooks}
            render={(_, hook) => (
              <>
                <p className="text-sm text-graphite">
                  Mode <code className="text-ink">{hook.mode}</code>, failure policy{' '}
                  <code className="text-ink">{hook.failurePolicy}</code>, deadline{' '}
                  <code className="text-ink">{hook.deadlineMs} ms</code>
                </p>
                <SchemaExample label="Input" schemaKey={hook.input} schema={schema(hook.input)} />
              </>
            )}
          />
          <Catalog
            id="components"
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
            id="permissions"
            title="Permissions"
            description="What installations grant. A feature requests these; a publisher grants a subset per tenant."
            className="scroll-mt-20"
          >
            {Object.keys(bundle.permissions).length === 0 ? (
              <EmptyState title="None declared" />
            ) : (
              <dl className="grid divide-y divide-rule/70 text-sm">
                {Object.entries(bundle.permissions).map(([name, permission]) => (
                  <div key={name} className="grid gap-x-6 gap-y-0.5 py-2 sm:grid-cols-[16rem_1fr]">
                    <dt>
                      <code className="font-semibold">{name}</code>
                    </dt>
                    <dd className="text-graphite">{permission.description}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Section>
        </div>
      </div>
    </AppLayout>
  );
}

function Catalog({
  id,
  title,
  description,
  entries,
  render,
}: {
  id: string;
  title: string;
  description: string;
  entries: Record<string, Operation>;
  render: (name: string, entry: Operation) => ReactNode;
}) {
  const names = Object.keys(entries).toSorted();
  return (
    <Section id={id} title={title} description={description} className="scroll-mt-20">
      {names.length === 0 ? (
        <EmptyState title={`No ${title.toLowerCase()}`} />
      ) : (
        <div className="grid divide-y divide-rule/70 border-y border-rule/70">
          {names.map((name) => {
            const entry = entries[name];
            return (
              <details key={name} className="group">
                <summary className="flex cursor-pointer list-none items-start gap-3 py-2.5 [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    className="mt-0.5 size-4 shrink-0 text-graphite transition-transform group-open:rotate-90"
                    aria-hidden
                  />
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <code className="text-sm font-semibold">{name}</code>
                      <Badge variant="outline" className="font-mono">
                        {entry.version}
                      </Badge>
                      {(entry.permissions ?? []).map((permission) => (
                        <Badge key={permission} variant="secondary" className="font-mono">
                          {permission}
                        </Badge>
                      ))}
                    </span>
                    <span className="text-sm text-graphite">{entry.description}</span>
                  </span>
                </summary>
                <div className="grid gap-3 pb-4 pl-7">{render(name, entry)}</div>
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
    <div className="grid gap-1.5">
      <p className="text-xs font-semibold text-graphite">
        {label}: <code className="text-ink">{schemaKey}</code>
      </p>
      {schema === undefined ? (
        <p className="text-sm text-halted">Schema missing from the bundle.</p>
      ) : (
        <div className="grid gap-2 xl:grid-cols-2">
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
