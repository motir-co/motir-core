// The plan of a change (MOTIR-13581): the model's reply read as the app's RESULTING
// domain, and the one function that decides every id.
//
// The reply is the first build's own entity, screen and action shape — validated by the
// first build's own strict parser — except that each entity and screen may name the
// stored manifest entry it continues, by that entry's id. `reconcileChangeManifest`
// resolves each resulting entry to a stored one by that id first and by the stored name
// second. A resolved entry keeps the stored id, so a kept screen keeps the page path its
// id yields and a renamed entity keeps its id instead of becoming a new one. Only an
// entry the manifest did not hold gets a derived id, and a stored entry nothing resolves
// to is a removal.

import { DomainDesignError } from '../domainDesignErrors.js';
import { parseDomainPlan, stripFence, type DomainPlan } from '../domainPlan.js';
import type { ServedUseCase } from '../rulePackLoader.js';
import type { ChangeManifest, ChangeManifestEntry } from './changeManifest.js';

/** The reply key an entity or screen names its stored manifest entry under. */
export const MANIFEST_ID_KEY = 'manifestId';

export interface ParsedChangePlan {
  /** The resulting domain, with ids derived from names as the first build derives them. */
  plan: DomainPlan;
  /** The manifest id each entity and screen cited, in the plan's order; null where none. */
  cited: { entities: (string | null)[]; screens: (string | null)[] };
}

export interface ReconciledChange {
  /** The resulting domain with every id decided: stored for a kept entry, derived for a new one. */
  plan: DomainPlan;
  /** The ids of the entities and screens the manifest already held. */
  keptEntityIds: string[];
  keptScreenIds: string[];
  /** The stored entries nothing in the resulting domain resolved to. */
  removedEntities: ChangeManifestEntry[];
  removedScreens: ChangeManifestEntry[];
}

const invalid = (reason: string): DomainDesignError =>
  new DomainDesignError('invalid_reply', reason);

function citations(raw: unknown, kind: string): (string | null)[] {
  return (raw as Record<string, unknown>[]).map((entry, index) => {
    const cited = entry[MANIFEST_ID_KEY];
    if (cited === undefined || cited === null) return null;
    if (typeof cited !== 'string' || cited.trim() === '') {
      throw invalid(`The ${kind} ${index + 1} names a manifest id that is not text.`);
    }
    return cited.trim();
  });
}

/** Validate a change's design reply. Throws `DomainDesignError` "invalid_reply"; nothing is defaulted. */
export function parseChangePlan(reply: string, hostingUseCase: ServedUseCase): ParsedChangePlan {
  // The first build's parser validates the whole shape, so the raw read below is safe.
  const plan = parseDomainPlan(reply, hostingUseCase);
  const raw = JSON.parse(stripFence(reply)) as { entities: unknown; screens: unknown };
  return {
    plan,
    cited: {
      entities: citations(raw.entities, 'entity'),
      screens: citations(raw.screens, 'screen'),
    },
  };
}

interface Resolution {
  /** Derived id → decided id. */
  ids: Map<string, string>;
  kept: string[];
}

function resolve(
  kind: 'entity' | 'screen',
  entries: readonly { id: string; name: string }[],
  cited: readonly (string | null)[],
  stored: readonly ChangeManifestEntry[],
  otherKind: readonly ChangeManifestEntry[],
): Resolution {
  const ids = new Map<string, string>();
  const kept: string[] = [];
  const decided = new Set<string>();
  entries.forEach((entry, index) => {
    const citedId = cited[index] ?? null;
    let match: ChangeManifestEntry | undefined;
    if (citedId !== null) {
      match = stored.find((candidate) => candidate.id === citedId);
      if (!match) {
        throw invalid(
          otherKind.some((candidate) => candidate.id === citedId)
            ? `The ${kind} "${entry.name}" names the manifest id "${citedId}", which is not ${kind === 'entity' ? 'an entity' : 'a screen'}.`
            : `The ${kind} "${entry.name}" names the manifest id "${citedId}", which the app does not have.`,
        );
      }
    } else {
      match = stored.find((candidate) => candidate.name.toLowerCase() === entry.name.toLowerCase());
    }
    const id = match?.id ?? entry.id;
    if (decided.has(id)) {
      throw invalid(`Two ${kind === 'entity' ? 'entities' : 'screens'} resolve to the id "${id}".`);
    }
    decided.add(id);
    ids.set(entry.id, id);
    if (match) kept.push(id);
  });
  return { ids, kept };
}

/** Decide every id of the resulting domain against the stored manifest. */
export function reconcileChangeManifest(
  parsed: ParsedChangePlan,
  manifest: ChangeManifest,
): ReconciledChange {
  const { plan, cited } = parsed;
  const entities = resolve(
    'entity',
    plan.entities,
    cited.entities,
    manifest.entities,
    manifest.screens,
  );
  const screens = resolve(
    'screen',
    plan.screens,
    cited.screens,
    manifest.screens,
    manifest.entities,
  );
  const entityId = (id: string): string => entities.ids.get(id) as string;

  const decidedEntities = new Set(entities.ids.values());
  const decidedScreens = new Set(screens.ids.values());
  for (const id of decidedScreens) {
    if (decidedEntities.has(id)) throw invalid(`An entity and a screen resolve to the id "${id}".`);
  }
  return {
    plan: {
      ...plan,
      entities: plan.entities.map((entity) => ({
        ...entity,
        id: entityId(entity.id),
        fields: entity.fields.map((field) =>
          field.relatedEntityId === undefined
            ? field
            : { ...field, relatedEntityId: entityId(field.relatedEntityId) },
        ),
      })),
      screens: plan.screens.map((screen) => ({
        ...screen,
        id: screens.ids.get(screen.id) as string,
        entityIds: screen.entityIds.map(entityId),
      })),
      actions: plan.actions.map((action) =>
        action.entityId === undefined ? action : { ...action, entityId: entityId(action.entityId) },
      ),
    },
    keptEntityIds: entities.kept,
    keptScreenIds: screens.kept,
    removedEntities: manifest.entities.filter((entry) => !decidedEntities.has(entry.id)),
    removedScreens: manifest.screens.filter((entry) => !decidedScreens.has(entry.id)),
  };
}
