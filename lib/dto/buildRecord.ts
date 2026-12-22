// DTO for the build record (Story MOTIR-8363 · MOTIR-13206). It defines exactly what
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
}
