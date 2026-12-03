import { handleMarkChecklistComplete } from '../../../../../src/server/api/jobs-api.ts';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleMarkChecklistComplete(request, (await params).id);
}
