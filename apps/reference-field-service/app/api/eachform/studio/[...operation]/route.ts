import { studioHandlers } from '../../../../../src/server/studio.ts';

interface StudioRouteContext {
  readonly params: Promise<{ operation: string[] }>;
}

async function handle(request: Request, context: StudioRouteContext): Promise<Response> {
  const handlers = studioHandlers();
  if (!handlers) {
    return Response.json(
      { code: 'studio_not_configured' },
      {
        status: 503,
        headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
      },
    );
  }
  return handlers.handle(request, (await context.params).operation);
}

export { handle as GET, handle as POST };
