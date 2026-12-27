// DTOs for the Apps settings room (Story MOTIR-13080 · MOTIR-13358): what crosses the
// service boundary for a project's running built apps. No Prisma model, no workspace id
// and no state of an app — the room only names an app and opens its page.

/** One running built app, as the Apps room lists it. */
export interface AppsRoomRowDto {
  /** The build record's id. */
  id: string;
  /** The app's name. */
  name: string;
  /** The address of the built app's page. */
  href: string;
}

/** One page of a project's running built apps, newest first. */
export interface AppsRoomPageDto {
  apps: AppsRoomRowDto[];
  /** The token that asks for the next page; null when this page is the last. */
  nextCursor: string | null;
}
