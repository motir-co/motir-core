import { describe, expect, it } from 'vitest';
import { parseChangeManifest } from '../../../src/generation/change/changeManifest.js';
import {
  parseChangePlan,
  reconcileChangeManifest,
} from '../../../src/generation/change/changePlan.js';
import { builtManifest, changeReply, reconciled } from './fixtures/builtApp.js';

const refusal = (run: () => unknown): { code: string; reason: string } => {
  try {
    run();
  } catch (error) {
    return error as { code: string; reason: string };
  }
  throw new Error('expected a refusal');
};

describe('parseChangeManifest', () => {
  const raw = (value: unknown): string => JSON.stringify(value);

  it('reads the entities, the screens and the use case the first build ran under', () => {
    expect(parseChangeManifest(raw(builtManifest))).toEqual(builtManifest);
  });

  it('reads an app finished up before anything was written, which has neither', () => {
    expect(parseChangeManifest(raw({ hostingUseCase: 'mvp', entities: [], screens: [] }))).toEqual({
      hostingUseCase: 'mvp',
      entities: [],
      screens: [],
    });
  });

  it('trims every value and reads a missing, null or blank use case as none', () => {
    const entry = { id: ' a ', name: ' A ', filePath: ' f ' };
    const screen = { id: 'b', name: 'B', filePath: 'g' };
    for (const hostingUseCase of [undefined, null, '  ']) {
      expect(
        parseChangeManifest(raw({ hostingUseCase, entities: [entry], screens: [screen] })),
      ).toEqual({
        hostingUseCase: null,
        entities: [{ id: 'a', name: 'A', filePath: 'f' }],
        screens: [screen],
      });
    }
  });

  it.each([
    ['text that is not JSON', 'not json', /not valid JSON/],
    ['a JSON value that is not an object', '[]', /not a JSON object/],
    [
      'a use case that is not text',
      raw({ ...builtManifest, hostingUseCase: 3 }),
      /hosting use case/,
    ],
    ['no list of entities', raw({ screens: builtManifest.screens }), /no list of entities/],
    ['an empty list of screens', raw({ ...builtManifest, screens: [] }), /none of its screens/],
    ['an entry that is not an object', raw({ ...builtManifest, entities: ['x'] }), /not an object/],
    [
      'an entry with a blank name',
      raw({ ...builtManifest, entities: [{ id: 'a', name: ' ', filePath: 'f' }] }),
      /has no name/,
    ],
    [
      'an entry with no file',
      raw({ ...builtManifest, screens: [{ id: 'a', name: 'A' }] }),
      /has no filePath/,
    ],
    [
      'an id used twice',
      raw({ ...builtManifest, screens: [{ ...builtManifest.entities[0] }] }),
      /more than once/,
    ],
  ])('refuses %s', (_label, text, reason) => {
    const error = refusal(() => parseChangeManifest(text));
    expect(error.code).toBe('invalid_input');
    expect(error.reason).toMatch(reason);
  });
});

describe('parseChangePlan', () => {
  it('reads the resulting domain with the first build parser and the cited manifest ids beside it', () => {
    const parsed = parseChangePlan(
      changeReply((reply) => {
        reply.entities[1]!.manifestId = ' entity-loan ';
        reply.screens[0]!.manifestId = null;
      }),
      'internal_tool',
    );
    expect(parsed.plan.entities.map((entity) => entity.id)).toEqual([
      'entity-equipment-item',
      'entity-loan',
    ]);
    expect(parsed.cited).toEqual({ entities: [null, 'entity-loan'], screens: [null, null] });
  });

  it('refuses a cited id that is not text, and anything the first build parser refuses', () => {
    for (const manifestId of [7, '  ']) {
      const error = refusal(() =>
        parseChangePlan(
          changeReply((reply) => {
            reply.screens[0]!.manifestId = manifestId;
          }),
          'internal_tool',
        ),
      );
      expect(error).toMatchObject({ code: 'invalid_reply' });
      expect(error.reason).toMatch(/screen 1 names a manifest id/);
    }
    expect(refusal(() => parseChangePlan('Sure!', 'internal_tool')).code).toBe('invalid_reply');
  });
});

