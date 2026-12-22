// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator, type AbstractIntlMessages } from 'next-intl';
import enMessages from '@/messages/en.json';
import zhMessages from '@/messages/zh.json';
import type {
  CodeContextRepoDTO,
  CodeFirstIndexDTO,
  CodePreciseSkipDTO,
  CodeSearchIndexDTO,
  CodeSearchIndexesDTO,
} from '@/lib/dto/codeContext';

// WHETHER A REPOSITORY'S SEARCH ANSWERS, ON THE /code REPOSITORIES ROW (Bug
// MOTIR-12245), against the approved design: design/code-context §18 and
// `code-context--search-index.mock.html` (MOTIR-12506). Rendered with the REAL
// catalogues, because what the row ships is copy.

const locale = vi.hoisted(() => ({ current: 'en' as 'en' | 'zh' }));

vi.mock('next-intl/server', () => ({
  getLocale: async () => locale.current,
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: locale.current,
      messages: (locale.current === 'zh'
        ? zhMessages
        : enMessages) as unknown as AbstractIntlMessages,
      namespace: namespace as never,
    }),
}));

// The first-index block (MOTIR-12758) is a client child: its router and its server
// action are seams here, not under test (`firstIndexBlock.test.tsx` drives them).
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock('@/app/(authed)/code/_actions', () => ({
  resumeFirstIndexAction: async () => ({ ok: true }),
}));

import { CodeRepositories } from '@/app/(authed)/code/_components/CodeRepositories';
import { FirstIndexRefresher } from '@/app/(authed)/code/_components/FirstIndexBlock';
import { findFirst, renderToHtml } from '../helpers/serverPageHarness';

const REF = 'moooon/web';

function repo(overrides: Partial<CodeContextRepoDTO> = {}): CodeContextRepoDTO {
  return {
    repoRef: REF,
    provider: 'github',
    indexState: 'indexed',
    indexedAt: null,
    commitsBehind: null,
    indexedSha: null,
    defaultHead: null,
    refreshFailing: false,
    ...overrides,
  };
}

const JOB = {
  jobId: '7f3a9c21-4b8e-4d0a-9e1f-2c6b5a8d3e70',
  commit: 'b'.repeat(40),
  state: 'running',
  enqueuedAt: '2026-12-01T10:00:00.000Z',
  startedAt: '2026-12-01T10:05:00.000Z',
};
const FAILURE = {
  reason: 'lease_expired',
  commit: 'c'.repeat(40),
  message: 'the worker stopped renewing its lease',
  failedAt: '2026-11-30T09:15:00.000Z',
};

async function htmlFor(
  search: CodeSearchIndexDTO | null,
  overrides: Partial<CodeContextRepoDTO> = {},
): Promise<string> {
  const searchIndexes: CodeSearchIndexesDTO = search === null ? {} : { [REF]: search };
  return renderToHtml(await CodeRepositories({ repos: [repo(overrides)], searchIndexes }));
}

function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

afterEach(() => {
  locale.current = 'en';
});

