import { describe, expect, it } from 'vitest';
import { DomainDesignError } from '../../src/generation/domainDesignErrors.js';
import { deriveId, parseDomainPlan } from '../../src/generation/domainPlan.js';
import {
  asFenced,
  asText,
  invalidReplies,
  oneDestinationReply,
  validReply,
} from './fixtures/domainReplies.js';

describe('parseDomainPlan', () => {
  it('yields the typed plan for the worked idea, with ids derived from kind and name', () => {
    const plan = parseDomainPlan(asText(validReply), 'internal_tool');
    expect(plan.hostingUseCase).toBe('internal_tool');
    expect(plan.entities.map((e) => e.id)).toEqual(['entity-equipment-item', 'entity-loan']);
    expect(plan.screens.map((s) => s.id)).toEqual(['screen-equipment-list', 'screen-loans']);
    expect(plan.actions.map((a) => [a.id, a.kind])).toEqual([
      ['action-lend-item', 'data'],
      ['action-draft-reminder', 'ai'],
    ]);
    const loan = plan.entities[1];
    expect(loan?.fields[0]).toEqual({
      name: 'item',
      kind: 'relation',
      required: true,
      relatedEntityId: 'entity-equipment-item',
    });
    expect(loan?.fields[1]).toEqual({ name: 'borrower', kind: 'string', required: true });
    expect(plan.screens[1]).toMatchObject({
      destination: 'Loans',
      entityIds: ['entity-loan', 'entity-equipment-item'],
    });
    expect(plan.actions[1]?.entityId).toBe('entity-loan');
  });

  it('derives the same ids on a second parse', () => {
    expect(parseDomainPlan(asText(validReply), 'mvp')).toEqual(
      parseDomainPlan(asText(validReply), 'mvp'),
    );
  });

  it('derives hasMultipleDestinations from the distinct destinations, true for two', () => {
    expect(parseDomainPlan(asText(validReply), 'mvp').hasMultipleDestinations).toBe(true);
  });

  it('derives hasMultipleDestinations false when every screen shares one destination, ignoring case', () => {
    expect(parseDomainPlan(asText(oneDestinationReply), 'mvp').hasMultipleDestinations).toBe(false);
  });

  it('ignores a destination flag, ids and extra keys the reply carries', () => {
    const reply = {
      ...oneDestinationReply,
      hasMultipleDestinations: true,
      entities: oneDestinationReply.entities.map((entity) => ({ ...entity, id: 'evil' })),
    };
    const plan = parseDomainPlan(asText(reply), 'mvp');
    expect(plan.hasMultipleDestinations).toBe(false);
    expect(plan.entities[0]?.id).toBe('entity-equipment-item');
  });

  it.each([
    ['json fence', asFenced(validReply, 'json')],
    ['bare fence', asFenced(validReply, '')],
    ['padded fence', `\n  ${asFenced(validReply)}  \n`],
  ])('strips at most one surrounding fenced block (%s)', (_name, reply) => {
    expect(parseDomainPlan(reply, 'mvp').entities).toHaveLength(2);
  });

  it('does not strip a second fence', () => {
    expect(() => parseDomainPlan(`\`\`\`\n${asFenced(validReply)}\n\`\`\``, 'mvp')).toThrow(
      DomainDesignError,
    );
  });

  it('resolves a reference by derived id as well as by name, ignoring case', () => {
    const reply = {
      ...validReply,
      screens: [
        { name: 'Loans', destination: 'Loans', entities: ['entity-loan', 'EQUIPMENT ITEM'] },
      ],
    };
    expect(parseDomainPlan(asText(reply), 'mvp').screens[0]?.entityIds).toEqual([
      'entity-loan',
      'entity-equipment-item',
    ]);
  });

  it('treats an absent screens entities list and an absent actions list as empty, and a null action entity as none', () => {
    const reply = {
      entities: validReply.entities,
      screens: [{ name: 'Home', destination: 'Home' }],
      actions: [{ name: 'Ping', kind: 'data', description: 'x', entity: null }],
    };
    const plan = parseDomainPlan(asText(reply), 'mvp');
    expect(plan.screens[0]?.entityIds).toEqual([]);
    expect(plan.actions[0]).not.toHaveProperty('entityId');
    const noActions = parseDomainPlan(
      asText({ entities: validReply.entities, screens: reply.screens }),
      'mvp',
    );
    expect(noActions.actions).toEqual([]);
  });

  it.each(Object.entries(invalidReplies))(
    'refuses %s with invalid_reply and a reason',
    (_name, { reply, reason }) => {
      let thrown: unknown;
      try {
        parseDomainPlan(reply, 'internal_tool');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DomainDesignError);
      expect(thrown).toMatchObject({ code: 'invalid_reply' });
      expect((thrown as DomainDesignError).reason).toMatch(reason);
      expect((thrown as DomainDesignError).reason).not.toMatch(/\n/);
    },
  );
});

describe('deriveId', () => {
  it.each([
    ['entity', 'Equipment Item', 'entity-equipment-item'],
    ['screen', '  Loans & Returns!  ', 'screen-loans-returns'],
    ['action', 'Café Order', 'action-cafe-order'],
  ] as const)('derives %s %j as %s', (kind, name, id) => {
    expect(deriveId(kind, name)).toBe(id);
  });

  it('refuses a name with nothing to build an id from', () => {
    expect(() => deriveId('entity', '???')).toThrowError(
      expect.objectContaining({ code: 'invalid_reply' }),
    );
  });
});
