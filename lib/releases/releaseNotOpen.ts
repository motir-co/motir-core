import type { Release } from '@/generated/prisma/client';
import { toCardReleaseDto } from '@/lib/mappers/releaseMappers';
import { ReleaseNotOpenError } from './errors';
import { isReleaseOpen } from './releaseDay';

const byVersion = new Intl.Collator('en', { numeric: true });

/**
 * The refusal of a release that takes no cards. It suggests, out of `releases`, the open one
 * with the earliest date, and the lower version on a shared day.
 */
export function releaseNotOpen(releases: readonly Release[]): ReleaseNotOpenError {
  const [next] = releases
    .filter((release) => isReleaseOpen(release))
    .sort(
      (a, b) =>
        a.releaseDate.getTime() - b.releaseDate.getTime() ||
        byVersion.compare(a.version, b.version),
    );
  return new ReleaseNotOpenError(next ? toCardReleaseDto(next) : null);
}
