// MOTIR-13590 — the read that hands a change run the app's own gateway key, against
// real Postgres: the stored value, every null case, the decryption refusals, and
// two workspaces that each hold an app with a key.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import {
  ENVIRONMENT_CONFIG_KEY_ENV,
  environmentConfigCrypto,
} from '@/lib/environmentConfig/crypto';
import { EnvironmentSecretUndecryptableError } from '@/lib/environmentConfig/errors';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import { appGatewayTokenService } from '@/lib/services/appGatewayTokenService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import * as workspaceContext from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedMotirRepository } from '../helpers/motirRepository';

const NAME = GENERATION_ENV.gatewayToken;
const savedKey = process.env[ENVIRONMENT_CONFIG_KEY_ENV];
let logs: string[];

beforeEach(async () => {
  await truncateAuthTables();
  process.env[ENVIRONMENT_CONFIG_KEY_ENV] = 'd'.repeat(64);
  logs = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedKey === undefined) delete process.env[ENVIRONMENT_CONFIG_KEY_ENV];
  else process.env[ENVIRONMENT_CONFIG_KEY_ENV] = savedKey;
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Fixture = Awaited<ReturnType<typeof makeWorkItemFixture>>;
let serial = 0;

/** A workspace with a directly built app: its repository row and its build record. */
async function makeApp(
  over: { identifier?: string; seedSource?: string; repository?: boolean } = {},
) {
  serial += 1;
  const fx: Fixture = await makeWorkItemFixture({
    name: `App ${serial}`,
    identifier: over.identifier ?? `APP${serial}`,
  });
  const repo = await seedMotirRepository({
    workspaceId: fx.workspaceId,
    projectId: fx.projectId,
    seedSource: over.seedSource,
  });
  await adminDb.buildRecord.create({
    data: {
      workspaceId: fx.workspaceId,
      choiceId: `choice-${serial}`,
      userId: fx.ownerId,
      projectId: fx.projectId,
      repositoryId: over.repository === false ? null : repo.id,
      outcome: 'launched',
      claimedAt: new Date(),
    },
  });
  return { ...fx, repoId: repo.id };
}

function storeKey(app: { workspaceId: string; repoId: string }, value: string) {
  return workspaceContext.withWorkspaceServiceContext(app.workspaceId, (tx) =>
    environmentConfigService.setSystemSecretInTx(tx, {
      workspaceId: app.workspaceId,
      projectRepositoryId: app.repoId,
      environment: 'production',
      name: NAME,
      value,
    }),
  );
}

const read = (app: { projectId: string; workspaceId: string }) =>
  appGatewayTokenService.readForChange(app.projectId, { workspaceId: app.workspaceId });

describe('the stored key', () => {
  it('is answered decrypted when the entry is a secret', async () => {
    const app = await makeApp();
    await storeKey(app, 'sk-app-one');
    expect(await read(app)).toBe('sk-app-one');
  });

  it('is answered as it stands when the entry is not a secret', async () => {
    const app = await makeApp();
    await adminDb.environmentConfigEntry.create({
      data: {
        workspaceId: app.workspaceId,
        projectRepositoryId: app.repoId,
        environment: 'production',
        name: NAME,
        isSecret: false,
        value: 'plain-token',
      },
    });
    expect(await read(app)).toBe('plain-token');
  });

  it('opens one workspace-bound transaction and writes nothing', async () => {
    const app = await makeApp();
    await storeKey(app, 'sk-app-one');
    const before = await adminDb.environmentConfigEntry.findMany();
    const bound = vi.spyOn(workspaceContext, 'withWorkspaceServiceContext');
    const fetched = vi.spyOn(globalThis, 'fetch');
    await read(app);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(bound.mock.calls[0]![0]).toBe(app.workspaceId);
    expect(fetched).not.toHaveBeenCalled();
    expect(await adminDb.environmentConfigEntry.findMany()).toEqual(before);
    expect(await adminDb.environmentConfigChange.count()).toBe(0);
  });

  it('reads only the production entry under the gateway-token name', async () => {
    const app = await makeApp();
    for (const [environment, name] of [
      ['preview', NAME],
      ['production', 'OTHER_TOKEN'],
    ] as const) {
      await adminDb.environmentConfigEntry.create({
        data: {
          workspaceId: app.workspaceId,
          projectRepositoryId: app.repoId,
          environment,
          name,
          isSecret: false,
          value: 'not-this-one',
        },
      });
    }
    expect(await read(app)).toBeNull();
  });
});

describe('nothing to read', () => {
  it('is null for a project with no build record', async () => {
    const fx = await makeWorkItemFixture();
    expect(await read(fx)).toBeNull();
  });

  it('is null when the build record names no repository', async () => {
    const app = await makeApp({ repository: false });
    await storeKey(app, 'sk-app-one');
    expect(await read(app)).toBeNull();
  });

  it('is null when the repository row is gone', async () => {
    const app = await makeApp();
    await storeKey(app, 'sk-app-one');
    await adminDb.projectRepo.delete({ where: { id: app.repoId } });
    expect(await adminDb.environmentConfigEntry.count()).toBe(0);
    expect(await read(app)).toBeNull();
  });

  it('is null for a customer repository, even with an entry stored', async () => {
    const app = await makeApp({ seedSource: SEED_SOURCE_ORGANIZATION });
    await adminDb.environmentConfigEntry.create({
      data: {
        workspaceId: app.workspaceId,
        projectRepositoryId: app.repoId,
        environment: 'production',
        name: NAME,
        isSecret: true,
        value: environmentConfigCrypto.encryptToken('sk-customer'),
      },
    });
    expect(await read(app)).toBeNull();
  });

  it('is null when no entry is stored', async () => {
    expect(await read(await makeApp())).toBeNull();
  });
});

describe('a key that cannot be read', () => {
  it('names only the entry when the ciphertext cannot be decrypted', async () => {
    const app = await makeApp();
    await storeKey(app, 'sk-app-one');
    const [row] = await adminDb.environmentConfigEntry.findMany();
    // Sealed under another key: the stored value no longer opens.
    process.env[ENVIRONMENT_CONFIG_KEY_ENV] = 'e'.repeat(64);
    const err = await read(app).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EnvironmentSecretUndecryptableError);
    const text = `${(err as Error).message}\n${logs.join('\n')}`;
    expect(text).toContain(NAME);
    expect(text).not.toContain('sk-app-one');
    expect(text).not.toContain(row!.value);
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'not-a-key'],
  ])('lets the crypto’s own error through when the encryption key is %s', async (_label, key) => {
    const app = await makeApp();
    await storeKey(app, 'sk-app-one');
    const [row] = await adminDb.environmentConfigEntry.findMany();
    if (key === undefined) delete process.env[ENVIRONMENT_CONFIG_KEY_ENV];
    else process.env[ENVIRONMENT_CONFIG_KEY_ENV] = key;
    const err = await read(app).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(EnvironmentSecretUndecryptableError);
    expect((err as Error).message).toMatch(/^ENVIRONMENT_CONFIG_ENCRYPTION_KEY/);
    expect(`${(err as Error).message}\n${logs.join('\n')}`).not.toContain(row!.value);
  });
});

describe('two workspaces, each with its own app and key', () => {
  it('each reads its own key, and neither reads the other’s', async () => {
    const one = await makeApp();
    const two = await makeApp();
    await storeKey(one, 'sk-app-one');
    await storeKey(two, 'sk-app-two');

    expect(await read(one)).toBe('sk-app-one');
    expect(await read(two)).toBe('sk-app-two');
    // The same project asked for under the other workspace: its policy hides the record.
    expect(
      await appGatewayTokenService.readForChange(one.projectId, { workspaceId: two.workspaceId }),
    ).toBeNull();
    expect(
      await appGatewayTokenService.readForChange(two.projectId, { workspaceId: one.workspaceId }),
    ).toBeNull();
  });
});
