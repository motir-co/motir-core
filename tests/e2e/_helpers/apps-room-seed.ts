import { adminDb } from './db-reset';
import { giveAppAddress } from './build-directly-seed';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { APPS_ROOM_PAGE_SIZE } from '@/lib/services/appsRoomService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { seedBuild, seedJob, type BuildOwner } from '../../buildDirectly/buildProgressFixtures';
import { setProjectAccess } from '../../helpers/projectAccess';
import { setWorkspaceRoleFor } from '../../helpers/workspaceRoleFixtures';

// Seed for the Apps settings room's E2E and acceptance recording (Story MOTIR-13080 ·
// Subtask MOTIR-13364).
//
// One workspace holding three projects, built through the shipped services:
//
//   busy    a regular project with more running apps than one page of the room's read
//           returns, plus three builds that are not running apps (still generating, failed,
//           stopped for no credit). Only its members may open it.
//   quiet   a regular project with one repository and no app. The repository is one Motir
//           hosts, or with `quiet: 'organisation'` one the organisation brought.
//   direct  a build-directly project with a repository.
//
// A free organisation holds three projects, so the two shapes of the quiet project are one
// project seeded either way rather than a fourth.
//
// Three people: a MEMBER of all three projects, who lands in the busy one; an OUTSIDER who
// belongs to the workspace and to no project, so cannot browse the busy one, and lands in
// the quiet one; and an ADMIN, who lands in the quiet one, for the repositories room that a
// member is not offered.

export const APPS_ROOM_PASSWORD = 'apps-room-e2e-pass-13080';

/** How many running apps the busy project holds: one full page and a short second one. */
export const RUNNING_APP_COUNT = APPS_ROOM_PAGE_SIZE + 3;

export interface SeededApp {
  buildId: string;
  /** The name its row shows: the name of the repository its build record points at. */
  name: string;
  repositoryId: string;
}

