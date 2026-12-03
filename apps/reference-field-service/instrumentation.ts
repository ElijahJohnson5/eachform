// Next.js server startup hook. Warms up the Adaptive runtime client: a process's first HTTP
// request takes longer than the 100 ms guard budget (Node loads its HTTP client lazily), so
// without this the first guarded completion after a deploy would fail closed.
export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] !== 'nodejs') return;
  const { adaptive } = await import('./src/server/adaptive.ts');
  const health = await adaptive.runtimeHealth();
  if (!health.healthy) console.warn('adaptive: runtime not healthy at startup', health);
}
