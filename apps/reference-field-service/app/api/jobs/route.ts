import { handleListJobs } from '../../../src/server/api/jobs-api.ts';

export async function GET(request: Request): Promise<Response> {
  return handleListJobs(request);
}
