import { Form, Link } from '@inertiajs/react';
import { cn } from 'cn';
import { useState } from 'react';

import {
  Digest,
  Facts,
  FieldError,
  JsonView,
  PageHeader,
  RelativeTime,
  Section,
} from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatBytes, plural } from '@/lib/format.ts';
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
          <span className="flex flex-wrap items-baseline gap-x-3">
            <span className="font-mono tracking-[-0.03em]">{feature.slug}</span>
            <span className="font-mono text-graphite">r{draft.revision}</span>
          </span>
        }
        description="An immutable revision of the feature's source, addressed by its digest."
        meta={
          <>
            <Digest value={draft.sourceDigest} />
            <span className="text-graphite">
              {plural(draft.fileCount, 'file')}, {formatBytes(draft.sourceSize)}, pushed by{' '}
              {draft.author ?? 'unknown'} <RelativeTime value={draft.createdAt} />
            </span>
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
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="grid min-w-0 gap-6 xl:order-2">
          <Section
            title="Build"
            description="Compiles and tests this exact revision against an environment's active contract."
          >
            {!org.can.startBuilds ? (
              <p className="text-sm text-graphite">Engineers and owners start builds.</p>
            ) : buildable.length === 0 ? (
              <p className="text-sm text-graphite">No environment has an active contract yet.</p>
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

          {manifest !== null && (
            <Section
              title="Manifest template"
              description="feature.json: what the feature requires from the contract and which permissions it requests."
            >
              <Facts
                className="grid-cols-[minmax(6rem,max-content)_1fr]"
                items={[
                  ['Version', <code key="v">{textOr(manifest['version'], '—')}</code>],
                  ['Permissions', nameList(manifest['permissions'])],
                  ['Storage', textOr(manifest['storage'], 'none')],
                ]}
              />
              <div className="grid gap-3">
                {(
                  [
                    ['Requires', manifest['requires']],
                    ['UI', manifest['ui']],
                    ['Logic', manifest['logic']],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="grid gap-1">
                    <p className="text-xs font-semibold text-graphite">{label}</p>
                    <JsonView value={value ?? {}} className="max-h-64 overflow-auto" />
                  </div>
                ))}
              </div>
            </Section>
          )}
        </div>

        <Section title="Source" className="min-w-0 xl:order-1">
          <div className="grid gap-3 lg:grid-cols-[17rem_minmax(0,1fr)]">
            <nav aria-label="Files" className="grid min-w-0 content-start gap-px">
              {paths.map((path) => (
                <button
                  key={path}
                  type="button"
                  aria-current={path === selected ? 'true' : undefined}
                  onClick={() => setSelected(path)}
                  className={cn(
                    'flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[0.78rem] text-graphite hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none',
                    path === selected &&
                      'bg-sunken font-semibold text-ink shadow-[inset_2px_0_0_var(--color-ink)]',
                  )}
                >
                  <span className="truncate">{path}</span>
                  <span className="shrink-0 font-sans text-[0.7rem] font-normal text-graphite">
                    {kindOf(path)}
                  </span>
                </button>
              ))}
            </nav>
            <SourceView path={selected} text={text} />
          </div>
        </Section>
      </div>
    </AppLayout>
  );
}

export function SourceView({ path, text }: { path: string; text: string }) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return (
    <div className="min-w-0 overflow-x-auto rounded-md bg-code text-code-ink">
      <p className="border-b border-white/10 px-3 py-2 font-mono text-xs text-code-ink/70">
        {path}
      </p>
      <table
        className="my-2 font-mono text-[0.78rem] leading-relaxed"
        aria-label={`Contents of ${path}`}
      >
        <tbody>
          {lines.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- line numbers are the identity
            <tr key={index}>
              <td className="px-3 text-right text-code-ink/40 select-none">{index + 1}</td>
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
