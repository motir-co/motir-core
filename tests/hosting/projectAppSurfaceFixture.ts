// The rows the app's own surface reads (Story MOTIR-13134 · MOTIR-13455): a build-directly
// project, its builder, the build record, the repository row behind it, its generation job
// and its hosted application with a production address.
//
// A PLAIN MODULE: it imports nothing from a test runner, so the integration gate beside it
// (`projectAppSurface.test.tsx`) and the story's browser suite seed the same scenarios.
// Rows are written through the owner connection so each scenario places its own dates,
// job status and key reference; the workspace, the person and the project are made by the
// shipped services, as a launch makes them.
import type { GenerationJobStatus } from '@/generated/prisma/client';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const SURFACE_PASSWORD = 'app-surface-pass-13134';

export interface SurfaceScenario {
  /** The scenario's own name; also the suffix of every unique value it seeds. */
  readonly key: string;
  /** The app's stored name: the repository row's name, which the surface prints. */
  readonly appName: string;
  /** The project's identifier prefix. */
  readonly identifier: string;
  /** How far ahead the app expires, from the moment it is seeded. Null: it never does. */
  readonly expiresInMs: number | null;
  /**
   * Whether the organisation holds a plan, so the app has no cap. The plan is read from
   * motir-ai, outside the datastore: the caller answers that read from this flag.
   */
  readonly organisationHasPlan: boolean;
  /** The generation job's status. `running` is an app whose build is still being set up. */
  readonly jobStatus: GenerationJobStatus;
  /** The gateway's reference to the app's key, as the build record stores it. */
  readonly gatewayKeyRef: number;
}

/** The fixed scenarios the integration gate and the browser suite share. */
export const SURFACE_SCENARIOS = {
  /** An app on the free allowance that expires in six days and four hours. */
  withExpiry: {
    key: 'with-expiry',
    appName: 'recipe-box',
    identifier: 'RCPB',
    expiresInMs: 6 * DAY_MS + 4 * HOUR_MS + 30 * 60 * 1000,
    organisationHasPlan: false,
    jobStatus: 'succeeded',
    gatewayKeyRef: 41_001,
  },
  /** An app on the free allowance that carries no expiry at all. */
  withoutExpiry: {
    key: 'without-expiry',
    appName: 'team-lunch',
    identifier: 'LNCH',
    expiresInMs: null,
    organisationHasPlan: false,
    jobStatus: 'succeeded',
    gatewayKeyRef: 41_002,
  },
  /** An app whose organisation holds a plan: no cap, and no expiry. */
  organisationPlan: {
    key: 'organisation-plan',
    appName: 'field-notes',
    identifier: 'FLDN',
    expiresInMs: null,
    organisationHasPlan: true,
    jobStatus: 'succeeded',
    gatewayKeyRef: 41_003,
  },
  /** A launched record whose generation job is still running. */
  starting: {
    key: 'starting',
    appName: 'habit-streaks',
    identifier: 'HBIT',
    expiresInMs: 29 * DAY_MS + 30 * 60 * 1000,
    organisationHasPlan: false,
    jobStatus: 'running',
    gatewayKeyRef: 41_004,
  },
} as const satisfies Record<string, SurfaceScenario>;

export type SurfaceScenarioName = keyof typeof SURFACE_SCENARIOS;

/** A workspace and the person building in it, when the caller already has them. */
export interface SurfaceHome {
  readonly workspaceId: string;
  readonly builderId: string;
}

export interface SeedSurfaceOptions {
  /** Seed into this workspace as this person. Left out, a workspace and a builder are made. */
  readonly home?: SurfaceHome;
  /** Makes the builder's email and the production address unique across runs. */
  readonly slug?: string;
  /** The moment the expiry is counted from. Defaults to now. */
  readonly now?: Date;
}

export interface SeededSurface {
  readonly scenario: SurfaceScenario;
  readonly workspaceId: string;
  /** The organisation the workspace belongs to: whose plan the credit read asks about. */
  readonly organizationId: string | null;
  readonly projectId: string;
  readonly projectName: string;
  readonly builderId: string;
  /** Set when this call made the builder; a caller's own builder keeps its own sign-in. */
  readonly builderEmail: string | null;
  readonly password: string;
  /** The app's id in its address: the build record. */
  readonly buildId: string;
  readonly repositoryId: string;
  readonly jobId: string;
  readonly applicationId: string;
  readonly productionAddress: string;
  readonly expiresAt: Date | null;
  readonly gatewayKeyRef: number;
  /** What the surface's read takes as its actor. */
  readonly actor: { readonly userId: string; readonly workspaceId: string };
}

