/** Every command's positionals and flags (parsed with `node:util` `parseArgs`, strict). */

import { EVIDENCE_COMMANDS } from './evidence-commands.ts';
import { API_OPTIONS, APP_ENV } from './flags.ts';
import type { CommandSpec } from './flags.ts';
import { POLICY_COMMANDS } from './policy-commands.ts';
import { PUBLICATION_COMMANDS } from './publication-commands.ts';
import { REVIEW_COMMANDS } from './review-commands.ts';

export const COMMANDS: Readonly<Record<string, CommandSpec>> = {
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
  disable: {
    positionals: ['tenant', 'feature'],
    options: { ...API_OPTIONS, ...APP_ENV, reason: { type: 'string' } },
    api: true,
  },
  rollback: {
    positionals: ['tenant', 'feature'],
    options: { ...API_OPTIONS, ...APP_ENV, reason: { type: 'string' } },
    api: true,
  },
  'installations list': { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  ...PUBLICATION_COMMANDS,
  ...REVIEW_COMMANDS,
  ...POLICY_COMMANDS,
  ...EVIDENCE_COMMANDS,
  'dev trust': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  'dev up': { positionals: [], options: { kit: { type: 'string' } }, api: false },
  'dev status': { positionals: [], options: {}, api: false },
  'dev down': { positionals: [], options: { purge: { type: 'boolean' } }, api: false },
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
