import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError } from '../errors.js';
import { installRepositoryCredential } from '../generation/generatorCredential.js';
import { missingGeneratorInputs, readGeneratorInputs } from '../generation/generatorInputs.js';
import { createGeneratorReporter } from '../generation/generatorReporter.js';
import { runGeneratorJob } from '../generation/runGeneratorJob.js';
import { hostedWorkspace } from '../hostedMode.js';

// `motir generate` (MOTIR-13159) — the hosted GENERATOR run. Started by the hosted
// launcher when the job's report URL is in the environment; typed anywhere else it
// refuses, naming the variables it reads. It takes no arguments and no options: the
// job's idea, derived use case and credentials all come from the environment.

/** The setup-failure exit code the launcher shares (`SETUP_FAILED`). */
const SETUP_FAILED = 20;

export async function generateCommand(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const missing = missingGeneratorInputs(env);
  if (missing.length > 0) {
    throw new CliError(
      `motir generate runs only in a hosted generator job; missing: ${missing.join(', ')}`,
      { exitCode: SETUP_FAILED },
    );
  }
  const inputs = readGeneratorInputs(env);
  const stateDir = mkdtempSync(join(tmpdir(), 'motir-generate-'));
  const credential = installRepositoryCredential({ token: inputs.repoToken, stateDir, env });
  try {
    const code = await runGeneratorJob({
      inputs,
      reporter: createGeneratorReporter({
        reportUrl: inputs.reportUrl,
        reportToken: inputs.reportToken,
      }),
      workspace: hostedWorkspace(env),
      log: (line) => process.stderr.write(`motir generate: ${line}\n`),
    });
    process.exitCode = code;
  } finally {
    credential.dispose();
  }
}
