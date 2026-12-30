// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type React from 'react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import en from '@/messages/en.json';
import { DevelopmentSectionBody } from '@/components/github/DevelopmentSection';
import type {
  DevelopmentGateActions,
  DevelopmentGateRead,
} from '@/components/github/DevelopmentGateFrame';
import type { ApprovalGateDTO } from '@/lib/dto/approvalGate';
import type { GateReviewPathDTO, ItemReviewRunDTO, ReviewLineDTO } from '@/lib/dto/reviewState';
import { AWAITING_MERGE_GATE, CORE_PR, GATEWAY_PR, recordDto } from '../helpers/howToTestFixtures';

// THE REVIEW PATH IN THE DEVELOPMENT FRAME (Story MOTIR-10327 · MOTIR-10342;
// `design/github/design-notes.md` § 32.4, § 32.6, § 32.8, mock G1–G7) — the real block,
// with the read model's `reviewPath` handed in as the item page hands it: the review line on
// the awaiting approve-and-merge frame at the current version, the author note for the
// routed author of every pull request, and the gate-off send-back's Sent back band with
// Dismiss the review for the routed person only.

const { refreshSpy } = vi.hoisted(() => ({ refreshSpy: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshSpy }) }));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const CORE_V = `moooon/motir-core#131@${'3f2a91c0'.padEnd(40, '0')}`;
const GATEWAY_V = `moooon/motir-gateway#57@${'aa11bb20'.padEnd(40, '0')}`;
const VERSION = [CORE_V, GATEWAY_V].sort().join(',');
const AWAITING: ApprovalGateDTO = { ...AWAITING_MERGE_GATE, subjectVersion: VERSION };

const NOT_REVIEWED: ReviewLineDTO = {
  value: 'not_reviewed',
  actor: null,
  reason: null,
  reviewer: null,
  at: null,
  githubApprovals: [],
  github: null,
  reviewedByPeople: false,
  lastReviewedVersion: null,
  lastReviewedRef: null,
  command: 'motir review ACME-12',
};

function path(over: Partial<GateReviewPathDTO> = {}): GateReviewPathDTO {
  return {
    identifier: 'ACME-12',
    currentVersion: VERSION,
    line: NOT_REVIEWED,
    recordRef: null,
    viewerIsRouted: false,
    viewerMayDismiss: false,
    sentBack: false,
    authorOfEveryPr: false,
    sentBackRecord: null,
    reviewOn: true,
    itemReviewRun: null,
    ...over,
  };
}

function renderFrame(
  read: Partial<DevelopmentGateRead> & { gate: ApprovalGateDTO },
  reviewDoors?: React.ReactNode,
) {
  return render(
    <DevelopmentSectionBody
      pullRequests={[CORE_PR, GATEWAY_PR]}
      itemIdentifier="ACME-12"
      manualLinkable
      howToTest={recordDto()}
      mergeGate={{
        canDecide: true,
        routedToLabel: 'Mara S.',
        members: [],
        stamp: 'v1.stamp-on-screen',
        ...read,
      }}
      gateActions={
        {
          decide: vi.fn(),
          approveAndMerge: vi.fn(),
          retryMember: vi.fn(),
        } as never as DevelopmentGateActions
      }
      reviewDoors={reviewDoors}
    />,
  );
}

const line = () => document.querySelector('[data-review-line]');
const authorNote = en.approvalGate.reviewPath.authorNote;
const dismiss = en.approvalGate.reviewPath.dismiss;

describe('the review line and the author note', () => {
  it('draws the line on the awaiting frame at the current version, and the note for the routed author', () => {
    renderFrame({
      gate: AWAITING,
      reviewPath: path({ viewerIsRouted: true, authorOfEveryPr: true }),
    });
    expect(line()?.getAttribute('data-review-line')).toBe('not_reviewed');
    expect(screen.getByRole('note').textContent).toContain(authorNote.title);
  });

  it('no note when the reader is not the routed person, or not the author of every pull request', () => {
    renderFrame({ gate: AWAITING, reviewPath: path({ authorOfEveryPr: true }) });
    expect(line()).not.toBeNull();
    expect(screen.queryByText(authorNote.title)).toBeNull();
    cleanup();
    renderFrame({ gate: AWAITING, reviewPath: path({ viewerIsRouted: true }) });
    expect(screen.queryByText(authorNote.title)).toBeNull();
  });

  it('no line when the gate is about another version, or there is no review path', () => {
    renderFrame({ gate: AWAITING, reviewPath: path({ currentVersion: 'moooon/x#1@b' }) });
    expect(line()).toBeNull();
    cleanup();
    renderFrame({ gate: AWAITING });
    expect(line()).toBeNull();
  });
});

