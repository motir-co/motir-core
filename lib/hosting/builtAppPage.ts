// The built app's page address (Story MOTIR-8364 · MOTIR-13276) — the ONE place it is
// composed, so the build page's completed state and the hosted-apps room name one address.
// Pure: no session, request, environment or datastore read.

/** The address of the page that shows the running app of a build record. */
export function builtAppPageHref(buildRecordId: string): string {
  return `/apps/${encodeURIComponent(buildRecordId)}`;
}
