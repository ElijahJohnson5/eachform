import { handleGetJob } from '../../../../src/server/api/jobs-api.ts';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleGetJob(request, (await params).id);
}