describe('the gate-off send-back and Dismiss the review', () => {
  const SENT_BACK = path({
    viewerIsRouted: true,
    viewerMayDismiss: true,
    sentBack: true,
    sentBackRecord: {
      recordId: 'rec-1',
      findingsMd: '- `lib/export.ts:12` drops the header row.',
      at: '2026-11-05T10:00:00.000Z',
    },
  });
  const WITHDRAWN: ApprovalGateDTO = { ...AWAITING, state: 'superseded' };

  it('draws the Sent back band from the record, and Dismiss for the routed person', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderFrame({ gate: WITHDRAWN, reviewPath: SENT_BACK });
    expect(screen.getByText('drops the header row.', { exact: false })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: dismiss.button }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Out of scope.' } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/work-items/ACME-12/review-dismissal',
      expect.objectContaining({
        body: JSON.stringify({ subjectVersion: VERSION, reason: 'Out of scope.' }),
      }),
    );
    // The page re-reads; the control is gone until the read lands.
    await waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });

  it('a reader who is not the routed person sees the band and no Dismiss', () => {
    renderFrame({
      gate: WITHDRAWN,
      reviewPath: { ...SENT_BACK, viewerIsRouted: false, viewerMayDismiss: false },
    });
    expect(screen.getByText('drops the header row.', { exact: false })).toBeTruthy();
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });
});

// ── A STORY RUN'S ACCEPTANCE LEADING THE FRAME (Bug MOTIR-10533) ────────────────────────
//
// While the acceptance awaits beside the merge question it LEADS the frame, and its press
// merges the same set — so the line draws there too, compared against the MERGE gate's
// version (`mergeSubjectVersion`, the members the press merges), never the acceptance gate's
// own `subjectVersion`, which names its recording.

describe('the review line on a story run’s acceptance frame (MOTIR-10533)', () => {
  const RECORDING = 'acceptance-evidence-7';
  const ACCEPTANCE: ApprovalGateDTO = {
    ...AWAITING_MERGE_GATE,
    id: 'gate-acceptance-1',
    kind: 'acceptance_result',
    subjectId: RECORDING,
    subjectVersion: RECORDING,
  };

  it.each([
    ['not_reviewed', NOT_REVIEWED],
    [
      'reviewed_by_agent',
      {
        ...NOT_REVIEWED,
        value: 'reviewed_by_agent',
        command: null,
        reviewer: { kind: 'hosted', model: null },
        at: '2026-11-05T10:00:00.000Z',
      },
    ],
    [
      'review_skipped',
      {
        ...NOT_REVIEWED,
        value: 'review_skipped',
        command: null,
        actor: { id: 'user-2', name: 'Mara S.' },
        reason: 'Docs only.',
      },
    ],
    [
      'review_dismissed',
      {
        ...NOT_REVIEWED,
        value: 'review_dismissed',
        command: null,
        actor: { id: 'user-2', name: 'Mara S.' },
        reason: 'Out of scope.',
      },
    ],
  ] as [string, ReviewLineDTO][])(
    'draws the %s line at the merge gate’s version',
    (value, reviewLine) => {
      renderFrame({
        gate: ACCEPTANCE,
        mergeSubjectVersion: VERSION,
        reviewPath: path({ line: reviewLine }),
      });
      expect(line()?.getAttribute('data-review-line')).toBe(value);
    },
  );

  it('offers the copyable command, and the author note for the routed author', () => {
    renderFrame({
      gate: ACCEPTANCE,
      mergeSubjectVersion: VERSION,
      reviewPath: path({ viewerIsRouted: true, authorOfEveryPr: true }),
    });
    expect(
      screen.getByRole('button', {
        name: en.approvalGate.reviewPath.command.copy.replace('{key}', 'ACME-12'),
      }),
    ).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain(authorNote.title);
  });

  it('never compares against the acceptance gate’s own version — the recording', () => {
    // The read model's version happens to be the recording's: still the wrong commits.
    renderFrame({
      gate: ACCEPTANCE,
      mergeSubjectVersion: VERSION,
      reviewPath: path({ currentVersion: RECORDING }),
    });
    expect(line()).toBeNull();
    cleanup();
    // No merge question beside it: no set to compare against, so no line in the frame.
    renderFrame({ gate: ACCEPTANCE, reviewPath: path() });
    expect(line()).toBeNull();
  });

  it('no line when the story has no delivery set, or once the acceptance is decided', () => {
    renderFrame({
      gate: ACCEPTANCE,
      mergeSubjectVersion: VERSION,
      reviewPath: path({ currentVersion: null, line: null }),
    });
    expect(line()).toBeNull();
    cleanup();
    renderFrame({
      gate: { ...ACCEPTANCE, state: 'approved', decidedAt: '2026-11-05T11:00:00.000Z' },
      mergeSubjectVersion: VERSION,
      reviewPath: path(),
    });
    expect(line()).toBeNull();
  });

  it('draws the gate-off send-back with Dismiss on the acceptance frame too', () => {
    renderFrame({
      gate: ACCEPTANCE,
      mergeSubjectVersion: VERSION,
      reviewPath: path({
        viewerIsRouted: true,
        viewerMayDismiss: true,
        line: null,
        sentBackRecord: {
          recordId: 'rec-1',
          findingsMd: '- `lib/export.ts:12` drops the header row.',
          at: '2026-11-05T10:00:00.000Z',
        },
      }),
    });
    expect(screen.getByText('drops the header row.', { exact: false })).toBeTruthy();
    expect(screen.getByRole('button', { name: dismiss.button })).toBeTruthy();
  });

  it('a design gate leading the frame draws no line', () => {
    renderFrame({
      gate: { ...ACCEPTANCE, kind: 'design_result', subjectVersion: 'abc1234' },
      mergeSubjectVersion: VERSION,
      reviewPath: path(),
    });
    expect(line()).toBeNull();
  });
});

