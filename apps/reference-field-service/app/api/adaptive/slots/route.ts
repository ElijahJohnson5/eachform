import { adaptive } from '../../../../src/server/adaptive.ts';

// Same-origin slot route for <FeatureSlot>. The SDK checks the CSRF header and origin, takes
// tenant and actor from our session (resolveContext), asks the runtime which panels apply and
// resolves their data with our resource resolvers. The browser never talks to the runtime.
export async function POST(request: Request): Promise<Response> {
  return adaptive.handleSlotRequest(request);
}
