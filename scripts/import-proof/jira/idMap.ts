// The record a Jira load leaves behind (MOTIR-9331): which Jira issue and which
// sprint each fixture id became, and every fixture fact Jira could not hold. The
// later import proof reads it to compare Motir against the fixture. It carries
// no credential: the site, the project key, ids and fixture facts only.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** One fixture fact Jira cannot hold, recorded instead of faked. */
export interface UnholdableFact {
  /** The fixture item the fact belongs to (`F-n`). */
  fixtureId: string;
  /** The translation-table concept whose row the fact came from. */
  concept: string;
  /** The fact as the fixture states it, e.g. `createdAt = 2026-08-03T08:30:00Z`. */
  fact: string;
  /** Why Jira does not hold it. */
  reason: string;
  /** That concept's Jira cell, verbatim. */
  translationRow: string;
}

export interface JiraIdMap {
  site: string;
  projectKey: string;
  /** ISO-8601 UTC, when the load started. */
  loadedAt: string;
  /** Fixture item id → Jira issue key. */
  items: Record<string, string>;
  /** Fixture iteration id → Jira sprint id. */
  sprints: Record<string, number>;
  unholdable: UnholdableFact[];
}

export function emptyIdMap(
  site: string,
  projectKey: string,
  loadedAt: Date,
  unholdable: UnholdableFact[],
): JiraIdMap {
  return {
    site,
    projectKey,
    loadedAt: loadedAt.toISOString(),
    items: {},
    sprints: {},
    unholdable,
  };
}

/** Write the record as JSON, creating its directory. */
export async function writeIdMap(path: string, record: JiraIdMap): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}