describe('the review doors with review off (MOTIR-11948; § 33.4 Panels 4f, 4c–4e)', () => {
  const doorsCopy = en.approvalGate.agentReview.doors;
  const DOORS = <div data-testid="stub-doors">the doors</div>;
  const off = (over: Partial<GateReviewPathDTO> = {}) =>
    path({ reviewOn: false, viewerIsRouted: true, ...over });
  const RUN: ItemReviewRunDTO = {
    dispatchRunId: 'run-9',
    origin: 'hosted',
    label: 'motir review · 2026-11-20 10:00 UTC',
    startedAt: '2026-11-20T10:00:00.000Z',
    agentName: null,
    byViewer: false,
    state: 'in_flight',
    reason: null,
  };
  const band = () => screen.getByTestId('agent-review-band');

  it('no review at these commits: the doors take the review line’s place, under the off lead', () => {
    renderFrame({ gate: AWAITING, reviewPath: off() }, DOORS);
    expect(band().dataset.state).toBe('review-off');
    expect(screen.getByText(doorsCopy.leadOff)).toBeTruthy();
    expect(screen.getByTestId('stub-doors')).toBeTruthy();
    expect(line()).toBeNull();
    expect(screen.queryByText(authorNote.title)).toBeNull();
  });

  it('the routed author of every pull request keeps the author note under the doors', () => {
    renderFrame({ gate: AWAITING, reviewPath: off({ authorOfEveryPr: true }) }, DOORS);
    expect(band().dataset.state).toBe('review-off');
    expect(line()).toBeNull();
    expect(screen.getByRole('note').textContent).toContain(authorNote.title);
  });

  it('a reader not routed keeps the shipped review line, with no doors', () => {
    renderFrame({ gate: AWAITING, reviewPath: off({ viewerIsRouted: false }) }, DOORS);
    expect(screen.queryByTestId('stub-doors')).toBeNull();
    expect(line()?.getAttribute('data-review-line')).toBe('not_reviewed');
  });

  it('a hosted review in flight draws Reviewing, and no doors', () => {
    renderFrame({ gate: AWAITING, reviewPath: off({ itemReviewRun: RUN }) }, DOORS);
    expect(band().dataset.state).toBe('reviewing');
    expect(screen.queryByTestId('stub-doors')).toBeNull();
  });

  it('an own-agent review in flight draws Reviewing in {agent}', () => {
    renderFrame(
      {
        gate: AWAITING,
        reviewPath: off({
          itemReviewRun: { ...RUN, origin: 'instance', agentName: 'yue-laptop', byViewer: true },
        }),
      },
      DOORS,
    );
    expect(band().dataset.state).toBe('own-reviewing');
    expect(band().textContent).toContain('Reviewing in yue-laptop');
  });

  it('a review run with the motir review skill draws Reviewing in its harness (MOTIR-13771)', () => {
    renderFrame(
      {
        gate: AWAITING,
        reviewPath: off({
          itemReviewRun: { ...RUN, origin: 'local', agentName: 'Claude Code', byViewer: true },
        }),
      },
      DOORS,
    );
    expect(band().dataset.state).toBe('own-reviewing');
    expect(band().textContent).toContain('Reviewing in Claude Code');
    expect(screen.queryByTestId('stub-doors')).toBeNull();
  });

  it('a review that ended with no verdict: the reason, then the doors again', () => {
    renderFrame(
      {
        gate: AWAITING,
        reviewPath: off({
          itemReviewRun: { ...RUN, state: 'could_not_run', reason: 'no_verdict' },
        }),
      },
      DOORS,
    );
    expect(band().dataset.state).toBe('could-not-run');
    expect(screen.getByText(doorsCopy.leadAgain)).toBeTruthy();
    expect(screen.getByTestId('stub-doors')).toBeTruthy();
  });

  it('…and for a reader not routed, the reason alone', () => {
    renderFrame(
      {
        gate: AWAITING,
        reviewPath: off({
          viewerIsRouted: false,
          itemReviewRun: { ...RUN, state: 'could_not_run', reason: 'no_verdict' },
        }),
      },
      DOORS,
    );
    expect(band().dataset.state).toBe('could-not-run');
    expect(screen.queryByTestId('stub-doors')).toBeNull();
  });

  it('review on, or no doors handed in: the shipped review line', () => {
    renderFrame({ gate: AWAITING, reviewPath: off({ reviewOn: true }) }, DOORS);
    expect(line()).not.toBeNull();
    expect(screen.queryByTestId('stub-doors')).toBeNull();
    cleanup();
    renderFrame({ gate: AWAITING, reviewPath: off() });
    expect(line()).not.toBeNull();
  });
});

