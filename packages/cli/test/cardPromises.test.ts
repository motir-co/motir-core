import { describe, expect, it } from 'vitest';
import {
  CARD_PROMISES_MAX_CHARS,
  promiseOf,
  promiseSection,
  readCardPromises,
  type CardPromises,
} from '../src/cardPromises.js';
import {
  renderAcceptanceRerunPrompt,
  renderBaseMergePrompt,
  renderFixPrompt,
  renderReviewFixPrompt,
  runCiWatchPhase,
} from '../src/ciWatch.js';
import type { WorkItemDetail } from '../src/client.js';

// What a repair is told to keep (Story MOTIR-13628 · MOTIR-13640): the card's promises are
// in every repair prompt, because a hosted repair may have no Motir tools to look them up.

const BODY = [
  'People export a board as CSV.',
  '',
  '## Deliverables',
  '',
  '- **Route:** `GET /export` answers `text/csv`, or 404 for a board nobody can see.',
  '',
  '### Errors',
  '',
  '- 429 when asked twice in a minute.',
  '',
  '```sh',
  '## not a heading',
  '```',
  '',
  '## Approach',
  '',
  '- Stream the rows.',
  '',
  '## Acceptance criteria',
  '',
  '- The file opens in a spreadsheet.',
  '',
  '## Context refs',
  '',
  '- `lib/export.ts`',
].join('\n');

const detail = (
  descriptionMd: string | null,
  children: Array<{ identifier: string; title: string; status: string }> = [],
): WorkItemDetail => ({ item: { descriptionMd }, children }) as unknown as WorkItemDetail;

describe('promiseOf', () => {
  it('keeps the outcome, the criteria and the whole Deliverables section, and leaves the rest', () => {
    const card = promiseOf('PROD-1', 'Export', BODY);
    expect(card.outcome).toEqual(['People export a board as CSV.']);
    expect(card.criteria).toEqual(['- The file opens in a spreadsheet.']);
    expect(card.deliverables.join('\n')).toContain('- 429 when asked twice in a minute.');
    expect(card.deliverables).toContain('## not a heading');
    expect(JSON.stringify(card)).not.toContain('Stream the rows');
    expect(JSON.stringify(card)).not.toContain('lib/export.ts');
  });

  it('a card without the sections is all outcome, and one without a body is empty', () => {
    const bug = promiseOf('PROD-2', null, 'It fails.\n\n## Fix direction\n\nReturn 404.');
    expect(bug.outcome.join('\n')).toContain('Return 404.');
    expect(promiseOf('PROD-3', null, null)).toEqual({
      key: 'PROD-3',
      title: null,
      outcome: [],
      criteria: [],
      deliverables: [],
    });
  });

  it('finds criteria nested under another section', () => {
    expect(promiseOf('PROD-4', null, '## Story\n\nx\n\n### Acceptance criteria\n\n- y').criteria) //
      .toEqual(['- y']);
  });
});

describe('readCardPromises', () => {
  const bodies: Record<string, WorkItemDetail> = {
    'PROD-10': detail('The story.', [
      { identifier: 'PROD-11', title: 'Route', status: 'implemented' },
      { identifier: 'PROD-12', title: 'Dropped', status: 'cancelled' },
      { identifier: 'PROD-13', title: 'Hidden', status: 'implemented' },
    ]),
    'PROD-11': detail(BODY),
  };
  const reads: string[] = [];
  const client = {
    getWorkItem: async (key: string) => {
      reads.push(key);
      const found = bodies[key];
      if (!found) throw new Error('403');
      return found;
    },
  };

  it('reads the card and its children, skips a cancelled one and names an unreadable one', async () => {
    const promises = await readCardPromises(client, 'PROD-10', 'Story');
    expect(promises.cards.map((c) => c.key)).toEqual(['PROD-10', 'PROD-11']);
    expect(promises.unread).toEqual(['PROD-13']);
  });

  it('does not read again a card the caller already has', async () => {
    reads.length = 0;
    await readCardPromises(client, 'PROD-10', 'Story', bodies['PROD-10']);
    expect(reads).toEqual(['PROD-11', 'PROD-13']);
  });

  it('never throws: a card it cannot read is named', async () => {
    expect(await readCardPromises(client, 'PROD-99', null)).toEqual({
      cards: [],
      unread: ['PROD-99'],
    });
  });
});

