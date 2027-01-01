/* eslint-disable no-console -- a CLI operator script: console IS its output surface */
/**
 * `pnpm import-proof:jira` (MOTIR-9331) — builds the import sample fixture
 * (`tests/fixtures/importSample`) as a real project on a Jira Cloud site, and
 * records which Jira issue and sprint each fixture id became.
 *
 * It refuses a project that already holds an issue or a sprint and never deletes
 * anything, so a rerun starts with a person emptying the project. Everything it
 * can check, it checks before its first write. A failure after that still writes
 * the record of what was created, and exits 1.
 *
 * Run `pnpm import-proof:jira --help` for the environment variables. No database.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProject, loadTranslation } from '../../../tests/fixtures/importSample/index';
import type { FixtureProject, TranslationTable } from '../../../tests/fixtures/importSample/types';
import { buildPlan, type JiraPlan } from './buildPlan';
import { readConfig, requiredVariables, type Env } from './config';
import { describeOperation, executePlan } from './execute';
import { emptyIdMap, writeIdMap } from './idMap';
import { JiraClient, type JiraCredential } from './jiraClient';
import { preflight } from './preflight';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const DEFAULT_OUT = '.import-proof/jira-id-map.json';

export interface LoaderDeps {
  env: Env;
  log?: (line: string) => void;
  logError?: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  project?: FixtureProject;
  translation?: TranslationTable;
}

export function usage(project: FixtureProject): string {
  const variables = requiredVariables(project);
  const width = Math.max(...variables.map(({ name }) => name.length));
  return [
    'Usage: pnpm import-proof:jira [--out <path>] [--dry-run]',
    '',
    `  --out <path>  where to write the record (default ${DEFAULT_OUT})`,
    '  --dry-run     print the plan; contact nothing, write nothing, need no variables',
    '',
    'Environment variables, all required:',
    ...variables.map(({ name, holds }) => `  ${name.padEnd(width)}  ${holds}`),
  ].join('\n');
}

function parseFlags(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      out: { type: 'string', default: DEFAULT_OUT },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }).values;
}

function printPlan(plan: JiraPlan, log: (line: string) => void): void {
  plan.operations.forEach((op, index) => log(`${index + 1}. ${describeOperation(op)}`));
  log(`${plan.operations.length} operations; ${plan.unholdable.length} facts Jira cannot hold`);
}

async function load(
  project: FixtureProject,
  plan: JiraPlan,
  out: string,
  deps: LoaderDeps & { log: (line: string) => void },
): Promise<void> {
  const config = readConfig(deps.env, project);
  const client = (credential: JiraCredential) =>
    new JiraClient({
      site: config.site,
      credential,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
    });
  const loader = client(config.loader);
  const authors = new Map([...config.authors].map(([id, credential]) => [id, client(credential)]));
  const { projectKey } = config;
  const { operations } = plan;
  const site = await preflight({ projectKey, project, operations, loader, authors });

  const startedAt = deps.now?.() ?? new Date();
  const record = emptyIdMap(config.site, projectKey, startedAt, plan.unholdable);
  // Written once before the first Jira write, so a path that cannot be written
  // stops the run while the project is still empty.
  await writeIdMap(out, record);
  try {
    await executePlan({ site, record, loader, authors }, operations, deps.log);
  } finally {
    await writeIdMap(out, record);
    const created = `${Object.keys(record.items).length} issues and ${Object.keys(record.sprints).length} sprints`;
    deps.log(`Record written to ${out}: ${created}.`);
  }
}

export async function main(argv: string[], deps: LoaderDeps): Promise<number> {
  const project = deps.project ?? loadProject();
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  try {
    const flags = parseFlags(argv);
    if (flags.help) {
      log(usage(project));
      return EXIT_OK;
    }
    const plan = buildPlan(project, deps.translation ?? loadTranslation());
    if (flags['dry-run']) printPlan(plan, log);
    else await load(project, plan, flags.out, { ...deps, log });
    return EXIT_OK;
  } catch (error) {
    logError(`import-proof:jira: ${(error as Error).message}`);
    return EXIT_ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2), { env: process.env }).then((code) => {
    process.exitCode = code;
  });
}
