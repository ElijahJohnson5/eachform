import { eachform } from '../../../../src/server/eachform.ts';

// Same-origin page route (client-side loads of feature pages). Same protections as the slot
// route; tenant and actor come from our session, and a page this user may not open is the same
// 404 as one that does not exist. The browser never talks to the runtime.
export async function POST(request: Request): Promise<Response> {
  return eachform.handlePageRequest(request);
}
