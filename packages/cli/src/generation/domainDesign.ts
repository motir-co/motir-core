// The generator's first step (MOTIR-13152): turn the idea and the derived hosting
// use case, under the packs the entry point returned, into one typed domain plan
// by calling the model once through the gateway. The plan is a value in memory:
// this step writes no file, commits nothing, stores nothing and emits no event.

import type { DomainDesignResult } from './domainDesignErrors.js';
import { DomainDesignError } from './domainDesignErrors.js';
import { parseDomainPlan, ACTION_KINDS, FIELD_KINDS } from './domainPlan.js';
import { createGatewayModelCall, type GatewayModelCall } from './gatewayModel.js';
import type { LoadedRulePack, ServedUseCase } from './rulePackLoader.js';

export interface DesignDomainInput {
  /** The person's idea, carried unchanged. */
  idea: string;
  /** The derived hosting use case, in the shipped vocabulary's spelling. */
  hostingUseCase: ServedUseCase;
  /** The packs `loadGenerationRules` returned. */
  packs: readonly LoadedRulePack[];
  /** The gateway app-lane origin and the per-app token, handed in by the caller. */
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** Tests only: replaces the gateway call. */
  modelCall?: GatewayModelCall;
}

/** The system message: the packs' text in the order they were loaded, and nothing else. */
export function composeSystemMessage(packs: readonly LoadedRulePack[]): string {
  return packs.map((pack) => pack.text.trim()).join('\n\n');
}

/** The user message: the idea unchanged, the derived use case, and the shape of the one JSON object asked for. */
export function composeUserMessage(idea: string, hostingUseCase: ServedUseCase): string {
  return [
    `Idea:\n${idea}`,
    `Hosting use case: ${hostingUseCase}`,
    'Answer with a single JSON object and nothing else, shaped as:',
    '{ "entities": [ { "name": string, "fields": [ { "name": string, "kind": string, "required": boolean, "relation": string (the name of another entity; only for kind "relation") } ] } ],',
    '  "screens": [ { "name": string, "destination": string, "entities": [ entity names the screen shows ] } ],',
    '  "actions": [ { "name": string, "kind": string, "description": string, "entity": string (optional, an entity name) } ] }',
    `Field kinds: ${FIELD_KINDS.join(', ')}. Action kinds: ${ACTION_KINDS.join(', ')}; use "ai" only where the idea needs a model.`,
    'Give every entity at least one field and the app at least one entity and one screen. Name each destination the person can go to; screens that share a destination use the same name.',
  ].join('\n');
}

export async function designDomain(input: DesignDomainInput): Promise<DomainDesignResult> {
  if (input.idea.trim() === '') {
    throw new DomainDesignError('invalid_input', 'There is no idea to design an app from.');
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
    user: composeUserMessage(input.idea, input.hostingUseCase),
  });
  if (answer.outcome === 'no_credit') return { outcome: 'no_credit', reason: answer.reason };
  return { outcome: 'designed', plan: parseDomainPlan(answer.content, input.hostingUseCase) };
}
