// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { ReviewedBadge } from '@/components/approvals/ReviewedBadge';
import { ReviewLine } from '@/components/approvals/ReviewLine';
import {
  distinctApprovers,
  reviewedFormOf,
  toApprovalRowReviewDto,
  toCardReviewDto,
  type CardReviewDTO,
  type GithubReviewDTO,
  type GithubReviewMemberDTO,
  type ReviewLineDTO,
} from '@/lib/dto/reviewState';

// THE REVIEWED BADGE COVERS PEOPLE AS WELL AS THE AGENT (MOTIR-13014; `design/github/
// design-notes.md` § 36). One badge in three glyph forms, a hover card with a people section
// per pull request, and a review line whose GitHub segment names the approvers and the number
// GitHub requires — never *Not reviewed by an agent* of an item people reviewed.

vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(cleanup);

const NOW = new Date('2026-11-05T12:00:00.000Z');
const SHA = 'a'.repeat(40);

function member(over: Partial<GithubReviewMemberDTO> & { n?: number } = {}): GithubReviewMemberDTO {
  const { n = 1, ...rest } = over;
  return {
    repo: 'acme/web',
    number: n,
    headSha: SHA,
    approvals: [{ login: 'dana', at: '2026-11-05T11:00:00.000Z' }],
    required: 1,
    requiredState: 'required',
    enough: true,
    ...rest,
  };
}
function github(
  members: GithubReviewMemberDTO[],
  over: Partial<GithubReviewDTO> = {},
): GithubReviewDTO {
  return {
    enough: members.every((m) => m.enough),
    changesRequested: false,
    members,
    reviewers: [],
    ...over,
  };
}
function line(over: Partial<ReviewLineDTO>): ReviewLineDTO {
  return {
    value: 'not_reviewed',
    actor: null,
    reason: null,
    reviewer: null,
    at: null,
    githubApprovals: [],
    lastReviewedVersion: null,
    lastReviewedRef: null,
    command: 'motir review ACME-1',
    github: null,
    reviewedByPeople: false,
    ...over,
  };
}
function lineText() {
  return (document.querySelector('[data-review-line]') as HTMLElement).textContent!;
}
function segment() {
  return document.querySelector('[data-review-github]') as HTMLElement | null;
}

const AGENT = { reviewer: { kind: 'hosted' as const, model: null }, at: '2026-11-05T09:00:00Z' };
function card(over: Partial<CardReviewDTO>): CardReviewDTO {
  return {
    identifier: 'ACME-1',
    marker: null,
    reviewed: null,
    recordRef: null,
    github: null,
    ...over,
  };
}

describe('reviewedFormOf and distinctApprovers', () => {
  it('names the form from what the card carries', () => {
    expect(reviewedFormOf(null)).toBeNull();
    expect(reviewedFormOf(card({}))).toBeNull();
    expect(reviewedFormOf(card({ reviewed: { ...AGENT, commits: [] } }))).toBe('agent');
    expect(reviewedFormOf(card({ github: { byPeople: true, members: [member()] } }))).toBe(
      'people',
    );
    expect(reviewedFormOf(card({ github: { byPeople: false, members: [member()] } }))).toBeNull();
    expect(
      reviewedFormOf(
        card({ reviewed: { ...AGENT, commits: [] }, github: { byPeople: true, members: [] } }),
      ),
    ).toBe('both');
  });

  it('counts each approver once across pull requests', () => {
    const a = member({ n: 1 });
    const b = member({
      n: 2,
      approvals: [
        { login: 'dana', at: '2026-11-05T10:00:00.000Z' },
        { login: 'li', at: '2026-11-05T10:30:00.000Z' },
      ],
    });
    expect(distinctApprovers({ members: [a, b] })).toEqual(['dana', 'li']);
  });
});

describe('toCardReviewDto and toApprovalRowReviewDto', () => {
  const state = (over: Record<string, unknown>) =>
    ({
      identifier: 'ACME-1',
      marker: null,
      reviewed: null,
      recordRef: null,
      reviewedByPeople: false,
      githubReview: github([member()]),
      reviewLine: null,
      ...over,
    }) as never;

  it('a card reviewed by people alone wears the badge and carries its pull requests', () => {
    const dto = toCardReviewDto(state({ reviewedByPeople: true }));
    expect(dto?.reviewed).toBeNull();
    expect(dto?.github?.byPeople).toBe(true);
    expect(dto?.github?.members).toHaveLength(1);
    expect(reviewedFormOf(dto)).toBe('people');
  });

  it('a card nobody reviewed carries no card at all, and an agent-only one no github block', () => {
    expect(toCardReviewDto(state({}))).toBeNull();
    const agent = toCardReviewDto(state({ reviewed: { ...AGENT, commits: [] } }));
    expect(agent?.github?.byPeople).toBe(false);
    expect(reviewedFormOf(agent)).toBe('agent');
  });

  it('a marker alone keeps a card with no badge and no github block', () => {
    const dto = toCardReviewDto(state({ marker: { kind: 'agent_reviewing' } }));
    expect(dto?.github).toBeNull();
    expect(reviewedFormOf(dto)).toBeNull();
  });

  it('the approval row keeps a badge for people alone, and none without a line', () => {
    expect(toApprovalRowReviewDto(state({ reviewedByPeople: true }))).toBeNull();
    const row = toApprovalRowReviewDto(
      state({ reviewedByPeople: true, reviewLine: line({ reviewedByPeople: true }) }),
    );
    expect(reviewedFormOf(row?.badge)).toBe('people');
    const none = toApprovalRowReviewDto(state({ reviewLine: line({}) }));
    expect(none?.badge).toBeNull();
  });
});

