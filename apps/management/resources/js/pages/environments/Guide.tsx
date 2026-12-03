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
  environmentId: string;
  controlPlaneUrl: string;
  activeContract: string | null;
  runtimeCredentials: string[];
}

export default function Guide({
  org,
  app,
  environment,
  environmentId,
  controlPlaneUrl,
  activeContract,
  runtimeCredentials,
}: Props) {
  const env = environment.name;
  const runtimeEnv = [
    `# Runtime sidecar (managed mode): syncs ${app.slug}/${env} from the control plane`,
    `ADAPTIVE_CONTROL_PLANE_URL=${controlPlaneUrl}`,
    `ADAPTIVE_RUNTIME_CREDENTIAL=<the runtime credential, shown once when issued>`,
    `ADAPTIVE_TRUST_ROOT_FILE=/etc/adaptive/trust-root.json`,
    `# Shared with the host backend: id:hexsecret, secret >= 32 random bytes (openssl rand -hex 32)`,
    `ADAPTIVE_RUNTIME_KEYS=host-1:<hex secret>`,
  ].join('\n');
  const runtimeRun = [
    'adaptive-runtime serve \\',
    `  --control-plane "$ADAPTIVE_CONTROL_PLANE_URL" \\`,
    '  --credential-env ADAPTIVE_RUNTIME_CREDENTIAL \\',
    '  --trust-root "$ADAPTIVE_TRUST_ROOT_FILE" \\',
    '  --cache-dir /var/lib/adaptive',
  ].join('\n');
  const hostEnv = [
    '# Host backend (@adaptive/server): the runtime private API',
    'ADAPTIVE_RUNTIME_URL=http://127.0.0.1:7171',
    'ADAPTIVE_RUNTIME_KEY_ID=host-1',
    'ADAPTIVE_RUNTIME_SECRET=<the same hex secret>',
    '# Optional outage bypass: the signed installation index (verified against your trust root)',
    'ADAPTIVE_TRUST_ROOT=/etc/adaptive/trust-root.json',
    `ADAPTIVE_ENVIRONMENT_ID=${environmentId}`,
  ].join('\n');
  const sdk = [
    "import { createAdaptiveServer, installationIndexFromEnv, runtimeFromEnv } from '@adaptive/server';",
    '',
    '// Tenant and actor always come from your own session, never from the browser.',
    'export const adaptive = createAdaptiveServer({',
    `  appId: '${app.slug}',`,
    `  environment: '${env}',`,
    '  runtime: runtimeFromEnv(),',
    '  // Omit to fail closed on every runtime outage (the default).',
    '  installationIndex: installationIndexFromEnv(),',
    '  resolveContext: async (request) => trustedContextFromYourSession(request),',
    '  slotRoute: { allowedOrigins: [process.env.APP_ORIGIN] },',
    '});',
  ].join('\n');
  const appEnv = `--app ${app.slug} --env ${env}`;
  const cli = [
    '# A CLI token from "CLI tokens"; stdin keeps it out of ps. CI sets ADAPTIVE_API_URL and',
    '# ADAPTIVE_TOKEN instead of logging in.',
    `printf '%s' "$TOKEN" | adaptive login --api-url ${controlPlaneUrl} --token-stdin`,
    '# contract.json: the bundle your backend writes with adaptive.writeContract(file)',
    `adaptive contracts push contract.json ${appEnv}`,
    `adaptive contracts activate <sha256:digest> ${appEnv}   # publisher`,
  ].join('\n');
  const ship = [
    `adaptive feature push ./features/<feature> --app ${app.slug}`,
    `adaptive build start --app ${app.slug} --feature <feature> --revision <n> --env ${env} --wait`,
    '# publisher: the digest must equal the build artifact digest',
    'adaptive release approve <build-id> --digest <sha256:artifact> --trust-root trust-root.json',
    `adaptive install <tenant> <feature> ${appEnv} --artifact <sha256:artifact> \\`,
    '  --grant <permission> --collection <collection>',
    `adaptive disable <tenant> <feature> ${appEnv} --reason "<why>"`,
    `adaptive rollback <tenant> <feature> ${appEnv} --reason "<why>"`,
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
        <AlertTitle>Runtime flags are tentative</AlertTitle>
        <AlertDescription>
          The runtime's managed mode lands with the Phase 3 runtime work package; its flag names
          below follow the Phase 3 plan and may change. The SDK settings and the CLI commands are
          current.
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
        <p className="text-sm text-muted-foreground">
          With <code>installationIndex</code>, a guarded operation proceeds during a runtime outage
          only for a tenant that the cached, signed installation index proves has no guard on that
          hook. Everyone else fails closed, and an answer from the runtime always decides.
        </p>
      </Section>

      <Section
        title="4. Ship a feature"
        description="Push source, build it, approve the artifact by digest and install it for a tenant."
      >
        <CodeBlock code={ship} />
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
