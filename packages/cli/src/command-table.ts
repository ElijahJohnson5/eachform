/** Every command's positionals and flags (parsed with `node:util` `parseArgs`, strict). */

import { EVIDENCE_COMMANDS } from './evidence-commands.ts';
import { API_OPTIONS, APP_ENV } from './flags.ts';
import type { CommandSpec } from './flags.ts';
import { POLICY_COMMANDS } from './policy-commands.ts';
import { PUBLICATION_COMMANDS } from './publication-commands.ts';
import { REVIEW_COMMANDS } from './review-commands.ts';

const CHANGE_INSTALLATION: CommandSpec = {
  positionals: ['feature'],
  optional: ['feature'],
  options: {
    ...API_OPTIONS,
    ...APP_ENV,
    tenant: { type: 'string' },
    reason: { type: 'string' },
    yes: { type: 'boolean' },
  },
  api: true,
};

/** The integrator commands and the new operator commands (ADR-0032). */
const CURRENT: Readonly<Record<string, CommandSpec>> = {
  init: {
    positionals: [],
    options: {
      apply: { type: 'boolean' },
      yes: { type: 'boolean' },
      json: { type: 'boolean' },
      app: { type: 'string' },
      env: { type: 'string' },
      'api-url': { type: 'string' },
    },
    api: false,
  },
  link: {
    positionals: [],
    options: { ...API_OPTIONS, ...APP_ENV, create: { type: 'boolean' } },
    api: true,
  },
  doctor: {
    positionals: [],
    options: {
      ...API_OPTIONS,
      offline: { type: 'boolean' },
      header: { type: 'string', multiple: true },
      url: { type: 'string' },
    },
    api: false,
  },
  check: {
    positionals: [],
    options: {
      candidate: { type: 'boolean' },
      write: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    api: false,
  },
  'contracts sync': {
    positionals: [],
    options: { ...API_OPTIONS, ...APP_ENV, yes: { type: 'boolean' } },
    api: true,
  },
  ship: {
    positionals: [],
    optional: ['dir'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      feature: { type: 'string' },
      to: { type: 'string', multiple: true },
      grant: { type: 'string', multiple: true },
      collection: { type: 'string', multiple: true },
      operations: { type: 'string', multiple: true },
      evidence: { type: 'string', multiple: true },
      digest: { type: 'string' },
      yes: { type: 'boolean' },
    },
    api: true,
  },
  features: { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  status: {
    positionals: ['target'],
    options: { ...API_OPTIONS, ...APP_ENV, wait: { type: 'boolean' } },
    api: true,
  },
  'templates offer': {
    positionals: ['target'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      digest: { type: 'string' },
      fixtures: { type: 'string' },
      'catalog-digest': { type: 'string' },
      yes: { type: 'boolean' },
    },
    api: true,
  },
  'suites push': {
    positionals: ['file'],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  'suites list': {
    positionals: [],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  evidence: { positionals: ['build-id'], options: { ...API_OPTIONS }, api: true },
  'authoring serve': {
    positionals: [],
    options: {
      listen: { type: 'string' },
      'allow-remote': { type: 'boolean' },
      catalog: { type: 'string' },
      contract: { type: 'string' },
      plan: { type: 'string', multiple: true },
      fixtures: { type: 'string', multiple: true },
    },
    api: false,
  },
};

export const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  ...CURRENT,
  login: {
    positionals: [],
    options: {
      'api-url': { type: 'string' },
      'ca-file': { type: 'string' },
      'allow-plain-http': { type: 'boolean' },
      timeout: { type: 'string' },
      token: { type: 'string' },
      'token-stdin': { type: 'boolean' },
    },
    api: false,
  },
  logout: { positionals: [], options: {}, api: false },
  'contracts push': {
    positionals: ['file'],
    options: { ...API_OPTIONS, ...APP_ENV, catalog: { type: 'string' } },
    api: true,
  },
  'contracts activate': {
    positionals: ['digest'],
    options: { ...API_OPTIONS, ...APP_ENV },
    api: true,
  },
  'feature push': {
    positionals: ['dir'],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  'build start': {
    positionals: [],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      feature: { type: 'string' },
      revision: { type: 'string' },
      wait: { type: 'boolean' },
    },
    api: true,
  },
  'build status': {
    positionals: ['build-id'],
    options: { ...API_OPTIONS, wait: { type: 'boolean' } },
    api: true,
  },
  'release approve': {
    positionals: ['build-id'],
    options: {
      ...API_OPTIONS,
      digest: { type: 'string' },
      'trust-root': { type: 'string' },
      evidence: { type: 'string', multiple: true },
    },
    api: true,
  },
  install: {
    positionals: ['tenant', 'feature'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      artifact: { type: 'string' },
      grant: { type: 'string', multiple: true },
      collection: { type: 'string', multiple: true },
      operations: { type: 'string', multiple: true },
    },
    api: true,
  },
  // `disable <feature> --tenant <t>`; the old `disable <tenant> <feature>` still works.
  disable: CHANGE_INSTALLATION,
  // Turns an installation the provider turned off on again (ADR-0043).
  enable: CHANGE_INSTALLATION,
  rollback: CHANGE_INSTALLATION,
  'installations list': { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  ...PUBLICATION_COMMANDS,
  ...REVIEW_COMMANDS,
  ...POLICY_COMMANDS,
  ...EVIDENCE_COMMANDS,
  'dev trust': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  'dev up': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  dev: {
    positionals: [],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      kit: { type: 'string' },
      local: { type: 'boolean' },
      'no-sync': { type: 'boolean' },
      yes: { type: 'boolean' },
    },
    api: false,
  },
  'dev status': { positionals: [], options: {}, api: false },
  'dev down': {
    positionals: [],
    options: { purge: { type: 'boolean' }, local: { type: 'boolean' } },
    api: false,
  },
  'dev pin': { positionals: ['config'], options: {}, api: false },
  'plan check': {
    positionals: ['plan'],
    options: {
      catalog: { type: 'string' },
      contract: { type: 'string' },
      json: { type: 'boolean' },
    },
    api: false,
  },
  'plan build': {
    positionals: ['plan'],
    options: {
      catalog: { type: 'string' },
      contract: { type: 'string' },
      out: { type: 'string' },
      acceptance: { type: 'string' },
      json: { type: 'boolean' },
    },
    api: false,
  },
};

/** A command's name: one word or two (`contracts push`). */
export type CommandName = string;

export function isCommand(name: string): boolean {
  return Object.hasOwn(COMMANDS, name);
}
