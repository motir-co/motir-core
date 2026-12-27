// MOTIR-13579 — the pure halves of the Change conversation: the reader of a job's
// `appChangeTurn`, the reader of the copy's extension contract, the turn context built
// for motir-ai and the row → DTO mappers. No database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DirectChangeTurn } from '@/generated/prisma/client';
import { JOB_KINDS } from '@/lib/ai/types';
import { parseAppChangeTurn } from '@/lib/ai/appChangeTurn';
import {
  DIRECT_CHANGE_CONVERSATION_STATUS,
  DirectChangeConversationError,
  DirectChangeCreditRefusedError,
} from '@/lib/buildDirectly/errors';
import {
  EXTENSION_POINTS_FILE,
  parseExtensionPointsContract,
} from '@/lib/buildDirectly/extensionPointsContract';
import type { GenerationManifestDto } from '@/lib/dto/generationManifest';
import {
  toDirectChangeThreadDto,
  toDirectChangeTurnDto,
} from '@/lib/mappers/directChangeThreadMappers';
import { buildAppChangeContext } from '@/lib/services/directChangeConversationService';

describe('parseAppChangeTurn', () => {
  it('reads a clarifying question with its suggested answers', () => {
    expect(
      parseAppChangeTurn({
        kind: 'clarifying_question',
        questions: [
          { text: ' Should it be required? ', suggestedAnswers: ['Yes', ' No '] },
          { text: 'Where should it show?', suggestedAnswers: [] },
          { text: 'Anything else?' },
          { text: 'And this?', suggestedAnswers: null },
        ].slice(0, 3),
        summary: null,
        outOfScope: [],
        refusal: null,
      }),
    ).toEqual({
      kind: 'clarifying_question',
      questions: [
        { text: 'Should it be required?', suggestedAnswers: ['Yes', 'No'] },
        { text: 'Where should it show?', suggestedAnswers: [] },
        { text: 'Anything else?', suggestedAnswers: [] },
      ],
    });
    expect(
      parseAppChangeTurn({
        kind: 'clarifying_question',
        questions: [{ text: 'And this?', suggestedAnswers: null }],
      }),
    ).toEqual({
      kind: 'clarifying_question',
      questions: [{ text: 'And this?', suggestedAnswers: [] }],
    });
  });

  it('reads a change summary and a change-scope refusal', () => {
    expect(
      parseAppChangeTurn({ kind: 'change_summary', summary: ' Invoices get a date. ' }),
    ).toEqual({ kind: 'change_summary', summary: 'Invoices get a date.' });
    expect(
      parseAppChangeTurn({
        kind: 'change_scope_refusal',
        outOfScope: ['sign-in', 'billing'],
        refusal: 'It needs sign-in and billing.',
        questions: [],
      }),
    ).toEqual({
      kind: 'change_scope_refusal',
      outOfScope: ['sign-in', 'billing'],
      refusal: 'It needs sign-in and billing.',
    });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'change_summary'],
    ['an array', [{ kind: 'change_summary', summary: 'x' }]],
    ['an unknown kind', { kind: 'apology', summary: 'Sorry.' }],
    ['no kind', { summary: 'x' }],
    ['a summary with no text', { kind: 'change_summary', summary: '  ' }],
    ['a summary that is not a string', { kind: 'change_summary', summary: 7 }],
    ['a question turn with no questions', { kind: 'clarifying_question', questions: [] }],
    ['questions that are not a list', { kind: 'clarifying_question', questions: 'Why?' }],
    [
      'four questions',
      { kind: 'clarifying_question', questions: Array(4).fill({ text: 'Which one?' }) },
    ],
    ['a question that is not an object', { kind: 'clarifying_question', questions: ['Why?'] }],
    ['a question with no text', { kind: 'clarifying_question', questions: [{ text: '' }] }],
    [
      'suggested answers that are not a list',
      { kind: 'clarifying_question', questions: [{ text: 'Why?', suggestedAnswers: 'Yes' }] },
    ],
    [
      'five suggested answers',
      {
        kind: 'clarifying_question',
        questions: [{ text: 'Why?', suggestedAnswers: ['a', 'b', 'c', 'd', 'e'] }],
      },
    ],
    [
      'a blank suggested answer',
      {
        kind: 'clarifying_question',
        questions: [{ text: 'Why?', suggestedAnswers: ['Yes', ' '] }],
      },
    ],
    ['a refusal naming no part', { kind: 'change_scope_refusal', outOfScope: [], refusal: 'No.' }],
    [
      'a refusal with nine parts',
      { kind: 'change_scope_refusal', outOfScope: Array(9).fill('part'), refusal: 'No.' },
    ],
    [
      'a refusal with a part that is not text',
      { kind: 'change_scope_refusal', outOfScope: [3], refusal: 'No.' },
    ],
    ['a refusal with no text', { kind: 'change_scope_refusal', outOfScope: ['billing'] }],
  ])('refuses %s', (_name, raw) => {
    expect(parseAppChangeTurn(raw)).toBeNull();
  });
});

