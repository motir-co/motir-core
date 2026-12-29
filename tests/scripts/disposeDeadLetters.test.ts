import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import {
  DEAD_LETTER_EXPORT_BATCH,
  deadLetterDisposalService,
} from '@/lib/services/deadLetterDisposalService';
import { main, parseArgs, run } from '@/scripts/dispose-dead-letters';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';

// `dispose-dead-letters` (bug MOTIR-13759) — the export-and-delete half of
// `docs/jobs.md`, *Disposing of a standing dead letter*, over real Postgres.

const FN = 'system.daily-health-check';
const T1 = '2026-12-01T07:00:00.000Z';
const T2 = '2026-12-02T07:00:00.000Z';
const T3 = '2026-12-03T07:00:00.000Z';

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateJobRuns();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** One dead letter, workspace-less and unreplayed unless told otherwise. */
const deadLetter = (over: Partial<Prisma.JobRunDlqUncheckedCreateInput> = {}) =>
  adminDb.jobRunDlq.create({
    data: {
      functionId: FN,
      eventName: `scheduled.${FN}`,
      eventData: {},
      failure: { message: 'provider unavailable' },
      attempts: 4,
      firstFailedAt: new Date('2026-12-01T06:59:00.000Z'),
      lastFailedAt: new Date(T1),
      ...over,
    },
  });

const standingIds = async () =>
  (await adminDb.jobRunDlq.findMany({ select: { id: true } })).map((r) => r.id).sort();

async function runWith(...argv: string[]) {
  const lines: string[] = [];
  const code = await run(argv, { out: { log: (line) => lines.push(line) } });
  const rows = lines
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { code, lines, rows };
}

/** The flags on the delete command an export printed. */
const printedFlags = (lines: string[]) =>
  lines.at(-1)!.slice(lines.at(-1)!.indexOf('--function=')).split(' ');

