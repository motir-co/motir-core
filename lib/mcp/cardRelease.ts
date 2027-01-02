import type { WorkItemDto } from '@/lib/dto/workItems';
import { workItemsService } from '@/lib/services/workItemsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { presentMcpWorkItem, type McpWorkItem } from './payloads/workItems';

/** Shared tail for the tools whose answer carries a card's release (MOTIR-13919). */
export const CARD_RELEASE_DESCRIPTION =
  '`release` is the release an item is in, `{ version, releaseDate, stage }`, or null.';

/** The card a write answers, with the release it is in now (MOTIR-13919). */
export async function presentWrittenCard(
  dto: WorkItemDto,
  ctx: ServiceContext,
): Promise<McpWorkItem> {
  const releases = await workItemsService.getReleasesForItems([dto.id], ctx);
  return presentMcpWorkItem(dto, releases.get(dto.id) ?? null);
}
