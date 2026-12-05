/**
 * `eachform dev` maps the project's dev tenant (`dev.tenant`) into the linked environment through
 * the control plane (`PUT …/tenants/{tenant}`, E7-d), so Studio and installations work for it
 * without a trip to the Console. Only test environments accept it; a production tenant stays a
 * Console action. Opting the tenant in to Studio needs an owner's token with `apps:write`; without
 * it the tenant is still mapped and the line says what is missing.
 */

import type { CommandContext } from './commands.ts';
import { mapTenant } from './control-plane.ts';
import { ApiError } from './errors.ts';

/** One status line for `eachform dev` (`ok  …` or `--  …`). Never throws for a refusal. */
export async function mapDevTenant(
  context: CommandContext,
  app: string,
  environment: string,
  tenant: string,
): Promise<string> {
  const target = `${app}/${environment}`;
  try {
    const { created } = await mapTenant(context.client, app, environment, tenant, {
      studio: true,
    });
    return `ok  dev tenant ${tenant} ${created ? 'mapped in' : 'is mapped in'} ${target} (Studio on)`;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 403) return mapWithoutStudio(context, app, environment, tenant);
    if (error.status === 409 && error.serverCode === 'not_a_test_environment') {
      return `--  dev tenant ${tenant}: ${target} is not a test environment; map the tenant in the Console (Tenants)`;
    }
    throw error;
  }
}

async function mapWithoutStudio(
  context: CommandContext,
  app: string,
  environment: string,
  tenant: string,
): Promise<string> {
  const target = `${app}/${environment}`;
  try {
    const mapped = await mapTenant(context.client, app, environment, tenant);
    return mapped.tenant.studioEnabled
      ? `ok  dev tenant ${tenant} is mapped in ${target} (Studio on)`
      : `ok  dev tenant ${tenant} mapped in ${target}; Studio is off for it (an owner opts it in, in the Console or with an apps:write token)`;
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      return `--  dev tenant ${tenant} not mapped: your token cannot map tenants (it needs installations:write)`;
    }
    throw error;
  }
}
