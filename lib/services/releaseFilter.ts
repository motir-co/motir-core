import type { FilterAst } from '@/lib/filters/ast';
import { collectFilterReferentIds } from '@/lib/filters/registry';
import { releaseRepository } from '@/lib/repositories/releaseRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

/**
 * A filter as MCP and REST send it, with each release it names by version turned into the
 * release's id (Story MOTIR-7139 · MOTIR-13923), which is the only form the shared filter
 * knows. A value that could be read as both is a version. One that is no version of the
 * project is left as it is: an id, or a value the filter finds nothing for.
 */
export async function filterReleasesById(
  ast: FilterAst,
  projectId: string,
  workspaceId: string,
): Promise<FilterAst> {
  const named = collectFilterReferentIds(ast).releaseIds;
  if (named.length === 0) return ast;
  const releases = await withWorkspaceServiceContext(workspaceId, (tx) =>
    releaseRepository.findByVersions(
      named.map((value) => value.trim()),
      projectId,
      workspaceId,
      tx,
    ),
  );
  const idOf = new Map(releases.map(({ version, id }) => [version, id]));
  return {
    ...ast,
    conditions: ast.conditions.map((condition) =>
      condition.field === 'release' && Array.isArray(condition.value)
        ? {
            ...condition,
            value: (condition.value as string[]).map((value) =>
              typeof value === 'string' ? (idOf.get(value.trim()) ?? value) : value,
            ),
          }
        : condition,
    ),
  };
}
