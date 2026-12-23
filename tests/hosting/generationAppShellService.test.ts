import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events: { name: string }[] = [];
vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string) => {
    events.push({ name });
  },
}));

import { db } from '@/lib/db';
import {
  APP_SHELL_FLAG_NAME,
  generationAppShellService,
} from '@/lib/services/generationAppShellService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  makeRepository,
  readAppShellEntry,
  seedMotirSystemAccount,
} from '../generationJob/jobFixtures';

beforeEach(async () => {
  await truncateAuthTables();
  events.length = 0;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function apply(r: Awaited<ReturnType<typeof makeRepository>>, multi: boolean | null) {
  return generationAppShellService.applyForSucceededJob({
    workspaceId: r.workspaceId,
    projectRepositoryId: r.repositoryId,
    hasMultipleDestinations: multi,
  });
}

describe('applyForSucceededJob', () => {
  it('adds the entry as a plain production value for a multi-destination app', async () => {
    const r = await makeRepository();
    expect(await apply(r, true)).toEqual({ outcome: 'enabled' });
    expect(await readAppShellEntry(r.repositoryId)).toMatchObject({
      name: APP_SHELL_FLAG_NAME,
      value: 'true',
      isSecret: false,
    });
    expect(events.map((e) => e.name)).toEqual(['environment.config.changed']);
  });

  it.each([false, null])('writes nothing when the recorded flag is %s', async (flag) => {
    const r = await makeRepository();
    expect(await apply(r, flag)).toEqual({ outcome: 'left_unset' });
    expect(await adminDb.environmentConfigEntry.count()).toBe(0);
    expect(await adminDb.environmentConfigChange.count()).toBe(0);
    expect(events).toHaveLength(0);
  });

  it('skips the write when the entry already reads true, so a second call adds nothing', async () => {
    const r = await makeRepository();
    await apply(r, true);
    expect(await apply(r, true)).toEqual({ outcome: 'already_set' });
    expect(await adminDb.environmentConfigEntry.count()).toBe(1);
    expect(await adminDb.environmentConfigChange.count()).toBe(1);
    expect(events).toHaveLength(1);
  });

  it('replaces a secret or differing entry with the plain value true', async () => {
    const r = await makeRepository();
    await adminDb.environmentConfigEntry.create({
      data: {
        workspaceId: r.workspaceId,
        projectRepositoryId: r.repositoryId,
        environment: 'production',
        name: APP_SHELL_FLAG_NAME,
        isSecret: false,
        value: 'false',
      },
    });
    expect(await apply(r, true)).toEqual({ outcome: 'enabled' });
    expect(await readAppShellEntry(r.repositoryId)).toMatchObject({
      value: 'true',
      isSecret: false,
    });
    const changes = await adminDb.environmentConfigChange.findMany();
    expect(changes.map((c) => c.action)).toEqual(['replaced']);
  });

  it('comes back failed, never throwing, when the system account is not provisioned', async () => {
    const r = await makeRepository();
    await adminDb.user.deleteMany({ where: { email: 'system@motir.internal' } });
    const result = await apply(r, true);
    expect(result.outcome).toBe('failed');
    expect(await adminDb.environmentConfigEntry.count()).toBe(0);
    await seedMotirSystemAccount();
  });

  it('comes back failed with a generic code when the write rejects with a plain error', async () => {
    const r = await makeRepository();
    vi.spyOn(environmentConfigService, 'set').mockRejectedValue(new Error('boom'));
    expect(await apply(r, true)).toEqual({ outcome: 'failed', code: 'write_failed' });
  });

  it('comes back failed with the error name when a typed refusal is thrown', async () => {
    const r = await makeRepository();
    class RefusedError extends Error {
      constructor() {
        super('no');
        this.name = 'RefusedError';
      }
    }
    vi.spyOn(environmentConfigService, 'list').mockRejectedValue(new RefusedError());
    expect(await apply(r, true)).toEqual({ outcome: 'failed', code: 'RefusedError' });
  });
});