async function makeHome(scenario: SurfaceScenario, slug: string) {
  const email = `app-surface-${scenario.key}-${slug}@example.com`;
  const builder = await usersService.createUser({
    email,
    password: SURFACE_PASSWORD,
    name: 'Bea Builder',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: `Surface ${scenario.key} ${slug}`,
    ownerUserId: builder.id,
  });
  return { home: { workspaceId: workspace.id, builderId: builder.id }, email };
}

/** The repository row, its generation job and its hosted application, for one project. */
async function seedAppRows(
  scenario: SurfaceScenario,
  owner: { workspaceId: string; projectId: string; builderId: string },
  slug: string,
  now: Date,
) {
  const { workspaceId, projectId } = owner;
  const repository = await projectRepoSetService.addRow(
    projectId,
    { role: 'web', name: scenario.appName },
    { userId: owner.builderId, workspaceId },
  );
  const running = scenario.jobStatus === 'running';
  const job = await adminDb.generationJob.create({
    data: {
      workspaceId,
      projectId,
      projectRepositoryId: repository.id,
      hostingUseCase: 'mvp',
      reportTokenHash: `hash-${scenario.key}-${slug}`,
      status: scenario.jobStatus,
      startedAt: new Date(now.getTime() - 10 * 60 * 1000),
      endedAt: running ? null : new Date(now.getTime() - 5 * 60 * 1000),
    },
  });
  const productionAddress = `${scenario.appName}--surface-${slug}.motir.site`;
  const application = await adminDb.hostedApplication.create({
    data: {
      workspaceId,
      projectId,
      projectRepositoryId: repository.id,
      target: 'fly',
      slug: scenario.appName,
      productionAddress,
      productionEnabledAt: now,
    },
  });
  return { repositoryId: repository.id, jobId: job.id, application, productionAddress };
}

/**
 * Seed one scenario: the build-directly project (made the builder's active project), the
 * repository row, the generation job, the hosted application with its production address,
 * and the launched build record carrying the scenario's expiry and key reference.
 */
export async function seedProjectAppSurfaceScenario(
  scenario: SurfaceScenario,
  options: SeedSurfaceOptions = {},
): Promise<SeededSurface> {
  const slug = options.slug ?? scenario.key;
  const now = options.now ?? new Date();
  const made = options.home ? null : await makeHome(scenario, slug);
  const home = options.home ?? made!.home;
  const { workspaceId, builderId } = home;

  const project = await projectsService.createProject({
    workspaceId,
    actorUserId: builderId,
    name: `Surface ${scenario.appName}`,
    identifier: scenario.identifier,
    kind: 'build_directly',
  });
  await projectsService.setActiveProject({ userId: builderId, workspaceId, projectId: project.id });

  const rows = await seedAppRows(
    scenario,
    { workspaceId, projectId: project.id, builderId },
    slug,
    now,
  );
  const expiresAt =
    scenario.expiresInMs === null ? null : new Date(now.getTime() + scenario.expiresInMs);
  const build = await adminDb.buildRecord.create({
    data: {
      workspaceId,
      projectId: project.id,
      userId: builderId,
      choiceId: `surface-choice-${scenario.key}-${slug}`,
      repositoryId: rows.repositoryId,
      generationJobId: rows.jobId,
      hostingUseCase: 'mvp',
      gatewayKeyRef: scenario.gatewayKeyRef,
      outcome: 'launched',
      claimedAt: now,
      expiresAt,
    },
  });
  const workspace = await adminDb.workspace.findUniqueOrThrow({ where: { id: workspaceId } });

  return {
    scenario,
    workspaceId,
    organizationId: workspace.organizationId,
    projectId: project.id,
    projectName: project.name,
    builderId,
    builderEmail: made?.email ?? null,
    password: SURFACE_PASSWORD,
    buildId: build.id,
    repositoryId: rows.repositoryId,
    jobId: rows.jobId,
    applicationId: rows.application.id,
    productionAddress: rows.productionAddress,
    expiresAt,
    gatewayKeyRef: scenario.gatewayKeyRef,
    actor: { userId: builderId, workspaceId },
  };
}

/** Row counts of every table opening the surface could touch. */
export async function countSurfaceRows(): Promise<Record<string, number>> {
  const [builds, repositories, jobs, applications, projects] = await Promise.all([
    adminDb.buildRecord.count(),
    adminDb.projectRepo.count(),
    adminDb.generationJob.count(),
    adminDb.hostedApplication.count(),
    adminDb.project.count(),
  ]);
  return { builds, repositories, jobs, applications, projects };
}
