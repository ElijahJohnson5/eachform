import { eachform } from '../../../../src/server/eachform.ts';

// Same-origin page submit route (record forms on feature pages, ADR-0016). Same protections as
// the submit route; tenant and actor come from our session, the page is re-resolved through the
// runtime, and every record write is decided by the custom.page access class (our job rules).
// The browser never talks to the runtime.
export async function POST(request: Request): Promise<Response> {
  return eachform.handlePageSubmitRequest(request);
}
