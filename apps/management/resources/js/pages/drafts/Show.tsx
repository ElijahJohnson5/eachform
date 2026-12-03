import { Form, Link } from '@inertiajs/react';
import { cn } from 'cn';
import { useState } from 'react';

import { Digest, Facts, FieldError, JsonView, PageHeader, Section } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatBytes, formatTime } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { AppRef, BuildTarget, Feature, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  feature: Feature;
  draft: {
    revision: number;
    sourceDigest: string;
    fileCount: number;
    sourceSize: number;
    author: string | null;
    createdAt: string;
  };
  files: Record<string, string>;
  manifest: Record<string, unknown> | null;
  revisions: number[];
  environments: BuildTarget[];
}

/** What each part of a feature is, by where it lives in the source (contracts §2). */
function kindOf(path: string): string {
  if (path === 'feature.json') return 'manifest';
  if (path.startsWith('ui/')) return 'UI tree';
  if (path.startsWith('hooks/')) return 'logic';
  if (path.startsWith('tests/')) return 'tests';
  if (path.startsWith('storage')) return 'storage';
  return 'other';
}

export default function Show({
  org,
  app,
  feature,
  draft,
  files,
  manifest,
  revisions,
  environments,
}: Props) {
  const paths = Object.keys(files).toSorted();
  const [selected, setSelected] = useState(
    paths.includes('feature.json') ? 'feature.json' : (paths[0] ?? ''),
  );
  const text = files[selected] ?? '';
  const buildable = environments.filter((environment) => environment.hasActiveContract);
  const previous = revisions.find((revision) => revision < draft.revision);

  return (
    <AppLayout
      org={org}
      app={app}
      title={`${feature.slug} r${draft.revision}`}
      crumbs={[
        { label: feature.slug, href: routes.feature(org.slug, app.slug, feature.slug) },
        { label: `r${draft.revision}` },
      ]}
    >
      <PageHeader
        title={
          <>
            <span className="font-mono">{feature.slug}</span> revision {draft.revision}
          </>
        }
        actions={
          <>
            {previous !== undefined && (
              <Button asChild variant="outline" size="sm">
                <Link
                  href={routes.diff(org.slug, app.slug, feature.slug, draft.revision, previous)}
                >
                  Diff with r{previous}
                </Link>
              </Button>
            )}
            <Button asChild variant="outline" size="sm">
              <Link href={routes.draftPreview(org.slug, app.slug, feature.slug, draft.revision)}>
                Preview
              </Link>
            </Button>
          </>
        }
      />
      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Draft">
          <Facts
            items={[
              ['Source digest', <Digest key="d" value={draft.sourceDigest} />],
              ['Files', `${draft.fileCount} (${formatBytes(draft.sourceSize)})`],
              ['Author', draft.author ?? '—'],
              ['Pushed', formatTime(draft.createdAt)],
            ]}
          />
        </Section>
        <Section
          title="Build"
          description="Compiles and tests this exact revision against an environment's active contract."
        >
          {!org.can.startBuilds ? (
            <p className="text-sm text-muted-foreground">Engineers and owners start builds.</p>
          ) : buildable.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No environment has an active contract yet.
            </p>
          ) : (
            <Form
              action={routes.draftBuilds(org.slug, app.slug, feature.slug, draft.revision)}
              method="post"
              className="grid gap-2"
            >
              {({ errors, processing }) => (
                <>
                  <div className="flex items-end gap-2">
                    <div className="grid gap-1.5">
                      <Label htmlFor="build-env">Environment</Label>
                      <NativeSelect id="build-env" name="environment" className="w-48">
                        {buildable.map((environment) => (
                          <option key={environment.name} value={environment.name}>
                            {environment.name}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                    <Button type="submit" disabled={processing}>
                      Start build
                    </Button>
                  </div>
                  <FieldError message={errors['environment']} />
                </>
              )}
            </Form>
          )}
        </Section>
      </div>

      {manifest !== null && (
        <Section
          title="Manifest template"
          description="feature.json: what the feature requires from the contract and which permissions it requests."
        >
          <Facts
            items={[
              ['Version', textOr(manifest['version'], '—')],
              ['Requires', <JsonView key="r" value={manifest['requires'] ?? {}} />],
              ['Permissions', nameList(manifest['permissions'])],
              ['UI', <JsonView key="u" value={manifest['ui'] ?? {}} />],
              ['Logic', <JsonView key="l" value={manifest['logic'] ?? {}} />],
              ['Storage', textOr(manifest['storage'], 'none')],
            ]}
          />
        </Section>
      )}

      <Section title="Source">
        <div className="grid gap-3 md:grid-cols-[18rem_1fr]">
          <nav aria-label="Files" className="grid content-start gap-0.5">
            {paths.map((path) => (
              <button
                key={path}
                type="button"
                aria-current={path === selected ? 'true' : undefined}
                onClick={() => setSelected(path)}
                className={cn(
                  'flex items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-xs hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                  path === selected && 'bg-muted font-medium',
                )}
              >
                <span className="truncate">{path}</span>
                <span className="shrink-0 text-[10px] text-muted-foreground">{kindOf(path)}</span>
              </button>
            ))}
          </nav>
          <SourceView path={selected} text={text} />
        </div>
      </Section>
    </AppLayout>
  );
}

export function SourceView({ path, text }: { path: string; text: string }) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return (
    <div className="min-w-0 overflow-x-auto rounded-lg bg-muted">
      <p className="border-b px-3 py-1.5 font-mono text-xs text-muted-foreground">{path}</p>
      <table className="font-mono text-xs" aria-label={`Contents of ${path}`}>
        <tbody>
          {lines.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- line numbers are the identity
            <tr key={index}>
              <td className="px-3 text-right text-muted-foreground select-none">{index + 1}</td>
              <td className="pr-3 whitespace-pre">{line}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function nameList(value: unknown): string {
  const list = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  return list.length === 0 ? 'none' : list.join(', ');
}
