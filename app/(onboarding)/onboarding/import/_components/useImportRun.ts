'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getImport,
  ImportApiError,
  startImport,
  stopImport,
  type ConnectionConfig,
  type ImportState,
  type Mapping,
} from './importClient';

/** How often the run screen reads the import, which its job writes once a second. */
export const IMPORT_RUN_POLL_MS = 1_500;

export interface ImportRun {
  /** The import as last read, or null before the first answer. */
  run: ImportState | null;
  /** Why the import did not start, or can no longer be read. */
  startError: string | null;
  /** Asked to stop, and not ended yet. */
  stopping: boolean;
  stop: () => void;
  runAgain: () => void;
}

/**
 * Start an import and follow it until it ends, or with no `start` follow the one
 * that is running. The import does not depend on this hook: unmounting only ends
 * the reading.
 */
export function useImportRun(
  importId: string,
  start: { connection: ConnectionConfig; mapping: Mapping } | null,
): ImportRun {
  const [attempt, setAttempt] = useState(0);
  const [run, setRun] = useState<ImportState | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [stopAsked, setStopAsked] = useState(false);
  // One start per attempt, also where React runs the effect twice.
  const begun = useRef<{ attempt: number; answer: Promise<ImportState> } | null>(null);

  useEffect(() => {
    let gone = false;
    if (begun.current?.attempt !== attempt) {
      begun.current = { attempt, answer: begin(importId, start) };
    }
    const first = begun.current.answer;

    void (async () => {
      try {
        let current = await first;
        for (;;) {
          if (gone) return;
          setRun(current);
          if (current.status !== 'running') return;
          await new Promise((resolve) => setTimeout(resolve, IMPORT_RUN_POLL_MS));
          if (gone) return;
          current = (await readAgain(importId)) ?? current;
        }
      } catch (err) {
        if (!gone) setStartError(err instanceof ImportApiError ? err.code : 'UNKNOWN');
      }
    })();

    return () => {
      gone = true;
    };
    // The import and what it runs with are fixed for the life of the step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const stop = useCallback(() => {
    setStopAsked(true);
    // The next read shows the stop. A request that failed can be made again.
    stopImport(importId).catch(() => setStopAsked(false));
  }, [importId]);

  const runAgain = useCallback(() => {
    setRun(null);
    setStartError(null);
    setStopAsked(false);
    setAttempt((a) => a + 1);
  }, []);

  return { run, startError, stopping: stopAsked || (run?.stopRequested ?? false), stop, runAgain };
}

/** An import someone else just started is the one to follow. */
async function begin(
  importId: string,
  start: { connection: ConnectionConfig; mapping: Mapping } | null,
): Promise<ImportState> {
  if (!start) return getImport(importId);
  try {
    return await startImport(importId, start.mapping, start.connection);
  } catch (err) {
    if (!(err instanceof ImportApiError) || err.code !== 'IMPORT_ALREADY_RUNNING') throw err;
    return getImport(importId);
  }
}

/** Null when this read failed but the next may not: the import is still running,
 *  so a lost connection is not its failure. */
async function readAgain(importId: string): Promise<ImportState | null> {
  try {
    return await getImport(importId);
  } catch (err) {
    if (err instanceof ImportApiError && (err.status === 403 || err.status === 404)) throw err;
    return null;
  }
}
