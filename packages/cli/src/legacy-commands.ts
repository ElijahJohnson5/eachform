/**
 * The control-plane commands that follow the internal lifecycle one step at a time (`contracts
 * push|activate`, `feature push`, `build start|status`, `release approve`, `install`, `disable`,
 * `rollback` with the tenant first, `installations list`). They keep working, with a note that
 * names the new form (`aliases.ts`), until the next release.
 */

import {
  buildStart,
  buildStatus,
  changeInstallation,
  check,
  contractsActivate,
  contractsPush,
  featurePush,
  install,
  installationsList,
  releaseApprove,
} from './commands.ts';
import type { CommandContext, WaitOptions } from './commands.ts';
import { UsageError } from './errors.ts';
import { evidenceFlag } from './evidence-commands.ts';
import { collectionOperations, listFlag, requiredFlag, seconds, stringFlag } from './flags.ts';
import type { Values } from './flags.ts';
import { checkInstall, warningLines } from './unreachable-ui.ts';

export function wait(values: Values): WaitOptions {
  const waiting = values['wait'] === true;
  return { wait: waiting, timeoutSeconds: seconds(values, 900), intervalMs: 2000 };
}

export async function legacyDispatch(
  context: CommandContext,
  name: string,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const [first = '', second = ''] = positionals;
  const target = () => ({
    app: check.app(requiredFlag(values, 'app')),
    environment: check.environment(requiredFlag(values, 'env')),
    tenant: check.tenant(first),
    feature: check.feature(second),
  });
  switch (name) {
    case 'contracts push':
      return contractsPush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
        stringFlag(values, 'catalog'),
      );
    case 'contracts activate':
      return contractsActivate(
        context,
        check.digest(first, 'contract digest'),
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    case 'feature push': {
      const feature = stringFlag(values, 'feature');
      return featurePush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        feature === undefined ? undefined : check.feature(feature),
      );
    }
    case 'build start': {
      const revisionText = requiredFlag(values, 'revision');
      if (!/^[1-9]\d{0,14}$/u.test(revisionText)) {
        throw new UsageError('--revision must be a positive integer');
      }
      return buildStart(
        context,
        {
          app: check.app(requiredFlag(values, 'app')),
          feature: check.feature(requiredFlag(values, 'feature')),
          revision: Number(revisionText),
          environment: check.environment(requiredFlag(values, 'env')),
        },
        wait(values),
      );
    }
    case 'build status':
      return buildStatus(context, check.uuid(first, 'build id'), wait(values));
    case 'release approve':
      return releaseApprove(
        context,
        check.uuid(first, 'build id'),
        check.digest(requiredFlag(values, 'digest'), '--digest'),
        stringFlag(values, 'trust-root'),
        evidenceFlag(values),
      );
    case 'install': {
      const where = target();
      const artifact = check.digest(requiredFlag(values, 'artifact'), '--artifact');
      const grants = listFlag(values, 'grant').map((grant) =>
        check.name(grant, '--grant (a permission name)'),
      );
      await install(
        context,
        where,
        artifact,
        grants,
        listFlag(values, 'collection').map((collection) => check.name(collection, '--collection')),
        collectionOperations(listFlag(values, 'operations')),
      );
      // The JSON answer stays the installation-state document; the summary says what never shows.
      if (context.json) return;
      const { app, environment, feature } = where;
      const warnings = await checkInstall(
        context.client,
        app,
        environment,
        feature,
        artifact,
        grants,
      );
      for (const line of warningLines(warnings ?? [], '', true)) context.stdout(line);
      return;
    }
    case 'disable':
    case 'rollback': {
      const reason = requiredFlag(values, 'reason').trim();
      if (reason.length === 0 || reason.length > 1000) {
        throw new UsageError('--reason must be 1 to 1000 characters');
      }
      return changeInstallation(context, name, target(), reason);
    }
    case 'installations list':
      return installationsList(
        context,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    default:
      throw new UsageError('unknown command');
  }
}
