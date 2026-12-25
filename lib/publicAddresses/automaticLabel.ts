import { MAX_SUBDOMAIN_LENGTH, refuseLabel } from '@/lib/publicAddresses/reservedNames';

// THE LABELS A WORKSPACE'S `motir.site` NAME MAY BE CLAIMED UNDER AUTOMATICALLY
// (Story MOTIR-13272 · MOTIR-13495). Pure: the caller claims them in order until
// one is free. Whether a label may be claimed is `refuseLabel`'s answer alone.

/** Refused on every suffixed variant, so it is dropped rather than tried. */
const FIRST_PARTY_PREFIX = /^motir-+/;

function toLabel(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(FIRST_PARTY_PREFIX, '');
}

/** `base` and `suffix` within the label's length, with no hyphen left at the cut. */
function fitted(base: string, suffix: string): string {
  return base.slice(0, MAX_SUBDOMAIN_LENGTH - suffix.length).replace(/-+$/, '') + suffix;
}

/**
 * The name as a label, then the same label with `-2`, `-3`, …: at most
 * `attemptLimit` of them, each one claimable by the address rules. Empty for a
 * name no label can be made of.
 */
export function automaticLabelCandidates(workspaceName: string, attemptLimit: number): string[] {
  const base = toLabel(workspaceName);
  if (fitted(base, '') === '') return [];
  return Array.from({ length: attemptLimit }, (_, i) =>
    fitted(base, i === 0 ? '' : `-${i + 1}`),
  ).filter((label) => refuseLabel(label) === null);
}
