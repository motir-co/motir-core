// MOTIR-13156 — the integration gate of the generator story (MOTIR-8361).
//
// The assembled seams, over real Postgres: the library entry point, the path
// guard, the design and write steps, the manifest store, the stage events and the
// hosted-agent job. Doubles stand only at the external boundaries:
//   · the container port (`hostedAgentContainerService`), the fake orchestrator;
//   · the gateway, a stubbed global fetch under a test base URL;
//   · the repository write boundary, a REAL local bare git remote the starter copy
//     clones from and the write step pushes to;
//   · the GitHub credential mint and head read (`runGitCredential`), whose REST
//     path needs a configured GitHub App; the head read answers from the bare remote.
// The container's own run (`runGeneratorJob`) is driven in-process and reports to
// the job's REAL report route.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const remotes = vi.hoisted(() => ({ current: null as null | { head: () => string } }));
const calls = vi.hoisted(() => ({ github: [] as string[] }));

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('../../generationJob/jobFixtures');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => {
    calls.github.push('mint');
    return {
      repository: 'acme/app',
      token: 'ghs_gate_token',
      expiresAt: new Date(Date.now() + 3600_000),
      author: { name: 'bot', email: 'bot@example.test' },
    };
  },
  readDefaultBranchHeadSha: async () => remotes.current!.head(),
  revokeRepositoryCredential: async () => true,
}));
vi.mock('@/lib/orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestrator')>()),
  hostedAgentFleetConfig: () => ({ image: 'img@sha256:abc', region: 'iad' }),
}));
vi.mock('@/lib/gateway/runKeyClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/gateway/runKeyClient')>()),
  gatewayRunUrl: () => 'https://gateway.test',
}));

import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { POST } from '@/app/api/generation-jobs/[id]/report/route';
import { db } from '@/lib/db';
import { GenerationJobRefusedError } from '@/lib/generationJob/errors';
import { generationJobService } from '@/lib/services/generationJobService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { listGenerationStageEvents } from '@/lib/services/generationStageEventService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { parseDomainPlan } from '../../../packages/cli/src/generation/domainPlan';
import { GenerationRulesRefusalError } from '../../../packages/cli/src/generation/errors';
import { createGeneratorReporter } from '../../../packages/cli/src/generation/generatorReporter';
import { loadGenerationRules } from '../../../packages/cli/src/generation/loadGenerationRules';
import { runGeneratorJob } from '../../../packages/cli/src/generation/runGeneratorJob';
import { asText, validReply } from '../../fixtures/hosting/generatorReplies/domainReplies';
import { validCodeReply } from '../../fixtures/hosting/generatorReplies/writeReplies';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from '../../fixtures/hosting/starterCopy';
import {
  GATEWAY_TOKEN,
  installServiceSpies,
  makeRepository,
  resetSeams,
  seen,
  type TestRepository,
} from '../../generationJob/jobFixtures';

const SETTLED: HostedAgentContainerOutcome = {
  outcome: 'settled',
  reason: 'job_completed',
  containerId: 'c1',
  exitCode: 0,
  billableSeconds: 1,
  costUsd: '0',
  usage: {} as never,
  failureDetail: null,
};
const RACE_TEST_TIMEOUT_MS = 90_000;
const BANNED = new RegExp(['proto', 'type'].join('') + '|\u539f\u578b', 'i');

let remote: StarterRepository;
const checkouts: StarterRepository[] = [];
function freshRemote(): StarterRepository {
  remote = createStarterRepository();
  checkouts.push(remote);
  remotes.current = { head: () => remote.remoteHead() };
  return remote;
}

beforeEach(async () => {
  await truncateAuthTables();
  resetSeams();
  calls.github = [];
  installServiceSpies();
  freshRemote();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (checkouts.length) checkouts.pop()!.cleanup();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── the gateway seam ────────────────────────────────────────────────────────
type GatewayScript = { design?: unknown; code?: unknown; refuse?: 'no_credit' };
function stubGateway(
  script: GatewayScript,
  replyForUseCase = 'internal_tool',
): { prompts: string[] } {
  void replyForUseCase;
  const prompts: string[] = [];
  let chat = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), { status: 200 });
      }
      chat += 1;
      prompts.push(String(init?.body ?? ''));
      if (script.refuse === 'no_credit') {
        return new Response(
          JSON.stringify({ error: { code: 'motir_out_of_credits', message: 'x' } }),
          {
            status: 429,
          },
        );
      }
      const content = chat === 1 ? script.design : script.code;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }),
        { status: 200 },
      );
    }),
  );
  return { prompts };
}

