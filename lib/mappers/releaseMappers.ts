import type { Release } from '@/generated/prisma/client';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import { dayOf } from '@/lib/releases/releaseDay';

export function toProjectReleaseDto(row: Release): ProjectReleaseDto {
  return {
    id: row.id,
    version: row.version,
    releaseDate: dayOf(row.releaseDate),
    description: row.description,
    stage: row.stage,
  };
}