describe('the export', () => {
  it("prints one function's unreplayed rows, a workspace's and none, newest first, and writes nothing", async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const old = await deadLetter({ workspaceId, eventData: { workspaceId } });
    const recent = await deadLetter({ lastFailedAt: new Date(T2) });
    await deadLetter({ replayedAt: new Date(T3) });
    await deadLetter({ functionId: 'system.attachment-gc' });
    const before = await adminDb.jobRunDlq.findMany({ orderBy: { id: 'asc' } });

    const { code, lines, rows } = await runWith(`--function=${FN}`);
    expect(code).toBe(0);
    expect(rows.map((r) => r['id'])).toEqual([recent.id, old.id]);
    expect(rows[1]).toEqual({
      id: old.id,
      functionId: FN,
      workspaceId,
      firstFailedAt: '2026-12-01T06:59:00.000Z',
      lastFailedAt: T1,
      attempts: 4,
      failure: { message: 'provider unavailable' },
      eventName: `scheduled.${FN}`,
      eventData: { workspaceId },
    });
    expect(lines).toContain(
      `[dispose-dead-letters] exported 2 unreplayed dead letter(s) of ${FN}; nothing was written.`,
    );
    expect(printedFlags(lines)).toEqual([
      `--function=${FN}`,
      '--delete',
      `--through=${T2}`,
      '--count=2',
    ]);
    expect(await adminDb.jobRunDlq.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('reads past one batch, losing and repeating no row that shares an instant', async () => {
    const total = DEAD_LETTER_EXPORT_BATCH + 5;
    await adminDb.jobRunDlq.createMany({
      data: Array.from({ length: total }, () => ({
        functionId: FN,
        eventName: FN,
        eventData: {},
        failure: { message: 'boom' },
        attempts: 1,
        lastFailedAt: new Date(T1),
      })),
    });
    const { rows } = await deadLetterDisposalService.exportUnreplayed(FN);
    expect(rows.map((r) => r.id).sort()).toEqual(await standingIds());
  });

  it('names the functions that do have dead letters when the one asked for has none', async () => {
    await deadLetter();
    const { code, lines } = await runWith('--function=system.daily-healthcheck');
    expect(code).toBe(0);
    expect(lines).toEqual([
      '[dispose-dead-letters] system.daily-healthcheck has no unreplayed dead letter.',
      `[dispose-dead-letters]   waiting: ${FN} (1)`,
    ]);
  });
});

describe('the delete', () => {
  it('takes the rows the export read, and keeps a later one, a replayed one and another function’s', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    await deadLetter({ workspaceId });
    await deadLetter({ lastFailedAt: new Date(T2) });
    const replayed = await deadLetter({ replayedAt: new Date(T3) });
    const other = await deadLetter({ functionId: 'system.attachment-gc' });
    const { lines } = await runWith(`--function=${FN}`);
    const later = await deadLetter({ lastFailedAt: new Date('2026-12-02T07:00:00.001Z') });

    const result = await runWith(...printedFlags(lines));
    expect(result).toMatchObject({
      code: 0,
      lines: [`[dispose-dead-letters] deleted 2 of 2 exported dead letter(s) of ${FN}.`],
    });
    expect(await standingIds()).toEqual([replayed.id, other.id, later.id].sort());
  });

  it('deletes nothing when a row the export never read stands under the guard', async () => {
    await deadLetter({ lastFailedAt: new Date(T2) });
    const { lines } = await runWith(`--function=${FN}`);
    // Stamped before the newest row that was read, committed after the read.
    await deadLetter({ lastFailedAt: new Date(T1) });
    const before = await standingIds();

    const result = await runWith(...printedFlags(lines));
    expect(result.code).toBe(1);
    expect(result.lines).toEqual([
      `[dispose-dead-letters] deleted nothing: 2 unreplayed dead letter(s) of ${FN} last failed ` +
        `by ${T2}, and the export read 1. Export them again.`,
    ]);
    expect(await standingIds()).toEqual(before);
  });

  it('keeps a row replayed since the export, takes the rest, and says so', async () => {
    const kept = await deadLetter();
    await deadLetter({ lastFailedAt: new Date(T2) });
    const { lines } = await runWith(`--function=${FN}`);
    await adminDb.jobRunDlq.update({ where: { id: kept.id }, data: { replayedAt: new Date() } });

    const result = await runWith(...printedFlags(lines));
    expect(result.code).toBe(0);
    expect(result.lines).toEqual([
      `[dispose-dead-letters] deleted 1 of 2 exported dead letter(s) of ${FN}; the others were already replayed or deleted.`,
    ]);
    expect(await standingIds()).toEqual([kept.id]);
  });

  it('lets a database failure through rather than reporting an outcome', async () => {
    await expect(
      deadLetterDisposalService.deleteUnreplayed({
        functionId: FN,
        through: new Date(Number.NaN),
        count: 1,
      }),
    ).rejects.toThrow();
  });
});

describe('the command line', () => {
  it.each<[string, string[], string]>([
    ['no flag', [], 'no function named: --function=<id> is required'],
    [
      'a delete with no function',
      ['--delete', `--through=${T1}`, '--count=1'],
      'no function named',
    ],
    ['an empty function', ['--function='], '--function needs a value'],
    ['a function with no value', ['--function', FN], '--function needs a value'],
    ['two functions', [`--function=${FN}`, '--function=email.send'], '--function was given twice'],
    ['an unknown flag', [`--function=${FN}`, '--apply'], 'unknown argument: --apply'],
    [
      'an unknown flag beside a whole delete',
      [`--function=${FN}`, '--delete', `--through=${T1}`, '--count=1', '--force'],
      'unknown argument: --force',
    ],
    ['a flag that only starts like one', ['--functions=x'], 'unknown argument: --functions=x'],
    ['a delete with no guard', [`--function=${FN}`, '--delete'], '--delete needs --through'],
    [
      'a delete with no count',
      [`--function=${FN}`, '--delete', `--through=${T1}`],
      '--delete needs --through and --count',
    ],
    ['a guard with no delete', [`--function=${FN}`, `--through=${T1}`], 'go with --delete'],
    ['a count with no delete', [`--function=${FN}`, '--count=1'], 'go with --delete'],
    [
      'a loose time',
      [`--function=${FN}`, '--delete', '--through=2026-12-01', '--count=1'],
      '--through must be the time',
    ],
    [
      'no time at all',
      [`--function=${FN}`, '--delete', '--through=now', '--count=1'],
      '--through must be the time',
    ],
    [
      'a count that is no number',
      [`--function=${FN}`, '--delete', `--through=${T1}`, '--count=all'],
      '--count must be the number',
    ],
  ])('%s is refused with the reason and the usage, and deletes nothing', async (_n, argv, why) => {
    await deadLetter();
    const refused = main(argv);
    await expect(refused).rejects.toThrow(why);
    await expect(refused).rejects.toThrow('usage: dispose-dead-letters --function=<id>');
    expect(await adminDb.jobRunDlq.count()).toBe(1);
  });

  it('parses both modes, and main prints to the console', async () => {
    expect(parseArgs([`--function=${FN}`])).toEqual({ mode: 'export', functionId: FN });
    expect(
      parseArgs(['--count=3', `--through=${T1}`, '--delete', '--function=email.send']),
    ).toEqual({ mode: 'delete', functionId: 'email.send', through: new Date(T1), count: 3 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await main([`--function=${FN}`])).toBe(0);
    expect(log).toHaveBeenCalledWith(`[dispose-dead-letters] ${FN} has no unreplayed dead letter.`);
  });
});

describe('what the export withholds', () => {
  const TOKEN = 'q7Zk2mXw9TbR4vLs8NcY';

  it('prints no live link, token or code from an email.send row, in the payload or the failure', async () => {
    const resetUrl = `https://app.motir.co/reset-password/${TOKEN}?callbackURL=%2Fhome`;
    await deadLetter({
      functionId: 'email.send',
      eventName: 'email.send',
      eventData: {
        to: 'person@example.com',
        template: 'password-reset',
        data: { recipientName: 'Person', resetUrl },
        workspaceId: null,
        idempotencyKey: TOKEN,
      },
      failure: {
        message: `could not send ${resetUrl}`,
        stack: `Error: token ${TOKEN}\n    at send (file:///app/worker.js:1:2)`,
      },
    });
    await deadLetter({
      functionId: 'email.send',
      eventName: 'email.send',
      lastFailedAt: new Date(T2),
      eventData: {
        to: 'person@example.com',
        template: 'two-factor-otp',
        data: { code: '493817', expiresInMinutes: 5 },
        workspaceId: null,
        idempotencyKey: 'otp:493817',
      },
      failure: { message: 'refused: Your code is 493817', code: 'EMAIL_REFUSED' },
    });

    const { lines, rows } = await runWith('--function=email.send');
    const printed = lines.join('\n');
    expect(printed).not.toContain(TOKEN);
    expect(printed).not.toContain('reset-password');
    expect(printed).not.toContain('493817');
    expect(rows[0]).toMatchObject({
      eventData: {
        to: 'person@example.com',
        template: 'two-factor-otp',
        data: '[withheld]',
        workspaceId: null,
        idempotencyKey: '[withheld]',
      },
      failure: { message: 'refused: Your code is [withheld]', code: 'EMAIL_REFUSED' },
    });
    expect(rows[1]!['failure']).toEqual({
      message: 'could not send [withheld]',
      stack: 'Error: token [withheld]\n    at send (file:///app/worker.js:1:2)',
    });
  });
});