const planFor = (useCase: 'internal_tool' | 'mvp') => parseDomainPlan(asText(validReply), useCase);
const goodScript = (useCase: 'internal_tool' | 'mvp' = 'internal_tool'): GatewayScript => ({
  design: validReply,
  code: validCodeReply(planFor(useCase)),
});

// ── the container and the job ───────────────────────────────────────────────
const routeFetch = (id: string, token: string, skip?: (kind: string) => boolean) =>
  (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { kind: string };
    if (skip?.(body.kind)) throw new Error('the report never reached the job');
    return POST(
      new Request(`https://motir.test/api/generation-jobs/${id}/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: init.body as string,
      }),
      { params: Promise.resolve({ id }) },
    );
  }) as unknown as typeof fetch;

function cloneFromRemote(checkout: StarterRepository) {
  return (_repository: string, directory: string) => {
    execFileSync('git', ['clone', '--quiet', checkout.remote, directory]);
    git(directory, 'config', 'user.name', 'Gate Author');
    git(directory, 'config', 'user.email', 'gate@example.test');
    git(directory, 'config', 'commit.gpgsign', 'false');
  };
}

async function startAndRun(
  r: TestRepository,
  options: {
    idea?: string;
    skipReports?: (kind: string) => boolean;
    outcome?: HostedAgentContainerOutcome;
  } = {},
) {
  const { generationJobId } = await generationJobService.startFirstBuildGeneration({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    idea: options.idea ?? 'a team tool to track equipment loans',
    gatewayToken: GATEWAY_TOKEN,
  });
  const boot = seen.boots[seen.boots.length - 1]!;
  const env = { ...(boot.request.env as Record<string, string>), ...boot.admissionEnv };
  const workspace = join(remote.dir, '..', 'workspace');
  vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
    await runGeneratorJob({
      inputs: {
        idea: env.MOTIR_GENERATION_IDEA!,
        useCase: env.MOTIR_GENERATION_USE_CASE!,
        repository: env.MOTIR_GENERATION_REPOSITORY!,
        reportUrl: env.MOTIR_GENERATION_REPORT_URL!,
        reportToken: env.MOTIR_GENERATION_REPORT_TOKEN!,
        repoToken: env.MOTIR_GENERATION_REPO_TOKEN!,
        gatewayBaseUrl: env.LLM_GATEWAY_BASE_URL!,
        gatewayToken: env.LLM_GATEWAY_TOKEN!,
      },
      reporter: createGeneratorReporter({
        reportUrl: env.MOTIR_GENERATION_REPORT_URL!,
        reportToken: env.MOTIR_GENERATION_REPORT_TOKEN!,
        fetch: routeFetch(generationJobId, env.MOTIR_GENERATION_REPORT_TOKEN!, options.skipReports),
      }),
      workspace,
      clone: cloneFromRemote(remote),
    });
    return options.outcome ?? SETTLED;
  });
  const steps = {
    run: async <T>(_id: string, fn: () => T | Promise<T>): Promise<T> => fn(),
  };
  await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
    steps: steps as never,
  });
  const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
  const events = await withWorkspaceServiceContext(r.workspaceId, (tx) =>
    listGenerationStageEvents(generationJobId, {}, tx),
  );
  return { generationJobId, job, events, env, boot };
}

const gitCount = (c: StarterRepository) => Number(git(c.remote, 'rev-list', '--count', 'main'));

describe('the library entry point', () => {
  it('routes different packs for internal_tool and mvp, and builds the guard from the copy\u2019s own contract', async () => {
    const a = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: remote.dir,
      instructions: 'build it',
    });
    const b = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: remote.dir,
      instructions: 'build it',
    });
    expect(a.packs.map((p) => p.text)).not.toEqual(b.packs.map((p) => p.text));
    expect(a.hostingUseCase).toBe('internal_tool');
    expect(b.hostingUseCase).toBe('mvp');
    expect(a.pathGuard.allowedPaths).toEqual(b.pathGuard.allowedPaths);
    expect(a.pathGuard.checkPaths(['prisma/schema/domain.prisma'])).toEqual({ ok: true });
  });

  it.each([null, '', 'planned_product'])(
    'refuses %j with a typed refusal before anything is written',
    async (value) => {
      const before = git(remote.dir, 'status', '--porcelain');
      const head = remote.remoteHead();
      await expect(
        loadGenerationRules({
          hostingUseCase: value,
          repositoryDir: remote.dir,
          instructions: 'x',
        }),
      ).rejects.toBeInstanceOf(GenerationRulesRefusalError);
      expect(git(remote.dir, 'status', '--porcelain')).toBe(before);
      expect(remote.remoteHead()).toBe(head);
      expect(await adminDb.generationManifest.count()).toBe(0);
      expect(calls.github).toEqual([]);
    },
  );

  it('serves a second caller its own copy: the guard follows that copy\u2019s EXTENSION_POINTS.md, not a built-in list', async () => {
    const second = createStarterRepository();
    checkouts.push(second);
    const contractPath = join(second.dir, 'EXTENSION_POINTS.md');
    const original = second.read('EXTENSION_POINTS.md');
    const first = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: remote.dir,
      instructions: 'one',
    });
    expect(first.pathGuard.checkPaths(['docs/notes.md']).ok).toBe(false);
    const widened = original.replace('features/**\n', 'features/**\ndocs/**\n');
    expect(widened).not.toBe(original);
    writeFileSync(contractPath, widened);
    const other = await loadGenerationRules({
      hostingUseCase: 'mvp',
      repositoryDir: second.dir,
      instructions: 'two',
    });
    expect(other.instructions).toBe('two');
    expect(other.pathGuard.checkPaths(['docs/notes.md'])).toEqual({ ok: true });
    expect(first.pathGuard.checkPaths(['docs/notes.md']).ok).toBe(false);
  });

  it('refuses off-limits paths and paths outside every allowed glob, returning them', async () => {
    const rules = await loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: remote.dir,
      instructions: 'x',
    });
    const proposed = [
      '.github/workflows/ci.yml',
      'prisma/schema/domain.prisma',
      'app/api/auth/route.ts',
    ];
    const verdict = rules.pathGuard.checkPaths(proposed);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusedPaths).toContain('.github/workflows/ci.yml');
    expect(verdict.refusedPaths).not.toContain('prisma/schema/domain.prisma');
    expect(gitCount(remote)).toBe(1);
    expect(git(remote.dir, 'status', '--porcelain')).toBe('');
  });
});

describe('a job that runs to success', () => {
  it('reads the use case from the row, boots with the gateway token, lands ONE commit inside the contract, and stores everything', async () => {
    stubGateway(goodScript());
    const r = await makeRepository('AAA', 'internal_tool');
    const baseHead = remote.remoteHead();
    const { job, events, boot, generationJobId } = await startAndRun(r);

    expect(boot.request.env).toMatchObject({ MOTIR_GENERATION_USE_CASE: 'internal_tool' });
    expect(boot.admissionEnv).toMatchObject({ LLM_GATEWAY_TOKEN: GATEWAY_TOKEN });
    expect(job.status).toBe('succeeded');
    expect(job.baseCommitSha).toBe(baseHead);

    expect(gitCount(remote)).toBe(2);
    const files = git(remote.remote, 'show', '--name-only', '--format=', 'main')
      .split('\n')
      .filter(Boolean);
    const guard = (
      await loadGenerationRules({
        hostingUseCase: 'internal_tool',
        repositoryDir: remote.dir,
        instructions: 'x',
      })
    ).pathGuard;
    expect(guard.checkPaths(files)).toEqual({ ok: true });
    expect(
      files.some(
        (f) =>
          /^(\.github|tests?|__tests__)\//.test(f) ||
          /(^|\/)(auth|billing|design-system)(\/|$)/.test(f),
      ),
    ).toBe(false);
    expect(job.commitSha).toBe(remote.remoteHead());

    const manifest = await generationManifestService.findByRepository(
      r.workspaceId,
      r.repositoryId,
    );
    const stored = await adminDb.generationManifest.findUniqueOrThrow({
      where: { projectRepositoryId: r.repositoryId },
    });
    expect(manifest).toMatchObject({ hostingUseCase: 'internal_tool' });
    expect(await generationManifestService.findByRepository(r.workspaceId, r.repositoryId)).toEqual(
      manifest,
    );
    expect(stored.hostingUseCase).toBe('internal_tool');
    const entities = stored.entities as { id: string; name: string; filePath: string }[];
    const screens = stored.screens as { id: string; name: string; filePath: string }[];
    expect(entities.length).toBeGreaterThan(0);
    expect(screens.length).toBeGreaterThan(0);
    for (const entry of [...entities, ...screens]) {
      expect(entry.id).toBeTruthy();
      expect(entry.name).toBeTruthy();
      expect(entry.filePath).toBeTruthy();
    }

    expect(events.map((e) => e.sequenceNumber)).toEqual(
      [...events.map((e) => e.sequenceNumber)].sort((a, b) => a - b),
    );
    expect(events.map((e) => e.stage)).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
    expect(new Set(events.map((e) => e.sequenceNumber)).size).toBe(5);
    const everything = JSON.stringify([events, stored, job.reason, files, generationJobId]);
    expect(BANNED.test(everything)).toBe(false);
  });

  it('adds only new domain-prefixed message keys and leaves every existing key unchanged', async () => {
    stubGateway(goodScript());
    const r = await makeRepository('AAA', 'internal_tool');
    const before = {
      en: JSON.parse(git(remote.remote, 'show', 'main:messages/en.json')) as Record<
        string,
        unknown
      >,
      zh: JSON.parse(git(remote.remote, 'show', 'main:messages/zh.json')) as Record<
        string,
        unknown
      >,
    };
    await startAndRun(r);
    for (const locale of ['en', 'zh'] as const) {
      const after = JSON.parse(
        git(remote.remote, 'show', `main:messages/${locale}.json`),
      ) as Record<string, unknown>;
      for (const [key, value] of Object.entries(before[locale])) expect(after[key]).toEqual(value);
      const added = Object.keys(after).filter((k) => !(k in before[locale]));
      expect(added.length).toBeGreaterThan(0);
      expect(added.every((k) => k.startsWith('domain'))).toBe(true);
    }
  });

  // Measured ~3 s locally for the two rounds (a truncate and a fresh bare remote each); 90 s is
  // the budget the repository's other per-round reset tests declare.
  it(
    'records each served use case in its own spelling, with different routed packs, on two fresh copies',
    { timeout: RACE_TEST_TIMEOUT_MS },
    async () => {
      const seenPacks: string[][] = [];
      for (const useCase of ['internal_tool', 'mvp'] as const) {
        await truncateAuthTables();
        resetSeams();
        vi.restoreAllMocks();
        installServiceSpies();
        freshRemote();
        stubGateway(goodScript(useCase));
        const r = await makeRepository(`U${useCase.length}`, useCase);
        const { job } = await startAndRun(r);
        expect(job.status).toBe('succeeded');
        const stored = await adminDb.generationManifest.findUniqueOrThrow({
          where: { projectRepositoryId: r.repositoryId },
        });
        expect(stored.hostingUseCase).toBe(useCase);
        const rules = await loadGenerationRules({
          hostingUseCase: useCase,
          repositoryDir: remote.dir,
          instructions: 'x',
        });
        seenPacks.push(rules.packs.map((p) => p.text));
      }
      expect(seenPacks[0]).not.toEqual(seenPacks[1]);
    },
  );

  it('refuses a second start on a repository that already carries a manifest, writing and booting nothing', async () => {
    stubGateway(goodScript());
    const r = await makeRepository('AAA', 'internal_tool');
    await startAndRun(r);
    const boots = seen.boots.length;
    const head = remote.remoteHead();
    const jobs = await adminDb.generationJob.count();
    await expect(
      generationJobService.startFirstBuildGeneration({
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        projectRepositoryId: r.repositoryId,
        idea: 'again',
        gatewayToken: GATEWAY_TOKEN,
      }),
    ).rejects.toMatchObject({ code: 'already_manifested' });
    expect(seen.boots.length).toBe(boots);
    expect(remote.remoteHead()).toBe(head);
    expect(await adminDb.generationManifest.count()).toBe(1);
    expect(await adminDb.generationJob.count()).toBe(jobs);
  });
});

describe('a job refused before it boots', () => {
  it.each([
    [null, 'no_use_case'],
    ['planned_product', 'use_case_not_served'],
  ] as const)('on a row whose hosting use case is %j', async (value, code) => {
    const r = await makeRepository('AAA', value);
    const head = remote.remoteHead();
    const error = await generationJobService
      .startFirstBuildGeneration({
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        projectRepositoryId: r.repositoryId,
        idea: 'x',
        gatewayToken: GATEWAY_TOKEN,
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GenerationJobRefusedError);
    expect((error as GenerationJobRefusedError).code).toBe(code);
    expect((error as GenerationJobRefusedError).reason).toBeTruthy();
    expect(seen.boots).toEqual([]);
    expect(remote.remoteHead()).toBe(head);
    expect(await adminDb.generationJob.count()).toBe(0);
  });
});

describe('every way a run can end, with exactly one terminal state', () => {
  it('ends failed, with its reason on the row and no commit, when the remote rejects the push', async () => {
    stubGateway(goodScript());
    const r = await makeRepository('AAA', 'internal_tool');
    const hook = join(remote.remote, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "remote: push refused" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const head = remote.remoteHead();
    const { job } = await startAndRun(r);
    expect(job.status).toBe('failed');
    expect(job.reason).toBeTruthy();
    expect(job.commitSha).toBeNull();
    expect(remote.remoteHead()).toBe(head);
    expect(await adminDb.generationManifest.count()).toBe(0);
  });

  it('settles failed with the moved head recorded when the push landed but no result reached the job, and then refuses a second start', async () => {
    stubGateway(goodScript());
    const r = await makeRepository('AAA', 'internal_tool');
    const base = remote.remoteHead();
    const { job } = await startAndRun(r, { skipReports: (kind) => kind === 'result' });
    expect(job.status).toBe('failed');
    expect(job.repositoryState).toBe('moved');
    expect(job.baseCommitSha).toBe(base);
    expect(job.repositoryHeadSha).toBe(remote.remoteHead());
    expect(job.repositoryHeadSha).not.toBe(base);
    expect(await adminDb.generationManifest.count()).toBe(0);

    const boots = seen.boots.length;
    await expect(
      generationJobService.startFirstBuildGeneration({
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        projectRepositoryId: r.repositoryId,
        idea: 'again',
        gatewayToken: GATEWAY_TOKEN,
      }),
    ).rejects.toMatchObject({ code: 'already_generated' });
    expect(seen.boots.length).toBe(boots);
    expect(remote.remoteHead()).toBe(job.repositoryHeadSha);
  });

  it('stops for no credit when the gateway refuses for an exhausted budget, and writes nothing', async () => {
    stubGateway({ refuse: 'no_credit' });
    const r = await makeRepository('AAA', 'internal_tool');
    const head = remote.remoteHead();
    const { job } = await startAndRun(r);
    expect(job.status).toBe('stopped_for_no_credit');
    expect(job.noCredit).toBe(true);
    expect(job.reason).toBeTruthy();
    expect(remote.remoteHead()).toBe(head);
    expect(await adminDb.generationManifest.count()).toBe(0);
  });

  it('records the refused path and commits nothing when the write step proposes an off-limits file', async () => {
    const reply = validCodeReply(planFor('internal_tool'));
    reply.files.push({ path: '.github/workflows/ci.yml', content: 'name: x\n' });
    stubGateway({ design: validReply, code: reply });
    const r = await makeRepository('AAA', 'internal_tool');
    const head = remote.remoteHead();
    const { job } = await startAndRun(r);
    expect(job.status).toBe('failed');
    expect(job.refusedPaths).toContain('.github/workflows/ci.yml');
    expect(job.reason).toContain('.github/workflows/ci.yml');
    expect(remote.remoteHead()).toBe(head);
    expect(git(remote.dir, 'status', '--porcelain')).toBe('');
    expect(await adminDb.generationManifest.count()).toBe(0);
    expect(BANNED.test(JSON.stringify(job))).toBe(false);
  });
});
