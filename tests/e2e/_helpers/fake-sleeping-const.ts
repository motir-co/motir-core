import path from 'node:path';

// THE FAKE SLEEPING SERVICES' LANE CONSTANTS (Story MOTIR-12567 · MOTIR-12669),
// in one place because two processes need them: the acceptance config hands the
// WEB SERVER the state file and the wake map (`APP_SERVER_ENV`), and the spec's
// half (`fake-sleeping-services.ts`) writes that same file from the runner.
//
// ⚠️ NOT an environment variable on the runner. The job worker inherits the
// runner's environment, and the seam is the web server's alone
// (`lib/test-fake-sleeping-services.ts`); a path the runner reads from here
// reaches no other process.
//
// No `@/` import: `playwright.acceptance.config.ts` loads this file, and the
// config's own imports stay plain relative ones. The nine names restate
// `WAKE_SERVICE_NAMES` and the ECS names restate `fakeSleepingEcsName`;
// `tests/serviceWake/fakeSleepingServicesSeam.test.ts` holds both equal.

/** The fake's state file, resolved from the repository root both processes start in. */
export const FAKE_SLEEPING_STATE_PATH = path.resolve(
  'out/playwright-output-acceptance/.fake-sleeping-services.json',
);

/** The nine services the wake may raise, by motir-infra's logical names. */
export const FAKE_SLEEPING_SERVICE_NAMES = [
  'relay',
  'conversation',
  'planning',
  'gateway',
  'gateway-run',
  'gateway-app',
  'codegraph-api',
  'codegraph-worker',
  'precise-worker',
] as const;

/** `MOTIR_WAKE_SERVICES` for the lane: each logical name → its fake ECS name. */
export const FAKE_SLEEPING_WAKE_MAP: string = JSON.stringify(
  Object.fromEntries(FAKE_SLEEPING_SERVICE_NAMES.map((name) => [name, `fake-${name}`])),
);
