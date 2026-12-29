// Both runtimes driven through the job's answers to their stage reports (MOTIR-13749), with
// real git copies: a stop or a pause at every boundary, Finish up at every boundary, and a
// resume at every boundary from the very string the paused run posted.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseChangePlan } from '../../src/generation/change/changePlan.js';
import { writeChangeCode } from '../../src/generation/change/writeChangeCode.js';
import type { GatewayModelCall } from '../../src/generation/gatewayModel.js';
import {
  createGeneratorReporter,
  type GeneratorReport,
  type StageControl,
} from '../../src/generation/generatorReporter.js';
import { loadGenerationRules } from '../../src/generation/loadGenerationRules.js';
import { runChangeJob } from '../../src/generation/runChangeJob.js';
import { EXIT_FAILED, EXIT_OK, runGeneratorJob } from '../../src/generation/runGeneratorJob.js';
import { writeDomainCode } from '../../src/generation/write/writeDomainCode.js';
import {
  BUILT_AT,
  builtManifest,
  builtPlan,
  CHANGED_AT,
  changeReply,
} from './change/fixtures/builtApp.js';
import {
  createStarterRepository,
  git,
  type StarterRepository,
} from './write/fixtures/starterRepository.js';
import { validCodeReply } from './write/fixtures/writeReplies.js';

const gateway = { baseUrl: 'https://gateway.test', token: 'gateway-secret' };
const LOANS_PAGE = 'app/(authed)/(domain)/loans/page.tsx';
const EQUIPMENT_PAGE = 'app/(authed)/(domain)/equipment-list/page.tsx';
const PEOPLE_PAGE = 'app/(authed)/(domain)/people/page.tsx';
const MIGRATION = 'prisma/migrations/20261227080910_change_domain_models/migration.sql';
const SCHEMA = 'prisma/schema/domain.prisma';

let app: StarterRepository;
afterEach(() => app?.cleanup());

const replying = (reply: unknown) =>
  vi.fn<GatewayModelCall>().mockResolvedValue({ outcome: 'reply', content: JSON.stringify(reply) });

/** The job's side of the report route: one control per stage, and the saved work it hands back. */
function job(controls: Record<string, StageControl> = {}, snapshot?: string) {
  const reports: GeneratorReport[] = [];
  let handedBack = false;
  const reporter = createGeneratorReporter({
    reportUrl: 'https://app.test/report',
    reportToken: 'report-secret',
    fetch: (async (_url: string, init: RequestInit) => {
      const report = JSON.parse(init.body as string) as GeneratorReport;
      reports.push(report);
      if (report.kind !== 'stage') return Response.json({ accepted: true });
      const saved = snapshot !== undefined && !handedBack ? { snapshot } : {};
      handedBack = true;
      return Response.json({
        accepted: true,
        control: controls[report.stage] ?? 'continue',
        ...saved,
      });
    }) as unknown as typeof fetch,
  });
  return {
    reporter,
    stages: () => reports.flatMap((r) => (r.kind === 'stage' ? [r.stage as string] : [])),
    /** The work posted with a stage, or undefined when it carried none. */
    saved: (stage: string) =>
      reports.flatMap((r) => (r.kind === 'stage' && r.stage === stage ? [r.snapshot] : [])).at(-1),
    results: () => reports.filter((r) => r.kind !== 'stage'),
  };
}
type Job = ReturnType<typeof job>;

const launch = {
  useCase: 'internal_tool',
  repository: 'acme/app',
  reportUrl: 'https://app.test/report',
  reportToken: 'report-secret',
  repoToken: 'repository-secret',
  gatewayBaseUrl: gateway.baseUrl,
  gatewayToken: gateway.token,
};
const noSecret = (snapshot: string | undefined) => {
  expect(snapshot).toBeTypeOf('string');
  for (const secret of ['gateway-secret', 'report-secret', 'repository-secret']) {
    expect(snapshot).not.toContain(secret);
  }
};
/** The two runtimes clone into the workspace; the copy is already there. */
const inPlace = (starter: StarterRepository) => ({
  clone: () => undefined,
  workspace: join(starter.dir, '..'),
  repository: `acme/${starter.dir.split('/').at(-1)!}`,
});

