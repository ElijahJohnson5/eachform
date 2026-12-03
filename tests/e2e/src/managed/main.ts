// `mise run stack:managed`: runs the managed-mode stack in the foreground until Ctrl-C.
// Ports and databases come from the repo-root .env through mise (see docs/phase3/managed-stack.md).
import { ManagedStack, MANAGEMENT_PASSWORD, MANAGEMENT_USERS, REPO } from './stack.ts';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set; start the stack with \`mise run stack:managed\``);
  }
  return value;
}

function positive(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0 || value > max) throw new Error(`bad ${name}`);
  return value;
}

const port = (name: string, fallback: number): number => positive(name, fallback, 65_535);

const firstKey = (process.env['ADAPTIVE_RUNTIME_KEYS'] ?? '').split(',')[0] ?? '';
const [keyId = '', secret = ''] = firstKey.split(':');
if (keyId === '' || secret === '') {
  throw new Error(
    'ADAPTIVE_RUNTIME_KEYS is not set in .env: echo "dev-1:$(openssl rand -hex 32)" (see .env.example)',
  );
}
const appOrigin = new URL(process.env['APP_ORIGIN'] ?? 'http://localhost:3000');

const stack = new ManagedStack({
  dir: `${REPO}target/managed-stack`,
  controlDatabaseUrl: required('STACK_CONTROL_DATABASE_URL'),
  appDatabaseUrl: required('STACK_APP_DATABASE_URL'),
  ports: {
    management: port('MANAGEMENT_PORT', 8000),
    runtime: port('RUNTIME_PORT', 7171),
    app: Number(appOrigin.port || 80),
  },
  runtimeKey: { id: keyId, secret },
  pollIntervalSeconds: positive('STACK_POLL_INTERVAL', 5, 3600),
  // Management accepts 60 s to 30 days (at least 1 h outside test environments).
  leaseSeconds: positive('STACK_LEASE_SECONDS', 86_400, 30 * 86_400),
  echo: process.env['STACK_VERBOSE'] === '1',
});

let stopping = false;
async function shutdown(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    process.stderr.write('stopping the managed stack…\n');
    await stack.stopAll();
  }
  process.exit(code);
}
process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

try {
  const seeded = await stack.prepare();
  await stack.startAll();
  const users = Object.values(MANAGEMENT_USERS).join(', ');
  process.stdout.write(
    [
      '',
      'Managed-mode stack is up (Ctrl-C stops it):',
      `  management     ${stack.managementUrl}  (${users}; password \`${MANAGEMENT_PASSWORD}\`)`,
      `  runtime        ${stack.runtimeUrl}/v1/health  (managed mode, environment ${seeded.environmentId})`,
      `  reference app  ${stack.appUrl}  (demo users: see apps/reference-field-service/README.md)`,
      `  build worker   one Docker container per build (image adaptive-build-worker:dev)`,
      `  state          ${stack.config.dir} (logs/, runtime-cache/, adaptive.policy.json)`,
      `  CLI tokens     ${seeded.tokenFiles.engineer}, ${seeded.tokenFiles.publisher} (0600)`,
      '',
      'Try it (docs/phase3/managed-stack.md):',
      `  export ADAPTIVE_API_URL=${stack.managementUrl} ADAPTIVE_TOKEN="$(cat ${seeded.tokenFiles.engineer})"`,
      '  node --conditions=@adaptive/source packages/cli/src/bin.ts contracts push \\',
      '    apps/reference-field-service/adaptive/contracts/fieldservice.contract.json --app fieldservice --env development',
      '',
    ].join('\n'),
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  await shutdown(1);
}
