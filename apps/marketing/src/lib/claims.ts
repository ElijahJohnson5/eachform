import type { StatusKind } from './status.ts';

/**
 * Product claims and their evidence status, reviewed against the Eachform repository on
 * 2026-12-06 (main after the E1–E7 work packages, the scripted M5′ rehearsal
 * (docs/m5/rehearsal/report.md), E6-p regions, navigation profiles and nested pages). "Built" means implemented with tests in the pre-release codebase;
 * nothing is generally available, and no recorded run with a real model has happened yet. Update
 * a status here only with evidence, and every page that shows the claim follows.
 */
export interface Claim {
  readonly title: string;
  readonly text: string;
  readonly status: StatusKind;
}

export const capabilities: readonly Claim[] = [
  {
    title: 'Pages and navigation',
    text: 'Feature pages with lists, detail views, forms, boards and summary tiles, inside your app shell and listed in your navigation. Child pages get their own URLs and breadcrumbs.',
    status: 'built',
  },
  {
    title: 'Panels inside your pages',
    text: 'Panels in the places you expose, drawn with your own components. Customers add read-only panels to your pages from Studio.',
    status: 'built',
  },
  {
    title: 'Records a feature owns',
    text: 'Business data in your database, scoped to one customer and one feature: text, dates, money, choices, people and links to your records, with schema checks.',
    status: 'built',
  },
  {
    title: 'Calls to approved operations',
    text: 'Forms call actions you registered, alone or as sequences of up to four steps. Your code authorizes each step as it runs.',
    status: 'built',
  },
  {
    title: 'Computed values and conditions',
    text: 'Values computed from a record’s own fields, like a total or a score, and fields that appear or become required when others change.',
    status: 'built',
  },
  {
    title: 'Customers build in Studio',
    text: 'Customer admins start blank or from your templates, describe what they need, edit it directly, try it on their own data and publish within your policies.',
    status: 'built',
  },
  {
    title: 'History and restore',
    text: 'Every published version is kept. Admins change a feature in a new draft while the live one keeps running, and restore an earlier version while their data stays put.',
    status: 'built',
  },
  {
    title: 'Business rules at your hooks',
    text: 'Rules your team builds run in a sandbox when your app reaches a hook you exposed, such as completing a job. If a rule can’t run, the action is refused. Customers can’t write these in Studio yet.',
    status: 'built',
  },
  {
    title: 'Rearranging your pages',
    text: 'On a page you open up, such as the job page, admins put your cards in the order their team needs, side by side or hidden, and place their own lists beside them. Your app’s default comes back if anything fails. Every rearrangement goes to your review.',
    status: 'built',
  },
  {
    title: 'Arranging your menu',
    text: 'Admins order, group, rename and hide links in your main menu, among their own pages. Links you pin stay put, and hiding a link never changes who can open its page.',
    status: 'built',
  },
  {
    title: 'Keeping up as your app changes',
    text: 'Before you ship a release, see which installed features it affects. Today the CLI checks your contract against its last export; it can’t see installed features yet.',
    status: 'developing',
  },
];

export const roadmap: readonly string[] = [
  'Status workflows with a history on each record',
  'Automations when a record changes, built from approved actions',
  'Rules customers write in Studio, at hooks you allow',
  'Different menus and page layouts for each team or role',
  'Workflows that respond to events in your app',
  'Customer changes to approved calculations',
  'Components a customer reuses across features',
  'Features that build on other features',
];

export const trust: readonly Claim[] = [
  {
    title: 'Explicit capabilities',
    text: 'A feature can only use the data, operations, places, pages and hooks you registered, each with a typed, versioned contract.',
    status: 'built',
  },
  {
    title: 'Your authorization, every time',
    text: 'Tenant and user come from your session. Your access rules run on each read, write and step of a sequence, inside your app.',
    status: 'built',
  },
  {
    title: 'Customer isolation',
    text: 'Installations, feature records, drafts and runtime decisions are scoped to one customer. Tests cover cross-customer access attempts.',
    status: 'built',
  },
  {
    title: 'Publishing under your policy',
    text: 'Your policy decides which customer changes go live at once and which wait for your team. It judges what the built version actually changes, not what Studio says. Rules, region changes and anything it can’t classify always wait.',
    status: 'built',
  },
  {
    title: 'Previews that can’t act',
    text: 'Previews read real data as the admin, through your access rules. They never run an action or write a record.',
    status: 'built',
  },
  {
    title: 'Deterministic rules',
    text: 'Rules run in a WebAssembly sandbox with no network, file system, clock or randomness, under time and memory limits. They fail closed.',
    status: 'built',
  },
  {
    title: 'Signed, versioned features',
    text: 'Every version builds in an isolated, offline container and is signed. Each installation pins an exact version you can disable or roll back.',
    status: 'built',
  },
  {
    title: 'Compatibility checks on your releases',
    text: 'Before you ship a change to your app, see which installed features it affects.',
    status: 'developing',
  },
];
