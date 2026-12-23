import type { BrowserContext, Route } from '@playwright/test';
import type { GenerationStage } from '@/lib/hosting/generationStageEvents';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { writeLaunch } from '../../buildDirectly/buildProgressFixtures';
import { BUILD_DIRECTLY_PASSWORD, seedBuildDirectly } from './build-directly-seed';
import { adminDb } from './db-reset';

// Seed and boundary for the two pages of Story MOTIR-8364 (Subtask MOTIR-13281): the build
// page at `/apps` and the built app's page.
//
//  - `seedBuildPage` is the state a spec starts from when it does not drive a launch: a
//    build-directly project with its build record, its job and an ordered set of stage events.
//  - `giveAppAddress` puts a built repository online as far as Motir's own records go. A
//    launch creates no hosted application, so the walk does it after the build succeeds.
//  - `AppDocument` stands in for the running app. No app is reachable from a test lane, so
//    what it proves is the page's frame and its states, never a deployed app.

/** The base the lanes' tenant addresses hang on; no name under it resolves. */
const TENANT_BASE = 'motir.e2e';

/**
 * Claim a workspace subdomain when the workspace has none, create the repository's hosted
 * application and answer the address its record holds. The subdomain is written as the row
 * a claim writes, because the tenant domain is the SERVER's environment and this runs in
 * the test process.
 */
export async function giveAppAddress(repositoryId: string): Promise<string> {
  const { workspaceId } = await adminDb.projectRepo.findUniqueOrThrow({
    where: { id: repositoryId },
  });
  const claimed = await adminDb.publicAddress.count({
    where: { workspaceId, kind: 'workspace_subdomain', status: 'active' },
  });
  if (claimed === 0) {
    await adminDb.publicAddress.create({
      data: {
        workspaceId,
        hostname: `w${workspaceId.slice(-8).toLowerCase()}.${TENANT_BASE}`,
        kind: 'workspace_subdomain',
        status: 'active',
      },
    });
  }
  const { productionAddress } = await hostedApplicationService.ensureApplication(repositoryId);
  if (!productionAddress) throw new Error(`repository ${repositoryId} got no production address`);
  return productionAddress;
}

export interface BuildPageSeed {
  email: string;
  password: string;
  userId: string;
  workspaceId: string;
  /** The build-directly project that owns the build. */
  projectId: string;
  projectName: string;
  regularId: string;
  regularName: string;
  buildId: string;
  jobId: string;
  /** The address the build's hosted application record holds. */
  address: string;
}

/**
 * A workspace with a regular project (the one the person signs in on) and a build-directly
 * project holding one build whose job reached `stages` and is, or ended, as `job` says.
 */
export async function seedBuildPage(
  slug: string,
  input: {
    stages: readonly GenerationStage[];
    job?: { status: 'running' | 'succeeded' | 'failed'; reason?: string };
  },
): Promise<BuildPageSeed> {
  const seed = await seedBuildDirectly(slug);
  const { id: userId } = await adminDb.user.findUniqueOrThrow({
    where: { email: seed.adminEmail },
  });
  const job = input.job ?? { status: 'running' as const };
  const launch = await writeLaunch(
    {
      workspaceId: seed.workspaceId,
      projectId: seed.withoutRepoId,
      ownerId: userId,
      ctx: { userId, workspaceId: seed.workspaceId },
    },
    {
      stages: input.stages,
      job: { ...job, endedAt: job.status === 'running' ? null : new Date() },
    },
  );
  await adminDb.projectRepo.update({
    where: { id: launch.repositoryId },
    data: { state: 'created', hostingTarget: 'serverless' },
  });
  return {
    email: seed.adminEmail,
    password: BUILD_DIRECTLY_PASSWORD,
    userId,
    workspaceId: seed.workspaceId,
    projectId: seed.withoutRepoId,
    projectName: seed.withoutRepoName,
    regularId: seed.regularId,
    regularName: seed.regularName,
    buildId: launch.buildId,
    jobId: launch.jobId!,
    address: await giveAppAddress(launch.repositoryId),
  };
}

/** The heading the stand-in app shows, so a spec can tell that the app itself is on screen. */
export const APP_DOCUMENT_HEADING = 'Dog walks this week';

const APP_DOCUMENT = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>${APP_DOCUMENT_HEADING}</title></head>
  <body style="font-family: system-ui; margin: 0; padding: 2rem">
    <h1>${APP_DOCUMENT_HEADING}</h1>
    <ul><li>Monday, 09:00: Biscuit</li><li>Tuesday, 14:30: Olive</li></ul>
    <button type="button">Add a walk</button>
  </body>
</html>`;

/** The document at the app's address, answered by request interception in one context. */
export class AppDocument {
  private mode: 'served' | 'held' | 'blocked' = 'served';
  private held: Route[] = [];

  private constructor(readonly address: string) {}

  /** Intercept every request to `address` in `context`; it starts out served. */
  static async at(context: BrowserContext, address: string): Promise<AppDocument> {
    const app = new AppDocument(address);
    await context.route(
      (url) => url.host === address,
      (route) => app.answer(route),
    );
    return app;
  }

  get url(): string {
    return `https://${this.address}/`;
  }

  /** Answer from now on, and answer whatever is still held open. */
  async serve(): Promise<void> {
    this.mode = 'served';
    const waiting = this.held;
    this.held = [];
    for (const route of waiting) await this.answer(route);
  }

  /** Leave requests open and unanswered until `serve`. */
  hold(): void {
    this.mode = 'held';
  }

  /** Refuse the connection, as an address nothing answers at does. */
  block(): void {
    this.mode = 'blocked';
  }

  private async answer(route: Route): Promise<void> {
    if (this.mode === 'held') this.held.push(route);
    else if (this.mode === 'blocked') await route.abort('connectionrefused');
    else await route.fulfill({ contentType: 'text/html; charset=utf-8', body: APP_DOCUMENT });
  }
}
