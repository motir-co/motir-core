// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import zh from '@/messages/zh.json';
import { activityRows } from '@/lib/activity/entryRows';
import type { ActivityEntryDto, ActivityEntryPartDto } from '@/lib/dto/activity';

// How a card's History words its Release (Story MOTIR-7139 · MOTIR-13924), per
// `design/releases/releases--read-and-delete.mock.html`, the History entries.

const { ActivityEntryRow } =
  await import('@/app/(authed)/items/[key]/_components/ActivityEntryRow');

afterEach(() => cleanup());

const none = { type: 'none' as const };
const text = (value: string | null) => (value ? { type: 'text' as const, text: value } : none);
const release = (
  from: string | null,
  to: string | null,
  withParent?: true,
): ActivityEntryPartDto => ({
  kind: 'field',
  field: 'release',
  from: text(from),
  to: text(to),
  ...(withParent ? { withParent } : {}),
});
const PARENT: ActivityEntryPartDto = {
  kind: 'field',
  field: 'releaseAddedWith',
  from: none,
  to: { type: 'issue', workItemId: 'story-id', identifier: 'APP-1' },
};

function rows(parts: ActivityEntryPartDto[], messages?: Record<string, unknown>) {
  const entry: ActivityEntryDto = {
    id: 'rev-1',
    workItemId: 'wi-1',
    changeKind: 'updated',
    changedAt: new Date().toISOString(),
    actor: { userId: 'u-1', name: 'Ana Lima', image: null },
    parts,
  };
  const { container } = renderWithIntl(
    <>
      {activityRows(parts).map((part, index) => (
        <article key={index}>
          <ActivityEntryRow entry={entry} part={part} statusCategories={{}} />
        </article>
      ))}
    </>,
    messages ? { messages, locale: 'zh' } : {},
  );
  return [...container.querySelectorAll('article')].map((row) => [
    row.querySelector('p')!.firstChild!.parentElement!.textContent!.replace(/ (now|现在).*$/, ''),
    row.querySelector('p')!.nextElementSibling?.textContent ?? null,
  ]);
}

describe('a Release in the History', () => {
  it('reads as any other field when it is set, changed or cleared', () => {
    expect(rows([release(null, '1.0')])).toEqual([['Ana Lima changed the Release', 'None→1.0']]);
    cleanup();
    expect(rows([release('1.0', '2.0')])).toEqual([['Ana Lima changed the Release', '1.0→2.0']]);
    cleanup();
    expect(rows([release('1.0', null)])).toEqual([['Ana Lima changed the Release', '1.0→None']]);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('names the parent it was added with as a link, in one row, and never the version', () => {
    expect(rows([release(null, '1.0', true), PARENT])).toEqual([
      ['Ana Lima changed the Release together with APP-1', 'None→1.0'],
    ]);
    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/items/APP-1']);
  });

  it('says "its parent" when the parent cannot be shown', () => {
    expect(rows([release('1.0', '2.0', true)])).toEqual([
      ['Ana Lima changed the Release together with its parent', '1.0→2.0'],
    ]);
  });

  it('is one row with the creation of a card that started in its parent’s release', () => {
    expect(rows([{ kind: 'created' }, release(null, '1.0', true), PARENT])).toEqual([
      ['Ana Lima created the work item in the Release of its parent APP-1', 'None→1.0'],
    ]);
    cleanup();
    expect(rows([{ kind: 'created' }, release(null, '1.0', true)])).toEqual([
      ['Ana Lima created the work item in the Release of its parent', 'None→1.0'],
    ]);
  });

  it('leaves every other part a row of its own', () => {
    const title: ActivityEntryPartDto = {
      kind: 'field',
      field: 'title',
      from: text('A'),
      to: text('B'),
    };
    expect(rows([title, release(null, '1.0', true), PARENT])).toEqual([
      ['Ana Lima changed the Title', 'A→B'],
      ['Ana Lima changed the Release together with APP-1', 'None→1.0'],
    ]);
    cleanup();
    expect(rows([{ kind: 'created' }])).toEqual([['Ana Lima created the work item', null]]);
  });

  it('reads in zh', () => {
    const [[said]] = rows([release(null, '1.0', true), PARENT], zh as Record<string, unknown>) as [
      [string],
    ];
    expect(said).toContain('Ana Lima随APP-1一起更改了发布');
  });
});
