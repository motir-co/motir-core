import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mintInstallationToken } from '@/lib/github/appAuth';
import { RepoArchiveError, archiveMotirRepository } from '@/lib/github/repoArchive';

// The archive call's wire contract (MOTIR-13397). `fetch` is stubbed and the token mint is
// mocked: a real mint needs a private key.

vi.mock('@/lib/github/appAuth', () => ({
  mintInstallationToken: vi.fn(async () => ({ token: 'ghs_test', expiresAt: new Date() })),
}));

const INPUT = { installationId: '42', owner: 'motir-projects', repo: 'acme-web' };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const answer = (status: number, message?: string) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ message }), { status }));

it('PATCHes the repository to archived with the installation token', async () => {
  answer(200);
  await archiveMotirRepository(INPUT);
  expect(mintInstallationToken).toHaveBeenCalledWith('42', 'provisioning');
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://api.github.com/repos/motir-projects/acme-web');
  expect(init.method).toBe('PATCH');
  expect(JSON.parse(String(init.body))).toEqual({ archived: true });
});

it.each([
  ['a repository that is gone', 404, 'Not Found'],
  ['one already archived', 403, 'Repository was archived so is read-only.'],
])('takes %s as done', async (_name, status, message) => {
  answer(status, message);
  await expect(archiveMotirRepository(INPUT)).resolves.toBeUndefined();
});

it('raises the typed error on any other refusal', async () => {
  answer(403, 'Resource not accessible by integration');
  const err = await archiveMotirRepository(INPUT).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RepoArchiveError);
  expect(err).toMatchObject({ status: 403, detail: 'Resource not accessible by integration' });
  answer(422);
  await expect(archiveMotirRepository(INPUT)).rejects.toMatchObject({ status: 422, detail: '' });
});

it('raises the same error when no token can be minted', async () => {
  vi.mocked(mintInstallationToken).mockRejectedValueOnce(new Error('no key'));
  await expect(archiveMotirRepository(INPUT)).rejects.toMatchObject({
    code: 'REPO_ARCHIVE_FAILED',
    status: null,
    detail: 'no key',
  });
  vi.mocked(mintInstallationToken).mockRejectedValueOnce('down');
  await expect(archiveMotirRepository(INPUT)).rejects.toMatchObject({ detail: 'unknown' });
  expect(fetchMock).not.toHaveBeenCalled();
});
