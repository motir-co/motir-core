'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import {
  preselectedModel,
  preselectFrom,
  provenanceOf,
  readCardResolutions,
  readModels,
  type HostedCardResolution,
  type HostedDoorPurpose,
  type HostedModelsState,
  type HostedResolvedModel,
} from './hostedModels';

// THE HOSTED MODEL LIST, ONCE PER PAGE (MOTIR-6879; `design/runs/design-notes.md`
// § The model picker and § Continue hosted).
//
// ⚠️ ONE LIST, MANY PRESSES. A page may hold one hosted door (the item page) or
// twenty (the Workbench To fix tab, one per dead-run row); every door reads the
// list and the chosen model from here, so the page makes ONE
// `GET /api/hosted-runs/models` however many doors it draws — MOTIR-6796's
// *fetched once per page*. What each door does with a press is its own
// (`useContinueHosted`).
//
// ⚠️ THE CARD'S OWN MODEL (Story MOTIR-6989 · MOTIR-6996). Given the page's
// `workItemKey`, the one read also carries that card's resolved preselection, and
// Run hosted opens on it. A person's own pick is `chosen`, and no read — early,
// late or a reload — ever overwrites it while the list still offers it.
//
// ⚠️ A PICK BELONGS TO ITS DOOR (Bug MOTIR-12500). Run hosted's pick is `chosen`; every
// Continue, Fix and Review door keeps its own in `doorChoices`, keyed `purpose:key`
// (`doorScope`). A hand pick on one Workbench row therefore changes that row alone, and
// never Run hosted's door on the same page. The same reload rule drops each one the list
// no longer offers.
//
// ⚠️ EVERY OTHER DOOR OPENS ON ITS OWN CARD'S SETTING (Bug MOTIR-12500). Continue,
// Fix and *Review with Motir agent* read their preselection through
// `useHostedDoorModel(purpose, key)`: the door registers its card, and the provider
// reads every registered card's resolutions in ONE `GET /api/hosted-runs/models/
// resolved` — Continue and Fix open on the card's difficulty model, Review on the
// Review agent model, exactly what the server runs when no model is sent. MOTIR-6996's
// "a continuation is not re-resolved" carve-out is gone: it made every Continue run on
// motir-ai's default whatever the organisation chose. Until a door's card has
// answered, the door reads `loading`, so an untouched press never sends a model the
// door has not shown.
//
// ⚠️ THE CAPACITY VERDICT IS KEPT FRESH QUIETLY (Story MOTIR-9541 · MOTIR-9630;
// `design/runs/design-notes.md` § The label clearing in place). Every model carries
// `capacity` on the same read, so there is no separate face for it. `refreshModels`
// re-reads WITHOUT passing through `loading`, so a held option clears (or a free one
// is held) in place: no spinner, no skeleton, the menu stays open. The item page
// polls it (`pollCapacity`) while the document is visible; every door also calls it
// once after a no-capacity refusal. Both reads share `loadSeq`, so the newest wins.

/** How often the item page re-reads the verdict — the verdict service's own cache
 *  window (`MOTIR_AGENT_CAPACITY_CACHE_MS`' default), so a poll costs at most one
 *  gateway read per window across every viewer. */
export const HOSTED_CAPACITY_REFRESH_MS = 5000;

export interface HostedModelsValue {
  models: HostedModelsState;
  /** The model the person picked on Run hosted's door, or null while the preselection
   *  stands. The other doors keep their own (`doorChoices`). */
  chosen: string | null;
  setChosen: (id: string) => void;
  /** Each Continue, Fix and Review door's own pick, by {@link doorScope} (MOTIR-12500). */
  doorChoices: Readonly<Record<string, string>>;
  setDoorChoice: (scope: string, id: string) => void;
  /** The chosen model, else the list's preselection (the card's resolved model
   *  first) — what Run hosted sends. */
  selectedModel: string | null;
  /** The resolutions read for the cards the page's doors registered (MOTIR-12500). */
  cards: Readonly<Record<string, HostedCardResolution>>;
  /** Register a door's card for the resolutions read; the returned call releases it. */
  registerCard: (key: string) => () => void;
  /** Re-read the list in place (a retry, or a model withdrawn since page load). */
  reloadModels: () => void;
  /** Re-read the list QUIETLY — never through `loading` — for the capacity verdict. */
  refreshModels: () => void;
}

