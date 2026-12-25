import { ReleaseCommandUnsupportedError, type ReleaseEnvVar } from '@motir/orchestrator';
import type { HostingManifest } from '@/lib/hosting/manifest';

// THE DATABASE MIGRATION A DIRECTLY BUILT APP DECLARES, applied from Motir's side
// (Story MOTIR-13272 · MOTIR-13494). It decides what the app declares, composes
// the environment and answers what happened; every read and the run itself arrive
// through `deps`, so nothing here reaches a database, a network or a service.
//
// `productionReleaseService` calls it at the release's migrate step, after the
// production database exists and before the deploy, for a `build_directly` project
// only: any other project's migration goes through its hosting port.
//
// ⚠️ THE ENVIRONMENT CARRIES SECRETS. An outcome names a code or a target, never a
// connection string, a line of output or a provider's message.

/** The starter's name for the direct (unpooled) string its migration reads
 *  (`prisma.config.ts`); passed beside `DIRECT_URL`. */
const MIGRATION_DIRECT_ENV_ALIAS = 'DATABASE_URL_UNPOOLED';

/** What one run of the command answers: the port's `ReleaseCommandResult`. */
export interface DirectBuildMigrationRunResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export type DirectBuildMigrationOutcome =
  | { readonly outcome: 'applied' }
  /** The app declares no database, or no migrate command. */
  | { readonly outcome: 'not_declared' }
  | { readonly outcome: 'exited'; readonly exitCode: number | null }
  | { readonly outcome: 'timed_out' }
  /** The target cannot run a one-off command at all. */
  | { readonly outcome: 'unavailable'; readonly target: string };

export interface DirectBuildMigrationInput {
  readonly applicationId: string;
  readonly projectRepositoryId: string;
  readonly commitSha: string;
  /** The release image the command runs in. */
  readonly artifactRef: string;
  /** The release's own resolved production environment. */
  readonly env: readonly ReleaseEnvVar[];
  readonly timeoutSeconds: number;
  /** The commit's manifest, when the caller has already read it. */
  readonly manifest?: HostingManifest;
}

export interface DirectBuildMigrationDeps {
  readonly readManifest: (
    projectRepositoryId: string,
    commitSha: string,
  ) => Promise<HostingManifest>;
  /** The production database's direct credentials. */
  readonly readMigrationEnv: (applicationId: string) => Promise<{ readonly DIRECT_URL: string }>;
  /** Run the command once, to completion. */
  readonly runCommand: (input: {
    readonly imageRef: string;
    readonly command: string;
    readonly env: readonly ReleaseEnvVar[];
    readonly timeoutSeconds: number;
  }) => Promise<DirectBuildMigrationRunResult>;
}

/** The migrate command the app declares, or null when it has nothing to migrate. */
export function directBuildMigrationCommand(manifest: HostingManifest): string | null {
  return manifest.database.kind === 'postgres' ? (manifest.database.migrateCommand ?? null) : null;
}

/** The release's environment with the direct connection string under both of its
 *  names, replacing whatever the release carried there. */
export function directBuildMigrationEnv(
  env: readonly ReleaseEnvVar[],
  directUrl: string,
): ReleaseEnvVar[] {
  const direct: ReleaseEnvVar[] = [
    { name: 'DIRECT_URL', value: directUrl, secret: true },
    { name: MIGRATION_DIRECT_ENV_ALIAS, value: directUrl, secret: true },
  ];
  return [...env.filter((v) => !direct.some((d) => d.name === v.name)), ...direct];
}

export async function runDirectBuildMigration(
  input: DirectBuildMigrationInput,
  deps: DirectBuildMigrationDeps,
): Promise<DirectBuildMigrationOutcome> {
  const manifest =
    input.manifest ?? (await deps.readManifest(input.projectRepositoryId, input.commitSha));
  const command = directBuildMigrationCommand(manifest);
  if (!command) return { outcome: 'not_declared' };

  const { DIRECT_URL } = await deps.readMigrationEnv(input.applicationId);
  let result: DirectBuildMigrationRunResult;
  try {
    result = await deps.runCommand({
      imageRef: input.artifactRef,
      command,
      env: directBuildMigrationEnv(input.env, DIRECT_URL),
      timeoutSeconds: input.timeoutSeconds,
    });
  } catch (error) {
    if (error instanceof ReleaseCommandUnsupportedError) {
      return { outcome: 'unavailable', target: error.target };
    }
    throw error;
  }
  if (result.timedOut) return { outcome: 'timed_out' };
  // No exit code is no success: the run ended and nobody saw how.
  return result.exitCode === 0
    ? { outcome: 'applied' }
    : { outcome: 'exited', exitCode: result.exitCode };
}
