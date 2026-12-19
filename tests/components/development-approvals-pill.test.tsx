// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import { DevelopmentSectionBody } from '@/components/github/DevelopmentSection';
import type { LinkedPullRequestDto } from '@/lib/dto/github';

// THE PULL REQUEST ROW'S APPROVALS PILL (MOTIR-13014; `design/github/design-notes.md` § 36.5):
// *{given} of {required}* — success when met, neutral while short — plus *None required* and
// *Unknown*, so the row says how many approvals GitHub requires beside the CI pill.

afterEach(cleanup);

function pr(over: Partial<LinkedPullRequestDto> = {}): LinkedPullRequestDto {
  return {
    id: 'pr-1',
    title: 'Export button',
    repo: 'acme/web',
    number: 7,
    state: 'open',
    ci: null,
    headSha: null,
    url: 'https://github.com/acme/web/pull/7',
    githubReview: null,
    preview: null,
    readerAccess: null,
    requiredApprovals: { state: 'required', count: 2 },
    baseRef: 'main',
    conflicted: false,
    ...over,
  };
}
const pill = () => screen.queryByTestId('pr-row-approvals');
const draw = (...rows: LinkedPullRequestDto[]) =>
  render(<DevelopmentSectionBody pullRequests={rows} itemIdentifier="ACME-1" />);

describe('the approvals pill on a pull request row', () => {
  it('short of the number: given of required, neutral', () => {
    draw(pr({ githubReview: { state: 'approved', atCurrentHead: true, approvals: 1 } }));
    expect(pill()!.textContent).toBe('1 of 2');
    expect(pill()!.className).not.toContain('success');
  });

  it('no approvals yet reads 0 of required', () => {
    draw(pr());
    expect(pill()!.textContent).toBe('0 of 2');
  });

  it('an approval at an earlier commit counts for nothing', () => {
    draw(pr({ githubReview: { state: 'approved', atCurrentHead: false, approvals: 0 } }));
    expect(pill()!.textContent).toBe('0 of 2');
  });

  it('met: the pill turns success, and a row read before the count counts one', () => {
    draw(pr({ githubReview: { state: 'approved', atCurrentHead: true, approvals: 2 } }));
    expect(pill()!.textContent).toBe('2 of 2');
    const met = pill()!.className;
    cleanup();
    draw(
      pr({
        requiredApprovals: { state: 'required', count: 1 },
        githubReview: { state: 'approved', atCurrentHead: true },
      }),
    );
    expect(pill()!.textContent).toBe('1 of 1');
    expect(pill()!.className).toBe(met);
  });

  it('a change request is not an approval', () => {
    draw(pr({ githubReview: { state: 'changes_requested', atCurrentHead: true } }));
    expect(pill()!.textContent).toBe('0 of 2');
  });

  it('requires none and could not be read are told apart, each with its glyph', () => {
    draw(pr({ requiredApprovals: { state: 'none' } }));
    expect(pill()!.textContent).toBe('None required');
    expect(pill()!.querySelector('.lucide-user')).toBeTruthy();
    cleanup();
    for (const state of ['unreadable', 'unknown'] as const) {
      draw(pr({ requiredApprovals: { state } }));
      expect(pill()!.textContent).toBe('Unknown');
      expect(pill()!.querySelector('.lucide-circle-question-mark')).toBeTruthy();
      cleanup();
    }
  });

  it('one pill per open pull request, and none on a merged one', () => {
    draw(pr({ id: 'a', number: 1 }), pr({ id: 'b', number: 2, state: 'merged' }));
    expect(screen.queryAllByTestId('pr-row-approvals')).toHaveLength(1);
  });
});
