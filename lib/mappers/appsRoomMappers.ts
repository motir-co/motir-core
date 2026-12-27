import type { AppsRoomRowDto } from '@/lib/dto/appsRoom';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import type { RunningBuildRecordRow } from '@/lib/repositories/buildRecordRepository';

// Mapper for the Apps settings room (Story MOTIR-13080 · MOTIR-13358).

/**
 * One running build record as an Apps room row. The app is named after the repository row
 * its launch created; a record whose row was deleted (the link is cleared then) takes the
 * project's name. The address is `builtAppPageHref`'s, the one place it is composed.
 */
export function toAppsRoomRowDto(row: RunningBuildRecordRow, projectName: string): AppsRoomRowDto {
  return {
    id: row.id,
    name: row.repository?.name ?? projectName,
    href: builtAppPageHref(row.id),
  };
}
