import type { EachformErrorEvent, JsonObject, JsonValue, UiTree } from '@eachform/react';
import { router, usePage } from '@inertiajs/react';
import { ChevronRightIcon, FlaskConicalIcon } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';

import { Digest, EmptyState, JsonView, keyed, PageHeader, Section } from '@/components/common.tsx';
import { PreviewSurface } from '@/components/preview/preview-surface.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { NativeSelect, Textarea } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import {
  acceptanceFixtures,
  createSimulatedClient,
  defaultFixture,
  FixtureStore,
  isJson,
  panelIdOf,
} from '@/lib/preview.ts';
import type {
  FixtureContract,
  PanelFixture,
  PreviewPanelSpec,
  SimulatedCall,
} from '@/lib/preview.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  feature: string;
  source: {
    kind: 'draft' | 'artifact';
    revision: number | null;
    digest: string;
    version: string | null;
  };
  panels: { slot: string; path: string; tree: UiTree | null }[];
  storage: unknown;
  acceptance: unknown;
  environments: string[];
  environment: string | null;
  contract: (FixtureContract & { digest: string; actions: Record<string, unknown> }) | null;
}

const NO_CONTEXT: JsonObject = {};

interface FixtureCheck {
  ok: boolean;
  issues: { target: 'resource' | 'slot'; name: string; path: string; message: string }[];
}

interface LoggedCall extends SimulatedCall {
  readonly id: number;
  readonly panelId: string;
}

