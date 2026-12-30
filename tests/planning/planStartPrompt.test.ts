import { describe, expect, it } from 'vitest';
import {
  isPlanningTurn,
  isStartTurn,
  planStartClaimKey,
  planStartPhase,
} from '@/lib/planning/planStartPrompt';

// MOTIR-10624 — the start prompt's pure core (design MOTIR-10623 panels 2–6): the
// phase derived from the thread. Since MOTIR-13780 a typed message is asked, so a thread
// that has only asked still offers Start.

describe('isPlanningTurn', () => {
  it('is every user turn that was not only asked', () => {
    expect(isPlanningTurn({ body: 'What does it block?', intent: 'ask' })).toBe(false);
    expect(isPlanningTurn({ body: 'Plan ACME-14', intent: 'plan_change' })).toBe(true);
    // The anchored planning submit records no intent on its turn.
    expect(isPlanningTurn({ body: 'Plan ACME-14', intent: null })).toBe(true);
    expect(isPlanningTurn({ body: 'Plan ACME-14' })).toBe(true);
  });
});

describe('isStartTurn', () => {
  it('matches the start line with or without conditions', () => {
    expect(isStartTurn('Plan ACME-14', 'Plan ACME-14')).toBe(true);
    expect(isStartTurn('Plan ACME-14\n\nNo UI.', 'Plan ACME-14')).toBe(true);
  });

  it('does not match another turn, or another card that shares a prefix', () => {
    expect(isStartTurn('Plan ACME-140', 'Plan ACME-14')).toBe(false);
    expect(isStartTurn('What does it block?', 'Plan ACME-14')).toBe(false);
    expect(isStartTurn('Plan ACME-14 now', 'Plan ACME-14')).toBe(false);
  });
});

describe('planStartPhase', () => {
  const startLine = 'Plan ACME-14';
  const start = { body: startLine, intent: null };
  const asked = { body: 'What does it block?', intent: 'ask' };
  const planned = { body: 'Plan the export without a UI.', intent: 'plan_change' };

  it.each([
    ['nothing was said', [], false, 'live'],
    ['nothing was said and a press is in flight', [], true, 'starting'],
    ['only questions were asked', [asked, asked], false, 'live'],
    ['only questions were asked and a press is in flight', [asked], true, 'starting'],
    ['the start turn landed', [start, planned], true, 'spent'],
    [
      'a start turn from before carried conditions',
      [{ body: `${startLine}\n\nNo UI.` }],
      false,
      'spent',
    ],
    ['a start followed a question', [asked, start], false, 'spent'],
    ['a confirmed offer followed a question', [asked, planned], false, 'spent'],
    ['the thread began by planning some other way', [planned, start], false, null],
  ] as const)('%s', (_name, userTurns, starting, phase) => {
    expect(planStartPhase({ userTurns, startLine, starting })).toBe(phase);
  });
});

describe('planStartClaimKey', () => {
  it('is per anchor and never the expansion nudge’s `start:<KEY>`', () => {
    expect(planStartClaimKey('ACME-14')).toBe('confirm-start:ACME-14');
    expect(planStartClaimKey('ACME-14')).not.toBe('start:ACME-14');
  });
});
