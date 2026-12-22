// Model-reply fixtures for the domain-design step (MOTIR-13152): the valid reply
// for the worked idea, and the invalid replies the parser must refuse.

export const WORKED_IDEA = 'a team tool to track equipment loans with an AI that drafts a reminder';

export const validReply = {
  entities: [
    {
      name: 'Equipment Item',
      fields: [
        { name: 'name', kind: 'string', required: true },
        { name: 'serial number', kind: 'string', required: false },
        { name: 'notes', kind: 'text', required: false },
      ],
    },
    {
      name: 'Loan',
      fields: [
        { name: 'item', kind: 'relation', required: true, relation: 'Equipment Item' },
        { name: 'borrower', kind: 'string', required: true },
        { name: 'due on', kind: 'date', required: true },
        { name: 'returned', kind: 'boolean', required: true },
      ],
    },
  ],
  screens: [
    { name: 'Equipment List', destination: 'Equipment', entities: ['Equipment Item'] },
    { name: 'Loans', destination: 'Loans', entities: ['Loan', 'Equipment Item'] },
  ],
  actions: [
    {
      name: 'Lend Item',
      kind: 'data',
      description: 'Record that an item went to a person.',
      entity: 'Loan',
    },
    {
      name: 'Draft Reminder',
      kind: 'ai',
      description: 'Draft a polite reminder for an overdue loan.',
      entity: 'Loan',
    },
  ],
};

export const oneDestinationReply = {
  ...validReply,
  screens: [
    { name: 'Equipment List', destination: 'Equipment', entities: ['Equipment Item'] },
    { name: 'Equipment Detail', destination: 'equipment', entities: ['Equipment Item'] },
  ],
};

export const asText = (reply: unknown): string => JSON.stringify(reply);
export const asFenced = (reply: unknown, tag = 'json'): string =>
  `\`\`\`${tag}\n${JSON.stringify(reply, null, 2)}\n\`\`\``;

/** Replies that are not JSON, or break one rule each. */
export const invalidReplies: Record<string, { reply: string; reason: RegExp }> = {
  notJson: { reply: 'Sure! Here is your app.', reason: /not a JSON object/ },
  jsonArray: { reply: '[1, 2]', reason: /not a JSON object/ },
  unknownFieldKind: {
    reply: asText({
      ...validReply,
      entities: [{ name: 'Thing', fields: [{ name: 'size', kind: 'money', required: true }] }],
      screens: [{ name: 'Things', destination: 'Things', entities: ['Thing'] }],
      actions: [],
    }),
    reason: /kind must be one of/,
  },
  unknownActionKind: {
    reply: asText({
      ...validReply,
      actions: [{ name: 'Do it', kind: 'magic', description: 'x' }],
    }),
    reason: /kind must be one of data, ai/,
  },
  duplicateEntityName: {
    reply: asText({
      ...validReply,
      entities: [
        { name: 'Loan', fields: [{ name: 'a', kind: 'string', required: true }] },
        { name: 'loan', fields: [{ name: 'a', kind: 'string', required: true }] },
      ],
      screens: [{ name: 'Loans', destination: 'Loans', entities: ['Loan'] }],
    }),
    reason: /same id "entity-loan"/,
  },
  duplicateFieldName: {
    reply: asText({
      ...validReply,
      entities: [
        {
          name: 'Loan',
          fields: [
            { name: 'a', kind: 'string', required: true },
            { name: 'A', kind: 'text', required: false },
          ],
        },
      ],
      screens: [{ name: 'Loans', destination: 'Loans', entities: ['Loan'] }],
      actions: [],
    }),
    reason: /fields of "Loan"/,
  },
  duplicateScreenId: {
    reply: asText({
      ...validReply,
      screens: [
        { name: 'Loans', destination: 'A', entities: [] },
        { name: 'loans!', destination: 'B', entities: [] },
      ],
    }),
    reason: /same id "screen-loans"/,
  },
  duplicateActionId: {
    reply: asText({
      ...validReply,
      actions: [
        { name: 'Lend', kind: 'data', description: 'x' },
        { name: 'lend', kind: 'ai', description: 'y' },
      ],
    }),
    reason: /same id "action-lend"/,
  },
  danglingRelation: {
    reply: asText({
      ...validReply,
      entities: [
        {
          name: 'Loan',
          fields: [{ name: 'item', kind: 'relation', required: true, relation: 'Ghost' }],
        },
      ],
      screens: [{ name: 'Loans', destination: 'Loans', entities: ['Loan'] }],
      actions: [],
    }),
    reason: /"Ghost", which is not declared/,
  },
  danglingScreenEntity: {
    reply: asText({
      ...validReply,
      screens: [{ name: 'Loans', destination: 'Loans', entities: ['Ghost'] }],
    }),
    reason: /"Ghost", which is not declared/,
  },
  danglingActionEntity: {
    reply: asText({
      ...validReply,
      actions: [{ name: 'Lend', kind: 'data', description: 'x', entity: 'Ghost' }],
    }),
    reason: /"Ghost", which is not declared/,
  },
  noScreens: { reply: asText({ ...validReply, screens: [] }), reason: /no screen/ },
  noEntities: { reply: asText({ ...validReply, entities: [] }), reason: /no entity/ },
  entityWithoutFields: {
    reply: asText({ ...validReply, entities: [{ name: 'Loan', fields: [] }] }),
    reason: /has no fields/,
  },
  missingRequiredFlag: {
    reply: asText({
      ...validReply,
      entities: [{ name: 'Loan', fields: [{ name: 'a', kind: 'string' }] }],
    }),
    reason: /whether it is required/,
  },
  entitiesNotAList: {
    reply: asText({ ...validReply, entities: 'many' }),
    reason: /entities must be a list/i,
  },
  entryNotAnObject: {
    reply: asText({ ...validReply, entities: ['Loan'] }),
    reason: /entry 1 must be an object/,
  },
  blankName: {
    reply: asText({
      ...validReply,
      entities: [{ name: '  ', fields: [{ name: 'a', kind: 'string', required: true }] }],
    }),
    reason: /name must be a non-empty string/,
  },
  nameWithNoLetters: {
    reply: asText({
      ...validReply,
      entities: [{ name: '!!!', fields: [{ name: 'a', kind: 'string', required: true }] }],
    }),
    reason: /no letters or digits/,
  },
  screenEntitiesNotAList: {
    reply: asText({
      ...validReply,
      screens: [{ name: 'Loans', destination: 'Loans', entities: 'Loan' }],
    }),
    reason: /entities must be a list/,
  },
};