export interface AppsRoomSeed {
  password: string;
  workspaceId: string;
  memberEmail: string;
  memberId: string;
  outsiderEmail: string;
  outsiderId: string;
  /** An administrator, who lands in the quiet project: the rooms beside Apps ask for more. */
  adminEmail: string;
  busy: {
    id: string;
    key: string;
    name: string;
    /** Every running app, in the order the room's read returns them (newest first). */
    running: SeededApp[];
    /** The names of the builds that are not running apps. */
    notRunning: string[];
    /** The address the newest running app answers at. */
    newestAddress: string;
  };
  quiet: { id: string; name: string; repositoryName: string };
  direct: { id: string; name: string };
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

export async function seedAppsRoom(
  slug: string,
  options: { quiet?: 'motir' | 'organisation' } = {},
): Promise<AppsRoomSeed> {
  const owner = await usersService.createUser({
    email: `apps-owner-${slug}@example.com`,
    password: APPS_ROOM_PASSWORD,
    name: 'Olivia Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Apps Room Workspace',
    ownerUserId: owner.id,
  });
  const workspaceId = workspace.id;
  const ctx = { userId: owner.id, workspaceId };

  const busy = await projectsService.createProject({
    workspaceId,
    actorUserId: owner.id,
    name: 'Dog Walks',
    identifier: 'WALK',
  });
  const quiet = await projectsService.createProject({
    workspaceId,
    actorUserId: owner.id,
    name: 'Quiet Corner',
    identifier: 'QUIET',
  });
  const direct = await projectsService.createProject({
    workspaceId,
    actorUserId: owner.id,
    name: 'Weekend App',
    identifier: 'WKND',
    kind: 'build_directly',
  });

  const o: BuildOwner = { workspaceId, projectId: busy.id, ownerId: owner.id, ctx };
  const repository = async (name: string): Promise<string> =>
    (await projectRepoSetService.addRow(busy.id, { role: 'web', name }, ctx)).id;

  // Running apps, a minute apart, so the read's order is the reverse of this loop.
  const running: SeededApp[] = [];
  for (let i = 0; i < RUNNING_APP_COUNT; i++) {
    const name = `walks-app-${String(i + 1).padStart(2, '0')}`;
    const repositoryId = await repository(name);
    const generationJobId = await seedJob(o, { status: 'succeeded', repositoryId });
    const buildId = await seedBuild(o, {
      generationJobId,
      repositoryId,
      outcome: 'launched',
      createdAt: at(i),
    });
    running.unshift({ buildId, name, repositoryId });
  }

  // Builds that are not running apps, each newer than every running one.
  const notRunning = ['still-generating', 'build-failed', 'out-of-credit'];
  const generating = await repository(notRunning[0]!);
  const failed = await repository(notRunning[1]!);
  const stopped = await repository(notRunning[2]!);
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'running', repositoryId: generating }),
    repositoryId: generating,
    outcome: 'launching',
    createdAt: at(60),
  });
  await seedBuild(o, {
    generationJobId: await seedJob(o, { status: 'failed', repositoryId: failed }),
    repositoryId: failed,
    outcome: 'failed',
    createdAt: at(61),
  });
  await seedBuild(o, {
    generationJobId: await seedJob(o, {
      status: 'stopped_for_no_credit',
      repositoryId: stopped,
    }),
    repositoryId: stopped,
    outcome: 'launched',
    createdAt: at(62),
  });

  // The newest running app is the one a walk opens: it is hosted and has an address.
  const newest = running[0]!;
  await adminDb.projectRepo.update({
    where: { id: newest.repositoryId },
    data: { state: 'created', hostingTarget: 'serverless' },
  });
  const newestAddress = await giveAppAddress(newest.repositoryId);

  const quietRepository = await projectRepoSetService.addRow(
    quiet.id,
    { role: 'web', name: 'quiet-corner-web' },
    ctx,
  );
  if (options.quiet === 'organisation') {
    await adminDb.projectRepo.update({
      where: { id: quietRepository.id },
      data: { seedSource: SEED_SOURCE_ORGANIZATION },
    });
  }
  await projectRepoSetService.addRow(direct.id, { role: 'web', name: 'weekend-app-web' }, ctx);

  // Only the busy project's members may open it.
  await setProjectAccess(adminDb, busy.id, 'members');

  const person = async (
    label: string,
    name: string,
    projectIds: string[],
    landsIn: string,
    role: 'admin' | 'member' = 'member',
  ) => {
    const email = `apps-${label}-${slug}@example.com`;
    const user = await usersService.createUser({ email, password: APPS_ROOM_PASSWORD, name });
    await workspacesService.addMember({ userId: user.id, workspaceId });
    for (const projectId of projectIds) {
      await adminDb.projectMembership.create({ data: { userId: user.id, projectId, workspaceId } });
    }
    await setWorkspaceRoleFor(user.id, workspaceId, role);
    await adminDb.workspaceMembership.update({
      where: { userId_workspaceId: { userId: user.id, workspaceId } },
      data: { activeProjectId: landsIn },
    });
    return { email, id: user.id };
  };
  const member = await person('member', 'Mina Member', [busy.id, quiet.id, direct.id], busy.id);
  const outsider = await person('outsider', 'Otto Outsider', [], quiet.id);
  const admin = await person(
    'admin',
    'Ada Admin',
    [busy.id, quiet.id, direct.id],
    quiet.id,
    'admin',
  );

  return {
    password: APPS_ROOM_PASSWORD,
    workspaceId,
    memberEmail: member.email,
    memberId: member.id,
    outsiderEmail: outsider.email,
    outsiderId: outsider.id,
    adminEmail: admin.email,
    busy: {
      id: busy.id,
      key: busy.identifier,
      name: busy.name,
      running,
      notRunning,
      newestAddress,
    },
    quiet: { id: quiet.id, name: quiet.name, repositoryName: quietRepository.name },
    direct: { id: direct.id, name: direct.name },
  };
}

/** Make `projectId` the project `userId` is in, as the seed's own landing write does. */
export async function landIn(seed: AppsRoomSeed, userId: string, projectId: string): Promise<void> {
  await adminDb.workspaceMembership.update({
    where: { userId_workspaceId: { userId, workspaceId: seed.workspaceId } },
    data: { activeProjectId: projectId },
  });
}

/** Row counts of the tables the room's reads touch. */
export async function countAppsRoomRows(): Promise<Record<string, number>> {
  const [builds, jobs, repositories, projects] = await Promise.all([
    adminDb.buildRecord.count(),
    adminDb.generationJob.count(),
    adminDb.projectRepo.count(),
    adminDb.project.count(),
  ]);
  return { builds, jobs, repositories, projects };
}

/**
 * Hold every read of the build records open while `during` runs: a lock on the table, taken
 * on the owner connection the reset helper already opens. `cancelWaiting` cancels, at the
 * database, every statement then waiting on that lock, and answers how many it cancelled.
 */
export async function whileBuildRecordsLocked<T>(
  during: (lock: { cancelWaiting: () => Promise<number> }) => Promise<T>,
): Promise<T> {
  return adminDb.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE build_record IN ACCESS EXCLUSIVE MODE');
      const cancelWaiting = async (): Promise<number> => {
        const cancelled = await tx.$queryRawUnsafe<{ pid: number }[]>(
          `SELECT pid, pg_cancel_backend(pid) FROM pg_locks
            WHERE NOT granted AND relation = 'build_record'::regclass
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND pid <> pg_backend_pid()`,
        );
        return cancelled.length;
      };
      return during({ cancelWaiting });
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
}
