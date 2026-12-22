// The refusal decision for a proposed write (MOTIR-13148).
//
// Off limits is checked before allowed, and a path that cannot be matched
// safely is refused outright. The guard knows nothing of jobs, use cases, rule
// packs or commits: it classifies paths against one parsed contract.

import { compileGlob, type GlobMatcher } from './glob.js';
import type { ExtensionPoints } from './extensionPoints.js';

/** The answer for a batch of proposed paths. */
export type PathCheckResult = { ok: true } | { ok: false; refusedPaths: string[] };

export interface PathGuard {
  /** Classify every proposed path; report all refusals, not just the first. */
  checkPaths(paths: readonly string[]): PathCheckResult;
  /** The allowed entries as the contract states them, verbatim. */
  allowedPaths: string[];
}

/** A leading `./` and repeated slashes are normalized away before matching. */
function normalizePath(path: string): string {
  return path.replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '');
}

/** A path the guard cannot match safely: empty, absolute or traversal-shaped. */
function isUnsafe(normalized: string): boolean {
  if (normalized === '' || normalized.startsWith('/')) return true;
  return normalized.split('/').includes('..');
}

export function createPathGuard(extensionPoints: ExtensionPoints): PathGuard {
  const allowed: GlobMatcher[] = extensionPoints.allowed.map(compileGlob);
  const offLimits: GlobMatcher[] = extensionPoints.offLimits.map(compileGlob);
  const matchesAny = (matchers: GlobMatcher[], path: string): boolean =>
    matchers.some((matches) => matches(path));

  return {
    allowedPaths: [...extensionPoints.allowed],
    checkPaths(paths) {
      const refused: string[] = [];
      for (const path of paths) {
        const normalized = normalizePath(path);
        const passes =
          !isUnsafe(normalized) &&
          !matchesAny(offLimits, normalized) &&
          matchesAny(allowed, normalized);
        if (!passes && !refused.includes(path)) refused.push(path);
      }
      return refused.length === 0 ? { ok: true } : { ok: false, refusedPaths: refused };
    },
  };
}
