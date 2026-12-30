// The stored manifest a change run is handed (MOTIR-13581): the app's entities and
// screens as its last build left them, each with its stable id, its name and the file it
// lives in, and the hosting use case the first build ran under. This manifest — not the
// model's reply — is the authority for identity, so it is REFUSED rather than repaired.

import { DomainDesignError } from '../domainDesignErrors.js';

export interface ChangeManifestEntry {
  id: string;
  name: string;
  filePath: string;
}

export interface ChangeManifest {
  /** The use case the first build ran under; null when the input carries none. */
  hostingUseCase: string | null;
  entities: ChangeManifestEntry[];
  screens: ChangeManifestEntry[];
}

const invalid = (reason: string, cause?: unknown): DomainDesignError =>
  new DomainDesignError('invalid_input', reason, cause === undefined ? undefined : { cause });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function entries(value: unknown, kind: 'entities' | 'screens', seen: Set<string>) {
  if (!Array.isArray(value)) throw invalid(`The app's manifest has no list of ${kind}.`);
  return value.map((entry, index): ChangeManifestEntry => {
    const where = `${kind} entry ${index + 1} of the app's manifest`;
    if (!isObject(entry)) throw invalid(`The ${where} is not an object.`);
    const read = (key: 'id' | 'name' | 'filePath'): string => {
      const text = entry[key];
      if (typeof text !== 'string' || text.trim() === '') {
        throw invalid(`The ${where} has no ${key}.`);
      }
      return text.trim();
    };
    const id = read('id');
    if (seen.has(id)) throw invalid(`The app's manifest uses the id "${id}" more than once.`);
    seen.add(id);
    return { id, name: read('name'), filePath: read('filePath') };
  });
}

/** Parse the change manifest input. Throws `DomainDesignError` "invalid_input" for anything malformed. */
export function parseChangeManifest(raw: string): ChangeManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw invalid("The app's manifest is not valid JSON.", cause);
  }
  if (!isObject(parsed)) throw invalid("The app's manifest is not a JSON object.");
  const useCase = parsed.hostingUseCase;
  if (useCase !== undefined && useCase !== null && typeof useCase !== 'string') {
    throw invalid("The app's manifest names a hosting use case that is not text.");
  }
  const seen = new Set<string>();
  const entities = entries(parsed.entities, 'entities', seen);
  const screens = entries(parsed.screens, 'screens', seen);
  // An app finished up before anything was written has neither (MOTIR-13749); its first
  // change adds both. One without the other is not a manifest any build leaves.
  if ((entities.length === 0) !== (screens.length === 0)) {
    throw invalid(
      `The app's manifest names none of its ${entities.length === 0 ? 'entities' : 'screens'}.`,
    );
  }
  return {
    hostingUseCase: typeof useCase === 'string' && useCase.trim() !== '' ? useCase.trim() : null,
    entities,
    screens,
  };
}
