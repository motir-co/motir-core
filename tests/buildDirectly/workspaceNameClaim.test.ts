// MOTIR-13495 — a directly built app's workspace gets a `motir.site` name at launch:
// the shipped claim, asked for on the workspace's behalf, against real Postgres.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { hostnameReservationHash } from '@/lib/publicAddresses/hostnameReservation';
import { HostnameTakenError, SubdomainForbiddenError } from '@/lib/publicAddresses/errors';
import { publicAddressRepository } from '@/lib/repositories/publicAddressRepository';
import { publicSubdomainService } from '@/lib/services/publicSubdomainService';
import { workspaceNameClaimService } from '@/lib/services/workspaceNameClaimService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { createTestUser, createTestWorkspace } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedMotirRepository } from '../helpers/motirRepository';

const BASE = 'motir.example';
const claim = (workspaceId: string) =>
  workspaceNameClaimService.claimForDirectBuildLaunch(workspaceId);
const rowsOf = (workspaceId: string) => adminDb.publicAddress.findMany({ where: { workspaceId } });

async function workspace(name = 'Acme', withRepository = true) {
  const { workspace: ws, owner } = await createTestWorkspace({ name });
  if (withRepository) await seedMotirRepository({ workspaceId: ws.id });
  return { id: ws.id, ownerId: owner.id };
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_CLOUD', 'true');
  vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', BASE);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a workspace with no name', () => {
  it('is given one made from its own, as the row an app’s address is read from', async () => {
    const ws = await workspace('Acme Studio');
    const other = await workspace('Beta');
    await claim(other.id);

    await expect(claim(ws.id)).resolves.toEqual({
      outcome: 'claimed',
      hostname: `acme-studio.${BASE}`,
    });
    const rows = await rowsOf(ws.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'workspace_subdomain', workspaceId: ws.id });
    expect(await adminDb.publicAddress.count()).toBe(2);
    const read = await withWorkspaceServiceContext(ws.id, (tx) =>
      publicAddressRepository.findLiveSubdomainForWorkspace(ws.id, tx),
    );
    expect(read?.id).toBe(rows[0]!.id);
    // A first claim is not a change: the rename limit is unspent.
    expect(await adminDb.publicSubdomainChange.count()).toBe(0);
  });

  it('passes over a name another workspace holds, and one still held after a release', async () => {
    const first = await workspace();
    await claim(first.id);
    await adminDb.publicHostnameReservation.create({
      data: {
        hostnameHash: hostnameReservationHash(`acme-2.${BASE}`),
        retiredFromWorkspaceId: first.id,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    const second = await workspace();
    await expect(claim(second.id)).resolves.toEqual({
      outcome: 'claimed',
      hostname: `acme-3.${BASE}`,
    });
    expect((await rowsOf(first.id)).map((r) => r.hostname)).toEqual([`acme.${BASE}`]);
    expect(await rowsOf(second.id)).toHaveLength(1);
  });

  it('gets one from its slug when its name has no letter an address can hold', async () => {
    const ws = await workspace('我的团队');
    const { slug } = await adminDb.workspace.findUniqueOrThrow({ where: { id: ws.id } });
    const outcome = await claim(ws.id);
    expect(outcome).toMatchObject({ outcome: 'claimed' });
    expect((await rowsOf(ws.id))[0]!.hostname).toContain(slug.slice(0, 9));
  });
});

describe('a workspace that holds a name', () => {
  it('keeps it, whatever its own name would make, however often it is asked', async () => {
    const ws = await workspace();
    await publicSubdomainService.claim(ws.id, 'chosen-by-hand', ws.ownerId);
    const kept = { outcome: 'already_claimed', hostname: `chosen-by-hand.${BASE}` };
    await expect(claim(ws.id)).resolves.toEqual(kept);
    await expect(claim(ws.id)).resolves.toEqual(kept);
    // The entry below the service answers the same under its lock.
    await expect(publicSubdomainService.claimAutomatically(ws.id, 'acme')).resolves.toEqual(kept);
    expect(await rowsOf(ws.id)).toHaveLength(1);
  });

  it('ends with one name when two launches claim at once', async () => {
    const ws = await workspace();
    const outcomes = await Promise.all([claim(ws.id), claim(ws.id)]);
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['already_claimed', 'claimed']);
    expect(await rowsOf(ws.id)).toHaveLength(1);
  });
});

describe('a workspace that cannot be given one', () => {
  it.each([
    ['no Motir repository', 'no_motir_repository', () => {}, false],
    ['no addresses here', 'addresses_unavailable', () => vi.stubEnv('MOTIR_CLOUD', ''), true],
    [
      'no base domain',
      'addresses_unavailable',
      () => vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', ''),
      true,
    ],
  ] as const)('is told so and nothing is written: %s', async (_name, code, arrange, repository) => {
    const ws = await workspace('Acme', repository);
    arrange();
    await expect(claim(ws.id)).resolves.toEqual({ outcome: 'not_claimed', code });
    expect(await adminDb.publicAddress.count()).toBe(0);
  });

  it('stops after a bounded number of labels, and for a workspace that is gone', async () => {
    const ws = await workspace();
    const tried = vi
      .spyOn(publicSubdomainService, 'claimAutomatically')
      .mockImplementation(async (_id, label) => {
        throw new HostnameTakenError(`${label}.${BASE}`);
      });
    await expect(claim(ws.id)).resolves.toEqual({ outcome: 'not_claimed', code: 'no_free_label' });
    expect(tried).toHaveBeenCalledTimes(10);
    await expect(claim('missing')).resolves.toEqual({
      outcome: 'not_claimed',
      code: 'workspace_not_found',
    });
  });

  it('lets a failure no refusal explains through, for the launch to log', async () => {
    const ws = await workspace();
    const down = new Error('down');
    vi.spyOn(publicSubdomainService, 'claimAutomatically').mockRejectedValue(down);
    await expect(claim(ws.id)).rejects.toBe(down);
  });
});

it('leaves a person’s own claim behind its Manager gate', async () => {
  const ws = await workspace();
  const member = await createTestUser();
  await adminDb.workspaceMembership.create({
    data: { userId: member.id, workspaceId: ws.id, workspaceRole: 'member' },
  });
  await expect(publicSubdomainService.claim(ws.id, 'acme', member.id)).rejects.toBeInstanceOf(
    SubdomainForbiddenError,
  );
});