describe('promiseSection', () => {
  it('shows a card with no text, and names what did not fit', () => {
    const big = promiseOf('PROD-2', null, 'x'.repeat(CARD_PROMISES_MAX_CHARS));
    const text = promiseSection('PROD-1', {
      cards: [promiseOf('PROD-1', null, ''), big],
      unread: [],
    }).join('\n');
    expect(text).toContain('### PROD-1\n\n(This card has no text.)');
    expect(text).toContain('Not shown here: PROD-2.');
    expect(text).not.toContain('xxx');
  });

  it('shows the card under repair whatever its size', () => {
    const big = promiseOf('PROD-1', null, 'x'.repeat(CARD_PROMISES_MAX_CHARS + 1));
    const text = promiseSection('PROD-1', { cards: [big], unread: [] }).join('\n');
    expect(text).toContain('xxx');
    expect(text).not.toContain('Not shown here');
  });
});

const checkouts = [{ repo: 'acme/web', branch: 'b', path: '/w' }];
const pr = { repo: 'acme/web', number: 1, url: 'https://github.com/acme/web/pull/1' };
const failing = {
  ...pr,
  title: null,
  state: 'open',
  headRef: 'b',
  baseRef: 'main',
  defaultBranch: 'main',
  ci: 'failing',
} as never;
const common = { key: 'PROD-1', title: 'Export', checkouts, pullRequests: [pr] };

const prompts: Array<[string, (promises?: CardPromises) => string]> = [
  [
    'a failing check',
    (promises) =>
      renderFixPrompt({ key: 'PROD-1', title: 'Export', failing: [failing], attempt: 1, promises }),
  ],
  [
    'a review sent back',
    (promises) =>
      renderReviewFixPrompt({
        ...common,
        refusal: { gate: 'agent_review', findingsMd: 'f', reviewerName: null, decidedAt: 'now' },
        promises,
      }),
  ],
  [
    'an acceptance re-run',
    (promises) =>
      renderAcceptanceRerunPrompt({
        ...common,
        refusal: { reasonMd: 'r', decidedByLabel: null, decidedAt: 'now' },
        promises,
      }),
  ],
  [
    'a merge with the base',
    (promises) =>
      renderBaseMergePrompt({
        ...common,
        pullRequests: [{ ...pr, baseRef: 'main', conflicted: true, outOfDate: false }],
        promises,
      }),
  ],
];

describe.each(prompts)('the prompt for %s', (_name, render) => {
  const card = (md: string): CardPromises => ({
    cards: [promiseOf('PROD-1', 'Export', md)],
    unread: [],
  });

  it('says what the repair must keep and shows the criteria and the Deliverables', () => {
    const prompt = render(card(BODY));
    expect(prompt).toContain('## What the repair must keep');
    expect(prompt).toContain('**You may leave the Approach.**');
    expect(prompt).toContain('**STOP when only a changed promise would do it**');
    expect(prompt).toContain('> - The file opens in a spreadsheet.');
    expect(prompt).toContain('**Deliverables**\n\n> - **Route:** `GET /export`');
    expect(prompt).not.toContain('Not shown here');
    expect(prompt.indexOf('## What the repair must keep')).toBeLessThan(
      prompt.indexOf('## What to do'),
    );
  });

  it('is correct for a card without Deliverables', () => {
    const prompt = render(card('It fails.\n\n## Acceptance criteria\n\n- It works.'));
    expect(prompt).toContain('> - It works.');
    expect(prompt).not.toContain('**Deliverables**\n\n');
    expect(prompt).not.toContain('undefined');
  });

  it('names the card when nothing was read, and still says what to keep', () => {
    const prompt = render();
    expect(prompt).toContain('## What the repair must keep');
    expect(prompt).toContain('Not shown here: PROD-1.');
  });
});

describe('the fixing loop after a run', () => {
  it('takes the card from the read that showed the red, and reads its children once', async () => {
    const reads: string[] = [];
    const sent: string[] = [];
    const client = {
      getWorkItem: async (key: string) => {
        reads.push(key);
        const base =
          key === 'PROD-1'
            ? detail('The story.', [{ identifier: 'PROD-2', title: 'Route', status: 'done' }])
            : detail(BODY);
        return { ...base, deliveries: [{ ...pr, ...(failing as object) }] } as never;
      },
    };
    await runCiWatchPhase({
      client,
      key: 'PROD-1',
      title: 'Export',
      agent: { command: 'agent', args: [] } as never,
      cwd: '/w',
      report: () => {},
      wait: async () => {},
      runAgentFn: async ({ prompt }) => {
        sent.push(prompt);
        return { exitCode: 0, signal: null } as never;
      },
    });
    expect(sent).toHaveLength(5);
    for (const prompt of sent) expect(prompt).toContain('### PROD-2 — Route');
    expect(reads.filter((k) => k === 'PROD-2')).toHaveLength(1);
  });
});