export default function Show({
  org,
  app,
  feature,
  source,
  panels,
  storage,
  acceptance,
  environments,
  environment,
  contract,
}: Props) {
  const specs = useMemo<PreviewPanelSpec[]>(
    () =>
      panels.flatMap((panel) =>
        panel.tree === null
          ? []
          : [{ feature, panelId: panelIdOf(panel.path), slot: panel.slot, tree: panel.tree }],
      ),
    [panels, feature],
  );
  const fromAcceptance = useMemo(() => acceptanceFixtures(acceptance), [acceptance]);
  const initial = useCallback(
    (choice: string): Record<string, PanelFixture> =>
      Object.fromEntries(
        specs.map((spec) => {
          const named = fromAcceptance.find(
            (entry) => entry.name === choice && entry.slot === spec.slot,
          );
          const defaults = defaultFixture(spec.tree, spec.slot, contract);
          const fixture: PanelFixture =
            named === undefined
              ? defaults
              : { slotContext: named.slotContext, data: named.data ?? defaults.data };
          return [spec.panelId, fixture];
        }),
      ),
    [specs, fromAcceptance, contract],
  );

  const firstChoice = fromAcceptance[0]?.name ?? 'default';
  const [choice, setChoice] = useState(firstChoice);
  // The applied fixtures render the page; the store is what the simulated clients read while a
  // submit runs (a form's simulated save writes to it), touched only in event handlers.
  const [applied, setApplied] = useState<Record<string, PanelFixture>>(() => initial(firstChoice));
  const [store] = useState(() => new FixtureStore(applied));
  // A new `version` remounts the preview surfaces, so every slot fetches the applied fixtures.
  const [version, setVersion] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => texts(applied));
  const [parseErrors, setParseErrors] = useState<Record<string, string>>({});
  const [calls, setCalls] = useState<LoggedCall[]>([]);
  const [renderErrors, setRenderErrors] = useState<string[]>([]);
  const flashed = usePage().flash['fixtureCheck'];
  const check = isFixtureCheck(flashed) ? flashed : undefined;

  const show = (next: Record<string, PanelFixture>) => {
    store.replace(next);
    setApplied(next);
    setVersion((current) => current + 1);
  };

  const reset = (next: string) => {
    const fixtures = initial(next);
    setChoice(next);
    setDrafts(texts(fixtures));
    setParseErrors({});
    show(fixtures);
  };

  const apply = (panelId: string) => {
    const parsed = parseFixture(drafts[panelId] ?? '');
    if (typeof parsed === 'string') {
      setParseErrors((current) => ({ ...current, [panelId]: parsed }));
      return;
    }
    setParseErrors((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== panelId)),
    );
    show({ ...store.get(), [panelId]: parsed });
  };

  const checkAgainstContract = () => {
    if (environment === null) return;
    const resources: Record<string, JsonValue> = {};
    const slots: Record<string, JsonValue> = {};
    for (const spec of specs) {
      const fixture = store.get()[spec.panelId];
      if (fixture === undefined) continue;
      slots[spec.slot] = fixture.slotContext;
      for (const [key, sourceSpec] of Object.entries(spec.tree.data ?? {})) {
        const value = fixture.data[key];
        if (sourceSpec !== undefined && 'resource' in sourceSpec && value !== undefined) {
          resources[sourceSpec.resource] = value;
        }
      }
    }
    // As JSON text: the server parses it strictly and bounded, then checks it against the
    // contract's schemas.
    router.post(
      routes.fixtureChecks(org.slug, app.slug, environment),
      { resources: JSON.stringify(resources), slots: JSON.stringify(slots) },
      { preserveState: true, preserveScroll: true },
    );
  };

  const clients = useMemo(
    () =>
      Object.fromEntries(
        specs.map((spec) => [
          spec.panelId,
          createSimulatedClient({
            panels: [spec],
            fixtures: () => store.get(),
            onCall: (call) =>
              setCalls((current) =>
                [{ ...call, id: current.length + 1, panelId: spec.panelId }, ...current].slice(
                  0,
                  50,
                ),
              ),
            saveRecord: (panelId, key, record) =>
              setDrafts(texts(store.saveRecord(panelId, key, record))),
          }),
        ]),
      ),
    [specs, store],
  );
  const onError = useCallback(
    (event: EachformErrorEvent) =>
      setRenderErrors((current) => [`${event.kind}: ${event.message}`, ...current].slice(0, 10)),
    [],
  );

  const title =
    source.kind === 'draft'
      ? `${feature} r${source.revision}`
      : `${feature} ${source.version ?? ''}`;
  const sourceHref =
    source.kind === 'draft' && source.revision !== null
      ? routes.draft(org.slug, app.slug, feature, source.revision)
      : routes.feature(org.slug, app.slug, feature);

  return (
    <AppLayout
      org={org}
      app={app}
      title={`Preview ${title}`}
      crumbs={[
        { label: feature, href: routes.feature(org.slug, app.slug, feature) },
        {
          label: source.kind === 'draft' ? `r${source.revision}` : (source.version ?? 'artifact'),
          href: sourceHref,
        },
        { label: 'Preview' },
      ]}
    >
      <PageHeader
        title={`Preview of ${title}`}
        description={
          <>
            {source.kind === 'draft' ? 'Draft source' : 'Built artifact'}{' '}
            <Digest value={source.digest} />, rendered with the same renderer as production against
            synthetic data.
          </>
        }
        actions={
          <div className="flex items-end gap-2">
            <Label htmlFor="preview-env" className="pb-2">
              Contract of
            </Label>
            <NativeSelect
              id="preview-env"
              value={environment ?? ''}
              className="w-40"
              onChange={(event) =>
                router.visit(
                  source.kind === 'draft' && source.revision !== null
                    ? routes.draftPreview(
                        org.slug,
                        app.slug,
                        feature,
                        source.revision,
                        event.target.value,
                      )
                    : routes.artifactPreview(org.slug, app.slug, source.digest, event.target.value),
                )
              }
            >
              {environment === null && <option value="">none</option>}
              {environments.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </NativeSelect>
          </div>
        }
      />

      <Alert variant="warning">
        <FlaskConicalIcon />
        <AlertTitle>Simulated: nothing here reaches a host</AlertTitle>
        <AlertDescription>
          Panels render in an isolated container with fixture data only. Saving a form or pressing a
          button records the record write and host action call that would happen below; no host is
          called and no live data is read.
        </AlertDescription>
      </Alert>

      {specs.length === 0 ? (
        <EmptyState title="No UI trees to preview">
          The manifest's "ui" names no tree that parses.
        </EmptyState>
      ) : (
        <>
          <Section
            title="Fixtures"
            actions={
              <>
                <NativeSelect
                  aria-label="Fixture set"
                  value={choice}
                  onChange={(event) => reset(event.target.value)}
                  className="w-56"
                >
                  <option value="default">Defaults from contract schemas</option>
                  {[...new Set(fromAcceptance.map((entry) => entry.name))].map((name) => (
                    <option key={name} value={name}>
                      tests/acceptance.json: {name}
                    </option>
                  ))}
                </NativeSelect>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={environment === null || contract === null}
                  onClick={checkAgainstContract}
                >
                  Check against contract
                </Button>
              </>
            }
            description={
              contract === null
                ? 'No active contract in this environment: fixtures cannot be checked or defaulted from schemas.'
                : 'Edit the slot context and data per panel, then apply. Resource data is checked against the contract’s output schemas.'
            }
          >
            {check !== undefined && (
              <output className="block rounded-md border border-rule bg-sunken/60 p-3 text-sm">
                {check.ok ? (
                  <Badge variant="success">Fixtures match the contract</Badge>
                ) : (
                  <ul className="grid gap-1">
                    {keyed(
                      check.issues,
                      (issue) => `${issue.target}:${issue.name}:${issue.path}`,
                    ).map(({ key, item: issue }) => (
                      <li key={key}>
                        <Badge variant="destructive">{issue.target}</Badge>{' '}
                        <code>{issue.name}</code>
                        {issue.path !== '' && (
                          <code className="text-graphite"> {issue.path}</code>
                        )}:{' '}
                        {issue.message}
                      </li>
                    ))}
                  </ul>
                )}
              </output>
            )}
          </Section>

          {specs.map((spec) => (
            <Section
              key={spec.panelId}
              title={<span className="font-mono">{spec.panelId}</span>}
              actions={<code className="text-sm text-graphite">{spec.slot}</code>}
            >
              <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
                <div className="grid content-start gap-2">
                  <p className="flex items-center gap-2 text-sm font-semibold">
                    Rendered
                    <span className="rounded-sm bg-drift-soft px-1.5 text-[0.7rem] font-semibold text-drift">
                      simulated
                    </span>
                  </p>
                  <div className="rounded-lg bg-[repeating-linear-gradient(135deg,var(--color-sunken)_0_8px,transparent_8px_16px)] p-3">
                    <PreviewSurface
                      key={version}
                      client={clients[spec.panelId]}
                      slot={spec.slot}
                      slotContext={applied[spec.panelId]?.slotContext ?? NO_CONTEXT}
                      onError={onError}
                    />
                  </div>
                </div>
                <div className="grid content-start gap-2">
                  <Label htmlFor={`fixture-${spec.panelId}`}>Fixture (slotContext and data)</Label>
                  <Textarea
                    id={`fixture-${spec.panelId}`}
                    rows={16}
                    className="bg-code font-mono text-xs leading-relaxed text-code-ink"
                    spellCheck={false}
                    value={drafts[spec.panelId] ?? ''}
                    onChange={(event) =>
                      setDrafts((current) => ({ ...current, [spec.panelId]: event.target.value }))
                    }
                    aria-invalid={parseErrors[spec.panelId] !== undefined}
                  />
                  {parseErrors[spec.panelId] !== undefined && (
                    <p role="alert" className="text-sm text-halted">
                      {parseErrors[spec.panelId]}
                    </p>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    className="w-fit"
                    onClick={() => apply(spec.panelId)}
                  >
                    Apply fixture
                  </Button>
                </div>
              </div>
            </Section>
          ))}

          <Section
            title="Simulated calls"
            description="What the host SDK would do for each submit or button press, newest first."
          >
            {calls.length === 0 ? (
              <EmptyState title="Nothing submitted yet">
                Submit a form or press a button in a panel.
              </EmptyState>
            ) : (
              <ol className="grid divide-y divide-rule/70 border-y border-rule/70">
                {calls.map((call) => (
                  <li key={call.id} className="grid gap-2 py-3 text-sm">
                    <p>
                      <Badge variant="outline">{call.trigger.kind}</Badge>{' '}
                      <code>{call.trigger.id}</code> in <code>{call.panelId}</code>
                    </p>
                    {call.record !== undefined && (
                      <div>
                        <p className="text-xs text-graphite">
                          Would write record <code>{call.record.collection}</code>/
                          <code>{JSON.stringify(call.record.id)}</code> (expected version{' '}
                          {JSON.stringify(call.record.expectedVersion ?? null)})
                        </p>
                        <JsonView value={call.record.values} />
                      </div>
                    )}
                    {call.action !== undefined && (
                      <div>
                        <p className="text-xs text-graphite">
                          Would call host action <code>{call.action.name}</code>
                          {contract !== null && !(call.action.name in contract.actions) && (
                            <Badge variant="warning" className="ml-1">
                              not in the active contract
                            </Badge>
                          )}
                        </p>
                        <JsonView value={call.action.input} />
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </Section>

          {renderErrors.length > 0 && (
            <Section title="Renderer reports" description="What a host's onError would receive.">
              <ul className="grid gap-1 font-mono text-xs">
                {renderErrors.map((message, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- newest first
                  <li key={index}>{message}</li>
                ))}
              </ul>
            </Section>
          )}

          {storage !== null && storage !== undefined && (
            <Section
              title="Storage declaration"
              description="The collections this feature's records live in, and their schemas."
            >
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    className="size-4 text-graphite transition-transform group-open:rotate-90"
                    aria-hidden
                  />
                  Show storage.json
                </summary>
                <JsonView value={storage} className="mt-2" />
              </details>
            </Section>
          )}
        </>
      )}
    </AppLayout>
  );
}

function texts(fixtures: Record<string, PanelFixture>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fixtures).map(([panelId, fixture]) => [
      panelId,
      JSON.stringify(fixture, null, 2),
    ]),
  );
}

/** A fixture from the editor, or the reason it is not one. */
function parseFixture(text: string): PanelFixture | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return error instanceof Error ? error.message : 'Not JSON.';
  }
  if (!isJson(value) || !isJsonObject(value)) return 'A fixture is a JSON object.';
  const { slotContext, data } = value;
  if (!isJsonObject(slotContext)) return '"slotContext" must be an object.';
  if (!isJsonObject(data)) return '"data" must be an object.';
  return { slotContext, data };
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFixtureCheck(value: unknown): value is FixtureCheck {
  if (typeof value !== 'object' || value === null || !('ok' in value) || !('issues' in value))
    return false;
  return typeof value.ok === 'boolean' && Array.isArray(value.issues);
}
