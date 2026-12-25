// MOTIR-13494 — the migration a directly built app declares: what it runs, with
// what environment, and what each ending is answered as. Every step is injected.
import { describe, expect, it, vi } from 'vitest';
import { ReleaseCommandUnsupportedError, type ReleaseEnvVar } from '@motir/orchestrator';
import {
  directBuildMigrationCommand,
  directBuildMigrationEnv,
  runDirectBuildMigration,
  type DirectBuildMigrationDeps,
  type DirectBuildMigrationRunResult,
} from '@/lib/hosting/directBuildMigration';
import type { HostingManifest } from '@/lib/hosting/manifest';

const DIRECT_URL = 'postgresql://owner:never-in-an-outcome@db.example.com/app';
const COMMAND = 'node node_modules/prisma/build/index.js migrate deploy';
const MANIFEST: HostingManifest = {
  schemaVersion: 1,
  targets: ['serverless'],
  port: 3000,
  healthCheck: { path: '/api/health' },
  startCommand: 'node server.js',
  buildCommand: 'pnpm build',
  requires: { websockets: false, backgroundWork: false },
  database: { kind: 'postgres', migrateCommand: COMMAND },
};
const ENV: ReleaseEnvVar[] = [
  { name: 'APP_NAME', value: 'Notes', secret: false },
  { name: 'DATABASE_URL', value: 'postgresql://pooled', secret: true },
  { name: 'DIRECT_URL', value: 'stale', secret: false },
];
const INPUT = {
  applicationId: 'app-1',
  projectRepositoryId: 'repo-1',
  commitSha: 'a'.repeat(40),
  artifactRef: 'registry.example.com/mh/repo-1/production:abc',
  env: ENV,
  timeoutSeconds: 900,
};

function deps(run: () => Promise<DirectBuildMigrationRunResult>, manifest = MANIFEST) {
  return {
    readManifest: vi.fn(async () => manifest),
    readMigrationEnv: vi.fn(async () => ({ DIRECT_URL })),
    runCommand: vi.fn<DirectBuildMigrationDeps['runCommand']>(run),
  };
}
const ends = (exitCode: number | null, timedOut = false) =>
  deps(async () => ({ exitCode, timedOut }));

describe('directBuildMigrationCommand', () => {
  it('is the declared command, and null when the app has nothing to migrate', () => {
    expect(directBuildMigrationCommand(MANIFEST)).toBe(COMMAND);
    expect(directBuildMigrationCommand({ ...MANIFEST, database: { kind: 'none' } })).toBeNull();
    expect(directBuildMigrationCommand({ ...MANIFEST, database: { kind: 'postgres' } })).toBeNull();
  });
});

describe('directBuildMigrationEnv', () => {
  it('replaces the direct names with the direct string, as secrets, and adds no other', () => {
    expect(directBuildMigrationEnv(ENV, DIRECT_URL)).toEqual([
      ENV[0],
      ENV[1],
      { name: 'DIRECT_URL', value: DIRECT_URL, secret: true },
      { name: 'DATABASE_URL_UNPOOLED', value: DIRECT_URL, secret: true },
    ]);
  });
});

describe('runDirectBuildMigration', () => {
  it('runs the declared command once in the release image and answers applied', async () => {
    const d = ends(0);
    await expect(runDirectBuildMigration({ ...INPUT, manifest: MANIFEST }, d)).resolves.toEqual({
      outcome: 'applied',
    });
    expect(d.readManifest).not.toHaveBeenCalled();
    expect(d.readMigrationEnv).toHaveBeenCalledExactlyOnceWith('app-1');
    expect(d.runCommand).toHaveBeenCalledExactlyOnceWith({
      imageRef: INPUT.artifactRef,
      command: COMMAND,
      env: directBuildMigrationEnv(ENV, DIRECT_URL),
      timeoutSeconds: 900,
    });
  });

  it('reads the commit’s manifest when it is handed none', async () => {
    const d = ends(0);
    await runDirectBuildMigration(INPUT, d);
    expect(d.readManifest).toHaveBeenCalledExactlyOnceWith('repo-1', INPUT.commitSha);
  });

  it('runs nothing, and reads no credential, when nothing is declared', async () => {
    const d = deps(async () => ({ exitCode: 0, timedOut: false }), {
      ...MANIFEST,
      database: { kind: 'none' },
    });
    await expect(runDirectBuildMigration(INPUT, d)).resolves.toEqual({ outcome: 'not_declared' });
    expect(d.readMigrationEnv).not.toHaveBeenCalled();
    expect(d.runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-zero exit', ends(1), { outcome: 'exited', exitCode: 1 }],
    ['an unknown exit', ends(null), { outcome: 'exited', exitCode: null }],
    ['a time-out', ends(null, true), { outcome: 'timed_out' }],
    [
      'a target that refuses',
      deps(async () => {
        throw new ReleaseCommandUnsupportedError('serverless');
      }),
      { outcome: 'unavailable', target: 'serverless' },
    ],
  ])('answers %s, carrying no credential', async (_name, d, expected) => {
    const outcome = await runDirectBuildMigration(INPUT, d);
    expect(outcome).toEqual(expected);
    expect(JSON.stringify(outcome)).not.toContain('postgresql');
  });

  it('lets any other failure of the run through to the release', async () => {
    const down = new Error('down');
    await expect(
      runDirectBuildMigration(
        INPUT,
        deps(async () => {
          throw down;
        }),
      ),
    ).rejects.toBe(down);
  });
});
