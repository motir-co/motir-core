// A directly built app as its first build left it (MOTIR-13581): the worked idea's plan,
// the files the first build's own renderer writes for it, and the manifest the job
// stores. Built from the first build's code, so the fixtures cannot drift from it.

import { parseDomainPlan } from '../../../../src/generation/domainPlan.js';
import type { ChangeManifest } from '../../../../src/generation/change/changeManifest.js';
import {
  reconcileChangeManifest,
  type ReconciledChange,
} from '../../../../src/generation/change/changePlan.js';
import { parseChangePlan } from '../../../../src/generation/change/changePlan.js';
import {
  DOMAIN_SCHEMA_PATH,
  renderDomainPlanWrites,
  screenPagePath,
  type CurrentFiles,
} from '../../../../src/generation/write/domainPlanFiles.js';
import { asText, validReply } from '../../fixtures/domainReplies.js';

export const builtPlan = parseDomainPlan(asText(validReply), 'internal_tool');
export const BUILT_AT = new Date('2026-12-22T10:20:30.000Z');
export const CHANGED_AT = new Date('2026-12-27T08:09:10.000Z');

const starter: CurrentFiles = {
  domainSchema: '// EXTENSION POINT — domain models go here.\n',
  enMessages: '{\n  "common": {\n    "signOut": "Sign out"\n  }\n}\n',
  zhMessages: '{\n  "common": {\n    "signOut": "退出"\n  }\n}\n',
  migrationNames: ['20260101000000_init'],
  reservedNames: ['User', 'user'],
};

const built = renderDomainPlanWrites({
  plan: builtPlan,
  generatedFiles: [],
  messages: { en: { 'domain.loans.title': 'Loans' }, zh: { 'domain.loans.title': '借出' } },
  current: starter,
  now: BUILT_AT,
});
const contentOf = (path: string): string =>
  built.writes.find((write) => write.path === path)?.content ?? '';

/** The schema the first build wrote. */
export const builtSchema = contentOf(DOMAIN_SCHEMA_PATH);

/** The copy's files as a change finds them. */
export const builtCurrent: CurrentFiles = {
  domainSchema: builtSchema,
  enMessages: contentOf('messages/en.json'),
  zhMessages: contentOf('messages/zh.json'),
  migrationNames: ['20260101000000_init', '20261222102030_add_domain_models'],
  reservedNames: ['User', 'user', 'EquipmentItem', 'equipment_item', 'Loan', 'loan'],
};

/** The manifest the job stored after the first build. */
export const builtManifest: ChangeManifest = {
  hostingUseCase: 'internal_tool',
  entities: builtPlan.entities.map((entity) => ({
    id: entity.id,
    name: entity.name,
    filePath: DOMAIN_SCHEMA_PATH,
  })),
  screens: builtPlan.screens.map((screen) => ({
    id: screen.id,
    name: screen.name,
    filePath: screenPagePath(screen),
  })),
};

type Reply = typeof validReply;
type Loose = {
  entities: (Record<string, unknown> & { name: string })[];
  screens: (Record<string, unknown> & { name: string })[];
  actions: Record<string, unknown>[];
};

/** The first build's reply, changed by `mutate`, as the text a change's design call answers. */
export function changeReply(mutate: (reply: Loose) => void): string {
  const reply = structuredClone(validReply) as Reply as unknown as Loose;
  mutate(reply);
  return JSON.stringify(reply);
}

/** A change reconciled against the built app's manifest. */
export function reconciled(
  mutate: (reply: Loose) => void,
  manifest: ChangeManifest = builtManifest,
): ReconciledChange {
  return reconcileChangeManifest(parseChangePlan(changeReply(mutate), 'internal_tool'), manifest);
}
