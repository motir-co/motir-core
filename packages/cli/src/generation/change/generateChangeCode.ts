// The model call that writes a change's code (MOTIR-13581). It asks for the files the
// change writes — a new file, or the COMPLETE new content of one that exists — and the
// message keys it adds. The reply is held to the first build's own rules by the first
// build's own validators: no test file, no schema or migration path, no direct provider
// access, no word the product never uses, `domain.`-only keys at en/zh parity.

import { composeSystemMessage } from '../domainDesign.js';
import { DomainDesignError } from '../domainDesignErrors.js';
import { stripFence, type DomainScreen } from '../domainPlan.js';
import { createGatewayModelCall, type GatewayModelCall } from '../gatewayModel.js';
import type { LoadedRulePack } from '../rulePackLoader.js';
import { screenPagePath, type FileWrite } from '../write/domainPlanFiles.js';
import { GenerationWriteError } from '../write/errors.js';
import { parseFiles, parseMessages, type GeneratedCode } from '../write/generateDomainCode.js';
import type { ReconciledChange } from './changePlan.js';
import type { SchemaChange } from './changeSchema.js';

export interface GenerateChangeCodeInput {
  /** The confirmed change, in the person's words. */
  changeText: string;
  change: ReconciledChange;
  /** The domain as the schema will really hold it. */
  schemaChange: Pick<SchemaChange, 'plan' | 'retired' | 'relaxed'>;
  packs: readonly LoadedRulePack[];
  /** The allowed entries of the copy's contract. */
  allowedPaths: readonly string[];
  /** The copy's own domain files as they stand, by path, with the schema as the change leaves it. */
  currentFiles: Readonly<Record<string, string>>;
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** Tests only: replaces the gateway call. */
  modelCall?: GatewayModelCall;
}

export type GenerateChangeCodeResult =
  | { outcome: 'generated'; code: GeneratedCode }
  | { outcome: 'no_credit'; reason: string };

/** The screens the change adds: each needs its page written. */
export function newScreens(change: ReconciledChange): DomainScreen[] {
  const kept = new Set(change.keptScreenIds);
  return change.plan.screens.filter((screen) => !kept.has(screen.id));
}

/** Validate the reply into files and message keys. Every new screen must have its page. */
export function parseChangeCode(reply: string, change: ReconciledChange): GeneratedCode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(reply));
  } catch (cause) {
    throw new GenerationWriteError('reply_invalid', 'The reply is not a JSON object.', { cause });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GenerationWriteError('reply_invalid', 'The reply is not a JSON object.');
  }
  const reply_ = parsed as { files?: unknown; messages?: unknown };
  const files: FileWrite[] = parseFiles(reply_.files);
  const written = new Set(files.map((file) => file.path));
  for (const screen of newScreens(change)) {
    if (!written.has(screenPagePath(screen))) {
      throw new GenerationWriteError(
        'reply_incomplete',
        `The reply has no page for the new screen "${screen.name}".`,
      );
    }
  }
  return { files, messages: parseMessages(reply_.messages) };
}

/** The user message of the change's write call. */
export function composeChangeWriteMessage(input: GenerateChangeCodeInput): string {
  const { change, schemaChange } = input;
  const pages = change.plan.screens.map((screen) => ({
    id: screen.id,
    name: screen.name,
    path: screenPagePath(screen),
    new: !change.keptScreenIds.includes(screen.id),
  }));
  return [
    `Change asked for:\n${input.changeText}`,
    `The app's domain after the change:\n${JSON.stringify(schemaChange.plan, null, 2)}`,
    `Each screen is a page at exactly this path. A screen marked new has no page yet:\n${JSON.stringify(pages, null, 2)}`,
    `Removed by the change, so nothing may still use them:\n${JSON.stringify(
      {
        entities: change.removedEntities.map((entry) => entry.name),
        screens: change.removedScreens.map((entry) => entry.filePath),
      },
      null,
      2,
    )}`,
    `Fields the app no longer has. Their columns stay in the schema and are optional, so never read or write them:\n${JSON.stringify(schemaChange.retired, null, 2)}`,
    `Fields that were required and may now hold no value (null), so every use of one, in a file above too, must allow that:\n${JSON.stringify(schemaChange.relaxed, null, 2)}`,
    `Files may only be written under these paths:\n${input.allowedPaths.join('\n')}`,
    `The app's own files as they stand, with the schema already as it is after the change:\n${JSON.stringify(input.currentFiles, null, 2)}`,
    'Answer with a single JSON object and nothing else, shaped as:',
    '{ "files": [ { "path": string, "content": string } ], "messages": { "en": { "domain.<key>": string }, "zh": { "domain.<key>": string } } }',
    'Write only the files the change needs: a new file, or the complete new content of a file above. Every new screen gets its page. A field that is not required in the domain above can hold no value, even where the change asked for it to be required: ask for it in the form, and allow null where it is read. The schema and the migration are written from the domain above, not by you. Add message keys only: never repeat a key the app already has.',
  ].join('\n\n');
}

export async function generateChangeCode(
  input: GenerateChangeCodeInput,
): Promise<GenerateChangeCodeResult> {
  const modelCall = input.modelCall ?? createGatewayModelCall();
  let answer;
  try {
    answer = await modelCall({
      baseUrl: input.gatewayBaseUrl,
      token: input.gatewayToken,
      system: composeSystemMessage(input.packs),
      user: composeChangeWriteMessage(input),
    });
  } catch (error) {
    if (error instanceof DomainDesignError) {
      throw new GenerationWriteError('gateway_failed', error.reason, { cause: error });
    }
    throw error;
  }
  if (answer.outcome === 'no_credit') return { outcome: 'no_credit', reason: answer.reason };
  return { outcome: 'generated', code: parseChangeCode(answer.content, input.change) };
}
