import type { ActivityEntryPartDto, ActivityValueDto } from '@/lib/dto/activity';

/**
 * ONE ROW OF THE FEED. Nearly always one part of an entry. A card put into a release together
 * with its parent, and a card created in its parent's release, are one sentence each, drawn
 * from two or three parts (Story MOTIR-7139 · MOTIR-13924).
 */
export type ActivityRow =
  | ActivityEntryPartDto
  | {
      kind: 'releaseWithParent';
      created: boolean;
      /** Null when the parent is deleted or the reader may not see it. */
      parent: ActivityValueDto | null;
      from: ActivityValueDto;
      to: ActivityValueDto;
    };

type FieldPart = Extract<ActivityEntryPartDto, { kind: 'field' }>;

export function activityRows(parts: readonly ActivityEntryPartDto[]): ActivityRow[] {
  const isField = (part: ActivityEntryPartDto): part is FieldPart => part.kind === 'field';
  const change = parts.filter(isField).find((part) => part.withParent);
  if (!change) return [...parts];
  const named = parts.filter(isField).find((part) => part.field === 'releaseAddedWith');
  const created = parts.some((part) => part.kind === 'created');
  return parts
    .filter((part) => part !== named && part.kind !== 'created')
    .map((part) =>
      part === change
        ? {
            kind: 'releaseWithParent',
            created,
            parent: named?.to ?? null,
            from: change.from,
            to: change.to,
          }
        : part,
    );
}
