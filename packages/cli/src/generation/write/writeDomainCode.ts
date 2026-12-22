// The generator's writing step (MOTIR-13153): turn the typed domain plan into the
// idea's own files and land them as ONE commit on the default branch.
//
// ORDER IS THE WHOLE GUARANTEE. Generate and render everything in memory, put the
// complete path set to the loaded path guard in ONE call before the first byte is
// written, write, stage exactly those paths, commit once, push once. A refusal
// never reaches the checkout; a rejected push leaves the remote as it was. The
// step keeps no allowed-path list of its own — the guard, built from the copy's
// own contract, decides. It stores nothing and reports no stage or terminal state.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DomainPlan } from '../domainPlan.js';
import type { GatewayModelCall } from '../gatewayModel.js';
import type { LoadedGenerationRules } from '../loadGenerationRules.js';
import { commitToDefaultBranch, type CommitToDefaultBranch } from './commitToDefaultBranch.js';
import {
  DOMAIN_SCHEMA_PATH,
  EN_MESSAGES_PATH,
  MIGRATIONS_DIRECTORY,
  ZH_MESSAGES_PATH,
  renderDomainPlanWrites,
  type CurrentFiles,
  type FileWrite,
  type WrittenEntry,
} from './domainPlanFiles.js';
import { GenerationWriteError } from './errors.js';
import { generateDomainCode, hasBannedWord } from './generateDomainCode.js';

export interface WriteDomainCodeInput {
  repositoryDir: string;
  domainPlan: DomainPlan;
  /** What `loadGenerationRules` returned. */
  rules: Pick<LoadedGenerationRules, 'packs' | 'pathGuard' | 'instructions'>;
  gateway: { baseUrl: string; token: string };
  /** Tests only. */
  modelCall?: GatewayModelCall;
  commit?: CommitToDefaultBranch;
  now?: () => Date;
}

export type WriteDomainCodeResult =
  | { outcome: 'written'; entities: WrittenEntry[]; screens: WrittenEntry[]; commitSha: string }
  | { outcome: 'refused'; refusedPaths: string[] }
  | { outcome: 'no_credit'; reason: string };

const COMMIT_MESSAGE = "feat: add the app's domain code";
const SCHEMA_DIRECTORY = 'prisma/schema';
const EXTENSION_FILES = ['features/index.ts', 'app/(authed)/(domain)/layout.tsx'];

function read(repositoryDir: string, path: string): string {
  try {
    return readFileSync(join(repositoryDir, path), 'utf8');
  } catch (cause) {
    throw new GenerationWriteError(
      'repository_unreadable',
      `${path} cannot be read from the copy.`,
      { cause },
    );
  }
}

function listDirectory(repositoryDir: string, path: string): string[] {
  try {
    return readdirSync(join(repositoryDir, path));
  } catch (cause) {
    throw new GenerationWriteError(
      'repository_unreadable',
      `${path} cannot be read from the copy.`,
      { cause },
    );
  }
}

/** Model and table names the copy's schema files already use. */
function reservedNames(repositoryDir: string): string[] {
  const names: string[] = [];
  for (const file of listDirectory(repositoryDir, SCHEMA_DIRECTORY).filter((f) =>
    f.endsWith('.prisma'),
  )) {
    const text = read(repositoryDir, `${SCHEMA_DIRECTORY}/${file}`);
    for (const match of text.matchAll(/^model\s+(\w+)/gm)) names.push(match[1] as string);
    for (const match of text.matchAll(/@@map\("([^"]+)"\)/g)) names.push(match[1] as string);
  }
  return names;
}

function readCurrentFiles(repositoryDir: string): CurrentFiles {
  return {
    domainSchema: read(repositoryDir, DOMAIN_SCHEMA_PATH),
    enMessages: read(repositoryDir, EN_MESSAGES_PATH),
    zhMessages: read(repositoryDir, ZH_MESSAGES_PATH),
    migrationNames: listDirectory(repositoryDir, MIGRATIONS_DIRECTORY).filter((name) =>
      /^\d{14}_/.test(name),
    ),
    reservedNames: reservedNames(repositoryDir),
  };
}

/** The files the model is shown, by path. */
function extensionFiles(repositoryDir: string, current: CurrentFiles): Record<string, string> {
  const files: Record<string, string> = { [DOMAIN_SCHEMA_PATH]: current.domainSchema };
  for (const path of EXTENSION_FILES) {
    if (existsSync(join(repositoryDir, path))) files[path] = read(repositoryDir, path);
  }
  return files;
}

/** Write every file, or restore the checkout to what it was. */
function writeAll(repositoryDir: string, writes: readonly FileWrite[]): () => void {
  const originals = new Map<string, string | null>();
  const restore = (): void => {
    for (const [path, original] of originals) {
      if (original === null) rmSync(join(repositoryDir, path), { force: true });
      else writeFileSync(join(repositoryDir, path), original);
    }
  };
  try {
    for (const { path, content } of writes) {
      const full = join(repositoryDir, path);
      const original = existsSync(full) ? readFileSync(full, 'utf8') : null;
      mkdirSync(dirname(full), { recursive: true });
      originals.set(path, original);
      writeFileSync(full, content);
    }
  } catch (cause) {
    restore();
    throw new GenerationWriteError('write_failed', 'The generated files could not be written.', {
      cause,
    });
  }
  return restore;
}

function assertNothingExists(repositoryDir: string, generated: readonly FileWrite[]): void {
  for (const { path } of generated) {
    if (existsSync(join(repositoryDir, path))) {
      throw new GenerationWriteError(
        'reply_invalid',
        `The reply writes ${path}, which already exists.`,
      );
    }
  }
}

function assertNoBannedWord(writes: readonly FileWrite[]): void {
  for (const { path, content } of writes) {
    if (hasBannedWord(path) || hasBannedWord(content)) {
      throw new GenerationWriteError(
        'banned_word',
        `The file ${path} uses a word the product does not use.`,
      );
    }
  }
}

export async function writeDomainCode(input: WriteDomainCodeInput): Promise<WriteDomainCodeResult> {
  const { repositoryDir, domainPlan, rules, gateway } = input;
  const current = readCurrentFiles(repositoryDir);
  const generated = await generateDomainCode({
    instructions: rules.instructions,
    plan: domainPlan,
    packs: rules.packs,
    currentFiles: extensionFiles(repositoryDir, current),
    gatewayBaseUrl: gateway.baseUrl,
    gatewayToken: gateway.token,
    modelCall: input.modelCall,
  });
  if (generated.outcome === 'no_credit') return generated;

  const rendered = renderDomainPlanWrites({
    plan: domainPlan,
    generatedFiles: generated.code.files,
    messages: generated.code.messages,
    current,
    now: (input.now ?? (() => new Date()))(),
  });
  assertNoBannedWord(rendered.writes);

  const verdict = rules.pathGuard.checkPaths(rendered.writes.map((write) => write.path));
  if (!verdict.ok) return { outcome: 'refused', refusedPaths: verdict.refusedPaths };

  assertNothingExists(repositoryDir, generated.code.files);
  const restore = writeAll(repositoryDir, rendered.writes);
  try {
    const commit = input.commit ?? commitToDefaultBranch;
    const commitSha = commit({
      repositoryDir,
      paths: rendered.writes.map((write) => write.path),
      message: COMMIT_MESSAGE,
    });
    return {
      outcome: 'written',
      entities: rendered.entities,
      screens: rendered.screens,
      commitSha,
    };
  } catch (error) {
    restore();
    throw error;
  }
}
