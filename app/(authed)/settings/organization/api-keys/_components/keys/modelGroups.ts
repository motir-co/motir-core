import type { MintModelOption } from './MintKeyForm';

// THE GROUPS OF THE ALLOWED-MODELS SECTION (MOTIR-13025 · design/api-keys
// `api-keys--allowed-models`). Pure, so the grouping and the selection arithmetic are
// proved without a DOM.

/** The id that stands for models whose provider the price list did not name. */
export const UNKNOWN_PROVIDER_ID = '';

export interface ModelGroup {
  /** The provider id, or `UNKNOWN_PROVIDER_ID` for the group of models with none. */
  id: string;
  /** The provider's display name; empty for the unknown group (the view words it). */
  name: string;
  models: MintModelOption[];
}

/**
 * The models grouped under their provider. Providers are sorted by display name; the
 * models of a provider keep the order the price list gave them; a model with no
 * provider (an older motir-ai that does not name one) is collected in a last group of
 * its own so it can still be seen and selected. A provider with no model has no group.
 */
export function groupModelsByProvider(models: readonly MintModelOption[]): ModelGroup[] {
  const byProvider = new Map<string, ModelGroup>();
  for (const model of models) {
    const id = model.provider?.id ?? UNKNOWN_PROVIDER_ID;
    let group = byProvider.get(id);
    if (!group) {
      group = { id, name: model.provider?.name ?? '', models: [] };
      byProvider.set(id, group);
    }
    group.models.push(model);
  }
  const named = [...byProvider.values()].filter((g) => g.id !== UNKNOWN_PROVIDER_ID);
  named.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const unknown = byProvider.get(UNKNOWN_PROVIDER_ID);
  return unknown ? [...named, unknown] : named;
}

/** How many of a group's models are in the selection. */
export function selectedCount(group: ModelGroup, selected: ReadonlySet<string>): number {
  let count = 0;
  for (const m of group.models) if (selected.has(m.id)) count += 1;
  return count;
}

/**
 * The models a key is created with: `null` (an unrestricted key, which also covers
 * models added later) when every model is selected or no list was read, otherwise the
 * selected ids in the list's own order. An empty selection is not decided here — the
 * form refuses it before it asks.
 */
export function modelsForKey(
  models: readonly MintModelOption[],
  selected: ReadonlySet<string>,
): string[] | null {
  const chosen = models.filter((m) => selected.has(m.id)).map((m) => m.id);
  return chosen.length === models.length ? null : chosen;
}