describe('parseExtensionPointsContract', () => {
  const starter = readFileSync(
    fileURLToPath(
      new URL('../fixtures/hosting/starterCopy/EXTENSION_POINTS.md.fixture', import.meta.url),
    ),
    'utf8',
  );

  it('reads the two path lists of the starter copy contract, verbatim and in order', () => {
    expect(EXTENSION_POINTS_FILE).toBe('EXTENSION_POINTS.md');
    const contract = parseExtensionPointsContract(starter)!;
    expect(contract.allowed).toEqual([
      'prisma/schema/domain.prisma',
      'prisma/migrations/**',
      'app/(authed)/(domain)/**',
      'app/api/domain/**',
      'features/**',
      'messages/en.json',
      'messages/zh.json',
    ]);
    expect(contract.offLimits.slice(0, 3)).toEqual(['lib/auth/**', 'app/(auth)/**', 'proxy.ts']);
    expect(contract.offLimits).toContain('@motir/design-system');
  });

  it('reads only the first fenced block under each heading, whatever the fence and line ends', () => {
    const markdown = [
      '# Contract',
      '```sh',
      'rm -rf not-a-path',
      '```',
      '## ALLOWED ##',
      'prose',
      '~~~',
      '  features/**  ',
      '',
      '~~~',
      '```',
      'second/block',
      '```',
      '### A deeper heading ends the section',
      '## Off limits',
      '```text',
      'lib/auth/**',
      '```',
    ].join('\r\n');
    expect(parseExtensionPointsContract(markdown)).toEqual({
      allowed: ['features/**'],
      offLimits: ['lib/auth/**'],
    });
  });

  it.each([
    ['an empty file', ''],
    ['no off-limits heading', '## Allowed\n```\nfeatures/**\n```\n'],
    ['no allowed heading', '## Off limits\n```\nlib/auth/**\n```\n'],
    ['an empty allowed block', '## Allowed\n```\n```\n## Off limits\n```\nlib/auth/**\n```\n'],
    ['a block under the wrong level', '### Allowed\n```\na\n```\n## Off limits\n```\nb\n```\n'],
    ['an unclosed fence', '## Allowed\n```\nfeatures/**\n'],
  ])('answers null for %s', (_name, markdown) => {
    expect(parseExtensionPointsContract(markdown)).toBeNull();
  });
});