describe('ReviewedBadge — three forms', () => {
  it('people alone: one person, named for a screen reader, with the people section only', () => {
    render(<ReviewedBadge review={card({ github: { byPeople: true, members: [member()] } })} />, {
      now: NOW,
    });
    const badge = screen.getByRole('note', {
      name: 'Reviewed by a person on GitHub at the current commits',
    });
    expect(badge.getAttribute('data-reviewed-badge')).toBe('reviewed');
    expect(badge.querySelector('.lucide-user')).toBeTruthy();
    expect(badge.querySelector('.lucide-bot')).toBeNull();
    fireEvent.mouseEnter(badge.parentElement!);
    const hover = screen.getByTestId('reviewed-card');
    expect(hover.textContent).toContain('Approved on GitHub by a person');
    expect(hover.textContent).toContain('acme/web#1');
    expect(hover.textContent).toContain('@dana');
    expect(hover.textContent).toContain('1 approval · 1 required');
    expect(hover.textContent).toContain('GitHub’s own setting');
    expect(hover.textContent).not.toContain('Reviewed by Motir agent');
    expect(hover.textContent).not.toContain('Findings and checklist');
  });

  it('several reviewers across several pull requests: one group each, counted once', () => {
    const second = member({
      n: 2,
      approvals: [
        { login: 'dana', at: '2026-11-05T10:00:00.000Z' },
        { login: 'li', at: '2026-11-05T10:30:00.000Z' },
      ],
      required: 2,
    });
    render(
      <ReviewedBadge review={card({ github: { byPeople: true, members: [member(), second] } })} />,
      { now: NOW },
    );
    expect(
      screen.getByRole('note', { name: 'Reviewed by 2 people on GitHub at the current commits' }),
    ).toBeTruthy();
    fireEvent.mouseEnter(screen.getByRole('note').parentElement!);
    const hover = screen.getByTestId('reviewed-card');
    expect(hover.querySelectorAll('[data-people-pr]')).toHaveLength(2);
    expect(hover.textContent).toContain('Approved on GitHub by 2 people');
    expect(hover.textContent).toContain('@li');
    expect(hover.textContent).toContain('2 approvals · 2 required');
  });

  it('agent beside people: ONE badge naming both, the agent block first', () => {
    render(
      <ReviewedBadge
        review={card({
          reviewed: { ...AGENT, commits: [] },
          recordRef: { kind: 'record', id: 'r1' },
          github: { byPeople: true, members: [member()] },
        })}
      />,
      { now: NOW },
    );
    expect(screen.getAllByRole('note')).toHaveLength(1);
    const badge = screen.getByRole('note', {
      name: 'Reviewed by an agent and a person on GitHub at the current commits',
    });
    expect(badge.querySelector('.lucide-bot')).toBeTruthy();
    expect(badge.querySelector('.lucide-user')).toBeTruthy();
    fireEvent.mouseEnter(badge.parentElement!);
    const hover = screen.getByTestId('reviewed-card');
    expect(hover.textContent).toContain('Reviewed by Motir agent');
    expect(hover.textContent).toContain('@dana');
    expect(screen.getByRole('link', { name: 'Findings and checklist' })).toBeTruthy();
  });

  it('the agent alone looks as before: no people section', () => {
    render(<ReviewedBadge review={card({ reviewed: { ...AGENT, commits: [] } })} />, {
      now: NOW,
    });
    fireEvent.mouseEnter(screen.getByRole('note').parentElement!);
    expect(screen.getByTestId('reviewed-card').querySelector('[data-reviewed-people]')).toBeNull();
    expect(screen.getByRole('note').getAttribute('aria-label')).toBe(
      'Reviewed by an agent at the current commits',
    );
  });

  it('each required-number state reads apart, and several short pull requests are summed', () => {
    const none = member({ n: 3, required: 1, requiredState: 'none', approvals: [], enough: true });
    const unknown = member({
      n: 4,
      requiredState: 'unknown',
      approvals: [],
      enough: false,
    });
    const unreadable = member({
      n: 5,
      requiredState: 'unreadable',
      approvals: [],
      enough: false,
    });
    const short = member({ n: 6, required: 2, enough: false });
    const short2 = member({ n: 7, required: 3, enough: false });
    render(
      <ReviewedBadge
        review={card({
          reviewed: { ...AGENT, commits: [] },
          github: { byPeople: false, members: [none, unknown, unreadable, short, short2] },
        })}
      />,
      { now: NOW },
    );
    fireEvent.mouseEnter(screen.getByRole('note').parentElement!);
    const t = screen.getByTestId('reviewed-card').textContent!;
    expect(t).toContain('GitHub requires no approvals here');
    expect(t).toContain('Required number could not be read from GitHub');
    expect(t).toContain('1 of 2 required · needs 1 more');
    expect(t).toContain('1 of 3 required · needs 2 more');
    expect(t).toContain('GitHub still requires approvals on 4 pull requests');
    expect(t).toContain('No approvals yet');
  });
});

