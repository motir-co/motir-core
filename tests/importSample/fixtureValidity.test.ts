// The committed import-sample fixture obeys its own rules (MOTIR-8756).
//
// Runs the pure validator over the files as committed. A failure prints every
// violation as `[rule] <id>: <message>`, so the CI log names the record to fix.
// The mutation suite beside this file proves each rule actually fires.

import { describe, expect, it } from 'vitest';

import { loadExpected, loadProject, loadTranslation } from '../fixtures/importSample';
import { formatViolations, validateFixture } from '../fixtures/importSample/validate';

describe('import-sample fixture validity', () => {
  it('the committed project, translation table and expected results have no violations', () => {
    const violations = validateFixture({
      project: loadProject(),
      translation: loadTranslation(),
      expected: {
        jira: loadExpected('jira'),
        linear: loadExpected('linear'),
        plane: loadExpected('plane'),
      },
    });

    expect(violations, `fixture violations:\n${formatViolations(violations)}`).toEqual([]);
  });
});

// Jira's default hierarchy (MOTIR-13861): Story, Task and Bug share one level, and
// a parent sits exactly one level above its child. The fixture's other parents are
// legal in Motir but cannot be put into Jira, so the Jira section expects them lost.
describe('fixture parents Jira cannot hold', () => {
  const project = loadProject();
  const kindOf = new Map(project.items.map(({ id, kind }) => [id, kind]));
  const refused = project.items.filter(
    ({ kind, parentId }) => parentId && kind !== 'subtask' && kindOf.get(parentId) !== 'epic',
  );
  const refusedIds = refused.map(({ id }) => id);
  const jiraFact = (id: string) => loadExpected('jira').facts.find((fact) => fact.id === id)!;
  const idsNamed = (text: string) => text.match(/\bF-\d+\b/g) ?? [];

  it('the must-arrive parent fact leaves out exactly those items', () => {
    expect(refusedIds).not.toEqual([]);
    expect(jiraFact('JIRA-07').arrival).toBe('must_arrive');
    expect(idsNamed(jiraFact('JIRA-07').assertion)).toEqual(refusedIds);
  });

  it('those items are expected with no parent, and their fixture parents as a known loss', () => {
    expect(jiraFact('JIRA-58')).toMatchObject({ subject: 'parent', arrival: 'must_arrive' });
    expect(idsNamed(jiraFact('JIRA-58').assertion)).toEqual(refusedIds);
    expect(jiraFact('JIRA-59')).toMatchObject({ subject: 'parent', arrival: 'known_not_read' });
    expect(idsNamed(jiraFact('JIRA-59').assertion)).toEqual(
      refused.flatMap(({ id, parentId }) => [id, parentId]),
    );
  });
});
