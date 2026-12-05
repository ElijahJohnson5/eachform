/**
 * `eachform link [--app <app>] [--env <env>]`: connect this directory to an app and environment
 * of a control plane, in `eachform.json`. Logs in first when needed (on a terminal it asks for
 * the URL and a token, without echo). The management API has no list of apps or way to create
 * one, so the app and environment come from flags or a prompt and must already exist: `link`
 * checks that they do (EF0163) before writing anything.
 */

import type { Invocation } from './cli-io.ts';
import { check } from './commands.ts';
import { readConfig } from './config.ts';
import { ApiError, CliError, UsageError } from './errors.ts';
import { stringFlag } from './flags.ts';
import type { Values } from './flags.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';
import { updateProject } from './project.ts';
import { clientFor, login } from './session.ts';

async function ask(
  invocation: Invocation,
  flag: string,
  question: string,
  secret = false,
): Promise<string | undefined> {
  const given = stringFlag(invocation.values, flag);
  if (given !== undefined) return given;
  if (invocation.io.prompt === undefined) return undefined;
  const answer = (await invocation.io.prompt(question, { secret })).trim();
  return answer === '' ? undefined : answer;
}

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

/** `eachform link`. */
export async function linkCommand(invocation: Invocation): Promise<void> {
  const { context, cwd, project, io } = invocation;
  const values = await ensureLogin(invocation);
  const app = await ask(invocation, 'app', 'App (its slug in the Console): ');
  const environment = await ask(invocation, 'env', 'Environment [development]: ');
  if (app === undefined) {
    throw new UsageError('--app is required', {
      code: 'EF0161',
      fix: 'Pass --app <slug> --env <environment> (the Console lists them under Apps).',
    });
  }
  const target = {
    app: check.app(app),
    environment: check.environment(environment ?? 'development'),
  };
  // Not `context.client`: linking may move the project to the control plane you are logged in to.
  const client = clientFor(io, values, DEFAULT_TIMEOUT_MS);
  try {
    await client.request(
      'GET',
      `/apps/${encodeURIComponent(target.app)}/environments/${encodeURIComponent(target.environment)}/installations`,
      { expect: [200] },
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new CliError(
        `${client.baseUrl} has no app ${target.app} with environment ${target.environment}`,
        {
          code: 'EF0163',
          traceId: error.traceId,
        },
      );
    }
    throw error;
  }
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
