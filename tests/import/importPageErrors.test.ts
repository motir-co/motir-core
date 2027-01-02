import { describe, expect, it } from 'vitest';
import { splitPageErrors } from '@/lib/import/engine/importPageErrors';
import type { SourceIssue } from '@/lib/import/connectors/types';

// The one rule the preview and the run read a page's errors by (MOTIR-13865).

const arrived = (externalId: string) => ({ externalId }) as SourceIssue;

describe('splitPageErrors', () => {
  it('calls an issue unread when the page does not hold it, or nobody knows which it is', () => {
    const gone = { externalId: 'X-2', message: 'map failed' };
    const nameless = { externalId: null, message: 'no id at all' };
    const split = splitPageErrors({ issues: [arrived('X-1')], errors: [gone, nameless] });
    expect(split.unread).toEqual([gone, nameless]);
    expect(split.notes.size).toBe(0);
  });

  it('keeps every note on an issue that arrived, in order', () => {
    const split = splitPageErrors({
      issues: [arrived('X-1')],
      errors: [
        { externalId: 'X-1', message: 'no title' },
        { externalId: 'X-1', message: 'short row' },
      ],
    });
    expect(split.unread).toEqual([]);
    expect(split.notes.get('X-1')?.map((note) => note.message)).toEqual(['no title', 'short row']);
  });
});
