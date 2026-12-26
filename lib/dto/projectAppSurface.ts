// DTO for the app's own surface in a project's settings (Story MOTIR-13134 · MOTIR-13451).
// It defines exactly what crosses the service boundary: no Prisma model, no workspace id,
// no gateway key value and no key reference.

/** Where the spend stands against the cap. An app with no cap is always `normal`. */
export type ProjectAppSurfaceCreditBand = 'normal' | 'near_limit' | 'reached';

/** What the app spends: its organisation's credits, or the free allowance's own budget. */
export type ProjectAppSurfaceCreditSource = 'plan' | 'free_allowance';

export interface ProjectAppSurfaceCreditDto {
  /** Whole credits the app has spent. */
  spent: number;
  /** Whole credits the app may spend; null for an app whose organisation has a plan. */
  cap: number | null;
  /** The whole-number share of the cap that is spent, uncapped above 100; null with no cap. */
  percent: number | null;
  band: ProjectAppSurfaceCreditBand;
  source: ProjectAppSurfaceCreditSource;
  /** The share of the cap at which the band turns `near_limit`, as a whole number. */
  nearLimitPercent: number;
}

export interface ProjectAppSurfaceDto {
  /** The app's name, as stored. Never empty. */
  name: string;
  /** Whether the app's build is still being set up. */
  starting: boolean;
  /** When the app is due to be taken down; null for an app that carries no expiry. */
  expiresAt: Date | null;
  credit: ProjectAppSurfaceCreditDto;
}