describe('the /code row search line (§18)', () => {
  it('state 1 · answering: the row draws nothing about search', async () => {
    const text = textOf(await htmlFor({ state: 'answering', answeringCommit: 'a'.repeat(40) }));
    expect(text).not.toContain('search index');
    expect(text).not.toContain('Search can’t answer');
    expect(text).toContain('Indexed');
  });

  it('state 2 · building: a neutral line naming the short job id and its start', async () => {
    const html = await htmlFor({ state: 'building', job: JOB, lastFailure: null });
    const text = textOf(html);
    expect(text).toContain('The search index is being built: job 7f3a9c21 , started');
    expect(text).toContain('Dec 1, 2026, 10:05 AM');
    expect(text).not.toContain(JOB.jobId);
    expect(html).toMatch(/<code class="font-mono text-xs text-\(--el-text\)">7f3a9c21<\/code>/);
    expect(html).toContain('basis-full font-sans text-sm text-(--el-text-secondary)');
    expect(html).not.toContain('lucide-triangle-alert');
  });

  it('state 2 · queued: a job not yet started names when it was queued', async () => {
    const text = textOf(
      await htmlFor({ state: 'building', job: { ...JOB, startedAt: null }, lastFailure: null }),
    );
    expect(text).toContain('The search index is waiting to be built: job 7f3a9c21 , queued');
    expect(text).toContain('Dec 1, 2026, 10:00 AM');
  });

  it('state 3 · missing: the warning, the incomplete layers and the remedy', async () => {
    const html = await htmlFor({
      state: 'missing',
      incompleteLayers: 3,
      incompleteSince: '2026-11-29T08:00:00.000Z',
      lastFailure: null,
    });
    const text = textOf(html);
    expect(text).toContain('Search can’t answer for this repository: its search index is missing.');
    expect(text).toContain(
      '3 layers of the code graph have no search index, the oldest since Nov 29, 2026, 8:00 AM.',
    );
    expect(text).toContain('Re-indexing the repository queues a rebuild.');
    expect(html).toContain('lucide-triangle-alert');
    expect(html).toContain('text-(--el-warning-text)');
  });

  it('state 3 · one layer, no since: the singular, and the remedy alone', async () => {
    const one = textOf(
      await htmlFor({
        state: 'missing',
        incompleteLayers: 1,
        incompleteSince: '2026-11-29T08:00:00.000Z',
        lastFailure: null,
      }),
    );
    expect(one).toContain('1 layer of the code graph has had no search index since');

    const bare = textOf(
      await htmlFor({
        state: 'missing',
        incompleteLayers: 0,
        incompleteSince: null,
        lastFailure: null,
      }),
    );
    expect(bare).not.toContain('layer');
    expect(bare).toContain('Re-indexing the repository queues a rebuild.');
  });

  it('state 4 · a last failure is appended verbatim to either line', async () => {
    const sentence =
      'The last rebuild failed Nov 30, 2026, 9:15 AM ( lease_expired ): the worker stopped renewing its lease';
    const building = textOf(await htmlFor({ state: 'building', job: JOB, lastFailure: FAILURE }));
    expect(building).toContain(sentence);
    const missing = textOf(
      await htmlFor({
        state: 'missing',
        incompleteLayers: 2,
        incompleteSince: null,
        lastFailure: FAILURE,
      }),
    );
    expect(missing).toContain(sentence);
  });

  it('state 5 · no member: the row reads exactly as before', async () => {
    const before = await htmlFor(null);
    expect(textOf(before)).not.toContain('search');
  });

  it('state 6 · unavailable: one secondary sentence, no glyph, no warning', async () => {
    const html = await htmlFor({ state: 'unavailable', code: 'upstream_timeout' });
    expect(textOf(html)).toContain('Couldn’t read whether search answers for this repository.');
    expect(html).not.toContain('lucide-triangle-alert');
  });

  it('state 8 · a current graph can carry the warning, a stale one the building line', async () => {
    const stale = textOf(
      await htmlFor(
        { state: 'building', job: JOB, lastFailure: null },
        { indexState: 'stale', commitsBehind: 4 },
      ),
    );
    expect(stale).toContain('Stale');
    expect(stale).toContain('The search index is being built');
  });

  it("the search line is the row's last child: no size refusal follows it (MOTIR-12509)", async () => {
    const text = textOf(
      await htmlFor(
        { state: 'missing', incompleteLayers: 1, incompleteSince: null, lastFailure: null },
        { indexState: 'stale' },
      ),
    );
    expect(text).toContain('Search can’t answer');
    expect(text).not.toContain('The last index was refused');
  });

  it('renders in another locale from its catalogue', async () => {
    locale.current = 'zh';
    const text = textOf(
      await htmlFor({
        state: 'missing',
        incompleteLayers: 0,
        incompleteSince: null,
        lastFailure: null,
      }),
    );
    expect(text).toContain(
      (zhMessages as typeof enMessages).code.repositories.searchIndex.missing.remedy,
    );
  });
});

// ── the first index on the row (MOTIR-12758, design §19) ─────────────────────