/** After a refused start, re-read the list the way the refusal calls for: a model
 *  withdrawn since page load reloads it (through `loading`); a model that lost its
 *  capacity re-reads it QUIETLY, so its option reads held at once (MOTIR-9630). */
export function reReadAfter(refusal: { kind: string }, hosted: HostedModelsValue | null): void {
  if (refusal.kind === 'modelNotOffered') hosted?.reloadModels();
  if (refusal.kind === 'noCapacity') hosted?.refreshModels();
}

const HostedModelsContext = createContext<HostedModelsValue | null>(null);

/** What one Continue, Fix or Review door draws and sends (MOTIR-12500). */
export interface HostedDoorModel {
  /** The list as this door draws it — `loading` until its card's resolutions arrive. */
  models: HostedModelsState;
  /** The chosen model, else this door's own preselection — shown, and sent on a press. */
  selectedModel: string | null;
  /** Where the preselection came from, for the door's line — null draws none. */
  provenance: HostedResolvedModel | null;
}

/** The slot a door's own pick is kept in: one per purpose and card (MOTIR-12500). */
export function doorScope(purpose: HostedDoorPurpose, key: string | null): string {
  return `${purpose}:${key ?? ''}`;
}

/** The door's view from the page's list, its card's resolutions and the person's pick. */
export function doorModelOf(
  hosted: Pick<HostedModelsValue, 'models' | 'doorChoices' | 'cards'>,
  purpose: HostedDoorPurpose,
  key: string | null,
): HostedDoorModel {
  const card = key ? hosted.cards[key] : undefined;
  const chosen = hosted.doorChoices[doorScope(purpose, key)] ?? null;
  if (key && !card && hosted.models.state === 'ok' && chosen === null) {
    return { models: { state: 'loading' }, selectedModel: null, provenance: null };
  }
  const resolution = (purpose === 'review' ? card?.review : card?.resolved) ?? null;
  const selectedModel = chosen ?? preselectFrom(hosted.models, resolution);
  return {
    models: hosted.models,
    selectedModel,
    provenance: provenanceOf(hosted.models, resolution, selectedModel),
  };
}

/**
 * ONE door's model (MOTIR-12500): registers `key` for the resolutions read while the
 * door is mounted and answers what the door draws and sends, with `setChosen` writing
 * this door's own pick and no other. Null where no `HostedModelsProvider` is mounted.
 */
export function useHostedDoorModel(
  purpose: HostedDoorPurpose,
  key: string | null,
): (HostedDoorModel & { setChosen: (id: string) => void }) | null {
  const hosted = useContext(HostedModelsContext);
  const registerCard = hosted?.registerCard;
  const setDoorChoice = hosted?.setDoorChoice;
  useEffect(() => {
    if (!registerCard || !key) return;
    return registerCard(key);
  }, [registerCard, key]);
  const scope = doorScope(purpose, key);
  const setChosen = useCallback((id: string) => setDoorChoice?.(scope, id), [setDoorChoice, scope]);
  return hosted ? { ...doorModelOf(hosted, purpose, key), setChosen } : null;
}

/** The page's model list, or null where no `HostedModelsProvider` is mounted. */
export function useHostedModels(): HostedModelsValue | null {
  return useContext(HostedModelsContext);
}

/** Call `refresh` every {@link HOSTED_CAPACITY_REFRESH_MS} while the document is
 *  visible; stopped while it is hidden and on unmount. */
function useVisibleInterval(enabled: boolean, refresh: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const sync = () => {
      const visible = document.visibilityState === 'visible';
      if (visible && timer === null) timer = setInterval(refresh, HOSTED_CAPACITY_REFRESH_MS);
      if (!visible && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      if (timer !== null) clearInterval(timer);
    };
  }, [enabled, refresh]);
}

/**
 * The registered cards and their resolutions (MOTIR-12500). Doors register and release
 * their card; every card registered and not yet read is read in one request, so a page
 * of twenty doors asks once, and a row that arrives later asks for itself alone. A read
 * that lost to a reset is dropped.
 */
