// MOTIR-13157 — the story-level end-to-end gate of the generator (MOTIR-8361).
//
// Every scenario enters at the job's START ENTRY on a fresh Motir repository and
// is driven to its terminal state; the container's side is played by running the
// shipped container runtime (`runGeneratorJob`) from the request the job handed
// the run, reporting to the job's real report route. Doubles stand at the three
// places the job leaves the process: the container (the fake orchestrator port),
// ONE sealed outbound fetch stub (the gateway; it throws on every URL it does not
// recognise), and a local bare git remote as the repository (the write step
// commits with git and pushes there, so no real repository is ever created).
// Read back: the commit's changed paths and contents from that git repository, the
// stored manifest, and the ordered stage events — all through their own reads.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const remotes = vi.hoisted(() => ({ current: null as null | { head: () => string } }));

vi.mock('@/lib/jobs/sendEvent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/sendEvent')>()),
  sendEvent: async (name: string, data: Record<string, unknown>) => {
    const { seen } = await import('../generationJob/jobFixtures');
    seen.events.push({ name, data });
  },
}));
vi.mock('@/lib/github/runGitCredential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github/runGitCredential')>()),
  mintRepositoryCredential: async () => ({
    repository: 'acme/app',
    token: 'ghs_story_token',
    expiresAt: new Date(Date.now() + 3600_000),
    author: { name: 'bot', email: 'bot@example.test' },
  }),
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
import { join } from 'node:path';
import { POST } from '@/app/api/generation-jobs/[id]/report/route';
import { db } from '@/lib/db';
import { HOSTING_USE_CASES } from '@/lib/hosting/vocabulary';
import { generationJobService } from '@/lib/services/generationJobService';
import { listGenerationStageEvents } from '@/lib/services/generationStageEventService';
import {
  hostedAgentContainerService,
  type HostedAgentContainerOutcome,
} from '@/lib/services/hostedAgentContainerService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { parseDomainPlan } from '../../packages/cli/src/generation/domainPlan';
import { createGeneratorReporter } from '../../packages/cli/src/generation/generatorReporter';
import { loadGenerationRules } from '../../packages/cli/src/generation/loadGenerationRules';
import { runGeneratorJob } from '../../packages/cli/src/generation/runGeneratorJob';
import { readExtensionPoints } from '../../packages/cli/src/generation/starterExtensions/extensionPoints';
import { compileGlob } from '../../packages/cli/src/generation/starterExtensions/glob';
import { asText, validReply } from '../../packages/cli/test/generation/fixtures/domainReplies';
import { validCodeReply } from '../../packages/cli/test/generation/write/fixtures/writeReplies';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from '../fixtures/hosting/starterCopy';
import {
  GATEWAY_TOKEN,
  installServiceSpies,
  makeRepository,
  resetSeams,
  seen,
  type TestRepository,
} from '../generationJob/jobFixtures';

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
const BANNED = new RegExp(['proto', 'type'].join('') + '|\u539f\u578b', 'i');
const WORKED_IDEA = 'a team tool to track equipment loans with an AI that drafts a reminder';

// ── the assertions the suite is built on, each shown to fail on a crafted input ──
const TEST_OR_WORKFLOW = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|^\.github\//;

/** The globs are parsed from the copy's OWN contract at test time, never listed here. */
function diffViolations(dir: string, changed: readonly string[]): string[] {
  const points = readExtensionPoints(dir);
  const allowed = points.allowed.map(compileGlob);
  const off = points.offLimits.map(compileGlob);
  return changed.filter(
    (path) =>
      !allowed.some((match) => match(path)) ||
      off.some((match) => match(path)) ||
      TEST_OR_WORKFLOW.test(path),
  );
}
const sweep = (label: string, text: string): string[] => (BANNED.test(text) ? [label] : []);

/** Fails unless the generator really ran: a commit, a manifest, and the three container stages. */
async function assertGeneratorRan(
  r: TestRepository,
  c: StarterRepository,
  baseHead: string,
  stages: readonly string[],
): Promise<void> {
  const manifests = await adminDb.generationManifest.count({
    where: { projectRepositoryId: r.repositoryId },
  });
  if (c.remoteHead() === baseHead) throw new Error('no commit landed');
  if (manifests !== 1) throw new Error('no manifest was stored');
  for (const stage of ['designing_domain', 'writing_schema', 'writing_screens']) {
    if (!stages.includes(stage)) throw new Error(`the container never reported ${stage}`);
  }
}

