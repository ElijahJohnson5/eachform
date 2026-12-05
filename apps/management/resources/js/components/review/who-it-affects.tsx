import type { ReactNode } from 'react';

import { Section } from '@/components/common.tsx';
import { TechnicalDetails } from '@/components/status.tsx';
import { capitalize, humanize, list, permissionPhrase } from '@/lib/vocabulary.ts';
import type { Vocabulary } from '@/types/index.ts';
import type { ReviewFacts } from '@/types/review.ts';

const OPERATIONS: Record<string, string> = {
  read: 'open',
  list: 'list',
  create: 'add',
  update: 'edit',
  transition: 'move along',
};

function roles(audience: string[] | null): string {
  return audience === null || audience.length === 0
    ? 'everyone your app lets in'
    : list(audience.map((role) => humanize(role).toLowerCase()));
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid content-start gap-2">
      <h3 className="text-sm font-semibold text-graphite">{title}</h3>
      <ul className="grid gap-2 text-sm">{children}</ul>
    </div>
  );
}

/**
 * Who the revision reaches and what it may touch: its pages and their audiences, the permissions
 * and records it uses, and the host data and actions it calls. The host still decides access on
 * every request, which the section says.
 */
export function WhoItAffects({
  review,
  vocabulary,
}: {
  review: ReviewFacts;
  vocabulary: Vocabulary;
}) {
  const uses = [
    ...review.resources.map((name) => ({ verb: 'Reads', kind: 'resource', name })),
    ...review.actions.map((name) => ({ verb: 'Runs', kind: 'action', name })),
  ];
  const ids = [
    ...review.permissions.map((permission) => permission.name),
    ...review.resources,
    ...review.actions,
  ];
  return (
    <Section
      title="Who it affects"
      description={
        review.hostDecides
          ? 'Your app still decides who sees and changes what on every request; this is what the revision asks for.'
          : undefined
      }
    >
      <div className="grid gap-5 md:grid-cols-2">
        <Group title="People">
          {review.pages.length === 0 ? (
            <li className="text-graphite">No pages of its own.</li>
          ) : (
            review.pages.map((page) => (
              <li key={page.id}>
                <span className="font-semibold">{page.title}</span>{' '}
                <span className="text-graphite">
                  for {roles(page.audience)}
                  {page.navigation === null ? '' : `, in the navigation as “${page.navigation}”`}
                </span>
              </li>
            ))
          )}
        </Group>
        <Group title="What it may do">
          {review.permissions.length === 0 ? (
            <li className="text-graphite">Nothing that needs a permission.</li>
          ) : (
            review.permissions.map((permission) => (
              <li key={permission.name}>
                <span className="font-semibold">
                  {capitalize(permissionPhrase(permission.name))}
                </span>
                {permission.description !== null && (
                  <span className="block text-graphite">{permission.description}</span>
                )}
              </li>
            ))
          )}
        </Group>
        <Group title="Records it keeps">
          {review.collections.length === 0 ? (
            <li className="text-graphite">None.</li>
          ) : (
            review.collections.map((collection) => (
              <li key={collection.name}>
                <span className="font-semibold">{humanize(collection.name)}</span>
                <span className="block text-graphite">
                  {collection.fields.length === 0
                    ? 'No fields'
                    : `Fields: ${list(collection.fields.map((field) => humanize(field).toLowerCase()))}`}
                  {collection.operations.length > 0 &&
                    `. People can ${list(collection.operations.map((operation) => OPERATIONS[operation] ?? operation))} them`}
                  {collection.anchor !== null &&
                    `. Each belongs to a ${humanize(collection.anchor.replace(/Id$/, '')).toLowerCase()}`}
                  .
                </span>
              </li>
            ))
          )}
        </Group>
        <Group title="Your app’s data and actions">
          {uses.length === 0 ? (
            <li className="text-graphite">None.</li>
          ) : (
            uses.map((use) => {
              const described = vocabulary.capabilities[`${use.kind}:${use.name}`];
              return (
                <li key={`${use.kind}:${use.name}`}>
                  {use.verb}{' '}
                  <span className="font-semibold">{humanize(use.name).toLowerCase()}</span>
                  {described !== undefined && (
                    <span className="block text-graphite">{described}</span>
                  )}
                </li>
              );
            })
          )}
        </Group>
      </div>
      {ids.length > 0 && (
        <TechnicalDetails label="Ids in your contract">
          <ul className="grid gap-1 font-mono text-xs">
            {ids.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
        </TechnicalDetails>
      )}
    </Section>
  );
}
