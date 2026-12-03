import { handleVerifyPhoto } from '../../../../../../../src/server/api/jobs-api.ts';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; photoId: string }> },
): Promise<Response> {
  const { id, photoId } = await params;
  return handleVerifyPhoto(request, id, photoId);
}