// ── DISMISS THE REVIEW WITH REVIEW ON (MOTIR-12999; § 46, mock D1) ──────────────────────
//
// With Review on the send-back is the DECIDED `agent_review` gate the frame leads with, not a
// record, so the control draws from the gate's own version — and only while that is the
// card's current one and a send-back stands there, for a reader the server named.

describe('Dismiss the review under the Sent back band with Review on', () => {
  const GATE_SENT_BACK: ApprovalGateDTO = {
    ...AWAITING,
    kind: 'agent_review',
    state: 'changes_requested',
    noteMd: '- `lib/export.ts:12` drops the header row.',
    decidedAt: '2026-11-05T10:00:00.000Z',
    decidedUnderAuthority: 'review_agent',
  };
  const ON = path({ reviewOn: true, sentBack: true, viewerMayDismiss: true });

  it('draws it with the Review-on line, and submits at the gate’s own version', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderFrame({ gate: GATE_SENT_BACK, reviewPath: ON });
    expect(screen.getByText('drops the header row.', { exact: false })).toBeTruthy();
    expect(screen.getByText(dismiss.toFixNoteOn)).toBeTruthy();
    expect(screen.queryByText(dismiss.toFixNote)).toBeNull();
    // Never beside Continue without the review (an awaiting gate's override).
    expect(screen.queryByRole('button', { name: /continue without the review/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: dismiss.button }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Out of scope.' } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/work-items/ACME-12/review-dismissal',
      expect.objectContaining({
        body: JSON.stringify({ subjectVersion: VERSION, reason: 'Out of scope.' }),
      }),
    );
    await waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });

  it('a reader who may edit but may not dismiss sees the band and no control', () => {
    renderFrame({ gate: GATE_SENT_BACK, reviewPath: { ...ON, viewerMayDismiss: false } });
    expect(screen.getByText('drops the header row.', { exact: false })).toBeTruthy();
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });

  it('is absent once the review is dismissed (no send-back stands)', () => {
    renderFrame({ gate: GATE_SENT_BACK, reviewPath: { ...ON, sentBack: false } });
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });

  it('is absent when new commits arrived — the gate is about older commits', () => {
    renderFrame({
      gate: GATE_SENT_BACK,
      reviewPath: { ...ON, currentVersion: 'moooon/x#1@b' },
    });
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });

  it('is absent while the review awaits its verdict — that gate offers Continue without the review instead', () => {
    renderFrame({
      gate: { ...GATE_SENT_BACK, state: 'awaiting', decidedAt: null, noteMd: null },
      reviewPath: ON,
    });
    expect(screen.queryByTestId('dismiss-review')).toBeNull();
  });
});
