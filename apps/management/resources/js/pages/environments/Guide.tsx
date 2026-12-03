import { Link } from '@inertiajs/react';

import { CodeBlock, Digest, PageHeader, Section } from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  controlPlaneUrl: string;
  activeContract: string | null;
  runtimeCredentials: string[];
}

export default function Guide({
  org,
  app,
  environment,
  controlPlaneUrl,
  activeContract,
  runtimeCredentials,
}: Props) {
  const env = environment.name;
  const runtimeEnv = [
    `# Runtime sidecar (managed mode): syncs ${app.slug}/${env} from the control plane`,
    `ADAPTIVE_CONTROL_PLANE_URL=${controlPlaneUrl}`,
    `ADAPTIVE_ENVIRONMENT_ID=<the ${env} environment's id (UUIDv7)>`,
    '# A file holding the runtime credential (shown once when issued); keep it mode 0600',
    'ADAPTIVE_RUNTIME_CREDENTIAL_FILE=/etc/adaptive/runtime-credential',
    '# The trust root from your operator, never fetched from this control plane',
    'ADAPTIVE_TRUST_ROOT=/etc/adaptive/trust-root.json',
    '# Verified snapshots and artifacts; owned by the runtime user, mode 0700',
    'ADAPTIVE_RUNTIME_CACHE_DIR=/var/lib/adaptive',
    '# Optional: the host-local kill switch, read without the control plane',
    'ADAPTIVE_POLICY_FILE=/etc/adaptive/adaptive.policy.json',
    `# Shared with the host backend: id:hexsecret, secret >= 32 random bytes (openssl rand -hex 32)`,
    `ADAPTIVE_RUNTIME_KEYS=host-1:<hex secret>`,
  ].join('\n');
  const runtimeRun = [
    '# Each flag can also come from its variable above',
    'adaptive-runtime serve \\',
    `  --control-plane "$ADAPTIVE_CONTROL_PLANE_URL" \\`,
    '  --environment-id "$ADAPTIVE_ENVIRONMENT_ID" \\',
    '  --credential-file "$ADAPTIVE_RUNTIME_CREDENTIAL_FILE" \\',
    '  --trust-root "$ADAPTIVE_TRUST_ROOT" \\',
    '  --cache-dir "$ADAPTIVE_RUNTIME_CACHE_DIR" \\',
    '  --policy-file "$ADAPTIVE_POLICY_FILE"',
  ].join('\n');
  const hostEnv = [
    '# Host backend (@adaptive/server): the runtime private API',
    'ADAPTIVE_RUNTIME_URL=http://127.0.0.1:7171',
    'ADAPTIVE_RUNTIME_KEY_ID=host-1',
    'ADAPTIVE_RUNTIME_SECRET=<the same hex secret>',
  ].join('\n');
  const sdk = [
    "import { createAdaptiveServer, runtimeFromEnv } from '@adaptive/server';",
    '',
    '// Tenant and actor always come from your own session, never from the browser.',
    'export const adaptive = createAdaptiveServer({',
    `  appId: '${app.slug}',`,
    `  environment: '${env}',`,
    '  runtime: runtimeFromEnv(),',
    '  resolveContext: async (request) => trustedContextFromYourSession(request),',
    '  slotRoute: { allowedOrigins: [process.env.APP_ORIGIN] },',
    '});',
  ].join('\n');
  const cli = [
    `adaptive login --control-plane ${controlPlaneUrl}   # with a CLI token from "CLI tokens"`,
    `adaptive contracts push --app ${app.slug} --environment ${env}`,
    `adaptive feature push ./features/<feature> --app ${app.slug}`,
  ].join('\n');

  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title="Integration guide"
      crumbs={[{ label: 'Integration guide' }]}
    >
      <PageHeader
        title="Integration guide"
        description={`Connect ${app.name} (${env}) to Adaptive. This page holds no secrets: credentials are shown once when issued.`}
      />
      <Alert>
        <AlertTitle>CLI commands are tentative</AlertTitle>
        <AlertDescription>
          The CLI commands in step 1 land with the Phase 3 CLI work package and may change. The
          runtime's managed-mode flags and the SDK variables are current.
        </AlertDescription>
      </Alert>

      <Section
        title="1. Register the contract"
        description="Export the host's contract bundle in CI and register it, then a publisher activates it."
      >
        <CodeBlock code={cli} />
        <p className="text-sm">
          Active contract:{' '}
          {activeContract === null ? (
            <Link href={routes.contracts(org.slug, app.slug, env)} className="underline">
              none yet
            </Link>
          ) : (
            <Digest value={activeContract} />
          )}
        </p>
      </Section>

      <Section
        title="2. Run the runtime sidecar"
        description="Next to the host backend, on a private network or loopback only."
      >
        <CodeBlock code={runtimeEnv} />
        <CodeBlock code={runtimeRun} />
        <p className="text-sm text-muted-foreground">
          Live runtime credentials:{' '}
          {runtimeCredentials.length === 0 ? (
            <Link href={routes.runtimeCredentials(org.slug, app.slug, env)} className="underline">
              none — issue one
            </Link>
          ) : (
            runtimeCredentials.map((prefix) => (
              <code key={prefix} className="mr-1">
                {prefix}…
              </code>
            ))
          )}
        </p>
      </Section>

      <Section
        title="3. Wire the host SDK"
        description="Server side: guards and slot resolution. Browser side: FeatureSlot from @adaptive/react."
      >
        <CodeBlock code={hostEnv} />
        <CodeBlock code={sdk} />
      </Section>

      <Section title="Trust root" description="How the runtime and SDK know a snapshot is genuine.">
        <p className="text-sm">
          Snapshots, installation indexes and artifacts are signed (SLH-DSA, ADR-0010) by the
          control plane's online key, which an offline root key certifies. Configure the runtime
          (and, for the outage bypass, the SDK) with the root public keys from your operator, never
          with anything fetched from this control plane: a trust root obtained over the same channel
          it verifies would prove nothing.
        </p>
      </Section>
    </AppLayout>
  );
}
