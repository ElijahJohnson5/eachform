/**
 * `eachform link [--app <app>] [--env <env>] [--create]`: connect this directory to an app and
 * environment of a control plane, in `eachform.json`. Logs in first when needed (on a terminal it
 * asks for the URL and a token, without echo).
 *
 * The apps and environments come from the control plane (`GET /apps`), so nobody types an id
 * they cannot see: on a terminal `link` lists them and asks (the project's current link is the
 * default; owners whose token has `apps:write` may create a new app or test environment from the
 * list). Without a terminal it takes `--app`/`--env` (or the ones eachform.json already names)
 * and, when they do not exist, names the ones that do (EF0163); `--create` creates them instead.
 */

import { basename } from 'node:path';

import type { Invocation } from './cli-io.ts';
import { check } from './commands.ts';
import { readConfig } from './config.ts';
import { createApp, createEnvironment, directory } from './control-plane.ts';
import type { AppRef, Directory } from './control-plane.ts';
import { CliError, UsageError } from './errors.ts';
import { stringFlag } from './flags.ts';
import type { Values } from './flags.ts';
import type { ManagementClient } from './http.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';
import { updateProject } from './project.ts';
import { clientFor, login } from './session.ts';

const DEFAULT_ENVIRONMENT = 'development';

/** Logs in on a terminal when there is no stored or environment token. */
async function ensureLogin(invocation: Invocation): Promise<Values> {
  const { io, values, project } = invocation;
  const config = readConfig(io);
  const hasToken = Boolean(io.env['EACHFORM_TOKEN']) || config.token !== undefined;
  const hasUrl =
    stringFlag(values, 'api-url') !== undefined ||
    Boolean(io.env['EACHFORM_API_URL']) ||
    config.apiUrl !== undefined;
  if (hasToken && hasUrl) return values;
  if (io.prompt === undefined) return values; // clientFor names what is missing (EF0160)
  const suggested = stringFlag(values, 'api-url') ?? project?.file.apiUrl ?? config.apiUrl;
  const apiUrl =
    (
      await io.prompt(`Management API URL${suggested === undefined ? '' : ` [${suggested}]`}: `)
    ).trim() || suggested;
  if (apiUrl === undefined)
    throw new UsageError('a management API URL is needed', { code: 'EF0160' });
  const token = (
    await io.prompt('CLI token (from the Console, Settings → Tokens): ', { secret: true })
  ).trim();
  if (token === '') throw new UsageError('a token is needed', { code: 'EF0160' });
  await login(io, { ...values, 'api-url': apiUrl, token });
  return { ...values, 'api-url': apiUrl };
}

/** One line of a menu: what is shown, and what choosing it means. */
interface Choice<T> {
  readonly label: string;
  readonly value: T;
}

/**
 * Asks for one of `choices` by number (Enter takes `fallback`, the 1-based default). Asks again
 * on an answer that is not on the list, at most three times.
 */
async function choose<T>(
  invocation: Invocation,
  title: string,
  choices: readonly Choice<T>[],
  fallback: number | undefined,
): Promise<T> {
  const { io, context } = invocation;
  const prompt = io.prompt;
  if (prompt === undefined) throw new UsageError('no terminal to ask on');
  context.stderr(title);
  const width = String(choices.length).length;
  choices.forEach((choice, index) => {
    context.stderr(`  ${String(index + 1).padStart(width)}) ${choice.label}`);
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const question = `Choose 1-${choices.length}${fallback === undefined ? '' : ` [${fallback}]`}: `;
    // oxlint-disable-next-line no-await-in-loop -- one question at a time
    const answer = (await prompt(question)).trim();
    const picked = answer === '' ? fallback : Number(answer);
    const choice =
      picked !== undefined && Number.isInteger(picked) ? choices[picked - 1] : undefined;
    if (choice !== undefined) return choice.value;
    context.stderr(`  "${answer}" is not on the list`);
  }
  throw new UsageError('no choice made');
}

/** A slug the user types for a new app or environment (checked like a flag). */
async function askName(
  invocation: Invocation,
  what: string,
  suggested: string | undefined,
  validate: (value: string) => string,
): Promise<string> {
  const prompt = invocation.io.prompt;
  if (prompt === undefined) throw new UsageError('no terminal to ask on');
  const answer =
    (await prompt(`Name of the new ${what}${suggested === undefined ? '' : ` [${suggested}]`}: `))
      .trim()
      .toLowerCase() || suggested;
  if (answer === undefined) throw new UsageError(`a name for the new ${what} is needed`);
  return validate(answer);
}

/** A slug suggestion from the directory name (`My Shop` → `my-shop`), when it makes one. */
function suggestion(text: string): string | undefined {
  const slug = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '');
  return /^[a-z][a-z0-9-]{0,62}$/u.test(slug) ? slug : undefined;
}

function available(listed: Directory): string {
  if (listed.apps.length === 0) return 'none yet';
  return listed.apps
    .map(
      (app) =>
        `${app.slug} (${app.environments.map((env) => env.name).join(', ') || 'no environments'})`,
    )
    .join('; ');
}

const CREATE = Symbol('create');

