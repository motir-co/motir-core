import type { OnboardingChoice, OnboardingChoiceKind, Prisma } from '@/generated/prisma/client';
import { dbRead } from '@/lib/db';

// Onboarding-choice repository (Story MOTIR-8360 · MOTIR-13103) — single Prisma
// operations on `onboarding_choice`, a workspace tenant table under RLS. Writes take a
// required `tx`; the read falls back to `dbRead` (never `db`). No business logic, no
// transactions, no DTO mapping — `onboardingChoiceService` owns those, and opens the
// workspace context every call here runs inside.

export const onboardingChoiceRepository = {
  /** Insert one pick. `id` is auto-assigned (cuid) and is the build-path address. */
  async create(
    data: {
      workspaceId: string;
      projectId: string | null;
      userId: string;
      ideaText: string;
      choice: OnboardingChoiceKind;
    },
    tx: Prisma.TransactionClient,
  ): Promise<OnboardingChoice> {
    return tx.onboardingChoice.create({ data });
  },

  /** Resolve a pick by id; null when the bound workspace cannot see it. */
  async findById(id: string, tx?: Prisma.TransactionClient): Promise<OnboardingChoice | null> {
    const client = tx ?? dbRead;
    return client.onboardingChoice.findUnique({ where: { id } });
  },

  /** Write the build path's refusal onto an existing row. Rejects `P2025` when absent. */
  async recordRefusal(
    id: string,
    refusal: { code: string; message: string },
    tx: Prisma.TransactionClient,
  ): Promise<OnboardingChoice> {
    return tx.onboardingChoice.update({
      where: { id },
      data: { refusalCode: refusal.code, refusalMessage: refusal.message },
    });
  },
};
