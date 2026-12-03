import { router } from '@inertiajs/react';

import { Digest, PageHeader, Section } from '@/components/common.tsx';
import { DiffView } from '@/components/diff-view.tsx';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import type { AppRef, Feature, OrgContext } from '@/types/index.ts';

interface Side {
  revision: number;
  sourceDigest: string;
  files: Record<string, string>;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  feature: Feature;
  base: Side;
  compared: Side;
  revisions: number[];
}

export default function Diff({ org, app, feature, base, compared, revisions }: Props) {
  const go = (headRevision: number, baseRevision: number) =>
    router.visit(routes.diff(org.slug, app.slug, feature.slug, headRevision, baseRevision));
  return (
    <AppLayout
      org={org}
      app={app}
      title={`${feature.slug} r${base.revision}…r${compared.revision}`}
      crumbs={[
        { label: feature.slug, href: routes.feature(org.slug, app.slug, feature.slug) },
        {
          label: `r${compared.revision}`,
          href: routes.draft(org.slug, app.slug, feature.slug, compared.revision),
        },
        { label: 'Diff' },
      ]}
    >
      <PageHeader
        title="Compare revisions"
        description="Line diff of the two source bundles, computed in your browser."
      />
      <Section title="Revisions">
        <div className="flex flex-wrap items-end gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="diff-base">Base</Label>
            <NativeSelect
              id="diff-base"
              value={base.revision}
              onChange={(event) => go(compared.revision, Number(event.target.value))}
              className="w-32"
            >
              {revisions.map((revision) => (
                <option key={revision} value={revision}>
                  r{revision}
                </option>
              ))}
            </NativeSelect>
            <Digest value={base.sourceDigest} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="diff-head">Compared</Label>
            <NativeSelect
              id="diff-head"
              value={compared.revision}
              onChange={(event) => go(Number(event.target.value), base.revision)}
              className="w-32"
            >
              {revisions.map((revision) => (
                <option key={revision} value={revision}>
                  r{revision}
                </option>
              ))}
            </NativeSelect>
            <Digest value={compared.sourceDigest} />
          </div>
        </div>
      </Section>
      <DiffView base={base.files} head={compared.files} />
    </AppLayout>
  );
}
