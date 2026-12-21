import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { MAX_PENDING_IDEA_LENGTH } from '@/lib/onboarding/pendingIdea';
import {
  EmptyOnboardingIdeaError,
  InvalidOnboardingChoiceError,
  InvalidRefusalError,
  OnboardingChoiceNotFoundError,
} from '@/lib/onboarding/errors';
import { onboardingChoiceRepository } from '@/lib/repositories/onboardingChoiceRepository';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function twoWorkspaces() {
  const a = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
  return { a, b };
}

/** Run as the runtime role, bound to one workspace — the test connection is a superuser. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

describe('createChoice and getChoice', () => {
  it('writes one row for a valid pick and reads it back', async () => {
    const { a } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      projectId: a.projectId,
      userId: a.ownerId,
      ideaText: '  a booking page for my dog-walking business  ',
      choice: 'build_directly',
    });
    expect(created).toEqual({ id: expect.any(String), choice: 'build_directly' });

    const read = await onboardingChoiceService.getChoice(created.id, {
      userId: a.ownerId,
      workspaceId: a.workspaceId,
    });
    expect(read).toEqual({
      id: created.id,
      projectId: a.projectId,
      userId: a.ownerId,
      ideaText: 'a booking page for my dog-walking business',
      choice: 'build_directly',
      refusalCode: null,
      refusalMessage: null,
    });
    expect(await adminDb.onboardingChoice.count()).toBe(1);
  });

  it('stores a null project for a pick made with none, and clamps a long idea', async () => {
    const { a } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'x'.repeat(MAX_PENDING_IDEA_LENGTH + 500),
      choice: 'plan',
    });
    const row = await adminDb.onboardingChoice.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.projectId).toBeNull();
    expect(row.ideaText).toHaveLength(MAX_PENDING_IDEA_LENGTH);
    expect(row.refusalCode).toBeNull();
    expect(row.workspaceId).toBe(a.workspaceId);
  });

  it.each(['', '   \n', null, undefined, 42])(
    'rejects the empty idea %j and writes nothing',
    async (ideaText) => {
      const { a } = await twoWorkspaces();
      await expect(
        onboardingChoiceService.createChoice({
          workspaceId: a.workspaceId,
          userId: a.ownerId,
          ideaText,
          choice: 'plan',
        }),
      ).rejects.toBeInstanceOf(EmptyOnboardingIdeaError);
      expect(await adminDb.onboardingChoice.count()).toBe(0);
    },
  );

  it.each(['internal_tool', 'mvp', '', null, undefined, 1])(
    'rejects the choice %j and writes nothing',
    async (choice) => {
      const { a } = await twoWorkspaces();
      await expect(
        onboardingChoiceService.createChoice({
          workspaceId: a.workspaceId,
          userId: a.ownerId,
          ideaText: 'an idea',
          choice,
        }),
      ).rejects.toBeInstanceOf(InvalidOnboardingChoiceError);
      expect(await adminDb.onboardingChoice.count()).toBe(0);
    },
  );

  it('answers null for an id the bound workspace cannot see', async () => {
    const { a, b } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'plan',
    });
    expect(
      await onboardingChoiceService.getChoice(created.id, {
        userId: b.ownerId,
        workspaceId: b.workspaceId,
      }),
    ).toBeNull();
    expect(
      await onboardingChoiceService.getChoice('no-such-id', {
        userId: a.ownerId,
        workspaceId: a.workspaceId,
      }),
    ).toBeNull();
  });
});

describe('recordRefusal', () => {
  it('round-trips a refusal from null to set', async () => {
    const { a } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'build_directly',
    });
    const ctx = { userId: a.ownerId, workspaceId: a.workspaceId };
    expect((await onboardingChoiceService.getChoice(created.id, ctx))?.refusalCode).toBeNull();

    const updated = await onboardingChoiceService.recordRefusal(
      created.id,
      { code: ' no_credit ', message: ' No credit left. ' },
      { workspaceId: a.workspaceId },
    );
    expect(updated.refusalCode).toBe('no_credit');
    expect(updated.refusalMessage).toBe('No credit left.');

    const read = await onboardingChoiceService.getChoice(created.id, ctx);
    expect(read).toMatchObject({ refusalCode: 'no_credit', refusalMessage: 'No credit left.' });
  });

  it.each([
    { code: '', message: 'm' },
    { code: 'c', message: '   ' },
    { code: undefined as unknown as string, message: 'm' },
  ])('rejects a blank refusal %j and writes nothing', async (refusal) => {
    const { a } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'build_directly',
    });
    await expect(
      onboardingChoiceService.recordRefusal(created.id, refusal, { workspaceId: a.workspaceId }),
    ).rejects.toBeInstanceOf(InvalidRefusalError);
    const row = await adminDb.onboardingChoice.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.refusalCode).toBeNull();
  });

  it("throws the typed not-found for an unknown id and for another workspace's row", async () => {
    const { a, b } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'build_directly',
    });
    const refusal = { code: 'no_credit', message: 'No credit left.' };
    await expect(
      onboardingChoiceService.recordRefusal('no-such-id', refusal, { workspaceId: a.workspaceId }),
    ).rejects.toBeInstanceOf(OnboardingChoiceNotFoundError);
    await expect(
      onboardingChoiceService.recordRefusal(created.id, refusal, { workspaceId: b.workspaceId }),
    ).rejects.toBeInstanceOf(OnboardingChoiceNotFoundError);
    const row = await adminDb.onboardingChoice.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.refusalCode).toBeNull();
  });
});

describe('workspace isolation under the runtime role', () => {
  it("hides workspace A's row from workspace B and refuses its update", async () => {
    const { a, b } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'plan',
    });

    expect(
      await asWorkspace(a.workspaceId, (tx) => onboardingChoiceRepository.findById(created.id, tx)),
    ).not.toBeNull();
    expect(
      await asWorkspace(b.workspaceId, (tx) => onboardingChoiceRepository.findById(created.id, tx)),
    ).toBeNull();

    await expect(
      asWorkspace(b.workspaceId, (tx) =>
        onboardingChoiceRepository.recordRefusal(created.id, { code: 'c', message: 'm' }, tx),
      ),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('reads through the unbound read client as nothing at all', async () => {
    const { a } = await twoWorkspaces();
    const created = await onboardingChoiceService.createChoice({
      workspaceId: a.workspaceId,
      userId: a.ownerId,
      ideaText: 'an idea',
      choice: 'plan',
    });
    // No bound workspace, no rows: the read fallback never widens to another client.
    expect(await onboardingChoiceRepository.findById(created.id)).toBeNull();
  });

  it('refuses an insert into another workspace', async () => {
    const { a, b } = await twoWorkspaces();
    await expect(
      asWorkspace(b.workspaceId, (tx) =>
        onboardingChoiceRepository.create(
          {
            workspaceId: a.workspaceId,
            projectId: null,
            userId: a.ownerId,
            ideaText: 'x',
            choice: 'plan',
          },
          tx,
        ),
      ),
    ).rejects.toBeDefined();
  });
});
