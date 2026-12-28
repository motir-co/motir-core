// Reads a built app's own extension contract for the Change conversation (Story
// MOTIR-9816 · MOTIR-13579).
//
// The copy's `EXTENSION_POINTS.md` is the one list of where a change may write and
// what is off limits. The container reads it from disk when it writes
// (`packages/cli/src/generation/starterExtensions/extensionPoints.ts`); the
// conversation reads the same file through the repository-file read, so the model
// refuses an out-of-scope change before a run is started. The rule is the same one:
// the FIRST fenced block under the level-2 `Allowed` heading, and the first under
// `Off limits`. This module holds no path of its own.

/** The contract's file name at the root of the app's repository. */
export const EXTENSION_POINTS_FILE = 'EXTENSION_POINTS.md';

/** The two path lists the contract states, verbatim and in file order. */
export interface ExtensionPointsContract {
  allowed: string[];
  offLimits: string[];
}

const LEVEL_TWO_HEADING = /^##\s+(.+?)\s*#*\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;

/** The trimmed, non-blank lines of the first fenced block under the level-2 `heading`. */
function blockUnderHeading(lines: string[], heading: string): string[] {
  let inSection = false;
  let inFence = false;
  const entries: string[] = [];
  for (const line of lines) {
    if (!inFence) {
      const level2 = LEVEL_TWO_HEADING.exec(line);
      if (level2 || ANY_HEADING.test(line)) {
        if (inSection) break;
        inSection = level2 !== null && level2[1]?.trim().toLowerCase() === heading;
        continue;
      }
    }
    if (!inSection) continue;
    if (FENCE.test(line)) {
      if (inFence) return entries;
      inFence = true;
      continue;
    }
    if (inFence && line.trim() !== '') entries.push(line.trim());
  }
  return entries;
}

/**
 * Parse the contract markdown. Null when either list is absent or empty: there is no
 * fallback list, so a contract that cannot be read refuses the turn.
 */
export function parseExtensionPointsContract(markdown: string): ExtensionPointsContract | null {
  const lines = markdown.split(/\r?\n/);
  const allowed = blockUnderHeading(lines, 'allowed');
  const offLimits = blockUnderHeading(lines, 'off limits');
  return allowed.length === 0 || offLimits.length === 0 ? null : { allowed, offLimits };
}
