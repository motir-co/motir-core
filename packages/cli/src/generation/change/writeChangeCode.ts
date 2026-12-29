// The write step of a change (MOTIR-13581): land the change's files as ONE commit on the
// default branch.
//
// ORDER IS THE WHOLE GUARANTEE, as it is for a first build. Generate and render
// everything in memory; put the COMPLETE path set — every write and every deletion — to
// the loaded path guard in ONE call before the first byte is written; then write, delete,
// stage exactly those paths, commit once and push once. The step keeps no allowed-path
// list of its own: the guard, built from the copy's own contract, decides.
//
// One rule the guard cannot see sits on top of it: the contract allows NEW migrations
// only, so a proposed path inside the migrations folder that already exists is refused
// too, through the same refused-paths outcome. Neither refusal writes a byte. Anything
// that fails after the first write restores the checkout to what it was.
//
// The two later stages are reported from between the writes, and each report is answered
// with what to do there (MOTIR-13749). `end` restores the checkout and hands the boundary
// back, which is not a failure; `finish_up` commits what the finished stages wrote and
// nothing more. A resumed run hands in the writes it had rendered, so it calls no model.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChangeStage } from '../../../../../lib/hosting/changeStageEvents';
import type { GatewayModelCall } from '../gatewayModel.js';
import type { LoadedGenerationRules } from '../loadGenerationRules.js';
import type { StageDecision } from '../stageGate.js';
import {
  commitToDefaultBranch,
  headCommit,
  type CommitToDefaultBranch,
} from '../write/commitToDefaultBranch.js';
import {
  DOMAIN_SCHEMA_PATH,
  EN_MESSAGES_PATH,
  MIGRATIONS_DIRECTORY,
  ZH_MESSAGES_PATH,
  type CurrentFiles,
  type FileWrite,
  type WrittenEntry,
} from '../write/domainPlanFiles.js';
import { GenerationWriteError } from '../write/errors.js';
import { hasBannedWord, stripBannedWords } from '../write/generateDomainCode.js';
import type { ReconciledChange } from './changePlan.js';
import { renderChangeWrites, type RenderedChange } from './changePlanFiles.js';
import { renderSchemaChange } from './changeSchema.js';
import { generateChangeCode } from './generateChangeCode.js';

export interface WriteChangeCodeInput {
  repositoryDir: string;
  /** The confirmed change, in the person's words. */
  changeText: string;
  change: ReconciledChange;
  /** What `loadGenerationRules` returned. */
  rules: Pick<LoadedGenerationRules, 'packs' | 'pathGuard'>;
  gateway: { baseUrl: string; token: string };
  /**
   * Told each stage just before the files it names are written, with everything the change
   * rendered, and answers what to do there. No answer begins the stage.
   */
  onStage?: (
    stage: Exclude<ChangeStage, 'change_entities_schema'>,
    rendered: RenderedChange,
  ) => Promise<StageDecision | void>;
  /** The writes a paused run of this change had rendered: used in place of the model call. */
  rendered?: RenderedChange;
  /** Tests only. */
  modelCall?: GatewayModelCall;
  commit?: CommitToDefaultBranch;
  now?: () => Date;
}

export type WriteChangeCodeResult =
  | { outcome: 'written'; entities: WrittenEntry[]; screens: WrittenEntry[]; commitSha: string }
  | { outcome: 'refused'; refusedPaths: string[] }
  /** The run was told to end at a stage: the checkout is as it was, and nothing failed. */
  | { outcome: 'ended' }
  | { outcome: 'no_credit'; reason: string };

const SCHEMA_DIRECTORY = 'prisma/schema';
/** The trees a change may rewrite, shown to the model as they stand. */
const DOMAIN_TREES = ['app/(authed)/(domain)', 'app/api/domain', 'features'];
/** The most of the copy's own files, in characters, that one model call is shown. */
export const CURRENT_FILES_BUDGET = 200_000;
const COMMIT_SUBJECT_MAX = 72;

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

/** Every file under `path`, repo-relative, in name order. A tree the copy lacks is empty. */
function walk(repositoryDir: string, path: string): string[] {
  const full = join(repositoryDir, path);
  if (!existsSync(full)) return [];
  return readdirSync(full)
    .sort()
    .flatMap((name) => {
      const child = `${path}/${name}`;
      return statSync(join(repositoryDir, child)).isDirectory()
        ? walk(repositoryDir, child)
        : [child];
    });
}

/** The copy's own domain files, by path, up to the budget; the schema always first. */
export function domainFiles(repositoryDir: string, schema: string): Record<string, string> {
  const files: Record<string, string> = { [DOMAIN_SCHEMA_PATH]: schema };
  let spent = schema.length;
  for (const path of DOMAIN_TREES.flatMap((tree) => walk(repositoryDir, tree))) {
    const content = read(repositoryDir, path);
    if (spent + content.length > CURRENT_FILES_BUDGET) continue;
    spent += content.length;
    files[path] = content;
  }
  return files;
}

/** One line naming the change: capped, with control characters and forbidden words cleared. */
export function changeCommitMessage(changeText: string): string {
  const prefix = 'feat: ';
  const cleared = stripBannedWords(changeText)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleared === '') return `${prefix}change the app`;
  const room = COMMIT_SUBJECT_MAX - prefix.length;
  return `${prefix}${cleared.length > room ? `${cleared.slice(0, room - 1).trimEnd()}…` : cleared}`;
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

