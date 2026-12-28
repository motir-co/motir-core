import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// THE DUPLICATE-BUG advisory (MOTIR-4468) over real Postgres and pgvector, through
// `validate_work_item`'s engine. The fixture is the incident: MOTIR-4449 and
// MOTIR-4461, one CI defect filed twice in 22 minutes, under their own titles.
//
// The one seam stubbed is `embedTexts`, the motir-ai boundary, as in
// `tests/integration/ai/semanticSearchStoryGate.test.ts`. Its stand-in vectors are
// built to reproduce the similarities MEASURED on the live project for the real
// cards (see `DUPLICATE_BUG_MIN_SIMILARITY`), so what is pinned here is the
// comparison, the threshold and the filters, not the model's weights.

vi.mock('@/lib/ai/motirAiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/motirAiClient')>()),
  embedTexts: vi.fn(),
}));

import { db } from '@/lib/db';
import { embedTexts } from '@/lib/ai/motirAiClient';
import { MotirAiTimeoutError, MotirAiUnavailableError } from '@/lib/ai/errors';
import {
  isDuplicateBugAdvisory,
  isProseAdvisory,
  type WorkItemValidityAdvisoryDto,
} from '@/lib/dto/workItems';
import type { IssueType } from '@/lib/issues/parentRules';
import { buildMcpServer } from '@/lib/mcp/registry';
import {
  EMBEDDING_DIMENSIONS,
  workItemEmbeddingRepository,
} from '@/lib/repositories/workItemEmbeddingRepository';
import {
  buildDuplicateBugAdvisories,
  DUPLICATE_BUG_MIN_SIMILARITY,
  MAX_DUPLICATE_BUGS_PER_ITEM,
} from '@/lib/services/duplicateBugAdvisoryService';
import { plansService } from '@/lib/services/plansService';
import { planValidityService } from '@/lib/services/planValidityService';
import { scopeClaimService } from '@/lib/services/scopeClaimService';
import { workItemEmbeddingsService } from '@/lib/services/workItemEmbeddingsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { createTestProject, makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

const MODEL = 'text-embedding-3-small';

/** MOTIR-4449's title, verbatim. */
const MOTIR_4449 =
  "2200.5 (motir-core) Take `npm` OFF every CI job's critical path — `pnpm/action-setup`'s " +
  'self-installer costs up to 7 MINUTES per job, 60 min of runner time per run, and cancels ' +
  '`Design asset guards` at its 10-minute ceiling';
/** MOTIR-4461's title, verbatim: the same defect, filed 22 minutes later. */
const MOTIR_4461 =
  '(motir-core) Every CI job pays a 7-minute `npm` self-installer to DOWNGRADE pnpm — ' +
  '`pnpm/action-setup` runs without `standalone`, costing ~61 min of runner time per run and ' +
  'setting whichever job draws it as the tail';
/** A DIFFERENT defect in MOTIR-4461's words: closer to it lexically than its real twin is. */
const LEXICAL_DECOY =
  '(motir-core) Every CI job pays a 7-minute Postgres image pull to start an EMPTY database — ' +
  '`services.postgres` runs without a layer cache, costing ~48 min of runner time per run and ' +
  'setting whichever job draws it as the tail';

/** A unit vector with these leading components, completed on the axis `rest`. */
function unit(components: number[], rest: number): number[] {
  const v = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);
  components.forEach((c, i) => (v[i] = c));
  v[rest] = Math.sqrt(Math.max(0, 1 - components.reduce((s, c) => s + c * c, 0)));
  return v;
}

// 4461·4449 = 0.886 and 4461·decoy = 0.772, the two similarities measured for
// MOTIR-4461: its twin, and its nearest bug that is a different defect.
const V_4461 = unit([0.886], 1);
const VECTORS: [string, number[]][] = [
  [MOTIR_4449, unit([1], 1)],
  [MOTIR_4461, V_4461],
  [LEXICAL_DECOY, unit([0.6, (0.772 - 0.6 * 0.886) / V_4461[1]!], 2)],
];

