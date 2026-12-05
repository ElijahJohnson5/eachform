/**
 * `eachform templates offer <feature|build-id>`: offer a built provider feature to the
 * environment's Studio tenants as a template (ADR-0020), with its preview fixtures.
 *
 * The build is the latest one `eachform ship` made for the feature from this checkout (or the
 * build id given); its artifact digest comes from the control plane, the fixtures from
 * `<previews>/<feature>.preview.json` and the catalog digest from the committed catalog export.
 * It shows them, asks on a terminal and sends the digest shown; `--digest` pins it for CI.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { digestJson } from '@eachform/protocol';

import { latestBuild } from './builds-log.ts';
import type { Invocation } from './cli-io.ts';
import { check, emitJson, fetchBuild } from './commands.ts';
import { confirmed } from './confirm.ts';
import { CliError, UsageError, printable } from './errors.ts';
import { requiredFlag, stringFlag } from './flags.ts';
import { projectPaths } from './project.ts';

const MAX_FIXTURES_BYTES = 120 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function readJson(path: string, what: string, max: number): unknown {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new CliError(`cannot read ${what} ${path}`);
  }
  if (bytes.length > max) throw new CliError(`${what} ${path} is larger than ${max} bytes`);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CliError(`${what} ${path} is not JSON`);
  }
}

function text(value: unknown, key: string): string {
  const member = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof member === 'string' ? printable(member, 200) : '-';
}

/** `eachform templates offer`. */
export async function templatesOffer(invocation: Invocation): Promise<void> {
  const { context, values, positionals, project } = invocation;
  const app = check.app(requiredFlag(values, 'app'));
  const environment = check.environment(requiredFlag(values, 'env'));
  const subject = positionals[0] ?? '';
  let buildId: string;
  let feature: string | undefined;
  if (UUID.test(subject)) {
    buildId = subject;
  } else {
    feature = check.feature(subject);
    const logged =
      project === undefined ? undefined : latestBuild(project.root, app, environment, feature);
    if (logged === undefined) {
      throw new CliError(`no build of ${feature} for ${app}/${environment} was shipped from here`, {
        code: 'EF0605',
      });
    }
    buildId = logged.buildId;
  }
  const status = await fetchBuild(context, buildId);
  if (status.state !== 'succeeded' || !status.artifactDigest) {
    throw new CliError(
      `build ${buildId} is ${status.state}; only a succeeded build can be offered`,
      {
        code: 'EF0605',
      },
    );
  }
  const digest = status.artifactDigest;
  const pinned = stringFlag(values, 'digest');
  if (pinned !== undefined && check.digest(pinned, '--digest') !== digest) {
    throw new CliError(`build ${buildId} produced ${digest}, not the pinned ${pinned}`, {
      code: 'EF0602',
    });
  }
  const fixturesPath =
    stringFlag(values, 'fixtures') ??
    (project !== undefined && feature !== undefined
      ? join(projectPaths(project).previews, `${feature}.preview.json`)
      : undefined);
  if (fixturesPath === undefined) {
    throw new UsageError('--fixtures is required when offering by build id');
  }
  const fixtures = readJson(fixturesPath, 'the preview fixtures', MAX_FIXTURES_BYTES);
  let catalogDigest = stringFlag(values, 'catalog-digest');
  if (catalogDigest !== undefined) check.digest(catalogDigest, '--catalog-digest');
  else if (project !== undefined) {
    try {
      catalogDigest = digestJson(JSON.parse(readFileSync(projectPaths(project).catalog, 'utf8')));
    } catch {
      catalogDigest = undefined;
    }
  }
  if (!context.json) {
    context.stdout(`offer ${feature ?? 'build'} to the Studio tenants of ${app}/${environment}`);
    context.stdout(`  build:    ${buildId}`);
    context.stdout(`  artifact: ${digest}`);
    context.stdout(`  fixtures: ${fixturesPath}`);
    context.stdout(`  catalog:  ${catalogDigest ?? 'not bound'}`);
  }
  await confirmed(context, values, 'Offer it?');
  const response = await context.client.request(
    'POST',
    `/apps/${encodeURIComponent(app)}/environments/${encodeURIComponent(environment)}/studio-offers`,
    {
      body: new TextEncoder().encode(
        JSON.stringify({
          buildId,
          artifactDigest: digest,
          fixtures,
          ...(catalogDigest === undefined ? {} : { catalogDigest }),
        }),
      ),
      expect: [200, 201],
    },
  );
  if (context.json) return emitJson(context, response.body);
  context.stdout(
    `offered ${text(response.body, 'feature')} ${text(response.body, 'version')}: offer ${text(response.body, 'id')}, fixtures ${text(response.body, 'fixturesDigest')}`,
  );
}
