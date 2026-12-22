// Reads the code-writing rule packs and selects the ones a run is routed to
// (MOTIR-13151).
//
// Packs are Markdown files read from disk at call time, never embedded in a
// module. Line 1 of each file is its routing header and there is no manifest:
//
//   > **pack: `<file name>`** · **Routed by:** `<key>`
//
// with `<key>` either `always` or `hostingUseCase = <value>`.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GenerationRulesLoadError } from './errors.js';

/** The use cases the generator serves, in the shipped vocabulary's spelling. */
export type ServedUseCase = 'internal_tool' | 'mvp';

export type RulePackRoute =
  | { kind: 'shared' }
  | { kind: 'use_case'; hostingUseCase: ServedUseCase };

export interface LoadedRulePack {
  /** The file name without its extension. */
  id: string;
  route: RulePackRoute;
  /** The pack as written, routing header included. */
  text: string;
}

const SERVED_ROUTE_VALUES: readonly string[] = ['internal_tool', 'mvp'];
const HEADER = /^> \*\*pack: `([^`]+)`\*\* · \*\*Routed by:\*\* `([^`]+)`\s*$/;
const USE_CASE_ROUTE = /^hostingUseCase = (.+)$/;

/**
 * The `packs` folder beside this module: `src/generation/packs/` from source and
 * `dist/packs/` from the built bundle, because the bundle's one module sits in
 * `dist/` and the build copies the packs next to it.
 */
export function defaultPackDirectory(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'packs');
}

function parseRoute(fileName: string, headerLine: string): RulePackRoute {
  const match = HEADER.exec(headerLine);
  if (!match || match[1] !== fileName) {
    throw new GenerationRulesLoadError(
      'pack_header_invalid',
      fileName,
      'Line 1 of the rule pack is not a routing header naming that file',
    );
  }
  // A matched header always has both groups.
  const key = match[2] as string;
  if (key === 'always') return { kind: 'shared' };
  const useCase = USE_CASE_ROUTE.exec(key)?.[1];
  if (useCase !== undefined && SERVED_ROUTE_VALUES.includes(useCase)) {
    return { kind: 'use_case', hostingUseCase: useCase as ServedUseCase };
  }
  throw new GenerationRulesLoadError(
    'pack_route_unknown',
    fileName,
    `The rule pack's route "${key}" is not one the loader recognises`,
  );
}

function readPack(directory: string, fileName: string): LoadedRulePack {
  const path = join(directory, fileName);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    throw new GenerationRulesLoadError('pack_unreadable', path, 'The rule pack cannot be read', {
      cause,
    });
  }
  // `split` always yields at least one element.
  const headerLine = text.split(/\r?\n/, 1)[0] as string;
  return { id: fileName.replace(/\.md$/, ''), route: parseRoute(fileName, headerLine), text };
}

function listPackFiles(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch (cause) {
    throw new GenerationRulesLoadError(
      'pack_unreadable',
      directory,
      'The rule pack folder cannot be read',
      { cause },
    );
  }
}

/**
 * Every `always` pack, then the one pack routed to `hostingUseCase`, each group
 * in file-name order. A served value with no pack fails the load: it never
 * proceeds on the shared packs alone and never takes the other use case's pack.
 */
export function loadRulePacks(hostingUseCase: ServedUseCase, directory: string): LoadedRulePack[] {
  const packs = listPackFiles(directory).map((fileName) => readPack(directory, fileName));
  const shared = packs.filter((pack) => pack.route.kind === 'shared');
  const own = packs.filter(
    (pack) => pack.route.kind === 'use_case' && pack.route.hostingUseCase === hostingUseCase,
  );
  if (own.length === 0) {
    throw new GenerationRulesLoadError(
      'pack_missing_for_use_case',
      hostingUseCase,
      'No rule pack is routed to the derived hosting use case',
    );
  }
  return [...shared, ...own];
}
