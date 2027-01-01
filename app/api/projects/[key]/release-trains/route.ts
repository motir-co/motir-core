import { NextResponse } from 'next/server';
import type { CreateReleaseTrainInput } from '@/lib/dto/releaseTrains';
import { answerReleaseTrains, readJsonObject } from '@/lib/releaseTrains/routeHandler';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { releaseTrainService } from '@/lib/services/releaseTrainService';

// /api/projects/[key]/release-trains (Story MOTIR-7138 · MOTIR-13853).
//   GET  → 200 { trains }: each with its next three releases. Whoever browses the project.
//   POST → 201, the stored train. `project:administer`.
// Every refusal's status is in `lib/releaseTrains/errorResponse.ts`.

type Params = { params: Promise<{ key: string }> };

export async function GET(_req: Request, { params }: Params): Promise<Response> {
  return answerReleaseTrains((await params).key, async (project) =>
    NextResponse.json({ trains: await releaseTrainService.listTrains(project) }),
  );
}

export async function POST(req: Request, { params }: Params): Promise<Response> {
  return answerReleaseTrains((await params).key, async (project, projectId) => {
    await projectAccessService.assertCanManage(projectId, project.ctx);
    const read = await readJsonObject(req);
    if (!read.ok) return read.response;
    // Forwarded as it came: the service reads every field and refuses a wrong one.
    const input = read.body as CreateReleaseTrainInput;
    return NextResponse.json(await releaseTrainService.createTrain({ ...project, input }), {
      status: 201,
    });
  });
}
