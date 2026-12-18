import type { ApplicationAccess } from '@/lib/publicAddresses/applicationAccess';

// WHO MAY OPEN a hosted application, as a project reads it (MOTIR-12966), from
// `GET …/repositories/[rowId]/production/access` and as the answer to its `PUT`.

export interface ApplicationAccessDto {
  /** Who may open the application; null while the repository has no production
   *  application yet. */
  access: ApplicationAccess | null;
  /** Whether the viewer may change it: a project administrator, on an
   *  application that exists. The service stays the authority. */
  editable: boolean;
}
