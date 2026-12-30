import { describe, expect, it } from 'vitest';
import { PROJECT_PHASE_CONTEXT_FIELD, projectPhaseContextFor } from '@/lib/ai/projectPhaseContext';
import type { JobContextBag } from '@/lib/ai/types';

// MOTIR-13809 — the producer half of the phase's wire contract with motir-ai. The key is
// written out here on purpose: nothing else ties the two codebases to one spelling.

describe('the project phase on the planning wire', () => {
  it('rides the key projectPhase', () => {
    expect(PROJECT_PHASE_CONTEXT_FIELD).toBe('projectPhase');
    const bag: Pick<JobContextBag, 'projectPhase'> = { [PROJECT_PHASE_CONTEXT_FIELD]: 'live' };
    expect(bag).toEqual({ projectPhase: 'live' });
  });

  it.each(['developing', 'live'] as const)('answers %s for a project in that phase', (phase) => {
    expect(projectPhaseContextFor({ phase })).toBe(phase);
  });
});
