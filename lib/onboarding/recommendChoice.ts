/**
 * recommendChoice — which of the two onboarding choices Motir leans toward, read from the idea text.
 *
 * CONTRACT
 * - `recommendChoice(ideaText)` returns `'build_directly'`, `'plan'` or `null` (no signal).
 * - Pure and total: it reads nothing outside its argument (no cookie, session, database, env, clock
 *   or randomness), imports nothing, and never throws — anything that is not a non-empty string once
 *   trimmed returns `null`.
 * - It only changes which choice is emphasised. The recommendation never decides: the person's pick
 *   is what is recorded, and `null` renders the equal-choice layout.
 * - The two strings equal the `OnboardingChoiceKind` values the choice record stores.
 *
 * RULE
 * The text is trimmed and lower-cased with plain `toLowerCase()` (no locale-aware case mapping, no
 * Intl), then matched against whole-word phrases — never bare substrings, so "internalize" does not
 * match "internal tool" and "businesses" does not match "business". No scoring, weights or
 * thresholds: every outcome follows from a phrase the text contains.
 *
 * SIGNALS, in the order they are tested
 * 1. MANY_CUSTOMERS (→ 'plan'): the idea is for many separate customers or businesses — SaaS,
 *    multi-tenant, "many businesses", "their own customers", and the like.
 * 2. OWN_USE (→ 'build_directly'): the idea is for the person or their team — "for my …", "my
 *    business", "internal tool", "our team", "for myself", and the like.
 * 3. neither → null.
 *
 * TIE: when both categories match, the result is 'plan' (many-customers is tested first). A plan can
 * carry a multi-tenant product forward; building directly cannot.
 */

export type RecommendedChoice = 'build_directly' | 'plan';

const MANY_CUSTOMERS: readonly RegExp[] = [
  /\bsaas\b/,
  /\bmulti[- ]?tenant(?:s)?\b/,
  /\bwhite[- ]?label\b/,
  /\bmarketplace\b/,
  /\bmany(?:\s+[\w-]+){0,3}?\s+(?:businesses|customers|companies|clients|teams|organi[sz]ations|stores|shops|users)\b/,
  /\b(?:thousands|hundreds)\s+of\s+(?:businesses|customers|companies|clients|teams|organi[sz]ations|stores|shops)\b/,
  /\b(?:their|its)\s+own\s+(?:customers|clients|users|staff|employees)\b/,
  /\b(?:each|every)\s+(?:business|customer|company|client|organi[sz]ation)\s+(?:gets|has|can|with)\b/,
  /\bfor\s+(?:other\s+)?(?:businesses|companies|agencies|organi[sz]ations|clients)\b/,
  /\bany\s+(?:business|company)\b/,
  /\bcustomers?\s+(?:can\s+)?sign\s*up\b/,
  /\bsubscription\s+(?:product|platform|service)\b/,
];

const OWN_USE: readonly RegExp[] = [
  /\binternal(?:\s+[\w-]+)?\s+(?:tool|tools|dashboard|app|page|portal)\b/,
  /\bfor\s+(?:my|our)\s+[\w-]/,
  /\bfor\s+(?:me|myself|us|ourselves)\b/,
  /\b(?:my|our)\s+(?:own\s+)?(?:team|business|company|shop|store|studio|family|club|class|school|office|practice|restaurant|cafe|clinic|agency|household|home)\b/,
  /\bpersonal\s+(?:tool|project|tracker|dashboard|app|site|website|page)\b/,
  /\b(?:just|only)\s+for\s+(?:me|us|my|our)\b/,
  /\bour\s+team\b/,
  /\bmy\s+(?:own\s+)?(?:use|needs?)\b/,
];

const matchesAny = (signals: readonly RegExp[], text: string): boolean =>
  signals.some((signal) => signal.test(text));

export function recommendChoice(ideaText: unknown): RecommendedChoice | null {
  if (typeof ideaText !== 'string') return null;
  const text = ideaText.trim().toLowerCase();
  if (text === '') return null;
  if (matchesAny(MANY_CUSTOMERS, text)) return 'plan';
  if (matchesAny(OWN_USE, text)) return 'build_directly';
  return null;
}
