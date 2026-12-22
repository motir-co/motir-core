// Reads the starter copy's own extension contract (MOTIR-13148).
//
// The starter's `EXTENSION_POINTS.md` is the one list of where domain code may
// go and what is off limits. This module turns that markdown into two path
// lists and holds no path of its own: the contract stays in the copy being
// written, whichever starter that copy is.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExtensionPointsError } from './errors.js';

/** The contract's file name at the root of a starter copy. */
export const EXTENSION_POINTS_FILE = 'EXTENSION_POINTS.md';

/** The two path lists the contract states, verbatim and in file order. */
export interface ExtensionPoints {
  allowed: string[];
  offLimits: string[];
}

const ALLOWED_HEADING = 'allowed';
const OFF_LIMITS_HEADING = 'off limits';

const LEVEL_TWO_HEADING = /^##\s+(.+?)\s*#*\s*$/;
const ANY_HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;

/**
 * The trimmed, non-blank lines of the FIRST fenced block under the level-2
 * heading whose text matches `heading` (case-insensitive), stopping at the next
 * heading of any level. A fenced block under any other heading is never read,
 * because the starter's file carries a shell block under another heading that a
 * positional parse would take for paths.
 */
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
    if (inFence) {
      const entry = line.trim();
      if (entry !== '') entries.push(entry);
    }
  }
  return entries;
}

/** Parse the contract markdown. Pure: a function of its argument only. */
export function parseExtensionPoints(markdown: string): ExtensionPoints {
  const lines = markdown.split(/\r?\n/);
  const allowed = blockUnderHeading(lines, ALLOWED_HEADING);
  if (allowed.length === 0) {
    throw new ExtensionPointsError('missing_allowed_block', 'Allowed');
  }
  const offLimits = blockUnderHeading(lines, OFF_LIMITS_HEADING);
  if (offLimits.length === 0) {
    throw new ExtensionPointsError('missing_off_limits_block', 'Off limits');
  }
  return { allowed, offLimits };
}

/**
 * Read and parse the contract of the starter copy at `repositoryDir`, at call
 * time. Nothing is cached, and nothing goes through git, GitHub or a database.
 */
export function readExtensionPoints(repositoryDir: string): ExtensionPoints {
  const file = join(repositoryDir, EXTENSION_POINTS_FILE);
  let markdown: string;
  try {
    markdown = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new ExtensionPointsError('extension_points_missing', file, { cause });
  }
  return parseExtensionPoints(markdown);
}
