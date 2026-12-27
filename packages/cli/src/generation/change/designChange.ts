// The design step of a change (MOTIR-13581): one model call that turns the change text
// and the app as it stands into the app's RESULTING domain. No rule pack is added for a
// change: the loaded packs are the system message, exactly as for a first build, and the
// user message carries what only a change has — the change, the stored manifest, the
// schema as it stands, the paths the copy's contract allows and the reply shape. The
// reply is a value in memory: this step writes nothing.

import { composeSystemMessage } from '../domainDesign.js';
import { DomainDesignError } from '../domainDesignErrors.js';
import { ACTION_KINDS, FIELD_KINDS } from '../domainPlan.js';
import { createGatewayModelCall, type GatewayModelCall } from '../gatewayModel.js';
import type { LoadedRulePack, ServedUseCase } from '../rulePackLoader.js';
import type { ChangeManifest } from './changeManifest.js';
import { retiredFields } from './changeSchema.js';
import { MANIFEST_ID_KEY, parseChangePlan, type ParsedChangePlan } from './changePlan.js';

export interface DesignChangeInput {
  /** The confirmed change, in the person's words. */
  changeText: string;
  manifest: ChangeManifest;
  hostingUseCase: ServedUseCase;
  packs: readonly LoadedRulePack[];
  /** The allowed entries of the copy's contract, as its path guard reports them. */
  allowedPaths: readonly string[];
  /** The copy's domain schema as it stands, so the reply can name the fields an entity keeps. */
  currentSchema: string;
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** Tests only: replaces the gateway call. */
  modelCall?: GatewayModelCall;
}

export type DesignChangeResult =
  | { outcome: 'designed'; parsed: ParsedChangePlan }
  | { outcome: 'no_credit'; reason: string };

/** The user message of the change's design call. */
export function composeChangeDesignMessage(input: DesignChangeInput): string {
  const { manifest } = input;
  const retired = retiredFields(input.currentSchema, manifest.entities);
  return [
    `Change asked for:\n${input.changeText}`,
    `Hosting use case: ${input.hostingUseCase}`,
    `The app as it stands. Its entities and screens, each with the id it keeps:\n${JSON.stringify(
      { entities: manifest.entities, screens: manifest.screens },
      null,
      2,
    )}`,
    `Its domain schema as it stands:\n${input.currentSchema.trim() === '' ? '(empty)' : input.currentSchema}`,
    `Fields that are no longer part of the app. An earlier change took them out, and the schema keeps their columns, each marked retired, only for the old values. Leave every one of them out of your answer unless this change asks for that field back:\n${JSON.stringify(retired, null, 2)}`,
    `Files may only be written under these paths:\n${input.allowedPaths.join('\n')}`,
    'Answer with a single JSON object and nothing else: the WHOLE domain of the app as it is after the change, shaped as:',
    `{ "entities": [ { "${MANIFEST_ID_KEY}": string (the id above, for an entity the app already has; leave out for a new one), "name": string, "fields": [ { "name": string, "kind": string, "required": boolean, "relation": string (the name of another entity; only for kind "relation") } ] } ],`,
    `  "screens": [ { "${MANIFEST_ID_KEY}": string (the id above, for a screen the app already has; leave out for a new one), "name": string, "destination": string, "entities": [ entity names the screen shows ] } ],`,
    '  "actions": [ { "name": string, "kind": string, "description": string, "entity": string (optional, an entity name) } ] }',
    `Field kinds: ${FIELD_KINDS.join(', ')}. Action kinds: ${ACTION_KINDS.join(', ')}; use "ai" only where the change needs a model.`,
    'A field the app already has keeps its name and its kind. Its kind may only become "string" or "text" (from int, float, boolean or date) or "float" (from int). For any other new kind, and for a relation to another entity, leave the old field out and add a field with a name the entity does not have yet, a retired one included. A field you leave out keeps its stored values but is no longer part of the app.',
    'List every entity and screen the app keeps, with the fields it has after the change. An entity or a screen you leave out is removed from the app. Change only what the change asks for.',
  ].join('\n');
}

export async function designChange(input: DesignChangeInput): Promise<DesignChangeResult> {
  if (input.changeText.trim() === '') {
    throw new DomainDesignError('invalid_input', 'There is no change to make.');
  }
  if (input.gatewayBaseUrl.trim() === '') {
    throw new DomainDesignError('gateway_not_configured', 'The model gateway address is blank.');
  }
  if (input.gatewayToken.trim() === '') {
    throw new DomainDesignError('gateway_not_configured', 'The per-app token is blank.');
  }
  const modelCall = input.modelCall ?? createGatewayModelCall();
  const answer = await modelCall({
    baseUrl: input.gatewayBaseUrl,
    token: input.gatewayToken,
    system: composeSystemMessage(input.packs),
    user: composeChangeDesignMessage(input),
  });
  if (answer.outcome === 'no_credit') return { outcome: 'no_credit', reason: answer.reason };
  return { outcome: 'designed', parsed: parseChangePlan(answer.content, input.hostingUseCase) };
}
