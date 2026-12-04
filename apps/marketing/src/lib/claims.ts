import type { StatusKind } from './status.ts';

/**
 * Product claims and their evidence status, reviewed against the Eachform repository
 * (docs/eachform-self-service-implementation-plan.md §3 and the code it cites). "Built" means
 * implemented with tests in the pre-release codebase; nothing is generally available. Update a
 * status here only with evidence, and every page that shows the claim follows.
 */
export interface Claim {
  readonly title: string;
  readonly text: string;
  readonly status: StatusKind;
}

export const capabilities: readonly Claim[] = [
  {
    title: 'Panels inside your pages',
    text: 'Interactive panels and forms in the places you expose, drawn with your own components.',
    status: 'built',
  },
  {
    title: 'Records a feature owns',
    text: 'Business-specific data stored in your database, scoped to one customer and one feature, with schema checks.',
    status: 'built',
  },
  {
    title: 'Calls to approved operations',
    text: 'Features invoke named actions you registered. Your code authorizes and runs each one.',
    status: 'built',
  },
  {
    title: 'Business rules at your hooks',
    text: 'Bounded rules that run in a sandbox when your app reaches a hook you exposed, such as completing a job. If a rule can’t run, the action is refused.',
    status: 'built',
  },
  {
    title: 'New pages and navigation',
    text: 'Complete modules with their own pages, lists and detail views, combining UI, data and behavior.',
    status: 'developing',
  },
  {
    title: 'Multi-step tools',
    text: 'Approved operations composed into customer-specific workflows, authorized step by step.',
    status: 'developing',
  },
  {
    title: 'Customers build in Studio',
    text: 'Customer admins describe, preview and publish features themselves, within your policies.',
    status: 'developing',
  },
  {
    title: 'Keeping up as your app changes',
    text: 'Revision history, recovery, and checks that installed features still fit before you ship a release.',
    status: 'developing',
  },
];

export const roadmap: readonly string[] = [
  'Replace a region you’ve exposed with a customer’s own version',
  'Regroup and rename navigation per customer or team',
  'Workflows that respond to events in your app',
  'Customer changes to approved calculations',
  'Components a customer reuses across features',
  'Features that build on other features',
];

export const trust: readonly Claim[] = [
  {
    title: 'Explicit capabilities',
    text: 'A feature can only use the data, operations, placements and hooks you registered, each with a typed, versioned contract.',
    status: 'built',
  },
  {
    title: 'Your authorization, every time',
    text: 'Tenant and user come from your session. Your access rules run on each read and write, inside your app.',
    status: 'built',
  },
  {
    title: 'Customer isolation',
    text: 'Installations, feature records and runtime decisions are scoped to one customer. Tests cover cross-customer access attempts.',
    status: 'built',
  },
  {
    title: 'Deterministic rules',
    text: 'Rules run in a WebAssembly sandbox with no network, file system, clock or randomness, under time and memory limits. They fail closed.',
    status: 'built',
  },
  {
    title: 'Signed, versioned features',
    text: 'Features build in isolated, offline containers. Approved releases are signed, and each installation pins an exact version you can disable or roll back.',
    status: 'built',
  },
  {
    title: 'Review before customers publish',
    text: 'Publishing policies that decide which customer-built features go live directly and which wait for your approval.',
    status: 'developing',
  },
  {
    title: 'Compatibility checks on your releases',
    text: 'Before you ship a change to your app, see which installed features it affects.',
    status: 'developing',
  },
];
