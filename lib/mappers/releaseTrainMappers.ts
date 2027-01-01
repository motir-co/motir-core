import type { ReleaseTrainDto } from '@/lib/dto/releaseTrains';
import { UPCOMING_RELEASES, dayOf } from '@/lib/releaseTrains/schedule';
import type { ReleaseTrainWithCalendar } from '@/lib/repositories/releaseTrainRepository';

/** A stored train as the room and the API read it: no release that has gone out. */
export function toReleaseTrainDto(row: ReleaseTrainWithCalendar): ReleaseTrainDto {
  return {
    id: row.id,
    name: row.name,
    repositories: row.repositories.map(({ projectRepository: { id, name } }) => ({ id, name })),
    cadence: row.cadence,
    cadenceWeeks: row.cadenceIntervalWeeks,
    nextReleaseDate: dayOf(row.nextReleaseDate),
    timezone: row.timezone,
    versionScheme: row.versionScheme,
    version: row.versionLabel,
    paused: row.pausedAt !== null,
    archived: row.archivedAt !== null,
    releases: row.releases
      .filter((release) => release.stage === 'planned')
      .slice(0, UPCOMING_RELEASES)
      .map(({ id, version, releaseDate, stage }) => ({
        id,
        version,
        releaseDate: dayOf(releaseDate),
        stage,
      })),
  };
}
