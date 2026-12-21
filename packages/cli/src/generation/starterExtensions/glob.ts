// One entry of the starter's extension contract, compiled to a matcher over a
// repo-relative POSIX path (MOTIR-13148).
//
// `**` spans any number of path segments (zero included), `*` stays inside one
// segment, and every other character is literal — so the parentheses and dots
// in `app/(authed)/(domain)/**` match those characters, not a regex group.

const REGEX_METACHARACTERS = /[.+?^${}()|[\]\\]/g;

/** A compiled contract entry: tests one normalized path. */
export type GlobMatcher = (path: string) => boolean;

/** The regular-expression source for a contract entry, whole-path anchored. */
function globToRegexSource(glob: string): string {
  // Order matters: escape metacharacters first, then turn the two wildcard
  // spellings into their patterns. `*` is not in the escape set, so `**` and
  // `*` are still intact when they are rewritten.
  const escaped = glob.replace(REGEX_METACHARACTERS, '\\$&');
  const withTokens = escaped.replace(/\*\*\/|\*\*|\*/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    return '[^/]*';
  });
  return `^${withTokens}$`;
}

/** Compile one contract entry. Pure: the same entry always gives the same matcher. */
export function compileGlob(glob: string): GlobMatcher {
  const pattern = new RegExp(globToRegexSource(glob));
  return (path) => pattern.test(path);
}