describe('a first build', () => {
  async function build(target: Job, resumeStage?: string) {
    const { repository, ...boundaries } = inPlace(app);
    const design = vi.fn(async () => ({ outcome: 'designed', plan: builtPlan }) as const);
    const modelCall = replying(validCodeReply(builtPlan));
    const logs: string[] = [];
    const code = await runGeneratorJob({
      ...boundaries,
      inputs: {
        ...launch,
        repository,
        idea: 'lend equipment',
        ...(resumeStage ? { resumeStage } : {}),
      },
      reporter: target.reporter,
      design,
      write: (input) => writeDomainCode({ ...input, modelCall, now: () => BUILT_AT }),
      log: (line) => logs.push(line),
    });
    return { code, design, modelCall, logs };
  }

  it('saves the design before it writes and the commit after, and nothing before either', async () => {
    app = createStarterRepository();
    const target = job();
    expect((await build(target)).code).toBe(EXIT_OK);
    expect(target.stages()).toEqual(['designing_domain', 'writing_schema', 'writing_screens']);
    expect(target.saved('designing_domain')).toBeUndefined();
    expect(JSON.parse(target.saved('writing_schema')!)).toMatchObject({
      stage: 'writing_schema',
      plan: builtPlan,
    });
    expect(JSON.parse(target.saved('writing_screens')!)).toMatchObject({
      stage: 'writing_screens',
      written: { commitSha: app.remoteHead(), entities: builtManifest.entities },
    });
    noSecret(target.saved('writing_schema'));
    noSecret(target.saved('writing_screens'));
  });

  describe.each(['stop', 'pause'] as const)('answered %s', (control) => {
    it.each([
      ['designing_domain', 0, 0],
      ['writing_schema', 1, 0],
      ['writing_screens', 1, 1],
    ])('ends at %s before it begins, with no result', async (stage, designs, writes) => {
      app = createStarterRepository();
      const target = job({ [stage]: control });
      const { code, design, modelCall } = await build(target);
      expect(code).toBe(EXIT_OK);
      expect(target.stages().at(-1)).toBe(stage);
      expect(target.results()).toEqual([]);
      expect(design).toHaveBeenCalledTimes(designs);
      expect(modelCall).toHaveBeenCalledTimes(writes);
    });
  });

  it.each(['designing_domain', 'writing_schema'])(
    'answered finish_up at %s posts the copy as it was cloned',
    async (stage) => {
      app = createStarterRepository();
      const before = app.remoteHead();
      const target = job({ [stage]: 'finish_up' });
      const { code, modelCall } = await build(target);
      expect(code).toBe(EXIT_OK);
      expect(target.stages().at(-1)).toBe(stage);
      expect(modelCall).not.toHaveBeenCalled();
      expect(app.remoteHead()).toBe(before);
      expect(target.results()).toEqual([
        {
          kind: 'result',
          outcome: 'succeeded',
          useCase: 'internal_tool',
          commitSha: before,
          entities: [],
          screens: [],
          hasMultipleDestinations: false,
        },
      ]);
    },
  );

  it('answered finish_up after the write posts the commit it made', async () => {
    app = createStarterRepository();
    const target = job({ writing_screens: 'finish_up' });
    expect((await build(target)).code).toBe(EXIT_OK);
    expect(target.results()).toEqual([
      expect.objectContaining({ commitSha: app.remoteHead(), entities: builtManifest.entities }),
    ]);
  });

  /** The work a run paused at `stage` left with the job. */
  async function pausedAt(stage: string): Promise<string> {
    const paused = job({ [stage]: 'pause' });
    await build(paused);
    return paused.saved(stage)!;
  }

  it('resumed at the write step writes from the saved design with no design call', async () => {
    app = createStarterRepository();
    const target = job({}, await pausedAt('writing_schema'));
    const { code, design, modelCall } = await build(target, 'writing_schema');
    expect(code).toBe(EXIT_OK);
    expect(design).not.toHaveBeenCalled();
    expect(modelCall).toHaveBeenCalledOnce();
    expect(target.stages()).toEqual(['writing_schema', 'writing_screens']);
    expect(target.saved('writing_schema')).toBeUndefined();
    expect(target.results()).toEqual([
      expect.objectContaining({
        commitSha: app.remoteHead(),
        screens: builtManifest.screens,
        hasMultipleDestinations: true,
      }),
    ]);
  });

  it('resumed after the write step writes nothing and posts the saved result', async () => {
    app = createStarterRepository();
    const snapshot = await pausedAt('writing_screens');
    const landed = app.remoteHead();
    const target = job({}, snapshot);
    const { code, design, modelCall } = await build(target, 'writing_screens');
    expect(code).toBe(EXIT_OK);
    expect(design).not.toHaveBeenCalled();
    expect(modelCall).not.toHaveBeenCalled();
    expect(app.remoteHead()).toBe(landed);
    expect(target.stages()).toEqual(['writing_screens']);
    expect(target.results()).toEqual([
      expect.objectContaining({ outcome: 'succeeded', commitSha: landed }),
    ]);
  });

  it('resumed at its first stage begins there, reported once', async () => {
    app = createStarterRepository();
    const target = job();
    const { code, design } = await build(target, 'designing_domain');
    expect(code).toBe(EXIT_OK);
    expect(design).toHaveBeenCalledOnce();
    expect(target.stages()).toEqual(['designing_domain', 'writing_schema', 'writing_screens']);
  });

  it('resumed only to finish up posts the copy as it was, and ends when told to stop', async () => {
    app = createStarterRepository();
    const snapshot = await pausedAt('writing_schema');
    const finishing = job({ writing_schema: 'finish_up' }, snapshot);
    expect((await build(finishing, 'writing_schema')).modelCall).not.toHaveBeenCalled();
    expect(finishing.results()).toEqual([
      expect.objectContaining({ commitSha: app.remoteHead(), entities: [] }),
    ]);
    const stopping = job({ writing_schema: 'stop' }, snapshot);
    expect((await build(stopping, 'writing_schema')).code).toBe(EXIT_OK);
    expect(stopping.results()).toEqual([]);
  });

  it('starts from its first stage when the saved work or the stage cannot be used', async () => {
    app = createStarterRepository();
    const broken = job({}, '{');
    const { design, logs } = await build(broken, 'writing_schema');
    expect(design).toHaveBeenCalledOnce();
    expect(logs).toEqual([expect.stringContaining('cannot be used')]);
    expect(broken.stages()).toEqual([
      'writing_schema',
      'designing_domain',
      'writing_schema',
      'writing_screens',
    ]);
  });

  it('fails with a reason when the copy has no commit to finish up on', async () => {
    app = createStarterRepository();
    const target = job({ designing_domain: 'finish_up' });
    git(app.dir, 'update-ref', '-d', 'HEAD');
    expect((await build(target)).code).toBe(EXIT_FAILED);
    expect(target.results()).toEqual([expect.objectContaining({ outcome: 'failed' })]);
  });
});

