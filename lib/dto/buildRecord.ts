// DTO for the build record (Story MOTIR-8363 · MOTIR-13206; the expiry fields are
// MOTIR-8365's, MOTIR-13393). It defines exactly what
// crosses the service boundary: no Prisma model and no workspace id. `gatewayKeyRef` is
// the gateway key's numeric id — a reference, never a key value.
import type { BuildRecordOutcome, HostingUseCase } from '@/generated/prisma/client';

export interface BuildRecordDTO {
  id: string;
  choiceId: string;
  userId: string;
  projectId: string | null;
  repositoryId: string | null;
  hostingUseCase: HostingUseCase | null;
  gatewayKeyRef: number | null;
  generationJobId: string | null;
  outcome: BuildRecordOutcome;
  claimedAt: Date;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: Date;
  /** When the app is due to be taken down; null for an app that carries no expiry. */
  expiresAt: Date | null;
  /** When taking the app down began; from then on its expiry no longer moves. */
  releaseStartedAt: Date | null;
  /** When the app was taken down; null until then. The outcome is left as it was. */
  expiredAt: Date | null;
  /** The builder's standing could not be read at launch, so the free limits applied. */
  standingUnreadable: boolean;
}
