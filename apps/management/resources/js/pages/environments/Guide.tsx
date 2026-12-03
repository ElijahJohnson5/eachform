import { Link } from '@inertiajs/react';
import type { ReactNode } from 'react';

import { CodeBlock, CopyButton, Digest, PageHeader, Section } from '@/components/common.tsx';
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
    `ADAPTIVE_ENVIRONMENT_ID=${environmentId}`,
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

      <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <ol className="grid min-w-0">
          <Step
            number={1}
            title="Register the contract"
            description="Export the host's contract bundle in CI and register it; a publisher then activates it."
          >
            <CodeBlock code={cli} />
          </Step>
          <Step
            number={2}
            title="Run the runtime sidecar"
            description="Next to the host backend, on a private network or loopback only."
          >
            <CodeBlock code={runtimeEnv} />
            <CodeBlock code={runtimeRun} />
          </Step>
          <Step
            number={3}
            title="Wire the host SDK"
            description="Server side: guards and slot resolution. Browser side: FeatureSlot from @adaptive/react."
          >
            <CodeBlock code={hostEnv} />
            <CodeBlock code={sdk} />
            <p className="max-w-[75ch] text-sm text-graphite">
              With <code className="text-ink">installationIndex</code>, a guarded operation proceeds
              during a runtime outage only for a tenant that the cached, signed installation index
              proves has no guard on that hook. Everyone else fails closed, and an answer from the
              runtime always decides.
            </p>
          </Step>
          <Step
            number={4}
            title="Ship a feature"
            description="Push source, build it, approve the artifact by digest and install it for a tenant."
            last
          >
            <CodeBlock code={ship} />
          </Step>
        </ol>

        <aside className="grid gap-4 xl:sticky xl:top-20">
          <Section title="This environment">
            <dl className="grid min-w-0 gap-3 text-sm">
              <div className="grid min-w-0 gap-1">
                <dt className="text-xs font-semibold text-graphite">Environment id</dt>
                <dd className="flex min-w-0 items-center gap-1">
                  <code className="min-w-0 truncate text-[0.78rem]" title={environmentId}>
                    {environmentId}
                  </code>
                  <CopyButton value={environmentId} label="Copy environment id" />
                </dd>
              </div>
              <div className="grid gap-1">
                <dt className="text-xs font-semibold text-graphite">Active contract</dt>
                <dd>
                  {activeContract === null ? (
                    <Link
                      href={routes.contracts(org.slug, app.slug, env)}
                      className="font-semibold text-drift underline underline-offset-4"
                    >
                      None yet
                    </Link>
                  ) : (
                    <Digest value={activeContract} />
                  )}
                </dd>
              </div>
              <div className="grid gap-1">
                <dt className="text-xs font-semibold text-graphite">Live runtime credentials</dt>
                <dd className="flex flex-wrap gap-1">
                  {runtimeCredentials.length === 0 ? (
                    <Link
                      href={routes.runtimeCredentials(org.slug, app.slug, env)}
                      className="font-semibold text-drift underline underline-offset-4"
                    >
                      None: issue one
                    </Link>
                  ) : (
                    runtimeCredentials.map((prefix) => (
                      <code key={prefix} className="rounded-sm bg-sunken px-1.5 text-[0.8rem]">
                        {prefix}…
                      </code>
                    ))
                  )}
                </dd>
              </div>
            </dl>
          </Section>
          <Section
            title="Trust root"
            description="How the runtime and SDK know a snapshot is genuine."
          >
            <p className="text-sm text-graphite">
              Snapshots, installation indexes and artifacts are signed (SLH-DSA, ADR-0010) by the
              control plane's online key, which an offline root key certifies. Configure the runtime
              (and, for the outage bypass, the SDK) with the root public keys from your operator,
              never with anything fetched from this control plane: a trust root obtained over the
              same channel it verifies would prove nothing.
            </p>
          </Section>
        </aside>
      </div>
    </AppLayout>
  );
}

/** One step of the guide; the steps are done in order. */
function Step({
  number,
  title,
  description,
  last = false,
  children,
}: {
  number: number;
  title: string;
  description: string;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-x-4">
      <div className="flex flex-col items-center">
        <span className="flex size-8 items-center justify-center rounded-full border-2 border-ink bg-surface font-mono text-sm font-bold">
          {number}
        </span>
        {!last && <span aria-hidden className="w-0.5 flex-1 bg-rule-strong" />}
      </div>
      <section className="grid min-w-0 gap-3 pb-10">
        <div className="grid gap-0.5 pt-1">
          <h2 className="text-[1.05rem] font-bold">{title}</h2>
          <p className="text-sm text-graphite">{description}</p>
        </div>
        {children}
      </section>
    </li>
  );
}
