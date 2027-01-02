// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { ProjectReleaseDto } from '@/lib/dto/releases';

// The delete question once a release has cards (Story MOTIR-7139 · MOTIR-13922), per
// `design/releases/releases--read-and-delete.mock.html` panels 9 and 10. The question for a
// release without any is in `releases-page.test.tsx`.

const api = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/releases/client', () => ({ releasesClient: api }));

import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { DeleteReleaseDialog } from '@/app/(authed)/releases/_components/DeleteReleaseDialog';

const release = (id: string, version: string, over: Partial<ProjectReleaseDto> = {}) =>
  ({
    id,
    version,
    releaseDate: '2999-03-01',
    description: null,
    stage: 'planned',
    open: true,
    ...over,
  }) as ProjectReleaseDto;
const THIS = release('r1', '1.0');
const TWO = release('r2', '2.0');
const THREE = release('r3', '3.0', { releaseDate: '2999-04-01' });
const LATE = release('r4', '0.5', { releaseDate: '2001-01-01', open: false });
const ok = (data: unknown) => ({ ok: true, data });
const no = (refusal: object) => ({ ok: false, refusal });
const counted = (cards: number) => ok({ progress: { cards } });
const held = () => {
  let settle!: (value: unknown) => void;
  const promise = new Promise((resolve) => (settle = resolve));
  return { promise, settle: (value: unknown) => act(async () => settle(value)) };
};

const done = { onDeleted: vi.fn(async () => {}), onClose: vi.fn() };
async function ask() {
  renderWithIntl(
    <ProjectAccessProvider permissions={['project:administer']}>
      <DeleteReleaseDialog projectKey="APP" release={THIS} {...done} onCloseAutoFocus={() => {}} />
    </ProjectAccessProvider>,
  );
  await act(async () => {});
}
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLButtonElement;
const MOVE = /^Move/;
const OUT = /^Take/;
const picker = () => screen.getByRole('combobox', { name: 'Release' }) as HTMLButtonElement;
async function pick(version: RegExp) {
  await act(async () => void fireEvent.click(picker()));
  await act(async () => void fireEvent.click(screen.getByRole('option', { name: version })));
}
const alerts = () => screen.queryAllByRole('alert').map((el) => el.textContent);
const CONFIRM = 'Delete release';

beforeEach(() => {
  for (const mock of [...Object.values(api), ...Object.values(done)]) mock.mockClear();
  api.list.mockReset().mockResolvedValue(ok([LATE, THIS, TWO, THREE]));
  api.read.mockReset().mockResolvedValue(counted(3));
  api.remove.mockReset().mockResolvedValue(ok(null));
});
afterEach(cleanup);

