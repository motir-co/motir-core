// The one model call that writes the idea's code (MOTIR-13153): the loaded packs
// are the system message verbatim, the user message carries the caller's
// instructions, the plan, the file each screen must land at and the extension
// files as they stand, and the reply is validated into files and message keys.
// The step adds no coding rule of its own: the packs instruct, the plan decides.

import { composeSystemMessage } from '../domainDesign.js';
import { DomainDesignError } from '../domainDesignErrors.js';
import { stripFence, type DomainPlan } from '../domainPlan.js';
import { createGatewayModelCall, type GatewayModelCall } from '../gatewayModel.js';
import type { LoadedRulePack } from '../rulePackLoader.js';
import { GenerationWriteError } from './errors.js';
import { screenPagePath, type FileWrite, type GeneratedMessages } from './domainPlanFiles.js';

export interface GenerateDomainCodeInput {
  instructions: string;
  plan: DomainPlan;
  packs: readonly LoadedRulePack[];
  /** The extension files as they stand, by path, shown to the model. */
  currentFiles: Readonly<Record<string, string>>;
  gatewayBaseUrl: string;
  gatewayToken: string;
  /** Tests only: replaces the gateway call. */
  modelCall?: GatewayModelCall;
}

export interface GeneratedCode {
  files: FileWrite[];
  messages: GeneratedMessages;
}

export type GenerateDomainCodeResult =
  | { outcome: 'generated'; code: GeneratedCode }
  | { outcome: 'no_credit'; reason: string };

type Json = Record<string, unknown>;

const invalid = (reason: string): GenerationWriteError =>
  new GenerationWriteError('reply_invalid', reason);
const incomplete = (reason: string): GenerationWriteError =>
  new GenerationWriteError('reply_incomplete', reason);

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The word the product never uses for an app a person builds, assembled so this
// file does not itself hold it.
const BANNED_WORDS = [['proto', 'type'].join(''), String.fromCharCode(0x539f, 0x578b)];

/** `text` with every word the product never uses taken out. */
export function stripBannedWords(text: string): string {
  return BANNED_WORDS.reduce(
    (cleared, word) =>
      cleared.replace(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ''),
    text,
  );
}

/** True when `text` holds a word the product never uses. */
export function hasBannedWord(text: string): boolean {
  const lower = text.toLowerCase();
  return BANNED_WORDS.some((word) => lower.includes(word));
}

const TEST_PATH = /(^|\/)(tests?|e2e|__tests__)\/|\.(test|spec)\.[A-Za-z0-9]+$/;
const SCHEMA_OR_MIGRATION = /^prisma\//;
// A provider key read or a direct provider call: only the starter's gateway
// client may reach a model.
const PROVIDER_ACCESS =
  /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis|[A-Z]+_API_KEY/;
const CLIENT_IMPORT = /lib\/llm\/client/;

/** Repo-relative POSIX form of a path the model named. */
export function normalizePath(path: string): string {
  return path.replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '');
}

/** The reply's files, each held to the rules every generated file meets. */
export function parseFiles(value: unknown): FileWrite[] {
  if (!Array.isArray(value)) throw invalid('The reply has no list of files.');
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isObject(entry) || typeof entry.path !== 'string' || typeof entry.content !== 'string') {
      throw invalid(`File ${index + 1} of the reply needs a path and its content.`);
    }
    const path = normalizePath(entry.path.trim());
    if (path === '') throw invalid(`File ${index + 1} of the reply has no path.`);
    if (seen.has(path)) throw invalid(`The reply names ${path} twice.`);
    seen.add(path);
    if (TEST_PATH.test(path))
      throw invalid(`The reply writes a test file (${path}); tests are not generated.`);
    if (SCHEMA_OR_MIGRATION.test(path)) {
      throw invalid(
        `The reply writes ${path}; the schema and migrations are written from the plan.`,
      );
    }
    if (PROVIDER_ACCESS.test(entry.content)) {
      throw invalid(`The file ${path} reads a provider key or calls a provider directly.`);
    }
    if (hasBannedWord(path) || hasBannedWord(entry.content)) {
      throw new GenerationWriteError(
        'banned_word',
        `The file ${path} uses a word the product does not use.`,
      );
    }
    return { path, content: entry.content };
  });
}

