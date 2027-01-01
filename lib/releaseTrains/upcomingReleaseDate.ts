import type { ReleaseTrainDto } from '@/lib/dto/releaseTrains';

/**
 * The day a train's next release goes out: its soonest scheduled release, else the day
 * its schedule steps from. The two differ once a release has gone out, because the
 * schedule keeps stepping from the day the person set.
 */
export function upcomingReleaseDate(
  train: Pick<ReleaseTrainDto, 'releases' | 'nextReleaseDate'>,
): string {
  return train.releases[0]?.releaseDate ?? train.nextReleaseDate;
}