describe('reconcileChangeManifest', () => {
  it('keeps every id of an app the change leaves as it is', () => {
    const change = reconciled(() => undefined);
    expect(change.keptEntityIds).toEqual(['entity-equipment-item', 'entity-loan']);
    expect(change.keptScreenIds).toEqual(['screen-equipment-list', 'screen-loans']);
    expect(change.removedEntities).toEqual([]);
    expect(change.removedScreens).toEqual([]);
  });

  it('keeps the stored id of a renamed entity and of a renamed screen, and rewrites every use of it', () => {
    const change = reconciled((reply) => {
      reply.entities[1]!.name = 'Lending';
      reply.entities[1]!.manifestId = 'entity-loan';
      reply.entities[0]!.name = 'Gear';
      reply.entities[0]!.manifestId = 'entity-equipment-item';
      (reply.entities[1]!.fields as { relation?: string }[])[0]!.relation = 'Gear';
      reply.screens[0]!.name = 'Gear';
      reply.screens[0]!.manifestId = 'screen-equipment-list';
      reply.screens[0]!.entities = ['Gear'];
      reply.screens[1]!.entities = ['Lending', 'Gear'];
      for (const action of reply.actions) action.entity = 'Lending';
    });
    expect(change.plan.entities.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: 'entity-equipment-item', name: 'Gear' },
      { id: 'entity-loan', name: 'Lending' },
    ]);
    expect(change.plan.entities[1]!.fields[0]!.relatedEntityId).toBe('entity-equipment-item');
    expect(change.plan.screens.map(({ id, name, entityIds }) => ({ id, name, entityIds }))).toEqual(
      [
        { id: 'screen-equipment-list', name: 'Gear', entityIds: ['entity-equipment-item'] },
        { id: 'screen-loans', name: 'Loans', entityIds: ['entity-loan', 'entity-equipment-item'] },
      ],
    );
    expect(change.plan.actions.map((action) => action.entityId)).toEqual([
      'entity-loan',
      'entity-loan',
    ]);
    expect(change.removedEntities).toEqual([]);
  });

  it('resolves by the stored name, whatever its case, when no id is cited', () => {
    const manifest = {
      ...builtManifest,
      entities: [{ ...builtManifest.entities[0]!, id: 'ent-1' }, builtManifest.entities[1]!],
    };
    const change = reconciled((reply) => {
      reply.entities[0]!.name = 'equipment ITEM';
      (reply.entities[1]!.fields as { relation?: string }[])[0]!.relation = 'equipment item';
      reply.screens[0]!.entities = ['equipment item'];
      reply.screens[1]!.entities = ['Loan'];
    }, manifest);
    expect(change.plan.entities[0]!.id).toBe('ent-1');
    expect(change.keptEntityIds).toEqual(['ent-1', 'entity-loan']);
  });

  it('gives a new entry a derived id, and reports a stored entry nothing resolves to as removed', () => {
    const change = reconciled((reply) => {
      reply.entities.push({
        name: 'Person',
        fields: [{ name: 'name', kind: 'string', required: true }],
      });
      reply.screens.shift();
      reply.screens.push({ name: 'People', destination: 'People', entities: ['Person'] });
      reply.actions.push({ name: 'Note', kind: 'data', description: 'A note.' });
    });
    expect(change.plan.entities.at(-1)!.id).toBe('entity-person');
    expect(change.plan.screens.map((screen) => screen.id)).toEqual([
      'screen-loans',
      'screen-people',
    ]);
    expect(change.keptScreenIds).toEqual(['screen-loans']);
    expect(change.removedScreens).toEqual([builtManifest.screens[0]]);
    expect(change.plan.actions.at(-1)!.entityId).toBeUndefined();
  });

  it.each([
    ['an id the app does not have', 'entity-ghost', /which the app does not have/],
    ['an id of the other kind', 'screen-loans', /which is not an entity/],
  ])('refuses an entity citing %s', (_label, manifestId, reason) => {
    const error = refusal(() =>
      reconciled((reply) => {
        reply.entities[0]!.manifestId = manifestId;
      }),
    );
    expect(error.code).toBe('invalid_reply');
    expect(error.reason).toMatch(reason);
  });

  it('refuses a screen citing an entity id', () => {
    const error = refusal(() =>
      reconciled((reply) => {
        reply.screens[0]!.manifestId = 'entity-loan';
      }),
    );
    expect(error.reason).toMatch(/which is not a screen/);
  });

  it('refuses two entries that resolve to one id', () => {
    const entities = refusal(() =>
      reconciled((reply) => {
        reply.entities[0]!.manifestId = 'entity-loan';
      }),
    );
    expect(entities.reason).toMatch(/Two entities resolve to the id "entity-loan"/);
    const screens = refusal(() =>
      reconciled((reply) => {
        reply.screens[0]!.manifestId = 'screen-loans';
      }),
    );
    expect(screens.reason).toMatch(/Two screens resolve/);
  });

  it('refuses an entity and a screen that resolve to one id', () => {
    const manifest = {
      ...builtManifest,
      screens: [{ ...builtManifest.screens[0]!, id: 'entity-person' }, builtManifest.screens[1]!],
    };
    const error = refusal(() =>
      reconcileChangeManifest(
        parseChangePlan(
          changeReply((reply) => {
            reply.entities.push({
              name: 'Person',
              fields: [{ name: 'name', kind: 'string', required: true }],
            });
          }),
          'internal_tool',
        ),
        manifest,
      ),
    );
    expect(error.reason).toMatch(/An entity and a screen resolve/);
  });
});