function parseCatalogue(value: unknown, language: string): Record<string, string> {
  if (!isObject(value)) throw invalid(`The reply has no ${language} messages.`);
  const entries = Object.entries(value);
  for (const [key, text] of entries) {
    if (typeof text !== 'string' || !key.startsWith('domain.')) {
      throw invalid(`The ${language} message "${key}" must be a text under the domain namespace.`);
    }
    if (hasBannedWord(key) || hasBannedWord(text)) {
      throw new GenerationWriteError(
        'banned_word',
        `The ${language} message "${key}" uses a word the product does not use.`,
      );
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The reply's message keys: `domain.` only, the same keys in both catalogues. */
export function parseMessages(value: unknown): GeneratedMessages {
  if (!isObject(value)) throw invalid('The reply has no messages.');
  const en = parseCatalogue(value.en, 'en');
  const zh = parseCatalogue(value.zh, 'zh');
  const missing = Object.keys(en).filter((key) => !(key in zh));
  const extra = Object.keys(zh).filter((key) => !(key in en));
  if (missing.length > 0 || extra.length > 0) {
    throw invalid(
      `The en and zh messages must carry the same keys (${[...missing, ...extra][0]} differs).`,
    );
  }
  return { en, zh };
}

function checkPlanCoverage(
  plan: DomainPlan,
  files: readonly FileWrite[],
  replyActions: unknown,
): void {
  const paths = new Map(files.map((file) => [file.path, file.content]));
  for (const screen of plan.screens) {
    if (!paths.has(screenPagePath(screen))) {
      throw incomplete(`The reply has no page for the screen "${screen.name}".`);
    }
  }
  const byId = new Map<string, string[]>();
  if (Array.isArray(replyActions)) {
    for (const action of replyActions) {
      if (isObject(action) && typeof action.id === 'string' && Array.isArray(action.files)) {
        byId.set(
          action.id,
          action.files.filter((f): f is string => typeof f === 'string').map(normalizePath),
        );
      }
    }
  }
  for (const action of plan.actions) {
    const implementing = byId.get(action.id) ?? [];
    const contents = implementing.map((path) => paths.get(path));
    if (contents.length === 0 || contents.some((content) => content === undefined)) {
      throw incomplete(
        `The reply does not implement the action "${action.name}" in a file it wrote.`,
      );
    }
    if (
      action.kind === 'ai' &&
      !contents.some((content) => CLIENT_IMPORT.test(content as string))
    ) {
      throw incomplete(
        `The AI action "${action.name}" does not call the model through the gateway client.`,
      );
    }
  }
}

/** Validate the model's reply into files and message keys, against the plan. */
export function parseGeneratedCode(reply: string, plan: DomainPlan): GeneratedCode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(reply));
  } catch (cause) {
    throw new GenerationWriteError('reply_invalid', 'The reply is not a JSON object.', { cause });
  }
  if (!isObject(parsed)) throw invalid('The reply is not a JSON object.');
  const files = parseFiles(parsed.files);
  checkPlanCoverage(plan, files, parsed.actions);
  return { files, messages: parseMessages(parsed.messages) };
}

/** The user message: the brief, the plan with its ids, where each screen lands, the files as they stand, and the reply shape. */
export function composeWriteMessage(input: GenerateDomainCodeInput): string {
  const screens = input.plan.screens.map((screen) => ({
    id: screen.id,
    name: screen.name,
    path: screenPagePath(screen),
  }));
  return [
    `Instructions:\n${input.instructions}`,
    `Domain plan:\n${JSON.stringify(input.plan, null, 2)}`,
    `Each screen is a page at exactly this path:\n${JSON.stringify(screens, null, 2)}`,
    `The extension files as they stand:\n${JSON.stringify(input.currentFiles, null, 2)}`,
    'Answer with a single JSON object and nothing else, shaped as:',
    '{ "files": [ { "path": string, "content": string } ], "actions": [ { "id": string (a plan action id), "files": [ paths of the files above that implement it ] } ], "messages": { "en": { "domain.<key>": string }, "zh": { "domain.<key>": string } } }',
    'Every screen and every action in the plan is written; the schema and the migration are written from the plan, not by you.',
  ].join('\n\n');
}

export async function generateDomainCode(
  input: GenerateDomainCodeInput,
): Promise<GenerateDomainCodeResult> {
  const modelCall = input.modelCall ?? createGatewayModelCall();
  let answer;
  try {
    answer = await modelCall({
      baseUrl: input.gatewayBaseUrl,
      token: input.gatewayToken,
      system: composeSystemMessage(input.packs),
      user: composeWriteMessage(input),
    });
  } catch (error) {
    if (error instanceof DomainDesignError) {
      throw new GenerationWriteError('gateway_failed', error.reason, { cause: error });
    }
    throw error;
  }
  if (answer.outcome === 'no_credit') return { outcome: 'no_credit', reason: answer.reason };
  return { outcome: 'generated', code: parseGeneratedCode(answer.content, input.plan) };
}