describe('a change run', () => {
  const rulesOf = (dir: string) =>
    loadGenerationRules({
      hostingUseCase: 'internal_tool',
      repositoryDir: dir,
      instructions: 'x',
    });

  async function builtApp(): Promise<StarterRepository> {
    const starter = createStarterRepository();
    await writeDomainCode({
      repositoryDir: starter.dir,
      domainPlan: builtPlan,
      rules: await rulesOf(starter.dir),
      gateway,
      modelCall: replying(validCodeReply(builtPlan)),
      now: () => BUILT_AT,
    });
    return starter;
  }

  type Edit = Parameters<typeof changeReply>[0];
  /** Adds a person entity and screen, and rewrites the loans page. */
  const addPeople: Edit = (reply) => {
    reply.entities.push({
      name: 'Person',
      fields: [{ name: 'name', kind: 'string', required: true }],
    });
    reply.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
  };
  const peopleCode = {
    files: [
      { path: PEOPLE_PAGE, content: "export default function Page() { return 'People'; }\n" },
      { path: LOANS_PAGE, content: "export default function Page() { return 'New loans'; }\n" },
      { path: 'features/people/actions.ts', content: 'export const add = 1;\n' },
    ],
    messages: { en: { 'domain.people.title': 'People' }, zh: { 'domain.people.title': '人员' } },
  };

  async function change(
    target: Job,
    options: { resumeStage?: string; edit?: Edit; code?: unknown } = {},
  ) {
    const { repository, ...boundaries } = inPlace(app);
    const { resumeStage, edit = addPeople, code: reply = peopleCode } = options;
    const design = vi.fn(
      async () =>
        ({
          outcome: 'designed',
          parsed: parseChangePlan(changeReply(edit), 'internal_tool'),
        }) as const,
    );
    const modelCall = replying(reply);
    const logs: string[] = [];
    const code = await runChangeJob({
      ...boundaries,
      inputs: {
        ...launch,
        repository,
        changeText: 'Add people.',
        changeManifest: JSON.stringify(builtManifest),
        ...(resumeStage ? { resumeStage } : {}),
      },
      reporter: target.reporter,
      design,
      write: (input) => writeChangeCode({ ...input, modelCall, now: () => CHANGED_AT }),
      log: (line) => logs.push(line),
    });
    return { code, design, modelCall, logs };
  }
  const committed = () =>
    git(app.dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
  const commitsSince = (sha: string) => git(app.dir, 'rev-list', '--count', `${sha}..HEAD`);
  const clean = () => expect(git(app.dir, 'status', '--porcelain')).toBe('');

  it('saves the design and every rendered write at both later stages, and nothing at the first', async () => {
    app = await builtApp();
    const target = job();
    expect((await change(target)).code).toBe(EXIT_OK);
    expect(target.saved('change_entities_schema')).toBeUndefined();
    const atScreens = JSON.parse(target.saved('change_screens')!);
    const atLogic = JSON.parse(target.saved('change_domain_logic')!);
    expect(atScreens.change.keptScreenIds).toHaveLength(2);
    expect(atScreens.rendered.logicWrites.length).toBeGreaterThan(0);
    expect({ ...atLogic, stage: 'change_screens' }).toEqual(atScreens);
    noSecret(target.saved('change_screens'));
  });

  describe.each(['stop', 'pause'] as const)('answered %s', (control) => {
    it.each(['change_entities_schema', 'change_screens', 'change_domain_logic'])(
      'ends at %s with the copy as it was and no result',
      async (stage) => {
        app = await builtApp();
        const before = app.remoteHead();
        const target = job({ [stage]: control });
        expect((await change(target)).code).toBe(EXIT_OK);
        expect(target.stages().at(-1)).toBe(stage);
        expect(target.results()).toEqual([]);
        expect(app.remoteHead()).toBe(before);
        clean();
      },
    );
  });

  it('answered finish_up before anything is written posts the app as it was', async () => {
    app = await builtApp();
    const before = app.remoteHead();
    const target = job({ change_entities_schema: 'finish_up' });
    const { code, design } = await change(target);
    expect(code).toBe(EXIT_OK);
    expect(design).not.toHaveBeenCalled();
    expect(target.results()).toEqual([
      expect.objectContaining({
        outcome: 'succeeded',
        commitSha: before,
        entities: builtManifest.entities,
        screens: builtManifest.screens,
      }),
    ]);
  });

  const WHOLE_CHANGE = [
    LOANS_PAGE,
    PEOPLE_PAGE,
    'features/people/actions.ts',
    'messages/en.json',
    'messages/zh.json',
    MIGRATION,
    SCHEMA,
  ].sort();

  it.each([
    ['change_screens', ['change_entities_schema', 'change_screens']],
    ['change_domain_logic', ['change_entities_schema', 'change_screens', 'change_domain_logic']],
  ])(
    'answered finish_up at %s lands the whole rendered change in one commit',
    async (stage, stages) => {
      app = await builtApp();
      const before = app.remoteHead();
      const target = job({ [stage]: 'finish_up' });
      const { code, modelCall } = await change(target);
      expect(code).toBe(EXIT_OK);
      // The one call that wrote the code, made before the person was asked.
      expect(modelCall).toHaveBeenCalledOnce();
      expect(target.stages()).toEqual(stages);
      expect(commitsSince(before)).toBe('1');
      expect(app.remoteHead()).not.toBe(before);
      expect(committed()).toEqual(WHOLE_CHANGE);
      clean();
      expect(target.results()).toEqual([
        expect.objectContaining({
          outcome: 'succeeded',
          commitSha: app.remoteHead(),
          entities: [
            ...builtManifest.entities,
            { id: 'entity-person', name: 'Person', filePath: SCHEMA },
          ],
          screens: [
            ...builtManifest.screens,
            { id: 'screen-people', name: 'People', filePath: PEOPLE_PAGE },
          ],
        }),
      ]);
    },
  );

  it.each(['change_screens', 'change_domain_logic'])(
    'answered finish_up at %s removes the screens the change removed',
    async (stage) => {
      app = await builtApp();
      const target = job({ [stage]: 'finish_up' });
      const { code } = await change(target, {
        edit: (reply) => void reply.screens.shift(),
        code: { files: [], messages: { en: {}, zh: {} } },
      });
      expect(code).toBe(EXIT_OK);
      expect(existsSync(join(app.dir, EQUIPMENT_PAGE))).toBe(false);
      expect(committed()).toEqual([EQUIPMENT_PAGE]);
      const [result] = target.results() as { screens: { filePath: string }[] }[];
      expect(result!.screens.map((screen) => screen.filePath)).toEqual([LOANS_PAGE]);
    },
  );

  it.each(['change_screens', 'change_domain_logic'])(
    'resumed at %s lands the whole change once with no model call',
    async (stage) => {
      app = await builtApp();
      const before = app.remoteHead();
      const paused = job({ [stage]: 'pause' });
      await change(paused);
      const target = job({}, paused.saved(stage));
      const { code, design, modelCall } = await change(target, { resumeStage: stage });
      expect(code).toBe(EXIT_OK);
      expect(design).not.toHaveBeenCalled();
      expect(modelCall).not.toHaveBeenCalled();
      expect(target.stages()).toEqual(
        stage === 'change_screens' ? ['change_screens', 'change_domain_logic'] : [stage],
      );
      expect(target.saved(stage)).toBeUndefined();
      expect(commitsSince(before)).toBe('1');
      expect(committed()).toEqual(WHOLE_CHANGE);
      expect(target.results()).toEqual([
        expect.objectContaining({ outcome: 'succeeded', commitSha: app.remoteHead() }),
      ]);
    },
  );

  it.each(['change_screens', 'change_domain_logic'])(
    'resumed at %s to finish up lands the whole change from the saved work, with no model call',
    async (stage) => {
      app = await builtApp();
      const before = app.remoteHead();
      const paused = job({ [stage]: 'pause' });
      await change(paused);
      const target = job({ [stage]: 'finish_up' }, paused.saved(stage));
      const { code, design, modelCall } = await change(target, { resumeStage: stage });
      expect(code).toBe(EXIT_OK);
      expect(design).not.toHaveBeenCalled();
      expect(modelCall).not.toHaveBeenCalled();
      expect(target.stages()).toEqual([stage]);
      expect(commitsSince(before)).toBe('1');
      expect(committed()).toEqual(WHOLE_CHANGE);
    },
  );

  it('resumed at its first stage begins there, reported once, and ends when told to stop', async () => {
    app = await builtApp();
    const target = job();
    const { design } = await change(target, { resumeStage: 'change_entities_schema' });
    expect(design).toHaveBeenCalledOnce();
    expect(target.stages()).toEqual([
      'change_entities_schema',
      'change_screens',
      'change_domain_logic',
    ]);
    const stopping = job({ change_entities_schema: 'stop' });
    expect((await change(stopping, { resumeStage: 'change_entities_schema' })).code).toBe(EXIT_OK);
    expect(stopping.results()).toEqual([]);
  });

  it('starts from its first stage when the saved work is a first build’s', async () => {
    app = await builtApp();
    const target = job(
      {},
      JSON.stringify({ version: 1, mode: 'first_build', stage: 'change_screens' }),
    );
    const { design, logs } = await change(target, { resumeStage: 'change_screens' });
    expect(design).toHaveBeenCalledOnce();
    expect(logs).toEqual([expect.stringContaining('cannot be used')]);
    expect(target.stages()[1]).toBe('change_entities_schema');
  });
});
