import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { contextRefRepairService } from '@/lib/services/contextRefRepairService';
import { workItemsService } from '@/lib/services/workItemsService';
import { parseArgs, run as runScript } from '@/scripts/repair-context-refs';
import { makeWorkItemFixture, type WorkItemFixture } from './fixtures';
import { adminDb } from './helpers/adminDb';
import { truncateAuthTables } from './helpers/db';

// THE REPAIR of Context refs bullets wrapped in a second pair of backticks (MOTIR-12921), on a real
// Postgres: the damaged body is written straight to the row (the renderer no longer makes one), the
// sweep rewrites that bullet and nothing else, and a second run writes nothing.

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const LINK = '[`refText`](https://github.com/motir-co/motir-core/blob/3d151e08c/render.ts#L65)';

async function cardWith(fx: WorkItemFixture, descriptionMd: string) {
  const item = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'task', title: 'A card' },
    fx.ctx,
  );
  await adminDb.workItem.update({ where: { id: item.id }, data: { descriptionMd } });
  return item;
}

const bodyOf = async (id: string) =>
  (await adminDb.workItem.findUniqueOrThrow({ where: { id } })).descriptionMd;

const damaged = `Intro.\n\n## Context refs\n\n- \`${LINK}\` — the wrap\n- \`lib/b.ts\` — fine\n\n## Notes\n\nTail.\n`;
const repaired = `Intro.\n\n## Context refs\n\n- ${LINK} — the wrap\n- \`lib/b.ts\` — fine\n\n## Notes\n\nTail.\n`;

describe('contextRefRepairService', () => {
  it('rewrites a double-wrapped bullet, leaves every other body alone, and a second run writes 0', async () => {
    const fx = await makeWorkItemFixture();
    const bad = await cardWith(fx, damaged);
    const fine = await cardWith(fx, repaired);

    const dry = await contextRefRepairService.repair({ dryRun: true });
    expect(dry.repaired).toBe(1);
    expect(dry.repairedIdentifiers).toEqual([bad.identifier]);
    expect(await bodyOf(bad.id)).toBe(damaged);

    const first = await contextRefRepairService.repair({ dryRun: false });
    expect(first.repaired).toBe(1);
    expect(first.failed).toEqual([]);
    expect(await bodyOf(bad.id)).toBe(repaired);
    expect(await bodyOf(fine.id)).toBe(repaired);

    const second = await contextRefRepairService.repair({ dryRun: false });
    expect(second.repaired).toBe(0);
    expect(await bodyOf(bad.id)).toBe(repaired);
  });

  it('stops between two bodies when asked to', async () => {
    const fx = await makeWorkItemFixture();
    await cardWith(fx, damaged);
    const controller = new AbortController();
    controller.abort();
    const report = await contextRefRepairService.repair({
      dryRun: false,
      signal: controller.signal,
    });
    expect(report.interrupted).toBe(true);
    expect(report.repaired).toBe(0);
  });
});

describe('the repair script', () => {
  it('reads its flags and refuses an unknown one', () => {
    expect(parseArgs(['--dry-run', '--workspace=ws1'])).toEqual({
      dryRun: true,
      workspaceId: 'ws1',
    });
    expect(() => parseArgs(['--apply'])).toThrow('unknown argument: --apply');
  });

  it('prints what it repaired and answers 0', async () => {
    const fx = await makeWorkItemFixture();
    const bad = await cardWith(fx, damaged);
    const lines: string[] = [];
    const out = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
    expect(await runScript(['--workspace=' + fx.workspaceId], { out })).toBe(0);
    expect(lines.join('\n')).toContain(`repaired ${bad.identifier}`);
    expect(lines.at(-1)).toBe('[repair-context-refs] done.');
  });
});
