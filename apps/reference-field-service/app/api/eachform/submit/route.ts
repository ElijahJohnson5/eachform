import { eachform } from '../../../../src/server/eachform.ts';

// Same-origin submit route for feature forms and buttons. Same protections as the slot route;
// the SDK re-resolves the panel through the runtime, validates the values, writes the feature
// record and runs the allowlisted host action (jobs.recordInspection) with our authorization.
export async function POST(request: Request): Promise<Response> {
  return eachform.handleSubmitRequest(request);
}
