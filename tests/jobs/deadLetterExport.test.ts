import { describe, expect, it } from 'vitest';
import type { JobRunDlqDTO } from '@/lib/dto/jobs';
import { toDeadLetterExportRow } from '@/lib/jobs/deadLetterExport';

// What an exported dead letter may show (bug MOTIR-13759): an allow-list over the
// payload, and a failure text with the withheld values and every link taken out.

const exported = (eventData: unknown, failure: JobRunDlqDTO['failure'] = { message: 'boom' }) =>
  toDeadLetterExportRow({
    id: 'dlq1',
    workspaceId: null,
    functionId: 'f',
    eventName: 'e',
    eventData,
    failure,
    attempts: 1,
    firstFailedAt: '2026-12-01T07:00:00.000Z',
    lastFailedAt: '2026-12-01T07:00:00.000Z',
    replayedAt: null,
  });

describe('toDeadLetterExportRow', () => {
  it('prints the routing facts of an event: ids, refs, shas, instants, status keys', () => {
    const data = {
      workspaceId: 'w1',
      pullRequestId: 'pr1',
      number: 12,
      headSha: 'a'.repeat(40),
      baseRef: 'main',
      reportedAt: '2026-12-01T07:00:00.000Z',
      fromStatusKey: 'todo',
      mentionedUserIds: ['u1', 'u2'],
      isReply: false,
      session: { handle: { provider: 'ecs', id: 'task-1' }, attribution: { orgId: 'o1' } },
    };
    expect(exported(data).eventData).toEqual(data);
  });

  it('withholds a field it does not know whole, whatever it holds, and keeps a null', () => {
    expect(
      exported({
        extraEnv: { API_ACCESS: 'hunter2hunter2', runId: 'r1' },
        note: 'free text',
        pin: 4938,
        flags: ['a'],
        commitSubject: null,
      }).eventData,
    ).toEqual({
      extraEnv: '[withheld]',
      note: '[withheld]',
      pin: '[withheld]',
      flags: '[withheld]',
      commitSubject: null,
    });
  });

  it('scrubs a link or a credential that sits in a printed field', () => {
    expect(
      exported({
        reason: 'see https://u:pw@host.example/a?t=1 and https://host.example/',
        ref: `ghp_${'x'.repeat(24)}`,
      }).eventData,
    ).toEqual({
      reason: 'see https://host.example/[withheld] and https://host.example',
      ref: '[redacted]',
    });
  });

  it('answers a payload that is no object as it is', () => {
    expect(exported(null).eventData).toBeNull();
    expect(exported(7).eventData).toBe(7);
  });

  it('takes withheld text, a long token inside a withheld link, and links out of the failure', () => {
    const row = exported(
      {
        nested: { items: ['hunter2hunter2', 'en', 3] },
        url: 'https://x.example/i/tok3n-tok3n-tok3n',
      },
      {
        message: 'sent hunter2hunter2 when en; tok3n-tok3n-tok3n is spent',
        code: 'E_SEND',
        data: { tried: ['postgresql://u:pw@db.internal', 2, null], ok: false },
      },
    );
    expect(row.failure).toEqual({
      message: 'sent [withheld] when en; [withheld] is spent',
      code: 'E_SEND',
      data: { tried: ['postgresql://db.internal', 2, null], ok: false },
    });
  });
});
