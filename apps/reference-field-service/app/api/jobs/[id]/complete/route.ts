import { handleCompleteJob } from '../../../../../src/server/api/jobs-api.ts';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleCompleteJob(request, (await params).id);
}
