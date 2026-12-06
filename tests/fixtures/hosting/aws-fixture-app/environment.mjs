// What the fixture's entrypoint adds to the app's environment (MOTIR-12561),
// kept apart from entrypoint.mjs so tests/hosting/deployCheckAws.test.ts drives
// it with no AWS call.
//
// Motir's FUNCTION release (packages/orchestrator/aws-tenant-stacks/
// function-release.yaml, function/environment.ts) hands the process ARNs, not
// values — Lambda caps a function's environment at 4 KB, and a secret never sits
// in a template or a parameter:
//
//   MOTIR_DATABASE_SECRET_ARN         the environment's connection secret, whose
//                                     key `url` is the database URL (empty when
//                                     the release has no database)
//   MOTIR_ENVIRONMENT_SECRET_ARN      the release's secret and overflow variables,
//                                     one JSON object
//   MOTIR_ENVIRONMENT_SECRET_VERSION  the version of that secret this function
//                                     version was published with
//
// The CONTAINER release injects `DATABASE_URL` and each secret variable itself
// (container-release.yaml), so there none of the ARNs is set and nothing is
// added. A variable already in the environment always wins.

/**
 * A failure the entrypoint may print. Its message is built only from fixed text,
 * variable NAMES and an error's class, never from a value the environment or a
 * secret holds, so printing it cannot leak a credential.
 */
export class EnvironmentError extends Error {
  name = 'EnvironmentError';
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {(secretId: string, versionId?: string) => Promise<string | undefined>} readSecret
 * @returns {Promise<Record<string, string>>}
 */
export async function resolveEnvironment(env, readSecret) {
  /** @type {Record<string, string>} */
  const added = {};

  const environmentArn = env['MOTIR_ENVIRONMENT_SECRET_ARN'];
  if (environmentArn) {
    // The version this function version was published with, so a rolled-back
    // function reads the variables it shipped with, not the newest ones.
    const version = env['MOTIR_ENVIRONMENT_SECRET_VERSION'] || undefined;
    const values = await readObject(
      readSecret,
      'MOTIR_ENVIRONMENT_SECRET_ARN',
      environmentArn,
      version,
    );
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string' && env[name] === undefined) added[name] = value;
    }
  }

  const databaseArn = env['MOTIR_DATABASE_SECRET_ARN'];
  if (databaseArn && env['DATABASE_URL'] === undefined && added['DATABASE_URL'] === undefined) {
    const secret = await readObject(readSecret, 'MOTIR_DATABASE_SECRET_ARN', databaseArn);
    const url = secret['url'];
    if (typeof url !== 'string' || url === '') {
      throw new EnvironmentError('The secret MOTIR_DATABASE_SECRET_ARN names has no url');
    }
    added['DATABASE_URL'] = url;
  }

  return added;
}

/**
 * One secret, read and parsed as a JSON object. A failure names the variable
 * that pointed at it and the error's class (`AccessDeniedException`,
 * `ResourceNotFoundException`, …); the SDK's own message is dropped, since
 * nothing promises it holds no value.
 */
async function readObject(readSecret, variable, secretId, versionId) {
  let text;
  try {
    text = await readSecret(secretId, versionId);
  } catch (error) {
    const kind = error instanceof Error ? error.name : typeof error;
    throw new EnvironmentError(`Could not read the secret ${variable} names (${kind})`);
  }
  let value;
  try {
    value = JSON.parse(text ?? '');
  } catch {
    throw new EnvironmentError(`The secret ${variable} names is not JSON`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new EnvironmentError(`The secret ${variable} names is not a JSON object`);
  }
  return value;
}
