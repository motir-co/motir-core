/**
 * HOW the version a review verdict (Bug MOTIR-13713) or a dismissal (Bug MOTIR-13723) names
 * differs from the card's current one, in words an agent acts on. Either is refused on ANY
 * difference, and most are not a push: a submitted set may list a pull request the card's version leaves out (a closed one, one
 * delivered through its story, one merged with no recorded head) while every head is where
 * the caller read it. So the reason is READ from the two strings, never assumed.
 *
 * Pure and service-free: `lib/agentReview/errors.ts` builds a message from it.
 */

/** `owner/name#number` → head, for a version in `deliverySetVersion`'s form. */
function headsByPullRequest(version: string): Map<string, string> {
  const heads = new Map<string, string>();
  for (const raw of version.split(',')) {
    const member = raw.trim();
    if (member === '') continue;
    const at = member.lastIndexOf('@');
    if (at === -1) heads.set(member, '');
    else heads.set(member.slice(0, at), member.slice(at + 1));
  }
  return heads;
}

/**
 * The differences between the `submitted` version and the `current` one, as clauses whose
 * subject is the submitted version. Never empty for two different strings: the same pull
 * requests at the same heads can still be spelled another way.
 */
export function describeVersionDifference(submitted: string, current: string): string {
  const named = headsByPullRequest(submitted);
  const actual = headsByPullRequest(current);
  const moved = [...actual].filter(([pr, head]) => named.has(pr) && named.get(pr) !== head);
  const extra = [...named.keys()].filter((pr) => !actual.has(pr));
  const missing = [...actual.keys()].filter((pr) => !named.has(pr));

  const clauses: string[] = [];
  if (moved.length > 0) {
    clauses.push(`names a head that is not the current one for ${listOf(moved.map(([pr]) => pr))}`);
  }
  if (extra.length > 0) clauses.push(`lists ${listOf(extra)}, which the current version does not`);
  if (missing.length > 0) clauses.push(`leaves out ${listOf(missing)}`);
  if (clauses.length === 0) {
    return 'names the same pull requests at the same heads, but is not written the same way';
  }
  return clauses.join('; it ');
}

function listOf(pullRequests: string[]): string {
  return [...pullRequests].sort().join(', ');
}