function vectorFor(text: string): number[] {
  const known = VECTORS.find(([title]) => text.startsWith(title));
  if (known) return known[1];
  // Any other text gets an axis of its own, so it is near nothing.
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return unit([], 10 + (hash % 1500));
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.example.test');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  vi.mocked(embedTexts).mockReset();
  vi.mocked(embedTexts).mockImplementation(async (input: string[]) => ({
    model: MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    embeddings: input.map(vectorFor),
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** File a card, and by default store its vector, as the background job would. */
async function file(
  fx: WorkItemFixture,
  title: string,
  opts: { kind?: IssueType; stored?: boolean; projectId?: string; parentId?: string } = {},
) {
  const item = await workItemsService.createWorkItem(
    {
      projectId: opts.projectId ?? fx.projectId,
      kind: opts.kind ?? 'bug',
      title,
      parentId: opts.parentId,
    },
    fx.ctx,
  );
  if (opts.stored !== false) {
    await workItemEmbeddingsService.embedWorkItem({
      workspaceId: fx.workspaceId,
      workItemId: item.id,
    });
  }
  return item;
}

const setStatus = (id: string, status: string) =>
  adminDb.workItem.update({ where: { id }, data: { status } });

const validate = (fx: WorkItemFixture, key: string) =>
  workItemsService.validateWorkItem(fx.projectId, key, fx.ctx);

const duplicates = (advisories: WorkItemValidityAdvisoryDto[]) =>
  advisories.filter(isDuplicateBugAdvisory);

/** Jaccard over lower-cased word tokens: the lexical matcher the card's sweep measured. */
function lexicalSimilarity(a: string, b: string): number {
  const tokens = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/g));
  const [x, y] = [tokens(a), tokens(b)];
  const shared = [...x].filter((t) => y.has(t)).length;
  return shared / (x.size + y.size - shared);
}

describe('validate_work_item — the DUPLICATE-BUG advisory', () => {
  it('MOTIR-4449 / MOTIR-4461 REGRESSION: the second filing names the first, its status and the similarity', async () => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    // Just filed: the background job has not stored its vector yet.
    const second = await file(fx, MOTIR_4461, { stored: false });

    const result = await validate(fx, second.identifier);
    expect(duplicates(result.advisories)).toEqual([
      {
        kind: 'duplicate-bug',
        item: second.identifier,
        severity: 'likely-duplicate-bug',
        referenced: first.identifier,
        referencedStatus: 'todo',
        similarity: 0.886,
      },
    ]);
    // Validate-only: the dispatch surfaces narrow with `isProseAdvisory`.
    expect(duplicates(result.advisories).some(isProseAdvisory)).toBe(false);
  });

  it('is SEMANTIC: a lexical matcher ranks a different defect above the real twin', async () => {
    // No lexical threshold pairs the incident without also pairing the decoy.
    expect(lexicalSimilarity(MOTIR_4461, LEXICAL_DECOY)).toBeGreaterThan(
      lexicalSimilarity(MOTIR_4461, MOTIR_4449),
    );

    const fx = await makeWorkItemFixture();
    const twin = await file(fx, MOTIR_4449);
    await file(fx, LEXICAL_DECOY);
    const second = await file(fx, MOTIR_4461);

    const found = duplicates((await validate(fx, second.identifier)).advisories);
    expect(found.map((a) => a.referenced)).toEqual([twin.identifier]);
    expect(found[0]!.similarity).toBeGreaterThanOrEqual(DUPLICATE_BUG_MIN_SIMILARITY);
  });

  it('is NON-BLOCKING: valid, ready and claimable with only this advisory', async () => {
    const fx = await makeWorkItemFixture();
    await file(fx, MOTIR_4449);
    const second = await workItemsService.createWorkItem(
      {
        projectId: fx.projectId,
        kind: 'bug',
        title: MOTIR_4461,
        type: 'code',
        storyPoints: 1,
        estimateMinutes: 30,
      },
      fx.ctx,
    );

    const result = await validate(fx, second.identifier);
    expect(result.advisories.map((a) => a.kind)).toEqual(['duplicate-bug']);
    expect(result.valid).toBe(true);
    expect(result.blockers).toEqual([]);

    // The same verdict, field for field, as when the check has nothing to say.
    vi.stubEnv('MOTIR_AI_URL', '');
    const silent = await validate(fx, second.identifier);
    expect(silent).toEqual({ ...result, advisories: [] });
    vi.stubEnv('MOTIR_AI_URL', 'https://ai.example.test');

    expect(await workItemsService.isReady(second.id, fx.ctx)).toBe(true);
    const claim = await workItemsService.claimWorkItem(fx.projectId, second.identifier, fx.ctx);
    expect(claim.outcome).toBe('claimed');
  });

  it.each(['done', 'cancelled'])('a %s twin does not fire it', async (status) => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    const second = await file(fx, MOTIR_4461);
    expect(duplicates((await validate(fx, second.identifier)).advisories)).toHaveLength(1);

    await setStatus(first.id, status);
    expect(duplicates((await validate(fx, second.identifier)).advisories)).toEqual([]);
  });

  it('an ARCHIVED twin, a twin in ANOTHER project and a twin that is not a bug do not fire it', async () => {
    const fx = await makeWorkItemFixture();
    const archived = await file(fx, MOTIR_4449);
    await adminDb.workItem.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    const other = await createTestProject({
      workspaceId: fx.workspaceId,
      actorUserId: fx.ownerId,
      identifier: 'OTHR',
    });
    await file(fx, MOTIR_4449, { projectId: other.id });
    await file(fx, MOTIR_4449, { kind: 'task' });
    const second = await file(fx, MOTIR_4461);

    expect(duplicates((await validate(fx, second.identifier)).advisories)).toEqual([]);
  });

  it('a card that is not a bug is never compared, and nothing is embedded for it', async () => {
    const fx = await makeWorkItemFixture();
    await file(fx, MOTIR_4449);
    const task = await file(fx, MOTIR_4461, { kind: 'task', stored: false });
    vi.mocked(embedTexts).mockClear();

    expect(duplicates((await validate(fx, task.identifier)).advisories)).toEqual([]);
    expect(embedTexts).not.toHaveBeenCalled();
  });

  it('reuses the STORED vector while the text is unchanged, and re-embeds an edited card', async () => {
    const fx = await makeWorkItemFixture();
    await file(fx, MOTIR_4449);
    const second = await file(fx, MOTIR_4461);
    vi.mocked(embedTexts).mockClear();

    expect(duplicates((await validate(fx, second.identifier)).advisories)).toHaveLength(1);
    expect(embedTexts).not.toHaveBeenCalled();

    await workItemsService.updateWorkItem(second.id, { title: 'A different defect' }, fx.ctx);
    expect(duplicates((await validate(fx, second.identifier)).advisories)).toEqual([]);
    expect(embedTexts).toHaveBeenCalledTimes(1);
  });

  it('stays silent, and still answers, when no usable vector comes back', async () => {
    const fx = await makeWorkItemFixture();
    await file(fx, MOTIR_4449);
    const second = await file(fx, MOTIR_4461, { stored: false });

    vi.mocked(embedTexts).mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    expect((await validate(fx, second.identifier)).valid).toBe(true);
    vi.mocked(embedTexts).mockResolvedValueOnce({
      model: MODEL,
      dimensions: 3,
      embeddings: [[1, 0, 0]],
    });
    const result = await validate(fx, second.identifier);
    expect(result.valid).toBe(true);
    expect(duplicates(result.advisories)).toEqual([]);
  });

  it('validating the STORY reports its bug child, nearest first, capped per bug', async () => {
    const fx = await makeWorkItemFixture();
    const story = await file(fx, 'A story', { kind: 'story' });
    const child = await file(fx, MOTIR_4461, { parentId: story.id });
    const twins = [];
    for (let i = 0; i <= MAX_DUPLICATE_BUGS_PER_ITEM; i++) {
      twins.push(await file(fx, `${MOTIR_4449} (${i})`));
    }

    const found = duplicates((await validate(fx, story.identifier)).advisories);
    expect(found.map((a) => [a.item, a.referenced])).toEqual(
      twins.slice(0, MAX_DUPLICATE_BUGS_PER_ITEM).map((t) => [child.identifier, t.identifier]),
    );
  });

  it('starting a run on the STORY never asks for a vector: the scope claim reads only blockers', async () => {
    const fx = await makeWorkItemFixture();
    const story = await file(fx, 'A story', { kind: 'story' });
    await file(fx, MOTIR_4449);
    await file(fx, MOTIR_4461, { parentId: story.id, stored: false });
    vi.mocked(embedTexts).mockClear();

    const preview = await scopeClaimService.previewWorkItemScope(
      fx.projectId,
      story.identifier,
      fx.ctx,
    );
    expect(preview.ok).toBe(true);
    expect(embedTexts).not.toHaveBeenCalled();

    expect(duplicates((await validate(fx, story.identifier)).advisories)).toHaveLength(1);
    expect(embedTexts).toHaveBeenCalledTimes(1);
  });

  it('a bug with no vector is passed over, and the bug beside it is still reported', async () => {
    const fx = await makeWorkItemFixture();
    const twin = await file(fx, MOTIR_4449);
    const story = await file(fx, 'A story', { kind: 'story' });
    await file(fx, 'Just filed', { parentId: story.id, stored: false });
    const child = await file(fx, MOTIR_4461, { parentId: story.id });
    vi.mocked(embedTexts).mockRejectedValueOnce(new MotirAiUnavailableError('down'));

    const found = duplicates((await validate(fx, story.identifier)).advisories);
    expect(found.map((a) => [a.item, a.referenced])).toEqual([[child.identifier, twin.identifier]]);
  });

  it('renders both keys, the status, the similarity and the remedy on the MCP text', async () => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    const second = await file(fx, MOTIR_4461);

    const server = buildMcpServer(() => fx.ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'duplicate-bug', version: '0.0.0' });
    await client.connect(clientTransport);
    const res = (await client.callTool({
      name: 'validate_work_item',
      arguments: { key: second.identifier },
    })) as CallToolResult;
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain(`${second.identifier} is VALID`);
    expect(text).toContain(
      `${second.identifier} is close to ${first.identifier} (todo), similarity 0.886 ` +
        '(likely-duplicate-bug)',
    );
    expect(text).toContain('Read the named bug before you work on either');
  });
});

