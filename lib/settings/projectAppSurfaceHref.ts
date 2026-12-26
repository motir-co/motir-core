// The app's own surface's address (Story MOTIR-13134 · MOTIR-13453, design MOTIR-13133
// §16.1) — the ONE place it is composed, so the settings rail row and the command palette
// name one address and no entry writes it by hand. Pure: no session, request, environment
// or datastore read.

/**
 * The surface's route template: the path of its page on disk, which the project settings
 * registry declares as the entry's `href` so the route-to-entry totality pairs the two. It
 * is not an address a person can open; {@link projectAppSurfaceHref} makes one.
 */
export const APP_SURFACE_ROUTE_PATH = '/settings/project/app/[appId]';

/** The address of the app's own surface for a build record. */
export function projectAppSurfaceHref(appId: string): string {
  return `/settings/project/app/${encodeURIComponent(appId)}`;
}
