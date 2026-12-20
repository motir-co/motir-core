import { describe, expect, it } from 'vitest';
import {
  parsePlanCodeRead,
  parsePlanCodeReads,
  PlanCodeReadRefusal,
  PLAN_CODE_READ_COMMITS_MAX,
  PLAN_CODE_READ_FIELD_MAX,
} from '@/lib/plans/planCodeRead';
import { summarizePlanCodeReads } from '@/lib/mcp/tools/getPlanCodeReads';
import type { PlanCodeReadDto } from '@/lib/dto/plans';

// The pure half of a planner session's CODE READS (MOTIR-10122): the parser every
// stored read goes through, and the read-back's summary. The store and the doors
// are proven over Postgres in `tests/integration/plans/planCodeRead.test.ts`.

const SHA = 'ABCDEF0123456789abcdef0123456789abcdef01';
const base = { tool: 'read_file', outcome: 'found' };

describe('parsePlanCodeRead', () => {
  it('keeps what was asked, lower-cases the sha, drops a false dirty, and caps strings', () => {
    const long = 'q'.repeat(PLAN_CODE_READ_FIELD_MAX.query + 5);
    expect(
      parsePlanCodeRead({
        ...base,
        repo: ' acme/web ',
        query: long,
        askedRef: '\u0000main',
        commits: [
          { sha: SHA, dirty: false },
          { repo: 'web', sha: SHA, dirty: true },
        ],
      }),
    ).toEqual({
      tool: 'read_file',
      repo: 'acme/web',
      path: null,
      startLine: null,
      endLine: null,
      askedRef: 'main',
      query: `${'q'.repeat(PLAN_CODE_READ_FIELD_MAX.query - 1)}…`,
      regex: null,
      commits: [{ sha: SHA.toLowerCase() }, { repo: 'web', sha: SHA.toLowerCase(), dirty: true }],
      outcome: 'found',
      lines: null,
      cut: null,
      hits: null,
      detail: null,
    });
  });

  it('accepts a two-word local tool and a blank optional field as absent', () => {
    expect(parsePlanCodeRead({ ...base, tool: 'git show', path: '   ' })).toMatchObject({
      tool: 'git show',
      path: null,
    });
  });

  it('keeps a code_grep read’s mode, true or false, and reads an absent or null one as null (MOTIR-10546)', () => {
    const grep = { tool: 'code_grep', query: 'a|b', outcome: 'ok', hits: 0 };
    expect(parsePlanCodeRead({ ...grep, regex: true }).regex).toBe(true);
    expect(parsePlanCodeRead({ ...grep, regex: false }).regex).toBe(false);
    expect(parsePlanCodeRead(grep).regex).toBeNull();
    expect(parsePlanCodeRead({ ...grep, regex: null }).regex).toBeNull();
  });

  it('keeps a cut read_file flag, and reads an absent or null one as null (MOTIR-13063)', () => {
    const read = { tool: 'read_file', outcome: 'found', lines: 244 };
    expect(parsePlanCodeRead({ ...read, cut: true }).cut).toBe(true);
    expect(parsePlanCodeRead({ ...read, cut: false }).cut).toBe(false);
    expect(parsePlanCodeRead(read).cut).toBeNull();
    expect(parsePlanCodeRead({ ...read, cut: null }).cut).toBeNull();
  });

  it.each([
    ['a non-boolean cut', { ...base, cut: 'yes' }, /\.cut must be a boolean/],
    ['a non-object read', 'nope', /must be an object\./],
    ['an array read', [], /must be an object\./],
    ['file text', { ...base, text: 'x' }, /never the code/],
    ['file content', { ...base, content: 'x' }, /never the code/],
    ['a non-string field', { ...base, path: 7 }, /\.path must be a string/],
    ['a non-boolean regex', { ...base, regex: 'true' }, /\.regex must be a boolean/],
    ['a fractional count', { ...base, lines: 1.5 }, /\.lines must be an integer of at least 0/],
    [
      'a zero line number',
      { ...base, startLine: 0 },
      /\.startLine must be an integer of at least 1/,
    ],
    ['a range ending first', { ...base, startLine: 9, endLine: 3 }, /endLine must not be before/],
    ['a tool sentence', { ...base, tool: 'read the file now' }, /\.tool must name the tool/],
    ['no outcome', { tool: 'Read' }, /\.outcome must be/],
    ['a branch name for a sha', { ...base, commits: [{ sha: 'main' }] }, /never a branch name/],
    ['a numeric sha', { ...base, commits: [{ sha: 1234567 }] }, /never a branch name/],
    ['a non-object commit', { ...base, commits: ['abc1234'] }, /must be an object \{ repo\?/],
    [
      'a non-boolean dirty',
      { ...base, commits: [{ sha: SHA, dirty: 'yes' }] },
      /dirty must be a boolean/,
    ],
    ['commits not a list', { ...base, commits: { sha: SHA } }, /commits must be an array/],
    [
      'too many commits',
      {
        ...base,
        commits: Array.from({ length: PLAN_CODE_READ_COMMITS_MAX + 1 }, () => ({ sha: SHA })),
      },
      /commits must be an array of at most/,
    ],
  ])('refuses %s, naming the field', (_label, raw, message) => {
    expect(() => parsePlanCodeRead(raw, 'codeReads[3]')).toThrow(PlanCodeReadRefusal);
    expect(() => parsePlanCodeRead(raw, 'codeReads[3]')).toThrow(message);
  });

  it('a whole batch is refused when empty, not a list, or any read is bad', () => {
    expect(() => parsePlanCodeReads([])).toThrow(/1 to 50 reads/);
    expect(() => parsePlanCodeReads('x')).toThrow(/1 to 50 reads/);
    expect(() => parsePlanCodeReads([base, { tool: 'Read' }])).toThrow(/codeReads\[1\]\.outcome/);
    expect(parsePlanCodeReads([base])).toHaveLength(1);
  });
});

function dto(over: Partial<PlanCodeReadDto>): PlanCodeReadDto {
  return {
    seq: 1,
    sessionKey: 's',
    tool: 'Glob',
    repo: null,
    path: null,
    startLine: null,
    endLine: null,
    askedRef: null,
    query: null,
    regex: null,
    commits: [],
    outcome: 'ok',
    lines: null,
    cut: null,
    hits: null,
    detail: null,
    createdAt: '2026-10-30T00:00:00.000Z',
    ...over,
  };
}

describe('summarizePlanCodeReads', () => {
  it('prints an open range, a bare tool, and a step with no target', () => {
    const text = summarizePlanCodeReads({
      planId: 'p',
      reads: [
        dto({ tool: 'Read', repo: 'web', path: 'a.ts', startLine: 5 }),
        dto({ seq: 2, query: '**/*.ts', hits: 12 }),
      ],
      sessions: [
        {
          sessionKey: 's',
          stepKind: 'lay',
          targetRef: null,
          targetTitle: null,
          firstReportedAt: '2026-10-30T00:00:00.000Z',
          updatedAt: '2026-10-30T00:00:00.000Z',
        },
      ],
      nextAfterSeq: null,
    });
    expect(text).toContain('Session s — lay:');
    expect(text).toContain('  #1 Read web a.ts:5- · at no commit resolved · ok');
    expect(text).toContain('  #2 Glob "**/*.ts" · at no commit resolved · ok (12 hits)');
  });

  it('names a code_grep read’s mode, and nothing for a read that recorded none (MOTIR-10546)', () => {
    const text = summarizePlanCodeReads({
      planId: 'p',
      reads: [
        dto({ tool: 'code_grep', path: 'tests', query: 'A|B', regex: false, hits: 0 }),
        dto({ seq: 2, tool: 'code_grep', path: 'lib', query: 'A|B', regex: true, hits: 20 }),
        dto({ seq: 3, tool: 'code_grep', query: 'A|B' }),
      ],
      sessions: [],
      nextAfterSeq: null,
    });
    expect(text).toContain(
      '#1 code_grep tests "A|B" (literal) · at no commit resolved · ok (0 hits)',
    );
    expect(text).toContain('#2 code_grep lib "A|B" (regex) · at no commit resolved · ok (20 hits)');
    expect(text).toContain('#3 code_grep "A|B" · at no commit resolved · ok');
  });

  it('says a read was cut and that its lines are the ones shown (MOTIR-13063)', () => {
    const text = summarizePlanCodeReads({
      planId: 'p',
      reads: [
        dto({ tool: 'read_file', path: 'a.md', outcome: 'found', lines: 244, cut: true }),
        dto({ seq: 2, tool: 'read_file', path: 'b.md', outcome: 'found', lines: 12 }),
      ],
      sessions: [],
      nextAfterSeq: null,
    });
    expect(text).toContain('found (244 lines shown, read cut)');
    expect(text).toContain('#2 read_file a.md'.replace('a.md', 'b.md'));
    expect(text).toContain('found (12 lines)');
  });

  it('an empty middle page says "on this page"', () => {
    expect(summarizePlanCodeReads({ planId: 'p', reads: [], sessions: [], nextAfterSeq: 5 })).toBe(
      'Plan p: no code reads recorded on this page.',
    );
  });
});
