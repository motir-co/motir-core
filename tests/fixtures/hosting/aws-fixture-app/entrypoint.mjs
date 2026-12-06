// The fixture image's ENTRYPOINT (MOTIR-12561): loads the variables Motir's
// function release keeps in Secrets Manager (environment.mjs), then runs the
// command it was given — the image's CMD, the manifest's `startCommand` — with
// them, and exits with that command's status. Off a function release no ARN is
// set, so it adds nothing and simply runs the command.

import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { EnvironmentError, resolveEnvironment } from './environment.mjs';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('entrypoint: no command to run');
  process.exit(64);
}

async function readSecret(secretId, versionId) {
  const { SecretsManagerClient, GetSecretValueCommand } =
    await import('@aws-sdk/client-secrets-manager');
  const out = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({
      SecretId: secretId,
      ...(versionId ? { VersionId: versionId } : {}),
    }),
  );
  return out.SecretString;
}

let added;
try {
  added = await resolveEnvironment(process.env, readSecret);
} catch (error) {
  // Only an EnvironmentError's message is printed: it names variables, never
  // their values. Anything else is reported by its class alone.
  const reason =
    error instanceof EnvironmentError
      ? error.message
      : `could not load the environment (${error instanceof Error ? error.name : typeof error})`;
  console.error(`entrypoint: ${reason}`);
  process.exit(78);
}

const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...added } });
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => child.kill(signal));
}
child.on('error', (error) => {
  console.error(`entrypoint: ${command}: ${error.code ?? error.name}`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  process.exit(code ?? 128 + (signal ? constants.signals[signal] : 0));
});
