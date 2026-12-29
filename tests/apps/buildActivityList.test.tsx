// @vitest-environment happy-dom
// MOTIR-13751 — the activity list, for a first build's reading and a change run's.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import {
  activityStagesOf,
  BuildActivityList,
} from '@/app/(authed)/apps/_components/BuildActivityList';
import { CHANGE_STAGES } from '@/lib/hosting/changeStageEvents';
import { GENERATION_STAGE_TEXT, GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import { changeReading } from '../helpers/changeReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

const copy = en.apps.activity;
const ENDED = '2026-12-23T10:05:00.000Z';
afterEach(cleanup);

const lines = () =>
  within(screen.getByRole('list', { name: copy.label }))
    .getAllByRole('listitem')
    .map((line) => line.dataset.activity);
const marked = () =>
  [...document.querySelectorAll<HTMLElement>('[data-now]')].map((line) => line.dataset.activity);

describe('the activity list', () => {
  it('draws one catalogue line per stored stage, newest first, for both kinds of run', () => {
    renderWithIntl(<BuildActivityList reading={buildReading(5)} />);
    expect(lines()).toEqual([...GENERATION_STAGES].reverse());
    for (const stage of GENERATION_STAGES) expect(screen.getByText(copy.stage[stage])).toBeTruthy();
    cleanup();
    renderWithIntl(<BuildActivityList reading={changeReading(3)} />);
    expect(lines()).toEqual([...CHANGE_STAGES].reverse());
    for (const stage of CHANGE_STAGES) expect(screen.getByText(copy.stage[stage])).toBeTruthy();
    expect(document.body.textContent).not.toContain('stored English');
  });

  it('reads in the reader’s language, never the stored sentence', () => {
    renderWithIntl(<BuildActivityList reading={buildReading(1)} />, {
      locale: 'zh',
      messages: zh,
    });
    const list = screen.getByRole('list', { name: zh.apps.activity.label });
    expect(list.textContent).toBe(`${zh.apps.activity.now}${zh.apps.activity.stage.reading_idea}`);
    expect(document.body.textContent).not.toContain(GENERATION_STAGE_TEXT.reading_idea);
  });

  it('marks the newest line alone while the run works', () => {
    renderWithIntl(<BuildActivityList reading={buildReading(3)} />);
    expect(marked()).toEqual(['writing_schema']);
    expect(screen.getAllByText(copy.now)).toHaveLength(1);
  });

  it.each([
    ['is paused', { state: 'paused' as const }],
    ['has ended', { state: 'stopped' as const, endedAt: ENDED }],
  ])('keeps the lines and marks none once the run %s', (_label, over) => {
    renderWithIntl(<BuildActivityList reading={buildReading(3, over)} />);
    expect(lines()).toEqual(['writing_schema', 'designing_domain', 'reading_idea']);
    expect(marked()).toEqual([]);
    expect(screen.queryByText(copy.now)).toBeNull();
  });

  it('draws nothing at all before the first event', () => {
    const { container } = renderWithIntl(<BuildActivityList reading={buildReading(0)} />);
    expect(container.querySelector('ul, p')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('keeps one line for a stage a resumed run reported again', () => {
    expect(
      activityStagesOf([
        { sequenceNumber: 1, stage: 'reading_idea' },
        { sequenceNumber: 3, stage: 'writing_schema' },
        { sequenceNumber: 2, stage: 'designing_domain' },
        { sequenceNumber: 4, stage: 'writing_schema' },
      ]),
    ).toEqual(['writing_schema', 'designing_domain', 'reading_idea']);
  });

  it('carries no control', () => {
    renderWithIntl(<BuildActivityList reading={buildReading(2)} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
