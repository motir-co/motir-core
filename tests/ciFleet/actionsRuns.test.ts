import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionsRunsError, actionsRunsClient } from '@/lib/github/actionsRuns';
import { mintInstallationToken } from '@/lib/github/appAuth';

// The Actions-RUNS host boundary (Story MOTIR-6906 · MOTIR-6908) — the module
// `fleetStopService` drives, covered on the wire: the endpoint, the verb, and what
// each status means. `fetch` is stubbed and `mintInstallationToken` mocked, the
// convention `actionsPermissions.test.ts` established (a real mint needs a
// private key the test env has no business carrying).

vi.mock('@/lib/github/appAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/appAuth')>()),
  mintInstallationToken: vi.fn(async () => ({ token: 'ghs_test', expiresAt: new Date() })),
}));

vi.mock('@/lib/github/repoProvisioning', () => ({
  provisioningAuth: vi.fn(async () => ({
    org: 'motir-projects',
    installationId: '42',
    token: 'ghs_provisioning',
  })),
}));

const REPO = { installationId: '42', owner: 'motir-projects', repo: 'acme-web' };

let fetchMock: ReturnType<typeof vi.fn>;

function runs(...ids: number[]): Response {
  return new Response(
    JSON.stringify({ workflow_runs: ids.map((id) => ({ id, status: 'queued' })) }),
    { status: 200 },
  );
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('actionsRunsClient.listActiveRuns', () => {
  /** Answers each runs-list read by its `status` (or its page), as GitHub does. */
  function listing(lists: Record<string, { id: number; status: string }[]>): void {
    fetchMock.mockImplementation(async (input: string) => {
      const params = new URL(input).searchParams;
      const rows = lists[params.get('status') ?? `page ${params.get('page')}`] ?? [];
      return new Response(JSON.stringify({ workflow_runs: rows }), { status: 200 });
    });
  }

  it('asks for every unfinished status and the recent runs unfiltered, each run once', async () => {
    listing({
      pending: [{ id: 4, status: 'pending' }],
      queued: [{ id: 3, status: 'queued' }],
      in_progress: [
        { id: 1, status: 'in_progress' },
        { id: 2, status: 'in_progress' },
      ],
      'page 1': [
        { id: 3, status: 'queued' },
        { id: 2, status: 'in_progress' },
      ],
    });

    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([4, 3, 1, 2]);

    const runsUrl = 'https://api.github.com/repos/motir-projects/acme-web/actions/runs';
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${runsUrl}?status=requested&per_page=100`,
      `${runsUrl}?status=pending&per_page=100`,
      `${runsUrl}?status=waiting&per_page=100`,
      `${runsUrl}?status=queued&per_page=100`,
      `${runsUrl}?status=in_progress&per_page=100`,
      `${runsUrl}?page=1&per_page=100`,
    ]);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer ghs_test');
  });

  it('finds the unfinished runs GitHub’s status filter leaves out, and only those (MOTIR-13380)', async () => {
    listing({
      'page 1': ['completed', 'in_progress', 'queued', 'pending'].map((status, i) => ({
        id: i + 1,
        status,
      })),
    });
    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([4, 3, 2]);
  });

  it('answers a pending run before any that can hold it back, whichever read found them (MOTIR-13385)', async () => {
    listing({
      waiting: [{ id: 5, status: 'waiting' }],
      in_progress: [{ id: 1, status: 'in_progress' }],
      'page 1': [
        { id: 1, status: 'in_progress' },
        { id: 2, status: 'pending' },
        { id: 3, status: 'requested' },
      ],
    });
    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([3, 2, 5, 1]);
  });

  it('takes the unfiltered row’s status for a run that has started since its status was read', async () => {
    listing({
      pending: [
        { id: 1, status: 'pending' },
        { id: 2, status: 'pending' },
      ],
      'page 1': [{ id: 1, status: 'in_progress' }],
    });
    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([2, 1]);
  });

  it('reads the recent runs no further back than a day before `now`', async () => {
    const now = new Date('2026-12-24T12:00:00Z');
    const page = (created_at: string) =>
      Array.from({ length: 100 }, (_, i) => ({ id: i, status: 'completed', created_at }));
    listing({
      'page 1': page('2026-12-24T11:00:00Z'),
      'page 2': page('2026-12-23T11:00:00Z'),
      'page 3': [{ id: 999, status: 'queued' }],
    });
    expect(await actionsRunsClient.listActiveRuns(REPO, now)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('raises the typed error when only the unfiltered list is refused', async () => {
    fetchMock.mockImplementation(async (input: string) =>
      input.includes('?page=') ? new Response('{}', { status: 502 }) : runs(1),
    );
    const err = await actionsRunsClient.listActiveRuns(REPO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBe(502);
  });

  it('answers an empty list for a repository that is gone (404)', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([]);
  });

  it('tolerates a body with no workflow_runs', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    expect(await actionsRunsClient.listActiveRuns(REPO)).toEqual([]);
  });

  it('raises the typed error on a refusal, with GitHub’s message and nothing else', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
        status: 403,
      }),
    );
    const err = await actionsRunsClient.listActiveRuns(REPO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBe(403);
    expect((err as ActionsRunsError).message).toContain('Resource not accessible by integration');
  });

  it('raises the typed error, with no status, when GitHub cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNRESET'));
    const err = await actionsRunsClient.listActiveRuns(REPO).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBeNull();
    expect((err as ActionsRunsError).message).toContain('ECONNRESET');
  });
});

describe('actionsRunsClient.cancelRun', () => {
  it('POSTs to the run’s cancel endpoint and answers true on 202', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));

    expect(await actionsRunsClient.cancelRun(REPO, 77)).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/motir-projects/acme-web/actions/runs/77/cancel');
    expect(init.method).toBe('POST');
  });

  it('answers false when there is nothing left to cancel (409 finished, 404 gone)', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect(await actionsRunsClient.cancelRun(REPO, 1)).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await actionsRunsClient.cancelRun(REPO, 2)).toBe(false);
  });

  it('raises the typed error on any other status, even with an unreadable body', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 500 }));
    const err = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBe(500);
  });
});

describe('the provisioning token', () => {
  it('is minted as the PROVISIONING app, and a failed mint is the typed error', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    await actionsRunsClient.cancelRun(REPO, 1);
    expect(mintInstallationToken).toHaveBeenCalledWith('42', 'provisioning');

    vi.mocked(mintInstallationToken).mockRejectedValueOnce(new Error('app not configured'));
    const err = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).message).toContain('app not configured');
  });
});

describe('what escapes when GitHub misbehaves', () => {
  it('a non-Error rejection reads as `unknown`, from the fetch and from the mint', async () => {
    fetchMock.mockRejectedValue('socket hang up');
    const fromFetch = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect((fromFetch as ActionsRunsError).message).toContain('unknown');

    vi.mocked(mintInstallationToken).mockRejectedValueOnce('no key');
    const fromMint = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect((fromMint as ActionsRunsError).message).toContain('unknown');
  });

  it('a body that is not an object, or a message that is not a string, carries no detail', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('5', { status: 500 }));
    const scalar = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect((scalar as ActionsRunsError).detail).toBe('');

    fetchMock.mockImplementationOnce(
      async () => new Response(JSON.stringify({ message: 5 }), { status: 500 }),
    );
    const numeric = await actionsRunsClient.cancelRun(REPO, 1).catch((e: unknown) => e);
    expect((numeric as ActionsRunsError).detail).toBe('');
  });
});

// A job RE-RUN (MOTIR-11728): the job a Spot-reclaimed runner was working, asked
// through the installation its runner was registered through.
describe('actionsRunsClient.rerunJob', () => {
  const TARGET = { org: 'acme', installationId: '777', role: 'provisioning' as const };
  const RERUN = { owner: 'acme', repo: 'web', target: TARGET };
  const BODY_MARKER = 'BODY-MARKER-never-surfaces';

  function answer(status: number): Response {
    return new Response(JSON.stringify({ message: BODY_MARKER }), { status });
  }

  it('POSTs the job’s rerun endpoint with the target installation’s token, and answers true on 201', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));

    expect(await actionsRunsClient.rerunJob(RERUN, '9901', '7001')).toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/web/actions/jobs/9901/rerun');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer ghs_test');
    expect(vi.mocked(mintInstallationToken)).toHaveBeenCalledWith('777', 'provisioning');
  });

  it('authenticates through the provisioning installation when there is no target', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));

    await actionsRunsClient.rerunJob({ ...RERUN, target: undefined }, '9901', '7001');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['authorization']).toBe(
      'Bearer ghs_provisioning',
    );
  });

  it('answers 409 as a refusal that may clear', async () => {
    fetchMock.mockResolvedValueOnce(answer(409));
    expect(await actionsRunsClient.rerunJob(RERUN, '1', '7001')).toEqual({
      refused: true,
      status: 409,
      mayClear: true,
    });
  });

  it('answers 404 and 422 as refusals for good', async () => {
    fetchMock.mockResolvedValueOnce(answer(404)).mockResolvedValueOnce(answer(422));
    expect(await actionsRunsClient.rerunJob(RERUN, '1', '7001')).toEqual({
      refused: true,
      status: 404,
      mayClear: false,
    });
    expect(await actionsRunsClient.rerunJob(RERUN, '1', '7001')).toEqual({
      refused: true,
      status: 422,
      mayClear: false,
    });
  });

  it('answers 403 on a run still in progress as a refusal that may clear', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(403))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'in_progress' }), { status: 200 }),
      );

    expect(await actionsRunsClient.rerunJob(RERUN, '1', '7001')).toEqual({
      refused: true,
      status: 403,
      mayClear: true,
    });
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://api.github.com/repos/acme/web/actions/runs/7001',
    );
  });

  it('answers 403 on a finished run — or one it cannot read — as a refusal for good', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(403))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'completed' }), { status: 200 }))
      .mockResolvedValueOnce(answer(403))
      .mockResolvedValueOnce(answer(404))
      .mockResolvedValueOnce(answer(403))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(answer(403))
      .mockResolvedValueOnce(new Response('not json', { status: 200 }));

    for (let i = 0; i < 4; i += 1) {
      expect(await actionsRunsClient.rerunJob(RERUN, '1', '7001')).toEqual({
        refused: true,
        status: 403,
        mayClear: false,
      });
    }
  });

  it('throws the typed error on any other status, carrying no raw body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>' + BODY_MARKER, { status: 500 }));

    const err = await actionsRunsClient.rerunJob(RERUN, '1', '7001').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBe(500);
    expect((err as ActionsRunsError).message).not.toContain(BODY_MARKER);
  });

  it('throws the typed error, with no status, when the token cannot be minted', async () => {
    vi.mocked(mintInstallationToken).mockRejectedValueOnce(new Error('mint failed'));

    const err = await actionsRunsClient.rerunJob(RERUN, '1', '7001').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// EVERY FAILED JOB OF A RUN RE-RUN IN ONE ATTEMPT (MOTIR-12887), and the read of
// which jobs those are.
describe('actionsRunsClient.rerunFailedJobs / listFailedJobIds', () => {
  const TARGET = { org: 'acme', installationId: '777', role: 'provisioning' as const };
  const REF = { owner: 'acme', repo: 'web', target: TARGET };

  it('POSTs the run’s rerun-failed-jobs endpoint with the target’s token, and answers true on 201', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));

    expect(await actionsRunsClient.rerunFailedJobs(REF, '7001')).toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/web/actions/runs/7001/rerun-failed-jobs');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer ghs_test');
  });

  it('takes a Motir-created repository by its installation, as cancelRun does (MOTIR-13742)', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect(await actionsRunsClient.rerunFailedJobs(REPO, '7001')).toBe(true);
    expect(mintInstallationToken).toHaveBeenCalledWith('42', 'provisioning');
  });

  it('answers a refusal as rerunJob does, and throws the typed error on another status', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'in_progress' }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 422 }))
      .mockResolvedValueOnce(new Response('{}', { status: 500 }));

    expect(await actionsRunsClient.rerunFailedJobs(REF, '7001')).toEqual({
      refused: true,
      status: 403,
      mayClear: true,
    });
    expect(await actionsRunsClient.rerunFailedJobs(REF, '7001')).toEqual({
      refused: true,
      status: 422,
      mayClear: false,
    });
    const err = await actionsRunsClient.rerunFailedJobs(REF, '7001').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBe(500);
  });

  it('lists the jobs of the attempt that concluded failure, and no others', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobs: [
            { id: 1, name: 'a', runner_name: 'r1', conclusion: 'failure' },
            { id: 2, name: 'b', runner_name: 'r2', conclusion: 'cancelled' },
            { id: 3, name: 'c', runner_name: 'r3', conclusion: 'success' },
          ],
        }),
        { status: 200 },
      ),
    );

    expect([...(await actionsRunsClient.listFailedJobIds(REF, '7001', 2))]).toEqual(['1']);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/actions/runs/7001/attempts/2/jobs');
  });
});

describe('actionsRunsClient.readRunState (MOTIR-13742)', () => {
  const body = (over: Record<string, unknown>) =>
    new Response(JSON.stringify({ run_attempt: 1, ...over }), { status: 200 });

  it('reads whether the latest attempt has ended, how, and when it started', async () => {
    fetchMock
      .mockResolvedValueOnce(
        body({
          status: 'completed',
          conclusion: 'failure',
          run_started_at: '2026-12-29T10:00:00Z',
        }),
      )
      .mockResolvedValueOnce(body({ status: 'in_progress', conclusion: null }));
    expect(await actionsRunsClient.readRunState(REPO, '7001')).toEqual({
      completed: true,
      conclusion: 'failure',
      startedAt: new Date('2026-12-29T10:00:00Z'),
    });
    expect(await actionsRunsClient.readRunState(REPO, '7001')).toEqual({
      completed: false,
      conclusion: null,
      startedAt: null,
    });
  });

  it('is null for a run that is gone, and the typed error on another refusal', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 500 }));
    expect(await actionsRunsClient.readRunState(REPO, '7001')).toBeNull();
    await expect(actionsRunsClient.readRunState(REPO, '7001')).rejects.toBeInstanceOf(
      ActionsRunsError,
    );
  });
});

// THE RE-RUN RESOLVED IN THE RUN'S LATEST ATTEMPT (MOTIR-12788). A job re-run
// starts a new attempt with new job ids, so a job a reclaim cut off is looked up
// by name in the latest attempt: the copy carried over from its own attempt is
// re-run, a job of that name that ran again is not.
describe('actionsRunsClient.resolveRerunJob', () => {
  const TARGET = { org: 'acme', installationId: '777', role: 'provisioning' as const };
  const REF = { owner: 'acme', repo: 'web', target: TARGET };
  const SHARD_1 = 'Tests (Postgres, shard 1/4)';
  const SHARD_2 = 'Tests (Postgres, shard 2/4)';
  const JOB = {
    runId: '48881033850',
    runAttempt: 2,
    jobId: '150330708635',
    jobName: SHARD_1,
    runnerName: 'motir-runner-a',
  };

  function run(status: string, runAttempt: number): Response {
    return new Response(JSON.stringify({ status, run_attempt: runAttempt }), { status: 200 });
  }
  function jobs(...list: Array<Record<string, unknown>>): Response {
    return new Response(JSON.stringify({ total_count: list.length, jobs: list }), { status: 200 });
  }

  it('waits while the run is still going, reading only the run', async () => {
    fetchMock.mockResolvedValueOnce(run('in_progress', 3));

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({ kind: 'wait' });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.github.com/repos/acme/web/actions/runs/48881033850',
    ]);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer ghs_test');
  });

  it('re-runs the interrupted id itself while its attempt is still the latest', async () => {
    fetchMock.mockResolvedValueOnce(run('completed', 2));

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
      kind: 'rerun',
      jobId: '150330708635',
      runAttempt: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks a nameless job by its own id, since no later attempt can be searched for it', async () => {
    fetchMock.mockResolvedValueOnce(run('completed', 3));

    expect(await actionsRunsClient.resolveRerunJob(REF, { ...JOB, jobName: null })).toEqual({
      kind: 'rerun',
      jobId: '150330708635',
      runAttempt: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-runs the latest attempt’s copy of the job — the one that still names the interrupted runner', async () => {
    // codegraph run 48881033850: attempt 3 re-ran shard 2 only, and carried
    // shard 1 over from attempt 2 under a new id, still on attempt 2's runner.
    fetchMock
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(
        jobs(
          { id: 150338209031, name: SHARD_2, runner_name: 'motir-runner-c', conclusion: 'success' },
          { id: 150338306525, name: SHARD_1, runner_name: 'motir-runner-a', conclusion: 'failure' },
        ),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
      kind: 'rerun',
      jobId: '150338306525',
      runAttempt: 3,
    });
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://api.github.com/repos/acme/web/actions/runs/48881033850/attempts/3/jobs?per_page=100&page=1',
    );
  });

  it('is superseded when the latest attempt ran the job again on another runner', async () => {
    fetchMock
      .mockResolvedValueOnce(run('completed', 4))
      .mockResolvedValueOnce(
        jobs({ id: 9, name: SHARD_1, runner_name: 'motir-runner-d', conclusion: 'failure' }),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
      kind: 'superseded',
      runAttempt: 4,
    });
  });

  it('is superseded when the copy that names the runner has since passed', async () => {
    fetchMock
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(
        jobs({ id: 9, name: SHARD_1, runner_name: 'motir-runner-a', conclusion: 'success' }),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({
      kind: 'superseded',
    });
  });

  it('with no runner name to compare, tells the copy by its cut-off conclusion', async () => {
    const nameless = { ...JOB, runnerName: null };
    fetchMock
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(
        jobs({ id: 11, name: SHARD_1, runner_name: 'motir-runner-x', conclusion: 'cancelled' }),
      )
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(
        jobs({ id: 12, name: SHARD_1, runner_name: null, conclusion: 'success' }),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, nameless)).toEqual({
      kind: 'rerun',
      jobId: '11',
      runAttempt: 3,
    });
    expect(await actionsRunsClient.resolveRerunJob(REF, nameless)).toMatchObject({
      kind: 'superseded',
    });
  });

  it('reads the latest attempt’s jobs page by page until a short page', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: 1_000 + i,
      name: `other ${i}`,
      runner_name: null,
      conclusion: 'success',
    }));
    fetchMock
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(jobs(...fullPage))
      .mockResolvedValueOnce(
        jobs({ id: 77, name: SHARD_1, runner_name: 'motir-runner-a', conclusion: null }),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
      kind: 'rerun',
      jobId: '77',
      runAttempt: 3,
    });
    expect(String(fetchMock.mock.calls[2]![0])).toContain('&page=2');
  });

  it('stops after the last page it reads at most', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      name: 'other',
      runner_name: null,
      conclusion: 'success',
    }));
    fetchMock.mockResolvedValueOnce(run('completed', 3));
    for (let page = 0; page < 10; page += 1) fetchMock.mockResolvedValueOnce(jobs(...fullPage));

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({ kind: 'gone' });
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });

  it('is gone when the run is gone (404), or its latest attempt has no job of that name', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(new Response(JSON.stringify({ total_count: 0 }), { status: 200 }));

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({ kind: 'gone' });
    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({ kind: 'gone' });
  });

  it('skips listed jobs it cannot read', async () => {
    fetchMock
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(
        jobs(
          null as never,
          { id: 'x', name: SHARD_1 },
          { id: 1, name: SHARD_1, runner_name: 5, conclusion: 'failure' },
          { id: 2, name: SHARD_1, runner_name: 'motir-runner-a', conclusion: 7 },
        ),
      );

    expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({ kind: 'gone' });
  });

  it('throws the typed error on a refused read, and carries no raw body', async () => {
    const MARKER = 'BODY-MARKER-never-surfaces';
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: MARKER }), { status: 502 }))
      .mockResolvedValueOnce(run('completed', 3))
      .mockResolvedValueOnce(new Response('<html>' + MARKER, { status: 500 }));

    const runErr = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
    expect(runErr).toBeInstanceOf(ActionsRunsError);
    expect((runErr as ActionsRunsError).status).toBe(502);

    const jobsErr = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
    expect(jobsErr).toBeInstanceOf(ActionsRunsError);
    expect((jobsErr as ActionsRunsError).status).toBe(500);
    expect((jobsErr as ActionsRunsError).message).not.toContain('<html>');
  });

  describe('a run of a commit that is no longer the head (MOTIR-12861)', () => {
    function runOf(extra: Record<string, unknown>): Response {
      return new Response(
        JSON.stringify({ status: 'completed', run_attempt: 2, head_sha: 'old', ...extra }),
        { status: 200 },
      );
    }
    const pr = (sha: string) => new Response(JSON.stringify({ head: { sha } }), { status: 200 });

    it('is stale when its pull request has moved to a newer commit', async () => {
      fetchMock
        .mockResolvedValueOnce(runOf({ event: 'pull_request', pull_requests: [{ number: 206 }] }))
        .mockResolvedValueOnce(pr('new'));

      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
        kind: 'stale',
        headSha: 'old',
      });
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://api.github.com/repos/acme/web/pulls/206',
      );
    });

    it('is re-run when its pull request is still at the run’s commit', async () => {
      fetchMock
        .mockResolvedValueOnce(runOf({ pull_requests: [{ number: 206 }] }))
        .mockResolvedValueOnce(pr('old'));

      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'rerun' });
    });

    it('is not stale when every pull request is gone (404), and fails on any other refusal', async () => {
      fetchMock
        .mockResolvedValueOnce(runOf({ pull_requests: [{ number: 206 }, {}] }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(runOf({ pull_requests: [{ number: 206 }] }))
        .mockResolvedValueOnce(new Response('{}', { status: 502 }));

      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'rerun' });
      const err = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
      expect((err as ActionsRunsError).status).toBe(502);
    });

    it('is stale when a push run’s branch has moved on, and re-run while it has not', async () => {
      const push = { event: 'push', head_branch: 'feat/x y' };
      fetchMock
        .mockResolvedValueOnce(runOf(push))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ object: { sha: 'new' } }), { status: 200 }),
        )
        .mockResolvedValueOnce(runOf(push))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ object: { sha: 'old' } }), { status: 200 }),
        );

      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'stale' });
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://api.github.com/repos/acme/web/git/ref/heads/feat/x%20y',
      );
      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'rerun' });
    });

    it('is stale when a merge queue run’s branch is gone or has moved, and re-run while it stands (MOTIR-13234)', async () => {
      const queue = {
        event: 'merge_group',
        head_branch: 'gh-readonly-queue/main/pr-1283-abc',
      };
      fetchMock
        .mockResolvedValueOnce(runOf(queue))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(runOf(queue))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ object: { sha: 'new' } }), { status: 200 }),
        )
        .mockResolvedValueOnce(runOf(queue))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ object: { sha: 'old' } }), { status: 200 }),
        )
        .mockResolvedValueOnce(runOf(queue))
        .mockResolvedValueOnce(new Response('{}', { status: 502 }));

      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toEqual({
        kind: 'stale',
        headSha: 'old',
      });
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://api.github.com/repos/acme/web/git/ref/heads/gh-readonly-queue/main/pr-1283-abc',
      );
      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'stale' });
      expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'rerun' });
      const err = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
      expect((err as ActionsRunsError).status).toBe(502);
    });

    it('cannot tell for a tag (no ref), a non-push run or a body with no commit — it is re-run', async () => {
      fetchMock
        .mockResolvedValueOnce(runOf({ event: 'push', head_branch: 'v1' }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(runOf({ event: 'schedule', head_branch: 'main' }))
        .mockResolvedValueOnce(runOf({ event: 'push' }))
        .mockResolvedValueOnce(runOf({ event: 'push', head_branch: 'main' }))
        .mockResolvedValueOnce(new Response('{}', { status: 500 }));

      for (let i = 0; i < 3; i += 1) {
        expect(await actionsRunsClient.resolveRerunJob(REF, JOB)).toMatchObject({ kind: 'rerun' });
      }
      const err = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
      expect((err as ActionsRunsError).status).toBe(500);
    });
  });

  it('throws the typed error on a run body it cannot read', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('not json', { status: 200 }))
      .mockResolvedValueOnce(new Response('"a string"', { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'completed' }), { status: 200 }),
      );

    for (let i = 0; i < 3; i += 1) {
      const err = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ActionsRunsError);
      expect((err as ActionsRunsError).status).toBe(200);
    }
  });

  it('throws the typed error, with no status, when the token cannot be minted', async () => {
    vi.mocked(mintInstallationToken).mockRejectedValueOnce(new Error('mint failed'));

    const err = await actionsRunsClient.resolveRerunJob(REF, JOB).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ActionsRunsError);
    expect((err as ActionsRunsError).status).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
