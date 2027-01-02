import { afterEach, describe, expect, it, vi } from 'vitest';
import { releasesClient } from '@/lib/releases/client';

// The Releases page's client (Story MOTIR-7138 · MOTIR-13855): which answers are a
// refusal, which the page words, and which are a failure a second attempt could mend.

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const answer = (status: number, body?: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(
      body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      {
        status,
      },
    ),
  );
const INPUT = { version: '1.0', releaseDate: '2027-02-01', description: null };

afterEach(() => fetchMock.mockReset());

describe('releasesClient', () => {
  it('reads the releases in the order they were answered', async () => {
    const releases = [{ id: 'b' }, { id: 'a' }];
    answer(200, { releases });
    expect(await releasesClient.list('MY APP')).toEqual({ ok: true, data: releases });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/projects/MY%20APP/releases');
  });

  it('an answer that carries no list is a failure, never an empty project', async () => {
    answer(200, {});
    expect(await releasesClient.list('APP')).toEqual({ ok: false, refusal: { kind: 'failed' } });
  });

  it('sends each write to its own address', async () => {
    answer(201, { id: 'r' });
    await releasesClient.create('APP', INPUT);
    answer(200, { id: 'r' });
    await releasesClient.update('APP', 'r/1', { version: '2.0' });
    answer(204);
    expect(await releasesClient.remove('APP', 'r/1')).toEqual({ ok: true, data: null });
    answer(204);
    await releasesClient.remove('APP', 'r/1', null);
    answer(204);
    await releasesClient.remove('APP', 'r/1', 'r2');
    answer(200, { page: 2 });
    expect(await releasesClient.read('APP', 'r/1', 2)).toEqual({ ok: true, data: { page: 2 } });
    expect(
      fetchMock.mock.calls.map(([url, init]) => [init.method, url, init.body ?? null]),
    ).toEqual([
      ['POST', '/api/projects/APP/releases', JSON.stringify(INPUT)],
      ['PATCH', '/api/projects/APP/releases/r%2F1', '{"version":"2.0"}'],
      ['DELETE', '/api/projects/APP/releases/r%2F1', null],
      ['DELETE', '/api/projects/APP/releases/r%2F1', '{"moveCardsTo":null}'],
      ['DELETE', '/api/projects/APP/releases/r%2F1', '{"moveCardsTo":"r2"}'],
      ['GET', '/api/projects/APP/releases/r%2F1?page=2', null],
    ]);
  });

  it.each([
    [
      409,
      { code: 'RELEASE_VERSION_TAKEN', version: '1.0' },
      { kind: 'versionTaken', version: '1.0' },
    ],
    [409, { code: 'RELEASE_ALREADY_RELEASED' }, { kind: 'released' }],
    [404, { code: 'RELEASE_NOT_FOUND' }, { kind: 'refused' }],
    [
      404,
      { code: 'RELEASE_NOT_FOUND', releaseId: 'r9' },
      { kind: 'refused', missingReleaseId: 'r9' },
    ],
    [409, { code: 'RELEASE_HAS_CARDS', cardCount: 3 }, { kind: 'hasCards', cardCount: 3 }],
    [409, { code: 'RELEASE_HAS_CARDS' }, { kind: 'refused' }],
    [500, { code: 'ANYTHING' }, { kind: 'failed' }],
    [500, { error: 'Internal error' }, { kind: 'failed' }],
    [502, '<html>', { kind: 'failed' }],
  ])('%i %o is %o', async (status, body, refusal) => {
    answer(status, body);
    expect(await releasesClient.create('APP', INPUT)).toEqual({ ok: false, refusal });
  });

  it('nothing answering is a failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await releasesClient.remove('APP', 'r')).toEqual({
      ok: false,
      refusal: { kind: 'failed' },
    });
  });
});
