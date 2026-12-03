// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import {
  doorModelOf,
  HostedModelsProvider,
  useHostedDoorModel,
  useHostedModels,
  type HostedDoorModel,
  type HostedModelsValue,
} from '@/components/hosted/HostedModelsProvider';
import { ContinueHostedControl } from '@/components/hosted/ContinueHostedControl';
import { FixHostedControl } from '@/components/hosted/FixHostedControl';
import { ReviewHostedRow, useReviewWithMotirAgent } from '@/components/github/ReviewHostedDoor';
import {
  preselectFrom,
  provenanceOf,
  readCardResolutions,
  type HostedModelsState,
  type HostedResolvedModel,
} from '@/components/hosted/hostedModels';

// REVIEW, CONTINUE AND FIX OPEN ON THE AI-MODEL SETTINGS (Bug MOTIR-12500). Each door
// registers its card with the page's `HostedModelsProvider`, which reads every registered
// card's resolutions in one `GET /api/hosted-runs/models/resolved`: Continue and Fix open
// on the card's difficulty model, Review on the Review agent model, each with the line
// naming where it came from — on a keyless list surface (the Workbench) exactly as on the
// item page. An untouched press sends what the door shows; a hand pick still wins.

type Handler = (url: string, init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Handler> = {};
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`;
  const handler = routes[key];
  if (!handler) return new Response(null, { status: 500 });
  const { status, body } = handler(url, init);
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
});
const calls = (key: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) => `${init?.method ?? 'GET'} ${String(input).split('?')[0]}` === key,
  );
const bodyOf = (call: unknown[]) =>
  JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;

const MODELS = 'GET /api/hosted-runs/models';
const RESOLVED = 'GET /api/hosted-runs/models/resolved';
const LIST = [
  { id: 'claude-sonnet-5-5', provider: 'anthropic' },
  { id: 'claude-opus-5-5', provider: 'anthropic' },
  { id: 'claude-fable-5-2', provider: 'anthropic' },
];
const DEFAULT = 'claude-opus-5-5';

function level(over: Partial<HostedResolvedModel> = {}): HostedResolvedModel {
  return {
    model: 'claude-sonnet-5-5',
    source: 'org_level',
    difficulty: 'medium',
    fromLeaves: false,
    design: false,
    ...over,
  };
}

/** The wire answer for each card, keyed as the route keys them. */
let cards: Record<string, unknown> = {};

beforeEach(() => {
  fetchMock.mockClear();
  cards = {
    'ACME-1': {
      resolved: level(),
      review: { model: 'claude-fable-5-2', source: 'org_review' },
    },
    'ACME-2': {
      resolved: level({ model: 'claude-fable-5-2', source: 'override', difficulty: 'high' }),
      review: { model: 'claude-sonnet-5-5', source: 'platform_review' },
    },
  };
  routes = {
    [MODELS]: () => ({ status: 200, body: { models: LIST, default: DEFAULT } }),
    [RESOLVED]: (url) => {
      const keys = new URL(url, 'http://x').searchParams.get('cards')!.split(',');
      return {
        status: 200,
        body: { cards: Object.fromEntries(keys.filter((k) => cards[k]).map((k) => [k, cards[k]])) },
      };
    },
    'POST /api/work-items/ACME-1/hosted-runs': () => ({
      status: 201,
      body: { dispatchRunId: 'r' },
    }),
    'POST /api/work-items/ACME-2/hosted-runs': () => ({
      status: 201,
      body: { dispatchRunId: 'r' },
    }),
    'POST /api/work-items/ACME-1/review-with-motir-agent': () => ({
      status: 201,
      body: { dispatchRunId: 'r' },
    }),
  };
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ReviewDoor({ itemKey }: { itemKey: string }) {
  const press = useReviewWithMotirAgent(itemKey);
  return (
    <ReviewHostedRow
      itemKey={itemKey}
      starting={press.starting}
      onPress={() => void press.start()}
      refused={false}
    />
  );
}

async function pick(row: HTMLElement, id: string) {
  await act(async () => {
    fireEvent.click(within(row).getByRole('combobox'));
  });
  const option = screen
    .getAllByRole('option')
    .find((o) => o.textContent?.startsWith(id) && !o.textContent.startsWith(`${id}-`));
  await act(async () => {
    fireEvent.click(option!);
  });
}

describe('MOTIR-12500 — the hosted doors open on the AI-model settings', () => {
  /** What the probes last read — written by the probe components below. */
  const seen: {
    hosted: HostedModelsValue | null;
    door: (HostedDoorModel & { setChosen: (id: string) => void }) | null;
  } = {
    hosted: null,
    door: null,
  };
  function Probe() {
    const value = useHostedModels();
    useEffect(() => {
      seen.hosted = value;
    });
    return null;
  }
  function FixDoorProbe() {
    const value = useHostedDoorModel('fix', 'ACME-1');
    useEffect(() => {
      seen.door = value;
    });
    return null;
  }

  describe('Review with Motir agent — the Review agent model (criterion 1)', () => {
    it('on a keyless list surface, preselects the org review model and names it', async () => {
      render(
        <HostedModelsProvider>
          <ReviewDoor itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const row = screen.getByTestId('review-hosted-door');
      expect(within(row).getByRole('combobox').textContent).toContain('claude-fable-5-2');
      expect(within(row).getByTestId('hosted-model-provenance').textContent).toBe(
        'Organisation review-agent model: a review',
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('review-with-motir-agent'));
      });
      expect(
        calls('POST /api/work-items/ACME-1/review-with-motir-agent').map(bodyOf)[0],
      ).toMatchObject({ model: 'claude-fable-5-2' });
    });

    it('names the platform review model when that is what won', async () => {
      routes['POST /api/work-items/ACME-2/review-with-motir-agent'] = () => ({
        status: 201,
        body: {},
      });
      render(
        <HostedModelsProvider>
          <ReviewDoor itemKey="ACME-2" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      expect(screen.getByTestId('hosted-model-provenance').textContent).toBe(
        'Review-agent model: a review',
      );
    });

    it('on the item page it is the review model, not the card’s difficulty model Run hosted opens on', async () => {
      routes[MODELS] = () => ({
        status: 200,
        body: { models: LIST, default: DEFAULT, resolved: level() },
      });
      render(
        <HostedModelsProvider workItemKey="ACME-1">
          <Probe />
          <ReviewDoor itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      expect(seen.hosted!.selectedModel).toBe('claude-sonnet-5-5');
      expect(
        within(screen.getByTestId('review-hosted-door')).getByRole('combobox').textContent,
      ).toContain('claude-fable-5-2');
    });
  });

  describe('Continue on the Motir agent — the difficulty model (criterion 2)', () => {
    it('on a keyless list surface, preselects the continued card’s difficulty model', async () => {
      render(
        <HostedModelsProvider>
          <ContinueHostedControl continueTarget="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const row = screen.getByTestId('continue-hosted-door');
      expect(within(row).getByRole('combobox').textContent).toContain('claude-sonnet-5-5');
      expect(within(row).getByTestId('hosted-model-provenance').textContent).toBe(
        'Organisation default for Medium',
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('continue-hosted'));
      });
      expect(calls('POST /api/work-items/ACME-1/hosted-runs').map(bodyOf)[0]).toMatchObject({
        model: 'claude-sonnet-5-5',
        mode: 'continue',
      });
    });

    it('a continue of the parent’s run opens on the PARENT’s resolution', async () => {
      render(
        <HostedModelsProvider workItemKey="ACME-9">
          <ContinueHostedControl continueTarget="ACME-2" itemKey="ACME-9" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      expect(String(calls(RESOLVED)[0]![0])).toBe('/api/hosted-runs/models/resolved?cards=ACME-2');
      expect(screen.getByTestId('hosted-model-provenance').textContent).toBe(
        'Project override for High',
      );
    });
  });

  describe('Fix on the Motir agent — every surface (criterion 3)', () => {
    it('on a keyless provider (the To fix banner, the Workbench line) opens on the difficulty model', async () => {
      render(
        <HostedModelsProvider>
          <FixHostedControl itemKey="ACME-2" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const row = screen.getByTestId('fix-hosted-door');
      expect(within(row).getByRole('combobox').textContent).toContain('claude-fable-5-2');
      expect(within(row).getByTestId('hosted-model-provenance').textContent).toBe(
        'Project override for High',
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId('fix-hosted'));
      });
      expect(calls('POST /api/work-items/ACME-2/hosted-runs').map(bodyOf)[0]).toMatchObject({
        model: 'claude-fable-5-2',
        mode: 'fix',
      });
    });
  });

  describe('a hand pick still wins (criterion 5)', () => {
    it('a picked model is shown and sent, and the line goes', async () => {
      render(
        <HostedModelsProvider>
          <FixHostedControl itemKey="ACME-2" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const row = screen.getByTestId('fix-hosted-door');
      await pick(row, 'claude-sonnet-5-5');
      expect(screen.queryByTestId('hosted-model-provenance')).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByTestId('fix-hosted'));
      });
      expect(calls('POST /api/work-items/ACME-2/hosted-runs').map(bodyOf)[0]).toMatchObject({
        model: 'claude-sonnet-5-5',
      });
    });

    it('a pick belongs to its own door: the other rows and Run hosted keep theirs', async () => {
      render(
        <HostedModelsProvider>
          <Probe />
          <FixHostedControl itemKey="ACME-1" />
          <FixHostedControl itemKey="ACME-2" />
          <ReviewDoor itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const [first, second] = screen.getAllByTestId('fix-hosted-door');
      await pick(first!, 'claude-opus-5-5');
      expect(within(first!).getByRole('combobox').textContent).toContain('claude-opus-5-5');
      // The other Fix row still opens on ITS card's model, with its line.
      expect(within(second!).getByRole('combobox').textContent).toContain('claude-fable-5-2');
      expect(within(second!).getByTestId('hosted-model-provenance')).toBeTruthy();
      // The same card's Review door is a door of its own.
      const reviewRow = screen.getByTestId('review-hosted-door');
      expect(within(reviewRow).getByRole('combobox').textContent).toContain('claude-fable-5-2');
      // Run hosted's slot is untouched.
      expect(seen.hosted!.chosen).toBeNull();
      expect(seen.hosted!.doorChoices).toEqual({ 'fix:ACME-1': 'claude-opus-5-5' });
      await act(async () => {
        fireEvent.click(within(second!).getByTestId('fix-hosted'));
      });
      expect(calls('POST /api/work-items/ACME-2/hosted-runs').map(bodyOf)[0]).toMatchObject({
        model: 'claude-fable-5-2',
      });
    });

    it('a door pick the new list drops falls back to that door’s preselection', async () => {
      render(
        <HostedModelsProvider>
          <Probe />
          <FixHostedControl itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      await pick(screen.getByTestId('fix-hosted-door'), 'claude-opus-5-5');
      routes[MODELS] = () => ({
        status: 200,
        body: { models: LIST.filter((m) => m.id !== 'claude-opus-5-5'), default: null },
      });
      await act(async () => seen.hosted!.reloadModels());
      await act(async () => {});
      expect(seen.hosted!.doorChoices).toEqual({});
      expect(
        within(screen.getByTestId('fix-hosted-door')).getByRole('combobox').textContent,
      ).toContain('claude-sonnet-5-5');
    });
  });

  describe('the resolutions read', () => {
    it('many doors ask ONCE, and a door mounted later asks for its own card alone', async () => {
      function Page() {
        const [more, setMore] = useState(false);
        return (
          <HostedModelsProvider>
            <FixHostedControl itemKey="ACME-1" />
            <ReviewDoor itemKey="ACME-1" />
            <ContinueHostedControl continueTarget="ACME-2" />
            {more ? <FixHostedControl itemKey="ACME-3" /> : null}
            <button type="button" onClick={() => setMore(true)}>
              more
            </button>
          </HostedModelsProvider>
        );
      }
      render(<Page />);
      await act(async () => {});
      expect(calls(RESOLVED).map(([u]) => String(u))).toEqual([
        '/api/hosted-runs/models/resolved?cards=ACME-1,ACME-2',
      ]);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'more' }));
      });
      expect(calls(RESOLVED).map(([u]) => String(u))).toEqual([
        '/api/hosted-runs/models/resolved?cards=ACME-1,ACME-2',
        '/api/hosted-runs/models/resolved?cards=ACME-3',
      ]);
      expect(calls(MODELS)).toHaveLength(1);
    });

    it('a door reads loading — its button off — until its card answers, and a pick does not wait', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input).startsWith('/api/hosted-runs/models/resolved')) await held;
        return answer(input, init);
      });
      render(
        <HostedModelsProvider>
          <Probe />
          <FixDoorProbe />
          <FixHostedControl itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      expect(seen.door!.models).toEqual({ state: 'loading' });
      expect(seen.door!.selectedModel).toBeNull();
      expect((screen.getByTestId('fix-hosted') as HTMLButtonElement).disabled).toBe(true);
      await act(async () => seen.door!.setChosen('claude-fable-5-2'));
      expect(seen.door!.selectedModel).toBe('claude-fable-5-2');
      await act(async () => release());
      expect(seen.door!.selectedModel).toBe('claude-fable-5-2');
      fetchMock.mockImplementation(answer);
    });

    it('a failed read leaves each door on the list’s own preselection, with no line', async () => {
      routes[RESOLVED] = () => ({ status: 503, body: { code: 'hosted_models_unavailable' } });
      render(
        <HostedModelsProvider>
          <FixHostedControl itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      const row = screen.getByTestId('fix-hosted-door');
      expect(within(row).getByRole('combobox').textContent).toContain(DEFAULT);
      expect(screen.queryByTestId('hosted-model-provenance')).toBeNull();
      expect((screen.getByTestId('fix-hosted') as HTMLButtonElement).disabled).toBe(false);
    });

    it('a reload re-reads every registered card, and a read that lost to it is dropped', async () => {
      render(
        <HostedModelsProvider>
          <Probe />
          <FixHostedControl itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      expect(calls(RESOLVED)).toHaveLength(1);
      cards['ACME-1'] = { resolved: level({ model: 'claude-fable-5-2' }), review: null };
      await act(async () => seen.hosted!.reloadModels());
      expect(calls(RESOLVED)).toHaveLength(2);
      expect(seen.hosted!.cards['ACME-1']!.resolved!.model).toBe('claude-fable-5-2');
    });

    it('a resolution that arrives after a reset is not kept', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      const answer = fetchMock.getMockImplementation()!;
      let first = true;
      fetchMock.mockImplementation(async (input, init) => {
        if (first && String(input).startsWith('/api/hosted-runs/models/resolved')) {
          first = false;
          await held;
        }
        return answer(input, init);
      });
      render(
        <HostedModelsProvider>
          <Probe />
          <FixHostedControl itemKey="ACME-1" />
        </HostedModelsProvider>,
      );
      await act(async () => {});
      cards['ACME-1'] = { resolved: level({ model: 'claude-fable-5-2' }), review: null };
      await act(async () => seen.hosted!.reloadModels());
      expect(seen.hosted!.cards['ACME-1']!.resolved!.model).toBe('claude-fable-5-2');
      cards['ACME-1'] = { resolved: level({ model: 'claude-opus-5-5' }), review: null };
      await act(async () => release());
      expect(seen.hosted!.cards['ACME-1']!.resolved!.model).toBe('claude-fable-5-2');
      fetchMock.mockImplementation(answer);
    });
  });

  describe('readCardResolutions — the wire', () => {
    it('parses each card, upper-case keyed, and a malformed or missing entry as null', async () => {
      cards['ACME-3'] = { resolved: { model: 7 }, review: { model: 'x', source: 'guess' } };
      cards['ACME-4'] = { resolved: null, review: { model: 'x', source: 'project_review' } };
      expect(await readCardResolutions(['ACME-1', 'ACME-3', 'ACME-4', 'ACME-404'])).toEqual({
        'ACME-1': {
          resolved: level(),
          review: {
            model: 'claude-fable-5-2',
            source: 'org_review',
            difficulty: null,
            fromLeaves: false,
            design: false,
          },
        },
        'ACME-3': { resolved: null, review: null },
        'ACME-4': {
          resolved: null,
          review: {
            model: 'x',
            source: 'project_review',
            difficulty: null,
            fromLeaves: false,
            design: false,
          },
        },
        'ACME-404': { resolved: null, review: null },
      });
    });

    it('asks in chunks of 200, and a failed chunk reads null', async () => {
      const keys = Array.from({ length: 201 }, (_, i) => `K-${i}`);
      routes[RESOLVED] = (url) =>
        url.includes('K-200') ? { status: 500, body: null } : { status: 200, body: { cards: {} } };
      const read = await readCardResolutions(keys);
      expect(calls(RESOLVED)).toHaveLength(2);
      expect(Object.keys(read)).toHaveLength(201);
      expect(read['K-200']).toEqual({ resolved: null, review: null });
    });

    it('a body with no cards, or a network failure, reads null', async () => {
      routes[RESOLVED] = () => ({ status: 200, body: { nope: true } });
      expect(await readCardResolutions(['ACME-1'])).toEqual({
        'ACME-1': { resolved: null, review: null },
      });
      fetchMock.mockImplementationOnce(async () => {
        throw new Error('offline');
      });
      expect(await readCardResolutions(['ACME-1'])).toEqual({
        'ACME-1': { resolved: null, review: null },
      });
    });
  });

  describe('the pure helpers', () => {
    const ok = { state: 'ok', models: LIST, default: DEFAULT } as unknown as HostedModelsState;
    const review = (source: string, model = 'claude-fable-5-2') =>
      ({
        model,
        source,
        difficulty: null,
        fromLeaves: false,
        design: false,
      }) as HostedResolvedModel;

    it('provenanceOf names a review source without a difficulty, and not a default one', () => {
      expect(provenanceOf(ok, review('org_review'), 'claude-fable-5-2')).toEqual(
        review('org_review'),
      );
      expect(provenanceOf(ok, review('platform_review'), 'claude-fable-5-2')).not.toBeNull();
      // The project's own Review model (MOTIR-12498) is named like the org's.
      expect(provenanceOf(ok, review('project_review'), 'claude-fable-5-2')).toEqual(
        review('project_review'),
      );
      expect(provenanceOf(ok, review('platform_default', DEFAULT), DEFAULT)).toBeNull();
      expect(provenanceOf(ok, review('org_review'), DEFAULT)).toBeNull();
    });

    it('preselectFrom prefers an offered resolution, then the default, then the first', () => {
      expect(preselectFrom(ok, review('org_review'))).toBe('claude-fable-5-2');
      expect(preselectFrom(ok, review('org_review', 'gone'))).toBe(DEFAULT);
      expect(preselectFrom(ok, null)).toBe(DEFAULT);
      expect(preselectFrom({ state: 'loading' }, review('org_review'))).toBeNull();
    });

    it('doorModelOf: no card waits for nothing, and an unready list is passed through', () => {
      const base = { models: ok, doorChoices: {}, cards: {} };
      expect(doorModelOf(base, 'fix', null)).toEqual({
        models: ok,
        selectedModel: DEFAULT,
        provenance: null,
      });
      expect(
        doorModelOf({ ...base, models: { state: 'unavailable' } }, 'review', 'ACME-1'),
      ).toEqual({ models: { state: 'unavailable' }, selectedModel: null, provenance: null });
    });
  });
});