/** Records what each touched path held, so the checkout can be put back. */
function checkoutEditor(repositoryDir: string) {
  const originals = new Map<string, string | null>();
  const remember = (path: string): string => {
    const full = join(repositoryDir, path);
    if (!originals.has(path)) {
      originals.set(path, existsSync(full) ? readFileSync(full, 'utf8') : null);
    }
    return full;
  };
  return {
    write(writes: readonly FileWrite[]): void {
      for (const { path, content } of writes) {
        const full = remember(path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    },
    remove(paths: readonly string[]): void {
      for (const path of paths) rmSync(remember(path), { force: true });
    },
    /** The touched paths whose content is no longer what the checkout held. */
    changed(): string[] {
      return [...originals].flatMap(([path, original]) =>
        readFileSync(join(repositoryDir, path), 'utf8') === original ? [] : [path],
      );
    },
    restore(): void {
      for (const [path, original] of originals) {
        const full = join(repositoryDir, path);
        if (original === null) rmSync(full, { force: true });
        else {
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, original);
        }
      }
    },
  };
}

/** Ask for the change's code and render every write it makes, in memory. */
async function renderChange(
  input: WriteChangeCodeInput,
): Promise<
  { outcome: 'rendered'; rendered: RenderedChange } | { outcome: 'no_credit'; reason: string }
> {
  const { repositoryDir, change, rules, gateway } = input;
  const current = readCurrentFiles(repositoryDir);
  // Before the model call: a schema change that cannot be made is refused with nothing
  // spent on its code, and the code is written against the schema as it will really be.
  const schemaChange = renderSchemaChange(change, current, (input.now ?? (() => new Date()))());
  const generated = await generateChangeCode({
    changeText: input.changeText,
    change,
    schemaChange,
    packs: rules.packs,
    allowedPaths: rules.pathGuard.allowedPaths,
    currentFiles: domainFiles(repositoryDir, schemaChange.schema),
    gatewayBaseUrl: gateway.baseUrl,
    gatewayToken: gateway.token,
    modelCall: input.modelCall,
  });
  if (generated.outcome === 'no_credit') return generated;
  return {
    outcome: 'rendered',
    rendered: renderChangeWrites({
      change,
      generatedFiles: generated.code.files,
      messages: generated.code.messages,
      current,
      schemaChange,
    }),
  };
}

/**
 * The screens the repository holds when a change is finished early: the ones it leaves whose
 * page is there, and the ones it was going to remove whose page still is.
 */
function standingScreens(
  repositoryDir: string,
  change: ReconciledChange,
  rendered: RenderedChange,
  notRemoved: readonly string[],
): WrittenEntry[] {
  return [
    ...rendered.screens.filter((screen) => existsSync(join(repositoryDir, screen.filePath))),
    ...change.removedScreens.filter((screen) => notRemoved.includes(screen.filePath)),
  ];
}

export async function writeChangeCode(input: WriteChangeCodeInput): Promise<WriteChangeCodeResult> {
  const { repositoryDir, change, rules } = input;
  const answer = input.rendered
    ? { outcome: 'rendered' as const, rendered: input.rendered }
    : await renderChange(input);
  if (answer.outcome === 'no_credit') return answer;
  const { rendered } = answer;
  const writes = [...rendered.schemaWrites, ...rendered.screenWrites, ...rendered.logicWrites];
  assertNoBannedWord(writes);
  const deletions = rendered.deletions.filter((path) => existsSync(join(repositoryDir, path)));
  const paths = [...writes.map((write) => write.path), ...deletions];
  if (paths.length === 0) {
    throw new GenerationWriteError('reply_incomplete', 'The change wrote nothing.');
  }

  // ONE guard call over everything proposed, then the one rule the guard cannot see.
  const verdict = rules.pathGuard.checkPaths(paths);
  const refused = verdict.ok ? [] : [...verdict.refusedPaths];
  for (const path of paths) {
    const existingMigration =
      path.startsWith(`${MIGRATIONS_DIRECTORY}/`) && existsSync(join(repositoryDir, path));
    if (existingMigration && !refused.includes(path)) refused.push(path);
  }
  if (refused.length > 0) return { outcome: 'refused', refusedPaths: refused };

  const commit = input.commit ?? commitToDefaultBranch;
  const message = changeCommitMessage(input.changeText);
  const editor = checkoutEditor(repositoryDir);
  try {
    editor.write(rendered.schemaWrites);
    for (const [stage, stageWrites] of [
      ['change_screens', rendered.screenWrites],
      ['change_domain_logic', rendered.logicWrites],
    ] as const) {
      const decision = await input.onStage?.(stage, rendered);
      if (decision === 'end') {
        editor.restore();
        return { outcome: 'ended' };
      }
      if (decision === 'finish_up') {
        const changed = editor.changed();
        return {
          outcome: 'written',
          entities: rendered.entities,
          screens: standingScreens(repositoryDir, change, rendered, deletions),
          // A change whose finished stages altered no file has nothing to commit.
          commitSha:
            changed.length > 0
              ? commit({ repositoryDir, paths: changed, message })
              : headCommit(repositoryDir),
        };
      }
      editor.write(stageWrites);
    }
    editor.remove(deletions);
    const commitSha = commit({ repositoryDir, paths, message });
    return {
      outcome: 'written',
      entities: rendered.entities,
      screens: rendered.screens,
      commitSha,
    };
  } catch (error) {
    editor.restore();
    if (error instanceof GenerationWriteError) throw error;
    throw new GenerationWriteError('write_failed', 'The change could not be written.', {
      cause: error,
    });
  }
}