describe('the /code row — a first index', () => {
  const RUNNING: CodeFirstIndexDTO = {
    state: 'running',
    commit: 'c'.repeat(40),
    stage: 'build',
    startedAt: '2026-12-09T10:00:00.000Z',
    count: null,
  };
  const FAILED: CodeFirstIndexDTO = {
    state: 'failed',
    commit: 'c'.repeat(40),
    failedStage: 'parse',
    resumeFrom: 'parse',
    restart: false,
    reason: 'parse_failed',
    message: 'out of memory',
    failedAt: '2026-12-09T10:05:00.000Z',
  };

  async function rowWith(first: CodeFirstIndexDTO | null, canResume = false): Promise<string> {
    return renderToHtml(
      await CodeRepositories({
        repos: [repo({ indexState: 'indexing' })],
        searchIndexes: { [REF]: { state: 'unavailable', code: 'upstream_timeout' } },
        firstIndexes: first === null ? {} : { [REF]: first },
        canResume,
      }),
    );
  }

  it('a running first index draws its steps in the search line’s place', async () => {
    const text = textOf(await rowWith(RUNNING));
    expect(text).toContain('Build the graph: in progress');
    expect(text).toContain('Started ');
    expect(text).not.toContain('Couldn’t read whether search answers');
  });

  it('a failed one offers Resume only to a manager', async () => {
    const manager = textOf(await rowWith(FAILED, true));
    expect(manager).toContain('Indexing stopped at “Parse files”.');
    expect(manager).toContain('Resume from “Parse files”');
    const reader = textOf(await rowWith(FAILED));
    expect(reader).not.toContain('Resume from');
    expect(reader).toContain('Someone who manages this project’s repositories can resume it.');
  });

  it('no first index leaves the row and its search line as they were', async () => {
    const text = textOf(await rowWith(null));
    expect(text).not.toContain('Indexing steps');
    expect(text).toContain('Couldn’t read whether search answers');
  });

  it('only a running first index mounts the refresher', async () => {
    const tree = (props: { first: CodeFirstIndexDTO }) =>
      CodeRepositories({
        repos: [repo()],
        searchIndexes: {},
        firstIndexes: { [REF]: props.first },
      });
    expect(findFirst(await tree({ first: RUNNING }), FirstIndexRefresher)).toBeDefined();
    expect(findFirst(await tree({ first: FAILED }), FirstIndexRefresher)).toBeUndefined();
  });
});

describe('the /code row — the precise-reading line (MOTIR-13140, §20)', () => {
  const READING: CodePreciseSkipDTO = {
    state: 'reading',
    projectCount: 3,
    folderCount: 8,
    failure: null,
  };
  const RUNNING: CodeFirstIndexDTO = {
    state: 'running',
    commit: 'c'.repeat(40),
    stage: 'build',
    startedAt: '2026-12-09T10:00:00.000Z',
    count: null,
  };

  async function rowWith(
    preciseSkip: CodePreciseSkipDTO | null,
    first: CodeFirstIndexDTO | null = null,
    canManage = false,
  ): Promise<string> {
    return textOf(
      await renderToHtml(
        await CodeRepositories({
          repos: [repo()],
          searchIndexes: { [REF]: { state: 'unavailable', code: 'upstream_timeout' } },
          firstIndexes: first === null ? {} : { [REF]: first },
          preciseSkips: preciseSkip === null ? {} : { [REF]: preciseSkip },
          canManage,
        }),
      ),
    );
  }

  it('is the row’s last child, after the search line, with its counts and its button', async () => {
    const text = await rowWith(READING, null, true);
    expect(text).toContain('Precise reading');
    expect(text).toContain('3 projects are read precisely');
    expect(text).toContain('8 folders are skipped');
    expect(text).toContain('Skipped folders');
    expect(text.indexOf('Couldn’t read whether search answers')).toBeLessThan(
      text.indexOf('Precise reading'),
    );
  });

  it('reads “View skipped folders” for a reader who may not change it', async () => {
    expect(await rowWith(READING, null, false)).toContain('View skipped folders');
  });

  it('is not drawn while the first-index block shows, nor when there is nothing to say', async () => {
    expect(await rowWith(READING, RUNNING)).not.toContain('Precise reading');
    expect(await rowWith(null)).not.toContain('Precise reading');
  });

  it('draws the failed-read and no-indexer sentences without a count', async () => {
    expect(await rowWith({ state: 'unavailable' })).toContain(
      'Couldn’t read which folders precise reading skips for this repository.',
    );
    expect(await rowWith({ state: 'no_indexer' })).toContain(
      'No precise indexer covers this repository’s languages',
    );
  });
});