describe('validate_work_item with a planId — a plan PROPOSING a duplicate bug', () => {
  async function planWith(
    fx: WorkItemFixture,
    proposals: Parameters<typeof plansService.addProposals>[1],
  ) {
    const plan = await plansService.createPlan(fx.projectId, { title: 'Plan' }, fx.ctx);
    return plansService.addProposals(plan.id, proposals, fx.ctx);
  }

  it('names the committed bug a proposed bug repeats, unless the plan removes it', async () => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    const plan = await planWith(fx, [
      { op: 'add', proposedFields: { title: MOTIR_4461, kind: 'bug', descriptionMd: 'Measured.' } },
    ]);
    const ref = `planItem:${plan.items[0]!.id}`;

    const before = await planValidityService.validateProjectedWorkItem(plan.id, ref, fx.ctx);
    expect(duplicates(before.advisories)).toEqual([
      expect.objectContaining({ referenced: first.identifier, similarity: 0.886 }),
    ]);

    await plansService.addProposals(plan.id, [{ op: 'remove', workItemId: first.id }], fx.ctx);
    const after = await planValidityService.validateProjectedWorkItem(plan.id, ref, fx.ctx);
    expect(duplicates(after.advisories)).toEqual([]);
  });

  it('judges a committed bug by its stored text where the plan leaves it alone', async () => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    const second = await file(fx, MOTIR_4461);
    const plan = await planWith(fx, [
      { op: 'add', proposedFields: { title: 'Unrelated', kind: 'task' } },
    ]);

    const result = await planValidityService.validateProjectedWorkItem(
      plan.id,
      second.identifier,
      fx.ctx,
    );
    expect(duplicates(result.advisories).map((a) => a.referenced)).toEqual([first.identifier]);
  });

  it('judges a committed bug by the title and body the plan gives it', async () => {
    const fx = await makeWorkItemFixture();
    const first = await file(fx, MOTIR_4449);
    const second = await file(fx, 'A vague title');
    const plan = await planWith(fx, [
      {
        op: 'modify',
        workItemId: second.id,
        patch: { title: MOTIR_4461, descriptionMd: null },
      },
    ]);

    const result = await planValidityService.validateProjectedWorkItem(
      plan.id,
      second.identifier,
      fx.ctx,
    );
    expect(duplicates(result.advisories).map((a) => a.referenced)).toEqual([first.identifier]);
  });
});

describe('embedTexts — the caller’s own deadline', () => {
  it('gives up at the deadline it was handed, so a hung service cannot hold a validation', async () => {
    const { embedTexts: real } =
      await vi.importActual<typeof import('@/lib/ai/motirAiClient')>('@/lib/ai/motirAiClient');
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    try {
      await expect(real(['text'], 20)).rejects.toBeInstanceOf(MotirAiTimeoutError);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the empty edges', () => {
  it('no subjects and no ids ask nothing', async () => {
    const fx = await makeWorkItemFixture();
    expect(await buildDuplicateBugAdvisories([], fx.projectId, new Set(), fx.ctx)).toEqual([]);
    expect(
      await withWorkspaceServiceContext(fx.workspaceId, (tx) =>
        workItemEmbeddingRepository.findVectorsByWorkItemIds([], tx),
      ),
    ).toEqual([]);
  });
});