// ── the sealed outbound stub ────────────────────────────────────────────────
const unrecognised: string[] = [];
type GatewayScript = { design?: unknown; code?: unknown; refuse?: boolean };
function sealFetch(script: GatewayScript): void {
  let chat = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target === 'https://gateway.test/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), { status: 200 });
      }
      if (target === 'https://gateway.test/v1/chat/completions') {
        chat += 1;
        if (script.refuse) {
          return new Response(
            JSON.stringify({ error: { code: 'motir_out_of_credits', message: 'budget spent' } }),
            { status: 429 },
          );
        }
        const content = chat === 1 ? script.design : script.code;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }),
          { status: 200 },
        );
      }
      unrecognised.push(target);
      throw new Error(`the sealed stub does not answer ${target}`);
    }),
  );
}

let remote: StarterRepository;
const checkouts: StarterRepository[] = [];
function freshRemote(): StarterRepository {
  remote = createStarterRepository();
  checkouts.push(remote);
  remotes.current = { head: () => remote.remoteHead() };
  return remote;
}
async function reset(): Promise<void> {
  await truncateAuthTables();
  resetSeams();
  unrecognised.length = 0;
  vi.restoreAllMocks();
  installServiceSpies();
  freshRemote();
}
beforeEach(reset);
afterEach(() => {
  expect(unrecognised).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (checkouts.length) checkouts.pop()!.cleanup();
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const plan = (useCase: 'internal_tool' | 'mvp') => parseDomainPlan(asText(validReply), useCase);
const okScript = (useCase: 'internal_tool' | 'mvp'): GatewayScript => ({
  design: validReply,
  code: validCodeReply(plan(useCase)),
});

function playContainer(generationJobId: string, play: boolean) {
  const boot = seen.boots[seen.boots.length - 1]!;
  const env = { ...(boot.request.env as Record<string, string>), ...boot.admissionEnv };
  vi.spyOn(hostedAgentContainerService, 'advance').mockImplementation(async () => {
    if (!play) return SETTLED; // a container that boots and does nothing
    const fetchToRoute = (async (_url: string, init: RequestInit) =>
      POST(
        new Request(`https://motir.test/api/generation-jobs/${generationJobId}/report`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${env.MOTIR_GENERATION_REPORT_TOKEN}`,
          },
          body: init.body as string,
        }),
        { params: Promise.resolve({ id: generationJobId }) },
      )) as unknown as typeof fetch;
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
        fetch: fetchToRoute,
      }),
      workspace: join(remote.dir, '..', 'workspace'),
      clone: (_repo, directory) => {
        execFileSync('git', ['clone', '--quiet', remote.remote, directory]);
        git(directory, 'config', 'user.name', 'Story Author');
        git(directory, 'config', 'user.email', 'story@example.test');
        git(directory, 'config', 'commit.gpgsign', 'false');
      },
    });
    return SETTLED;
  });
}

/** Enter at the job's start entry, then settle it on the queue handler. */
async function runStory(r: TestRepository, idea = WORKED_IDEA, play = true) {
  const { generationJobId } = await generationJobService.startFirstBuildGeneration({
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    projectRepositoryId: r.repositoryId,
    idea,
    gatewayToken: GATEWAY_TOKEN,
  });
  playContainer(generationJobId, play);
  await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
    steps: { run: async <T>(_id: string, fn: () => T | Promise<T>) => fn() } as never,
  });
  const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
  const events = await withWorkspaceServiceContext(r.workspaceId, (tx) =>
    listGenerationStageEvents(generationJobId, {}, tx),
  );
  return { generationJobId, job, events };
}

const changedPaths = (c: StarterRepository): string[] =>
  git(c.remote, 'show', '--name-only', '--format=', 'main').split('\n').filter(Boolean);

async function succeededRun(useCase: 'internal_tool' | 'mvp', idea: string, identifier: string) {
  sealFetch(okScript(useCase));
  const r = await makeRepository(identifier, useCase);
  const baseHead = remote.remoteHead();
  const run = await runStory(r, idea);
  const changed = changedPaths(remote);
  const packs = (
    await loadGenerationRules({
      hostingUseCase: useCase,
      repositoryDir: remote.dir,
      instructions: idea,
    })
  ).packs;
  const manifest = await adminDb.generationManifest.findUniqueOrThrow({
    where: { projectRepositoryId: r.repositoryId },
  });
  return { r, baseHead, changed, packs, manifest, remote, ...run };
}

describe('the verification recipe through the real job', () => {
  it('a run under internal_tool and one under mvp each succeed, with ordered events, an own manifest, and a diff inside the contract', async () => {
    const first = await succeededRun('internal_tool', WORKED_IDEA, 'AAA');
    const firstPacks = first.packs.map((p) => p.text);
    const firstSweep = {
      files: first.changed.map((p) => git(first.remote.remote, 'show', `main:${p}`)).join('\n'),
    };
    expect(first.job.status).toBe('succeeded');
    expect(first.events.map((e) => e.stage)).toEqual([
      'reading_idea',
      'designing_domain',
      'writing_schema',
      'writing_screens',
      'finishing',
    ]);
    const seqs = first.events.map((e) => e.sequenceNumber);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const e of first.events) expect(e.text.trim().length).toBeGreaterThan(0);
    expect(diffViolations(first.remote.dir, first.changed)).toEqual([]);
    expect(first.manifest.hostingUseCase).toBe('internal_tool');
    expect((HOSTING_USE_CASES as readonly string[]).includes(first.manifest.hostingUseCase)).toBe(
      true,
    );
    for (const list of [first.manifest.entities, first.manifest.screens] as {
      id: string;
      name: string;
      filePath: string;
    }[][]) {
      expect(list.length).toBeGreaterThan(0);
      for (const entry of list) {
        expect(entry.id && entry.name && entry.filePath).toBeTruthy();
        expect(first.changed).toContain(entry.filePath);
      }
    }
    const sweeps = [
      ...sweep('files', firstSweep.files),
      ...sweep('events', JSON.stringify(first.events)),
      ...sweep('manifest', JSON.stringify(first.manifest)),
      ...sweep('packs', firstPacks.join('\n')),
    ];
    expect(sweeps).toEqual([]);
    await assertGeneratorRan(
      first.r,
      first.remote,
      first.baseHead,
      first.events.map((e) => e.stage),
    );

    // The second repository, on mvp and another idea, on a fresh copy.
    await reset();
    const second = await succeededRun('mvp', 'a booking page for a small bike repair shop', 'BBB');
    expect(second.job.status).toBe('succeeded');
    expect(second.manifest.hostingUseCase).toBe('mvp');
    expect(second.packs.map((p) => p.text)).not.toEqual(firstPacks);
    expect(diffViolations(second.remote.dir, second.changed)).toEqual([]);
    for (const entry of [
      ...(second.manifest.entities as { filePath: string }[]),
      ...(second.manifest.screens as { filePath: string }[]),
    ]) {
      expect(second.changed).toContain(entry.filePath);
    }
  });

  it('refuses a repository with no derived use case, and one with planned_product, before provisioning or committing', async () => {
    for (const value of [null, 'planned_product'] as const) {
      await reset();
      sealFetch(okScript('internal_tool'));
      const r = await makeRepository('AAA', value);
      const head = remote.remoteHead();
      const error = await generationJobService
        .startFirstBuildGeneration({
          workspaceId: r.workspaceId,
          projectId: r.projectId,
          projectRepositoryId: r.repositoryId,
          idea: WORKED_IDEA,
          gatewayToken: GATEWAY_TOKEN,
        })
        .catch((e: unknown) => e as { code: string; reason: string });
      expect((error as { reason: string }).reason).toBeTruthy();
      expect((error as { code: string }).code).toBe(
        value === null ? 'no_use_case' : 'use_case_not_served',
      );
      expect(seen.boots).toEqual([]);
      expect(remote.remoteHead()).toBe(head);
    }
  });

  it('refuses a second start on a repository that already carries a manifest, leaving the commit and manifest alone', async () => {
    const first = await succeededRun('internal_tool', WORKED_IDEA, 'AAA');
    const head = first.remote.remoteHead();
    await expect(
      generationJobService.startFirstBuildGeneration({
        workspaceId: first.r.workspaceId,
        projectId: first.r.projectId,
        projectRepositoryId: first.r.repositoryId,
        idea: 'again',
        gatewayToken: GATEWAY_TOKEN,
      }),
    ).rejects.toMatchObject({ code: 'already_manifested', reason: expect.stringMatching(/\S/) });
    expect(first.remote.remoteHead()).toBe(head);
    const after = await adminDb.generationManifest.findUniqueOrThrow({
      where: { projectRepositoryId: first.r.repositoryId },
    });
    expect(after.id).toBe(first.manifest.id);
    expect(after.entities).toEqual(first.manifest.entities);
  });

  it('ends stopped for no credit, with a reason and no commit, when the gateway refuses for an exhausted budget', async () => {
    sealFetch({ refuse: true });
    const r = await makeRepository('AAA', 'internal_tool');
    const head = remote.remoteHead();
    const { job } = await runStory(r);
    expect(job.status).toBe('stopped_for_no_credit');
    expect(job.reason).toMatch(/\S/);
    expect(remote.remoteHead()).toBe(head);
  });

  it('ends failed, with a reason and never succeeded, when the repository cannot be reached', async () => {
    sealFetch(okScript('internal_tool'));
    const r = await makeRepository('AAA', 'internal_tool');
    const head = remote.remoteHead();
    const dead = remote.remote;
    // The remote disappears between the job's start and the container's clone.
    const { generationJobId } = await generationJobService.startFirstBuildGeneration({
      workspaceId: r.workspaceId,
      projectId: r.projectId,
      projectRepositoryId: r.repositoryId,
      idea: WORKED_IDEA,
      gatewayToken: GATEWAY_TOKEN,
    });
    execFileSync('mv', [dead, `${dead}.gone`]);
    playContainer(generationJobId, true);
    await generationJobService.runGenerationJob('queue-run', seen.events[0]!.data as never, {
      steps: { run: async <T>(_id: string, fn: () => T | Promise<T>) => fn() } as never,
    });
    execFileSync('mv', [`${dead}.gone`, dead]);
    const job = await adminDb.generationJob.findUniqueOrThrow({ where: { id: generationJobId } });
    expect(job.status).toBe('failed');
    expect(job.reason).toMatch(/\S/);
    expect(job.status).not.toBe('succeeded');
    expect(remote.remoteHead()).toBe(head);
    expect(await adminDb.generationManifest.count()).toBe(0);
  });
});

describe('the suite cannot pass vacuously', () => {
  it('a crafted diff touching an off-limits or workflow or test path fails the diff assertion', async () => {
    const dir = remote.dir;
    expect(diffViolations(dir, ['features/loans/actions.ts'])).toEqual([]);
    expect(diffViolations(dir, ['features/loans/actions.ts', '.github/workflows/ci.yml'])).toEqual([
      '.github/workflows/ci.yml',
    ]);
    expect(diffViolations(dir, ['features/loans/actions.test.ts'])).toEqual([
      'features/loans/actions.test.ts',
    ]);
    const contract = readExtensionPoints(dir);
    const offLimitsExample = contract.offLimits.find((entry) => !entry.includes('*'));
    expect(offLimitsExample).toBeTruthy();
    expect(diffViolations(dir, [offLimitsExample!])).toEqual([offLimitsExample]);
  });

  it('a crafted fixture carrying the banned word fails the sweep, in English and in Chinese', () => {
    expect(sweep('x', `a ${['Proto', 'type'].join('')} screen`)).toEqual(['x']);
    expect(sweep('x', 'an \u539f\u578b page')).toEqual(['x']);
    expect(sweep('x', 'a plain screen')).toEqual([]);
  });

  it('a container that boots and does nothing fails the run assertion', async () => {
    sealFetch(okScript('internal_tool'));
    const r = await makeRepository('AAA', 'internal_tool');
    const baseHead = remote.remoteHead();
    const { job, events } = await runStory(r, WORKED_IDEA, false);
    expect(job.status).toBe('failed');
    await expect(
      assertGeneratorRan(
        r,
        remote,
        baseHead,
        events.map((e) => e.stage),
      ),
    ).rejects.toThrow(/no commit landed/);
  });

  it('a request to a URL the sealed stub does not know fails instead of reaching the network', async () => {
    sealFetch({});
    await expect(fetch('https://example.invalid/anything')).rejects.toThrow(/sealed stub/);
    expect(unrecognised).toEqual(['https://example.invalid/anything']);
    unrecognised.length = 0;
  });
});
