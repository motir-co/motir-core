/**
 * `node imageTenantStacksCheck.mjs <dir>` — the runtime image carries every AWS
 * tenant stack template where its bundles look for them (MOTIR-12523).
 *
 * The AWS hosting adapter applies CloudFormation templates it READS FROM DISK at
 * run time (`packages/orchestrator/src/adapters/aws/tenantStacks.ts`). In the
 * image every caller is an esbuild bundle — `/app/worker/worker.mjs`,
 * `/app/hosting/deploy-check.mjs` — and a bundle carries code, not data files, so
 * the directory has to be in the image on purpose. The Dockerfile copies it to
 * `/app/aws-tenant-stacks`, where the locator's upward walk from every bundle
 * reaches it, and runs this check over it. Without the check a build that lost
 * the copy would pass every lane and fail on the first AWS stack step in
 * production, with an ENOENT naming a path nobody chose — which is how the
 * missing copy was found.
 *
 * The templates expected are the ones the directory's `parameters.json` lists,
 * so no second list of file names lives here. Exit 0 when every listed template
 * is a non-empty file, 1 with every problem listed.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * What `dir` holds against what its manifest lists.
 *
 * @param {string} dir
 * @returns {{ templates: string[]; problems: string[] }}
 */
export function inspectTenantStacks(dir) {
  const manifestPath = join(dir, 'parameters.json');
  if (!existsSync(manifestPath)) {
    return { templates: [], problems: [`${manifestPath} is missing`] };
  }
  /** @type {unknown} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    // `JSON.parse` throws only a SyntaxError.
    const reason = /** @type {Error} */ (err).message;
    return { templates: [], problems: [`${manifestPath} is not JSON: ${reason}`] };
  }
  const listed =
    manifest && typeof manifest === 'object' && 'templates' in manifest
      ? /** @type {{ templates: unknown }} */ (manifest).templates
      : undefined;
  if (!listed || typeof listed !== 'object' || Object.keys(listed).length === 0) {
    return { templates: [], problems: [`${manifestPath} lists no templates`] };
  }
  const templates = Object.keys(listed).sort();
  const problems = [];
  for (const template of templates) {
    const path = join(dir, template);
    if (!existsSync(path)) problems.push(`${path} is missing`);
    else if (!statSync(path).isFile()) problems.push(`${path} is not a file`);
    else if (statSync(path).size === 0) problems.push(`${path} is empty`);
  }
  return { templates, problems };
}

/**
 * @param {string[]} argv
 * @param {(line: string) => void} log
 * @returns {number} the exit code
 */
export function main(argv, log) {
  const [dir] = argv;
  if (!dir) {
    log('usage: node imageTenantStacksCheck.mjs <dir>');
    return 1;
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    log(`image-tenant-stacks-check: not a directory: ${dir}`);
    return 1;
  }
  const { templates, problems } = inspectTenantStacks(dir);
  if (problems.length > 0) {
    log(`image-tenant-stacks-check: ${problems.length} problem(s) in ${dir}:`);
    for (const problem of problems) log(`  ${problem}`);
    return 1;
  }
  log(`image-tenant-stacks-check: ${templates.length} template(s) in ${dir}`);
  for (const template of templates) log(`  ${template}`);
  return 0;
}

/* v8 ignore start -- the CLI entry: the Dockerfile runs it, the tests call main(). */
const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2), (line) => console.error(line));
}
/* v8 ignore stop */