/** The app: the flag, else the menu on a terminal, else the project's current one. */
async function pickApp(
  invocation: Invocation,
  client: ManagementClient,
  listed: Directory,
): Promise<AppRef> {
  const { values, project, io } = invocation;
  const flagged = stringFlag(values, 'app');
  const create = values['create'] === true;
  const wanted = flagged ?? (io.prompt === undefined ? project?.file.app : undefined);
  if (wanted !== undefined) {
    const slug = check.app(wanted);
    const found = listed.apps.find((app) => app.slug === slug);
    if (found !== undefined) return found;
    if (create && listed.canCreate) return createApp(client, slug);
    throw new CliError(`${client.baseUrl} has no app ${slug} in ${listed.organization}`, {
      code: 'EF0163',
      fix: listed.canCreate
        ? `Pick one of: ${available(listed)}; or pass --create to create ${slug}.`
        : `Pick one of: ${available(listed)} (an owner's token with apps:write can create apps).`,
    });
  }
  if (io.prompt === undefined) {
    throw new UsageError('--app is required without a terminal', {
      code: 'EF0161',
      fix: `Pass --app <slug> --env <environment>; ${listed.organization} has: ${available(listed)}.`,
    });
  }
  const current = project?.file.app;
  const choices: Choice<AppRef | typeof CREATE>[] = listed.apps.map((app) => ({
    label: `${app.slug.padEnd(24)} ${app.environments.map((env) => env.name).join(', ') || '(no environments)'}`,
    value: app,
  }));
  if (listed.canCreate) choices.push({ label: 'create a new app', value: CREATE });
  if (choices.length === 0) {
    throw new CliError(`${listed.organization} has no apps on ${client.baseUrl} yet`, {
      code: 'EF0163',
      fix: 'Ask an owner to create the app in the Console (or link with an owner token that has apps:write).',
    });
  }
  const index = listed.apps.findIndex((app) => app.slug === current);
  const picked = await choose(
    invocation,
    `Apps in ${listed.organization} on ${client.baseUrl} (you are ${listed.role}):`,
    choices,
    index >= 0 ? index + 1 : choices.length === 1 ? 1 : undefined,
  );
  if (picked !== CREATE) return picked;
  const slug = await askName(
    invocation,
    'app',
    current ?? suggestion(basename(project?.root ?? invocation.cwd)),
    (value) => check.app(value),
  );
  return createApp(client, slug);
}

/** The environment of `app`: the flag, else the menu on a terminal, else the project's. */
async function pickEnvironment(
  invocation: Invocation,
  client: ManagementClient,
  listed: Directory,
  app: AppRef,
): Promise<string> {
  const { values, project, io } = invocation;
  const flagged = stringFlag(values, 'env');
  const create = values['create'] === true;
  const projectEnv = project?.file.app === app.slug ? project.file.environment : undefined;
  const wanted =
    flagged ??
    (io.prompt === undefined
      ? (projectEnv ?? (app.environments.length === 0 && create ? DEFAULT_ENVIRONMENT : undefined))
      : undefined);
  const names = app.environments.map((env) => env.name);
  if (wanted !== undefined) {
    const name = check.environment(wanted);
    if (names.includes(name)) return name;
    if (create && listed.canCreate) return (await createEnvironment(client, app.slug, name)).name;
    throw new CliError(`${app.slug} on ${client.baseUrl} has no environment ${name}`, {
      code: 'EF0163',
      fix: `Pick one of: ${names.join(', ') || 'none yet'}${listed.canCreate ? `; or pass --create to create ${name} (a test environment)` : ''}.`,
    });
  }
  if (io.prompt === undefined) {
    if (names.length === 1 && names[0] !== undefined) return names[0];
    throw new UsageError('--env is required without a terminal', {
      code: 'EF0161',
      fix: `Pass --env <environment>; ${app.slug} has: ${names.join(', ') || 'none yet (pass --create)'}.`,
    });
  }
  const choices: Choice<string | typeof CREATE>[] = app.environments.map((env) => ({
    label: `${env.name}${env.isTest ? '  (test)' : ''}`,
    value: env.name,
  }));
  if (listed.canCreate) choices.push({ label: 'create a new test environment', value: CREATE });
  if (choices.length === 0) {
    throw new CliError(`${app.slug} has no environments yet`, {
      code: 'EF0163',
      fix: 'Ask an owner to create one in the Console (or link with an owner token that has apps:write).',
    });
  }
  const preferred = names.indexOf(projectEnv ?? DEFAULT_ENVIRONMENT);
  const picked = await choose(
    invocation,
    `Environments of ${app.slug}:`,
    choices,
    preferred >= 0 ? preferred + 1 : choices.length === 1 ? 1 : undefined,
  );
  if (picked !== CREATE) return picked;
  const name = await askName(
    invocation,
    'environment',
    names.includes(DEFAULT_ENVIRONMENT) ? undefined : DEFAULT_ENVIRONMENT,
    (value) => check.environment(value),
  );
  return (await createEnvironment(client, app.slug, name)).name;
}

/** `eachform link`. */
export async function linkCommand(invocation: Invocation): Promise<void> {
  const { context, cwd, project, io } = invocation;
  const values = await ensureLogin(invocation);
  // Not `context.client`: linking may move the project to the control plane you are logged in to.
  const client = clientFor(io, values, DEFAULT_TIMEOUT_MS);
  const listed = await directory(client);
  const app = await pickApp({ ...invocation, values }, client, listed);
  const environment = await pickEnvironment({ ...invocation, values }, client, listed, app);
  const target = { app: app.slug, environment };
  const previous = project?.file.apiUrl;
  const path = updateProject(project?.root ?? cwd, { ...target, apiUrl: client.baseUrl });
  if (context.json) {
    context.stdout(JSON.stringify({ path, ...target, apiUrl: client.baseUrl }, null, 2));
    return;
  }
  if (previous !== undefined && previous !== client.baseUrl) {
    context.stderr(`note: ${path} was linked to ${previous}; it now uses ${client.baseUrl}`);
  }
  context.stdout(`linked ${path} to ${target.app}/${target.environment} on ${client.baseUrl}`);
  context.stdout('next: eachform dev, then eachform doctor');
}
