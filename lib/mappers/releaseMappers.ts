import type { Release } from '@/generated/prisma/client';
import type { CardReleaseDto, ProjectReleaseDto } from '@/lib/dto/releases';
import { dayOf, isReleaseOpen } from '@/lib/releases/releaseDay';

export function toProjectReleaseDto(row: Release): ProjectReleaseDto {
  return {
    id: row.id,
    version: row.version,
    releaseDate: dayOf(row.releaseDate),
    description: row.description,
    stage: row.stage,
    open: isReleaseOpen(row),
  };
}

/** The release a card is in, as the card's reads carry it. */
export function toCardReleaseDto(
  row: Pick<Release, 'id' | 'version' | 'releaseDate' | 'stage'>,
): CardReleaseDto {
  return {
    id: row.id,
    version: row.version,
    releaseDate: dayOf(row.releaseDate),
    stage: row.stage,
  };
}