function useCardResolutions() {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(new Map());
  const [cards, setCards] = useState<Record<string, HostedCardResolution>>({});
  const asked = useRef(new Set<string>());
  const generation = useRef(0);

  const registerCard = useCallback((key: string) => {
    const bump = (by: number) =>
      setCounts((prev) => {
        const next = new Map(prev);
        const n = (next.get(key) ?? 0) + by;
        if (n > 0) next.set(key, n);
        else next.delete(key);
        return next;
      });
    bump(1);
    return () => bump(-1);
  }, []);

  const resetCards = useCallback(() => {
    generation.current += 1;
    asked.current = new Set();
    setCards({});
  }, []);

  useEffect(() => {
    const missing = [...counts.keys()].filter((k) => !asked.current.has(k));
    if (missing.length === 0) return;
    for (const k of missing) asked.current.add(k);
    const gen = generation.current;
    void (async () => {
      const read = await readCardResolutions(missing);
      if (gen !== generation.current) return;
      setCards((prev) => ({ ...prev, ...read }));
    })();
  }, [counts, cards]);

  return { cards, registerCard, resetCards };
}

export function HostedModelsProvider({
  workItemKey = null,
  pollCapacity = false,
  children,
}: {
  /** The card the page is about — its resolved model is preselected. Null on a
   *  surface of many cards (the Workbench), which reads the list alone. */
  workItemKey?: string | null;
  /** Re-read the capacity verdict quietly while the page is visible — the item
   *  page's door does; a surface of many doors refreshes only after a refusal. */
  pollCapacity?: boolean;
  children: ReactNode;
}) {
  const [models, setModels] = useState<HostedModelsState>({ state: 'loading' });
  const [chosen, setChosenState] = useState<string | null>(null);
  const [doorChoices, setDoorChoices] = useState<Readonly<Record<string, string>>>({});
  // A reload that resolves after a newer one must not win (CLAUDE.md § the app side).
  const loadSeq = useRef(0);
  // The list as last drawn — a failed quiet re-read keeps it (below).
  const shown = useRef<HostedModelsState>(models);
  useEffect(() => {
    shown.current = models;
  }, [models]);

  const loadModels = useCallback(
    async (quiet = false): Promise<void> => {
      const seq = ++loadSeq.current;
      const read = await readModels(workItemKey);
      if (seq !== loadSeq.current) return;
      // A quiet re-read that failed keeps a list it had: the verdict fails open,
      // and a poll never turns the picker into its unavailable face.
      if (quiet && read.state !== 'ok' && shown.current.state === 'ok') return;
      setModels(read);
      // A model the new list no longer offers is dropped; the preselection takes over.
      const offered = (id: string) => read.state === 'ok' && read.models.some((m) => m.id === id);
      setChosenState((prev) => (prev && offered(prev) ? prev : null));
      setDoorChoices((prev) => {
        const kept = Object.entries(prev).filter(([, id]) => offered(id));
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
    },
    [workItemKey],
  );

  useEffect(() => {
    void (async () => {
      await loadModels();
    })();
  }, [loadModels]);

  const reloadModels = useCallback(() => {
    setModels({ state: 'loading' });
    void loadModels();
  }, [loadModels]);

  const refreshModels = useCallback(() => void loadModels(true), [loadModels]);
  useVisibleInterval(pollCapacity, refreshModels);

  const setChosen = useCallback((id: string) => setChosenState(id), []);
  const setDoorChoice = useCallback(
    (scope: string, id: string) => setDoorChoices((prev) => ({ ...prev, [scope]: id })),
    [],
  );

  const { cards, registerCard, resetCards } = useCardResolutions();
  const reload = useCallback(() => {
    resetCards();
    reloadModels();
  }, [reloadModels, resetCards]);

  const selectedModel = chosen ?? preselectedModel(models);

  const value = useMemo<HostedModelsValue>(
    () => ({
      models,
      chosen,
      setChosen,
      doorChoices,
      setDoorChoice,
      selectedModel,
      cards,
      registerCard,
      reloadModels: reload,
      refreshModels,
    }),
    [
      models,
      chosen,
      setChosen,
      doorChoices,
      setDoorChoice,
      selectedModel,
      cards,
      registerCard,
      reload,
      refreshModels,
    ],
  );

  return <HostedModelsContext.Provider value={value}>{children}</HostedModelsContext.Provider>;
}
