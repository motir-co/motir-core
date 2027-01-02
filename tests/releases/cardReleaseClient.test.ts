import { afterEach, describe, expect, it, vi } from 'vitest';
import { cardReleaseClient } from '@/lib/releases/cardReleaseClient';

// The client over a card's release (Story MOTIR-7139 · MOTIR-13915): what it sends, and
// which answers are a refusal the screen words and which a failure worth trying again.

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  );
const sent = () =>
  fetchMock.mock.calls.map(([url, init]) => [init.method, url, JSON.parse(init.body)]);
const SAVE = { cardIds: ['a'], releaseId: 'r1' };
const refusalOf = async (status: number, body: unknown) => {
  answer(status, body);
  const result = await cardReleaseClient.save('APP', SAVE);
  return result.ok ? null : result.refusal;
};

afterEach(() => fetchMock.mockReset());

describe('cardReleaseClient', () => {
  it('reviews a release, clearing, and the day of a release that is not saved yet', async () => {
    const review = { added: [] };
    for (const change of [
      { releaseId: 'r1' },
      { releaseId: null },
      { releaseDate: '2027-02-01' },
    ] as const) {
      answer(200, review);
      expect(await cardReleaseClient.review('MY APP', { cardIds: ['a', 'b'], change })).toEqual({
        ok: true,
        data: review,
      });
    }
    const at = '/api/projects/MY%20APP/card-releases/review';
    expect(sent()).toEqual([
      ['POST', at, { cardIds: ['a', 'b'], releaseId: 'r1' }],
      ['POST', at, { cardIds: ['a', 'b'], releaseId: null }],
      ['POST', at, { cardIds: ['a', 'b'], releaseDate: '2027-02-01' }],
    ]);
  });

  it('saves with what it is given', async () => {
    answer(200, {});
    await cardReleaseClient.save('APP', { ...SAVE, skipDone: true, confirmedCardIds: ['b'] });
    expect(sent()).toEqual([
      [
        'POST',
        '/api/projects/APP/card-releases',
        { cardIds: ['a'], releaseId: 'r1', skipDone: true, confirmedCardIds: ['b'] },
      ],
    ]);
  });

  it('hands a refusal back with its code and what it carries', async () => {
    const next = { id: 'r2', version: '2.0', releaseDate: '2027-04-01', stage: 'planned' };
    expect(await refusalOf(409, { code: 'RELEASE_NOT_OPEN', nextOpenRelease: next })).toEqual({
      kind: 'notOpen',
      code: 'RELEASE_NOT_OPEN',
      nextOpenRelease: next,
    });
    expect(await refusalOf(409, { code: 'RELEASE_NOT_OPEN' })).toMatchObject({
      nextOpenRelease: null,
    });
    const cards = [{ id: 'a', key: 'APP-1', title: 'A' }];
    expect(await refusalOf(409, { code: 'RELEASE_CARD_DONE', cards })).toEqual({
      kind: 'cardDone',
      code: 'RELEASE_CARD_DONE',
      cards,
    });
    const review = { added: [] };
    expect(await refusalOf(409, { code: 'RELEASE_MOVE_UNCONFIRMED', review })).toEqual({
      kind: 'moveUnconfirmed',
      code: 'RELEASE_MOVE_UNCONFIRMED',
      review,
    });
    expect(await refusalOf(404, { code: 'RELEASE_NOT_FOUND' })).toEqual({
      kind: 'gone',
      code: 'RELEASE_NOT_FOUND',
    });
    expect(await refusalOf(404, { code: 'PROJECT_NOT_LIVE' })).toEqual({
      kind: 'refused',
      code: 'PROJECT_NOT_LIVE',
    });
  });

  it('calls everything else a failure: no answer, no code, and a broken server', async () => {
    expect(await refusalOf(500, { code: 'RELEASE_NOT_OPEN' })).toEqual({ kind: 'failed' });
    expect(await refusalOf(502, '<html>')).toEqual({ kind: 'failed' });
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await cardReleaseClient.save('APP', SAVE)).toEqual({
      ok: false,
      refusal: { kind: 'failed' },
    });
  });
});
