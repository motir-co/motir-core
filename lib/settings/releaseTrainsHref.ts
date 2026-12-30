/**
 * The release-trains settings room's address, the ONE place it is written (Story
 * MOTIR-7137 · MOTIR-13810). The Phase room links to it when a live project cannot go
 * back to developing. No project has a release train until that room ships, so nothing
 * renders the link before then; the story that builds the room re-points this constant
 * if it registers elsewhere.
 */
export const RELEASE_TRAINS_SETTINGS_HREF = '/settings/project/release-trains';
