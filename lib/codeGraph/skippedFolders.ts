// WHICH FOLDERS PRECISE READING SKIPS — the pure rules (MOTIR-13140 · design MOTIR-13138,
// design/code-context §20). One module so the dialog (instant feedback) and the server
// action (the guard) judge a name by the same words.

/** What a folder name may not be (§20.8), as the dialog's message keys. */
export type FolderNameError = 'empty' | 'path' | 'dots' | 'duplicate' | 'defaultOff';

/**
 * A name is ONE path segment: not empty, no `/` or `\`, not `.` or `..`, not a name
 * already in force. A default that was stopped is not a duplicate: it has its own
 * sentence, because the remedy is the row's Skip again, not another entry. Matching is
 * exact and case matters (the code graph's rule), so no trimming beyond the outer
 * whitespace a field leaves.
 */
export function folderNameError(
  raw: string,
  lists: { defaults: readonly string[]; inForce: readonly string[] },
): FolderNameError | null {
  const name = raw.trim();
  if (name === '') return 'empty';
  if (name.includes('/') || name.includes('\\')) return 'path';
  if (name === '.' || name === '..') return 'dots';
  if (lists.inForce.includes(name)) return 'duplicate';
  if (lists.defaults.includes(name)) return 'defaultOff';
  return null;
}

/** The two edits a list in force is made of, against its defaults (§20.3). */
export function splitFolderLists(
  folders: readonly string[],
  defaults: readonly string[],
): { stopped: string[]; added: string[] } {
  return {
    stopped: defaults.filter((name) => !folders.includes(name)),
    added: folders.filter((name) => !defaults.includes(name)),
  };
}

/** The list in force from its parts: the defaults less the stopped, then the added. */
export function folderListInForce(
  defaults: readonly string[],
  stopped: readonly string[],
  added: readonly string[],
): string[] {
  return [...defaults.filter((name) => !stopped.includes(name)), ...added];
}

/**
 * The folder NAME a failed root's button skips: its last path segment. `null` for the
 * repository's top folder (`''`, `.`, `/`), where there is nothing to skip (§20.6 panel 6c).
 */
export function skipNameOfRoot(root: string): string | null {
  const segments = root.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.');
  return segments.length === 0 ? null : (segments[segments.length - 1] as string);
}

/**
 * The first name of a WHOLE list that breaks a rule, for the server's guard: the dialog
 * checks each name as it is typed, but the save replaces the list as a whole, so the
 * action judges what actually arrives. A name earlier in the list counts as in force.
 */
export function folderListError(
  folders: readonly string[],
): { name: string; error: Exclude<FolderNameError, 'defaultOff'> } | null {
  for (let i = 0; i < folders.length; i += 1) {
    const name = folders[i] as string;
    const error = folderNameError(name, { defaults: [], inForce: folders.slice(0, i) });
    // `defaultOff` needs the defaults, which are [] here; it cannot occur.
    if (error !== null) return { name, error: error as Exclude<FolderNameError, 'defaultOff'> };
    if (name !== name.trim()) return { name, error: 'empty' };
  }
  return null;
}