describe('the question', () => {
  it('deletes nothing until the number is known, and can count again', async () => {
    const count = held();
    api.read.mockReturnValueOnce(count.promise);
    await ask();
    expect(screen.getByRole('status').textContent).toBe('Counting the items in this release…');
    expect(button(CONFIRM).disabled).toBe(true);
    await count.settle(no({ kind: 'failed' }));
    expect(alerts()[0]).toContain("Couldn't count the items in this release.");
    expect(button(CONFIRM).disabled).toBe(true);
    await press('Try again');
    expect(screen.getByText(/are in this release/)).toBeTruthy();
    expect(api.read.mock.calls).toEqual([
      ['APP', 'r1', 1],
      ['APP', 'r1', 1],
    ]);
  });

  it('a release that went meanwhile leaves only Cancel', async () => {
    api.read.mockResolvedValue(no({ kind: 'refused', missingReleaseId: 'r1' }));
    await ask();
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(button('Cancel').disabled).toBe(false);
  });

  it('is today’s with no cards, and sends no choice', async () => {
    api.read.mockResolvedValue(counted(0));
    await ask();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    await press(CONFIRM);
    expect(api.remove).toHaveBeenCalledWith('APP', 'r1', undefined);
    expect(done.onDeleted).toHaveBeenCalled();
    expect(done.onClose).toHaveBeenCalled();
  });

  it('says how many there are, and asks to move them first with no release chosen', async () => {
    await ask();
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            '3 items are in this release. Done items follow your choice too. No item is deleted.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'What happens to the items' })).toBeTruthy();
    expect(radio(MOVE).getAttribute('aria-checked')).toBe('true');
    expect(picker().textContent).toContain('Choose a release');
    expect(button(CONFIRM).disabled).toBe(true);
    await act(async () => void fireEvent.click(picker()));
    const offered = screen.getAllByRole('option').map((el) => el.textContent);
    expect(offered).toHaveLength(2);
    expect(offered[0]).toContain('2.0');
    expect(offered[1]).toContain('3.0');
  });

  it('moves them to the chosen release', async () => {
    await ask();
    await pick(/2\.0/);
    await press(CONFIRM);
    expect(api.remove).toHaveBeenCalledWith('APP', 'r1', 'r2');
  });

  it('takes them out, chosen with the arrow keys', async () => {
    await ask();
    radio(MOVE).focus();
    fireEvent.keyDown(radio(MOVE), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(radio(OUT));
    expect(radio(OUT).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(radio(OUT), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(radio(MOVE));
    fireEvent.keyDown(radio(MOVE), { key: 'a' });
    fireEvent.keyDown(picker(), { key: 'ArrowDown' });
    expect(radio(MOVE).getAttribute('aria-checked')).toBe('true');
    await act(async () => void fireEvent.click(radio(OUT)));
    await press(CONFIRM);
    expect(api.remove).toHaveBeenCalledWith('APP', 'r1', null);
  });

  it('offers only taking out when no other release is open', async () => {
    api.list.mockResolvedValue(ok([LATE, THIS]));
    await ask();
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByText("No other release is open, so the items can't be moved.")).toBeTruthy();
    fireEvent.keyDown(radio(OUT), { key: 'ArrowDown' });
    await press(CONFIRM);
    expect(api.remove).toHaveBeenCalledWith('APP', 'r1', null);
  });

  it('can take them out while the releases are read, and when they can’t be', async () => {
    const list = held();
    api.list.mockReturnValue(list.promise);
    await ask();
    fireEvent.click(radio(OUT));
    expect(button(CONFIRM).disabled).toBe(false);
    await list.settle(no({ kind: 'failed' }));
    expect(radio(MOVE)).toBeTruthy();
    expect(button(CONFIRM).disabled).toBe(false);
  });
});

describe('the delete', () => {
  it('locks the question while it runs', async () => {
    const removal = held();
    api.remove.mockReturnValue(removal.promise);
    await ask();
    await pick(/2\.0/);
    await press(CONFIRM);
    expect(button('Cancel').disabled).toBe(true);
    expect([radio(MOVE).disabled, radio(OUT).disabled, picker().disabled]).toEqual([
      true,
      true,
      true,
    ]);
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(done.onClose).not.toHaveBeenCalled();
    await removal.settle(ok(null));
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(done.onClose).toHaveBeenCalledTimes(1);
  });

  it('that failed keeps the choice and sends it again, or lets another be made', async () => {
    api.remove.mockResolvedValueOnce(no({ kind: 'failed' }));
    await ask();
    await pick(/2\.0/);
    await press(CONFIRM);
    expect(alerts()[0]).toContain("Couldn't delete the release. Nothing was changed.");
    expect(picker().textContent).toContain('2.0');
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    api.remove.mockResolvedValueOnce(no({ kind: 'failed' }));
    await press('Try again');
    expect(api.remove.mock.calls.map((call) => call[2])).toEqual(['r2', 'r2']);
    await act(async () => void fireEvent.click(radio(OUT)));
    expect(alerts()).toEqual([]);
    expect(button(CONFIRM).disabled).toBe(false);
  });

  it('asks when cards came meanwhile', async () => {
    api.read.mockResolvedValue(counted(0));
    api.remove.mockResolvedValueOnce(no({ kind: 'hasCards', cardCount: 1 }));
    await ask();
    await press(CONFIRM);
    expect(alerts()).toEqual([
      'Nothing was deleted. This release got items while this question was open.',
    ]);
    expect(radio(MOVE).textContent).toContain('Move the item to another open release');
    expect(button(CONFIRM).disabled).toBe(true);
    expect(done.onDeleted).not.toHaveBeenCalled();
  });

  it('names the next open release when the chosen one is no longer open', async () => {
    api.remove.mockResolvedValueOnce(
      no({ kind: 'notOpen', code: 'RELEASE_NOT_OPEN', nextOpenRelease: THREE }),
    );
    await ask();
    await pick(/2\.0/);
    api.list.mockResolvedValue(ok([LATE, THIS, THREE]));
    await press(CONFIRM);
    expect(alerts()).toEqual([
      'Nothing was deleted. 2.0 is no longer open, so it takes no items. The next open release is 3.0, on Apr 1, 2999.',
    ]);
    expect(picker().textContent).toContain('Choose a release');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await pick(/3\.0/);
    await press(CONFIRM);
    expect(api.remove).toHaveBeenLastCalledWith('APP', 'r1', 'r3');
  });

  it('leaves only taking out when none is open any more', async () => {
    api.remove.mockResolvedValueOnce(
      no({ kind: 'notOpen', code: 'RELEASE_NOT_OPEN', nextOpenRelease: null }),
    );
    await ask();
    await pick(/2\.0/);
    api.list.mockResolvedValue(ok([THIS]));
    await press(CONFIRM);
    expect(alerts()[0]).toMatch(/^Nothing was deleted\. .*No other release is open\.$/);
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(button(CONFIRM).disabled).toBe(false);
  });

  it.each([
    [
      ok([THIS, THREE]),
      'The release you chose was deleted. The next open release is 3.0, on Apr 1, 2999.',
    ],
    [ok([THIS]), 'The release you chose was deleted. No other release is open.'],
    [no({ kind: 'failed' }), ''],
  ])('says so when the chosen release was deleted', async (list, why) => {
    api.remove.mockResolvedValueOnce(no({ kind: 'refused', missingReleaseId: 'r2' }));
    await ask();
    await pick(/2\.0/);
    api.list.mockResolvedValue(list);
    await press(CONFIRM);
    await waitFor(() => expect(alerts()[0]).toBe(`Nothing was deleted. ${why}`.trim()));
  });

  it('is over when this release went out', async () => {
    api.remove.mockResolvedValueOnce(no({ kind: 'released' }));
    await ask();
    await act(async () => void fireEvent.click(radio(OUT)));
    await press(CONFIRM);
    expect(alerts()).toEqual([
      "This release has already gone out, so it can't be changed or deleted.",
    ]);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(
      within(screen.getByRole('alertdialog')).queryByRole('button', { name: CONFIRM }),
    ).toBeNull();
  });
});