describe('ReviewLine — the GitHub segment', () => {
  it('people alone: the line never says Not reviewed by an agent', () => {
    render(
      <ReviewLine
        line={line({
          reviewedByPeople: true,
          github: github([member()]),
        })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(lineText()).not.toContain('Not reviewed by an agent');
    expect(document.querySelector('[data-review-line="reviewed_by_people"]')).toBeTruthy();
    expect(segment()!.textContent).toContain('Approved on GitHub');
    expect(segment()!.textContent).toContain('@dana');
    expect(segment()!.textContent).toContain('1 of 1 required');
    expect(segment()!.querySelector('.lucide-bot')).toBeNull();
  });

  it('more approvals than required says given and required', () => {
    render(
      <ReviewLine
        line={line({
          reviewedByPeople: true,
          github: github([
            member({
              required: 1,
              approvals: [
                { login: 'dana', at: '2026-11-05T11:00:00.000Z' },
                { login: 'li', at: '2026-11-05T11:10:00.000Z' },
              ],
            }),
          ]),
        })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(segment()!.textContent).toContain('2 given, 1 required');
  });

  it('agent beside people: the agent part, a divider, then the segment', () => {
    render(
      <ReviewLine
        line={line({
          value: 'reviewed_by_agent',
          reviewer: { kind: 'hosted', model: null },
          at: AGENT.at,
          reviewedByPeople: true,
          github: github([member()]),
        })}
        identifier="ACME-1"
        recordRef={{ kind: 'record', id: 'r1' }}
      />,
      { now: NOW },
    );
    expect(lineText()).toContain('Reviewed by agent');
    expect(lineText()).toContain('Approved on GitHub');
  });

  it('missing approvals show given of required and keep the agent part honest', () => {
    render(
      <ReviewLine
        line={line({ github: github([member({ required: 3, enough: false })]) })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(lineText()).toContain('Not reviewed by an agent');
    expect(segment()!.textContent).toContain('1 of 3 approvals on GitHub');
    expect(segment()!.textContent).toContain('@dana');
  });

  it('missing approvals with nobody yet name no one', () => {
    render(
      <ReviewLine
        line={line({ github: github([member({ required: 1, approvals: [], enough: false })]) })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(segment()!.textContent).toContain('0 of 1 approval on GitHub');
    expect(segment()!.textContent).not.toContain('@');
  });

  it.each([
    ['none', [], 'GitHub requires no approvals'],
    ['none', ['dana'], 'none required'],
    ['unknown', [], 'Required approvals unknown'],
    ['unreadable', ['dana'], 'required number could not be read'],
  ] as const)('requires %s with %j given', (state, who, text) => {
    render(
      <ReviewLine
        line={line({
          github: github([
            member({
              requiredState: state,
              enough: state === 'none',
              approvals: who.map((login) => ({ login, at: '2026-11-05T11:00:00.000Z' })),
            }),
          ]),
        })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(segment()!.textContent).toContain(text);
  });

  it('several pull requests: how many are met, the first short, the rest, and who', () => {
    render(
      <ReviewLine
        line={line({
          github: github([
            member({ n: 1 }),
            member({ n: 2, required: 2, enough: false }),
            member({ n: 3, required: 2, enough: false, approvals: [] }),
          ]),
        })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    const t = segment()!.textContent!;
    expect(t).toContain('1 of 3 pull requests approved on GitHub');
    expect(t).toContain('acme/web#2 needs 1 more approval');
    expect(t).toContain('and 1 other pull request');
    expect(t).toContain('@dana');
  });

  it('caps the names — three on a row, four in the frame — then and N more', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((login, i) => ({
      login,
      at: `2026-11-05T11:0${i}:00.000Z`,
    }));
    const g = github([member({ required: 1, approvals: many })]);
    render(
      <ReviewLine
        line={line({ reviewedByPeople: true, github: g })}
        identifier="ACME-1"
        recordRef={null}
      />,
      { now: NOW },
    );
    expect(segment()!.textContent).toContain('and 3 more');
    cleanup();
    render(
      <ReviewLine
        line={line({ reviewedByPeople: true, github: g })}
        identifier="ACME-1"
        recordRef={null}
        size="frame"
      />,
      { now: NOW },
    );
    expect(segment()!.textContent).toContain('and 2 more');
  });

  it('no pull requests draws no segment', () => {
    render(
      <ReviewLine line={line({ github: github([]) })} identifier="ACME-1" recordRef={null} />,
      {
        now: NOW,
      },
    );
    expect(segment()).toBeNull();
    expect(lineText()).toContain('Not reviewed by an agent');
  });
});