describe('buildAppChangeContext', () => {
  const manifest: GenerationManifestDto = {
    id: 'm1',
    workspaceId: 'w1',
    projectId: 'p1',
    projectRepositoryId: 'r1',
    dispatchRunId: null,
    hostingUseCase: 'internal_tool',
    entities: [{ id: 'ent_invoice', name: 'Invoice', filePath: 'features/invoices/model.ts' }],
    screens: [{ id: 'scr_list', name: 'Invoices', filePath: 'app/(authed)/(domain)/page.tsx' }],
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('carries the manifest entries with their paths, the use case, the boundary and the thread in order', () => {
    const context = buildAppChangeContext(
      manifest,
      { allowed: ['features/**'], offLimits: ['lib/auth/**'] },
      [
        { seq: 2, role: 'assistant', text: 'Required?' },
        { seq: 1, role: 'user', text: 'Add a due date.' },
        { seq: 3, role: 'user', text: 'Yes.' },
      ],
    );
    expect(context).toEqual({
      hostingUseCase: 'internal_tool',
      manifest: {
        entities: [{ id: 'ent_invoice', name: 'Invoice', path: 'features/invoices/model.ts' }],
        screens: [{ id: 'scr_list', name: 'Invoices', path: 'app/(authed)/(domain)/page.tsx' }],
      },
      extensionPoints: { allowed: ['features/**'], offLimits: ['lib/auth/**'] },
      turns: [
        { role: 'person', text: 'Add a due date.' },
        { role: 'motir', text: 'Required?' },
        { role: 'person', text: 'Yes.' },
      ],
    });
  });
});

describe('the thread mappers', () => {
  const at = new Date('2026-02-03T04:05:06.000Z');
  const row = (over: Partial<DirectChangeTurn>): DirectChangeTurn => ({
    id: 't1',
    workspaceId: 'w1',
    threadId: 'th1',
    seq: 1,
    role: 'user',
    kind: 'message',
    text: 'Add a due date.',
    detail: null,
    jobId: null,
    authorUserId: null,
    createdAt: at,
    ...over,
  });

  it('maps a person turn with no workspace id and an ISO date', () => {
    expect(toDirectChangeTurnDto(row({ jobId: 'job_1' }))).toEqual({
      id: 't1',
      sequenceNumber: 1,
      role: 'user',
      kind: 'message',
      text: 'Add a due date.',
      questions: [],
      outOfScope: [],
      jobId: 'job_1',
      createdAt: '2026-02-03T04:05:06.000Z',
    });
  });

  it('reads a clarifying question’s questions and a refusal’s parts from the detail', () => {
    const question = toDirectChangeTurnDto(
      row({
        role: 'assistant',
        kind: 'clarifying_question',
        detail: [
          { text: 'Required?', suggestedAnswers: ['Yes', 'No', 3] },
          { text: 'Where?' },
          'not a question',
          { suggestedAnswers: ['orphan'] },
        ],
      }),
    );
    expect(question.questions).toEqual([
      { text: 'Required?', suggestedAnswers: ['Yes', 'No'] },
      { text: 'Where?', suggestedAnswers: [] },
    ]);
    expect(question.outOfScope).toEqual([]);

    const refusal = toDirectChangeTurnDto(
      row({ role: 'assistant', kind: 'change_scope_refusal', detail: ['sign-in', 4, 'billing'] }),
    );
    expect(refusal.outOfScope).toEqual(['sign-in', 'billing']);
    expect(refusal.questions).toEqual([]);
  });

  it('reads a detail of another shape as empty, and ignores it on other kinds', () => {
    expect(
      toDirectChangeTurnDto(row({ kind: 'clarifying_question', detail: { text: 'x' } })).questions,
    ).toEqual([]);
    expect(
      toDirectChangeTurnDto(row({ kind: 'change_scope_refusal', detail: 'billing' })).outOfScope,
    ).toEqual([]);
    const summary = toDirectChangeTurnDto(row({ kind: 'change_summary', detail: ['x'] }));
    expect([summary.questions, summary.outOfScope]).toEqual([[], []]);
  });

  it('lists a thread’s turns in sequence order, and an app with no thread as empty', () => {
    const thread = { id: 'th1', workspaceId: 'w1', projectRepositoryId: 'r1', createdAt: at };
    const dto = toDirectChangeThreadDto(thread, [
      row({ id: 'b', seq: 2 }),
      row({ id: 'a', seq: 1 }),
    ]);
    expect(dto.id).toBe('th1');
    expect(dto.turns.map((t) => t.id)).toEqual(['a', 'b']);
    expect(toDirectChangeThreadDto(null, [])).toEqual({ id: null, turns: [] });
  });
});

describe('the conversation errors', () => {
  it('map every refusal code to its status', () => {
    expect(DIRECT_CHANGE_CONVERSATION_STATUS).toEqual({
      direct_change_not_build_directly: 404,
      direct_change_first_build_pending: 409,
      direct_change_app_expired: 409,
      direct_change_already_running: 409,
      direct_change_boundary_unreadable: 503,
      direct_change_turn_not_found: 404,
      direct_change_empty_turn: 400,
      direct_change_turn_too_long: 400,
    });
    const refused = new DirectChangeConversationError('direct_change_empty_turn');
    expect([refused.code, refused.running, refused.name]).toEqual([
      'direct_change_empty_turn',
      null,
      'DirectChangeConversationError',
    ]);
    expect(new DirectChangeCreditRefusedError('no_credit').code).toBe('no_credit');
  });

  it('the job kind is in the mirrored list', () => {
    expect(JOB_KINDS).toContain('app_change_turn');
  });
});
