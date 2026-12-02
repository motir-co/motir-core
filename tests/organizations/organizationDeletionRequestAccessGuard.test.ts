import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, stripComments } from '../helpers/importGraph';

// ONLY THE REPOSITORY REACHES `organization_deletion_request` (Story MOTIR-6306 ·
// Subtask MOTIR-6391). Every read and write of the organization-deletion table goes
// through `lib/repositories/organizationDeletionRequestRepository.ts`; no other file
// under `lib/`, `app/`, `components/` or `scripts/` may address the Prisma model.
//
// ⚠️ MOTIR-12466 MOVED THIS SCAN OUT OF `organizationDeletionRequest.test.ts`. There
// it ran in the sharded, database-backed Vitest job under the 15 s `testTimeout`,
// walking the four roots with `readdirSync`/`statSync` — once for each of its two
// cases — and it crept from 3.4 s on a quiet box to 16.5 s on a loaded runner,
// failing `Vitest (4/20)` on pull requests that touched none of those roots. It is a
// whole-tree read of the source as DATA: no database, nothing imported from `lib/`,
// `app/` or `components/`. That is the structural-guard lane's shape exactly
// (`tests/helpers/structuralGuardLane.ts`), so it runs there, and it now lists the
// tree ONCE through `git ls-files` and shares that one read between its cases.

const ACCESSOR = /\.organizationDeletionRequest\b/;
/** The cheap substring every match of `ACCESSOR` contains, checked before stripping. */
const NEEDLE = '.organizationDeletionRequest';
const SOURCE_DIRS = ['lib', 'app', 'components', 'scripts'] as const;
const ALLOWED_PREFIX = 'lib/repositories/';
const REPOSITORY = 'lib/repositories/organizationDeletionRequestRepository.ts';

/** Whether `source` addresses the model in code, not merely in a comment. */
function addressesModel(source: string): boolean {
  return source.includes(NEEDLE) && ACCESSOR.test(stripComments(source));
}

interface Scan {
  /** Every tracked `.ts`/`.tsx` file under the four roots, repository-relative. */
  files: string[];
  /** The subset of `files` whose code addresses the model. */
  addressing: string[];
}

let cached: Scan | undefined;

/** One `git ls-files` of the four roots, each file read once — shared by every case. */
function scan(): Scan {
  if (cached) return cached;
  const files = execFileSync('git', ['ls-files', '-z', '--', ...SOURCE_DIRS], {
    cwd: REPO_ROOT,
    maxBuffer: 256 * 1024 * 1024,
  })
    .toString('utf8')
    .split('\0')
    .filter(
      (file) =>
        /\.(ts|tsx)$/.test(file) &&
        !file.split('/').some((segment) => segment === 'node_modules' || segment.startsWith('.')),
    );
  const addressing = files.filter((file) => {
    let source: string;
    try {
      source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    } catch {
      return false; // tracked but deleted in this worktree
    }
    return addressesModel(source);
  });
  cached = { files, addressing };
  return cached;
}

describe('only the repository reaches the table', () => {
  it('reads code, not comments, as an access', () => {
    expect(addressesModel('await tx.organizationDeletionRequest.findFirst();')).toBe(true);
    expect(addressesModel('// tx.organizationDeletionRequest.findFirst()\nconst a = 1;')).toBe(
      false,
    );
    expect(addressesModel('/* db.organizationDeletionRequest */ const b = 2;')).toBe(false);
    expect(addressesModel('db.organizationDeletionRequestsArchive.count()')).toBe(false);
    expect(addressesModel('const organizationDeletionRequest = 1;')).toBe(false);
  });

  it('the scan reached every root it names', () => {
    const { files } = scan();
    for (const dir of SOURCE_DIRS) {
      expect(
        files.some((file) => file.startsWith(`${dir}/`)),
        `no tracked .ts/.tsx under ${dir}/`,
      ).toBe(true);
    }
    expect(files).toContain(REPOSITORY);
  });

  it('no file outside lib/repositories/ addresses the model', () => {
    expect(scan().addressing.filter((file) => !file.startsWith(ALLOWED_PREFIX))).toEqual([]);
  });

  it('the repository that IS allowed to exists', () => {
    expect(scan().addressing.filter((file) => file.startsWith('lib/'))).toEqual([REPOSITORY]);
  });
});
