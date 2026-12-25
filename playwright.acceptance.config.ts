import { defineConfig, devices } from '@playwright/test';
import { E2E_GITHUB_WEBHOOK_SECRET } from './tests/e2e/_helpers/github-const';
import { E2E_AI_TO_CORE_SERVICE_TOKEN } from './tests/e2e/_helpers/billing-push';
import { E2E_EDGE_CONTRACT_TOKEN } from './tests/e2e/_helpers/edge-contract-token';
import { E2E_CORE_CALLBACK_SECRET } from './tests/e2e/_helpers/log-bug-as-ai';
import { NEXT_START_KEEP_ALIVE_FLAG } from './tests/e2e/_helpers/server-keep-alive';
import {
  E2E_AWS_ORG_ADMIN_ROLE_ARN,
  E2E_OBJECT_STORE_ENV,
} from './tests/e2e/_helpers/e2e-object-store-env';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { config as loadEnv } from 'dotenv';
import { e2eGatewaySiteEnv } from './tests/e2e/_helpers/gateway-site-const';
import {
  E2E_GITHUB_APP_SLUG,
  E2E_GITHUB_CLIENT_ID,
  E2E_GITHUB_CLIENT_SECRET,
  E2E_GITHUB_TOKEN_ENCRYPTION_KEY,
  E2E_ENVIRONMENT_CONFIG_ENCRYPTION_KEY,
  E2E_PROVISIONING_ORG,
  E2E_STUDIO_APP_ID,
} from './tests/e2e/_helpers/github-const';

// Dedicated ACCEPTANCE E2E lane (Story MOTIR-1627 · Subtask MOTIR-1632;
// per-story support MOTIR-1700).
//
// The main suite records `video: 'retain-on-failure'` — it keeps a clip only
// when a test FAILS. Story acceptance needs the opposite: a clip of the GREEN
// run, published as the story's acceptance receipt. So the acceptance E2E runs
// in its OWN lane with `video: 'on'` + `trace: 'on'`, capped to the ADR's budget
// (≤ ~60s per the spec's own scope, 720p, a few MB), leaving the main lane
// (playwright.config.ts) untouched at retain-on-failure.
//
// `testMatch` catches BOTH the MOTIR-1627 self-test dogfood
// (`acceptance-video.spec.ts`) AND story-specific acceptance specs
// (`acceptance-<story>.spec.ts`) — the planner rule (MOTIR-1644) creates an
// acceptance E2E subtask for every user-facing story, and each writes its
// spec using the `acceptance-<area>.spec.ts` naming convention so this lane
// discovers it. The main config (playwright.config.ts) `testIgnore`s the same
// `acceptance*.spec.ts` pattern so acceptance specs never run in the bulk
// shards (video:'retain-on-failure' + no upload step).
//
// ⚠️ WHO PUBLISHES — THE LANE AGAIN, SINCE 2026-10-01 (MOTIR-7253). This lane's
// `outputDir` is read by the CI uploader (`scripts/upload-acceptance-video.mjs`,
// through `.github/actions/upload-acceptance-video`), which POSTs the video +
// trace + chapters of each spec the PR changed to the publish endpoint
// (MOTIR-1631) from a green pull-request run, over keyless OIDC. From 2026-09-01
// (MOTIR-4096) until then that uploader was retired and the AGENT published;
// the dispatch prompt now reads the checkout and stands the agent down here
// (MOTIR-7254), while an agent in a repository with no such lane still
// publishes over MCP.
//
// ⚠️ THE MCP DOOR DID NOT EXIST UNTIL MOTIR-4704 — kept as the history of why it
// is there. This paragraph said "through the Motir MCP surface" for four days while the MCP
// surface had no acceptance publisher on it at all — so an agent that read this
// file, searched its tool palette and found nothing had been told, accurately,
// to use a door that was not there. The door is now `create_acceptance_upload`
// + `publish_acceptance_result` (two calls: a recording is far larger than a
// tool argument can carry), and the runner's own dispatch prompt asks for them
// on a card that records one — which is the half that makes this work without
// anybody reading this comment.
// What is unchanged is the PRODUCTION side, and it is what this config still
// owes: each spec declares its target story via the `acceptanceStory()` helper →
// `acceptance-story.json` sidecar, and `chapter()` writes `chapters.json`
// beside it, so whoever publishes can resolve a recording to its story. A
// failing run leaves no video — a red acceptance E2E still produces no receipt.
//
// ── Cloud posture: this lane runs CLOUD-ON ──────────────────────────────────
//
// `MOTIR_CLOUD` is set below on BOTH the runner process and the webServer, like
// playwright.cloud.config.ts. This is the file's ONE statement of its
// posture; the assignment sites point back here rather than restate it. Two
// reasons, and the second is why the paragraph is at the TOP of the file:
//
//  1. REACHABILITY. Acceptance video branches on the paid-AI-plan gate
//     (MOTIR-1630), which is inert off-cloud — an off-cloud run renders the
//     ungated player and can never reach the toggle-off / no-plan panel states
//     these specs are here to record.
//  2. FALSIFIABILITY. Entitlement paths short-circuit to the SAME inert value
//     off-cloud that they return for an EXEMPT organization
//     (`billingService.getAiAccess` → `applicable: false`). So off-cloud, an
//     assertion that a meta org sees no paywall passes because billing does not
//     exist, not because the exemption works — permanently green, and green for
//     a reason it is not testing. Cloud-on is what lets that assertion fail.
//
// The motir-ai side is the E2E_TEST_BILLING boundary mock — no live Stripe, no
// live motir-ai.
//
// (MOTIR-2601: this block used to open by saying the lane ran OFF-cloud. That
// was true for the 77 minutes between the lane landing and the flip to
// cloud-on; it then sat here as the file's first sentence about itself and
// misled a spec author into writing exactly the assertion reason 2 describes.)

loadEnv();

// A SEPARATE default port from the main (3000) and billing (3100) lanes so all
// three can run concurrently and a stray sibling server is never reused here.
const USING_CUSTOM_ORIGIN = Boolean(process.env['E2E_BASE_URL']) || Boolean(process.env['PORT']);
const BASE_URL = process.env['E2E_BASE_URL'] ?? `http://localhost:${process.env['PORT'] ?? '3200'}`;
const PORT = new URL(BASE_URL).port || '3200';

// ⚠️ THE EXECUTOR IS THE ENGINE'S OWN WORKER (MOTIR-3418). This lane used to
// boot a vendor dev server as a second `webServer` and point the runner's SDK
// at it, because seed helpers call services that emit post-commit and a
// key-less SDK threw. An emit is a row in this run's database now, and the
// thing that EXECUTES it is `startJobWorker` in `globalSetup` below — without
// which `email.send` never delivers and every `waitForEmail` in this lane hangs.
process.env['E2E_JOB_WORKER'] ??= '1';
// …and the worker must select the SAME fake monitor provider the webServer does
// below, with the same token key, or the resolve-back job (MOTIR-5703) runs
// against the real adapter and a grant it cannot decrypt (MOTIR-5709;
// `monitorFakeEnv` in `tests/e2e/_helpers/job-worker-process.ts`).
process.env['E2E_JOB_WORKER_MONITOR_FAKE'] ??= '1';

// The cloud posture and the two reasons for it: the "Cloud posture" block in
// this file's header. What follows is that block's mechanics — the boundary
// mock's origin, and the runner-side sets below (MOTIR_CLOUD is set on the
// runner too so seed-side reads like setOrgBillingState match the server).
const MOTIR_AI_URL = 'http://motir-ai.e2e.local';
// Set on the RUNNER too (not only in `webServer.env`, below), so
// `hostedRunSeamEnv` (`tests/e2e/_helpers/job-worker-process.ts`) can mirror the
// SAME host + token into the job worker for the hosted-run stall/cancel end
// path's motir-ai calls (Story MOTIR-683 · MOTIR-6452). Safe here specifically
// because this whole lane is already cloud-on with `MOTIR_AI_URL` reaching its
// webServer (unlike the index-writer's OWN, unrelated motir-ai host, which must
// NOT reach this lane's webServer — see `indexWriterSeamEnv`'s warning) — the
// runner process runs no app code, so this cannot flip anything cloud-on that
// was not already.
process.env['MOTIR_AI_URL'] ??= MOTIR_AI_URL;
process.env['MOTIR_AI_SERVICE_TOKEN'] ??= 'e2e-acceptance-placeholder-token';
// The code-health boundary fixture (MOTIR-2253): the audit-coverage spec drives
// the SERVER-rendered /code-health page, whose motir-ai reads no browser
// `page.route` can reach. `lib/test-code-health-mock` answers them from this
// file, which the spec rewrites between steps.
const CODE_HEALTH_FIXTURE = path.join(__dirname, 'out', 'e2e-code-health-fixture.json');
const MOTIR_AI_BILLING_FIXTURE_PATH = path.resolve('/tmp/motir-acceptance-billing-fixture.json');
// The motir-ai JOBS boundary fixture (MOTIR-1823): the ask journey's three
// crossings are server-side, so the spec declares what each job settles as by
// writing this file — re-read on every request, so it can change between turns.
const MOTIR_AI_JOBS_FIXTURE_PATH = path.resolve('/tmp/motir-acceptance-ai-jobs-fixture.json');
process.env['MOTIR_AI_JOBS_FIXTURE_PATH'] ??= MOTIR_AI_JOBS_FIXTURE_PATH;
// The SHARPEN seam's control file (MOTIR-1101 · MOTIR-8179): the Grill me receipt
// writes each session's script here and the server's fake appends the submits and
// write-backs — the same seam, and the same shape, the cloud lane carries.
const MOTIR_AI_SHARPEN_CONTROL_PATH = path.resolve('/tmp/motir-acceptance-sharpen-control.json');
process.env['MOTIR_AI_SHARPEN_CONTROL_PATH'] ??= MOTIR_AI_SHARPEN_CONTROL_PATH;
process.env['MOTIR_CLOUD'] ??= 'true';
process.env['MOTIR_AI_BILLING_FIXTURE_PATH'] ??= MOTIR_AI_BILLING_FIXTURE_PATH;
// The operator console's platform usage reads (Story MOTIR-727 · MOTIR-735,
// `lib/test-platform-usage-mock.ts`): a spec writes the estate it walks here, and
// the webServer's mock answers from it — the same two-sided path as the billing file.
const MOTIR_AI_PLATFORM_FIXTURE_PATH = path.resolve('/tmp/motir-acceptance-platform-fixture.json');
process.env['MOTIR_AI_PLATFORM_FIXTURE_PATH'] ??= MOTIR_AI_PLATFORM_FIXTURE_PATH;
// Page search by meaning (Story MOTIR-9490 · MOTIR-9577, `lib/test-embeddings-mock.ts`):
// motir-ai's `POST /v1/embeddings`, crossed by the webServer (the search query) AND
// the job worker (a page's embedding after a save). Its state is two files, so the
// spec steers both processes through one control file and reads one journal.
const MOTIR_AI_EMBEDDINGS_CONTROL_PATH = path.resolve(
  '/tmp/motir-acceptance-embeddings-control.json',
);
const MOTIR_AI_EMBEDDINGS_JOURNAL_PATH = path.resolve(
  '/tmp/motir-acceptance-embeddings-journal.jsonl',
);
process.env['MOTIR_AI_EMBEDDINGS_CONTROL_PATH'] ??= MOTIR_AI_EMBEDDINGS_CONTROL_PATH;
process.env['MOTIR_AI_EMBEDDINGS_JOURNAL_PATH'] ??= MOTIR_AI_EMBEDDINGS_JOURNAL_PATH;
process.env['E2E_JOB_WORKER_EMBEDDINGS_SEAM'] ??= '1';

// ── The GitHub repo-provisioning seam (MOTIR-1785) ───────────────────────────
//
// The repository-set journey establishes repositories SERVER-side, so the fake
// GitHub lives in the Next process (lib/test-github-repos-mock.ts, behind
// E2E_TEST_GITHUB_REPOS=1). NO REAL REPOSITORY IS EVER CREATED by this suite.
//
// The two paths are set on the RUNNER too (not only in `webServer.env`), because
// the spec is the other half of the seam: it WRITES the control file to say what
// GitHub should do, and READS the journal to assert the exact outbound request
// bodies the two boundaries sent. Same split as the billing fixture above.
const MOTIR_GITHUB_CONTROL_PATH = path.resolve('/tmp/motir-acceptance-github-control.json');
const MOTIR_GITHUB_JOURNAL_PATH = path.resolve('/tmp/motir-acceptance-github-journal.jsonl');
process.env['MOTIR_GITHUB_CONTROL_PATH'] ??= MOTIR_GITHUB_CONTROL_PATH;
process.env['MOTIR_GITHUB_JOURNAL_PATH'] ??= MOTIR_GITHUB_JOURNAL_PATH;

// ── The GitHub MERGE seam (MOTIR-5572) ───────────────────────────────────────
//
// *Approve and merge* merges server-side, so the fake GitHub merge lives in the Next
// process too (lib/test-github-merge-mock.ts, behind E2E_TEST_GITHUB_MERGE=1). NO REAL
// PULL REQUEST IS EVER MERGED. Its own control and journal, on the runner as well as
// the server, for the same reason as the repos seam's: the spec WRITES what GitHub
// answers per pull request and READS the calls the press made.
const MOTIR_GITHUB_MERGE_CONTROL_PATH = path.resolve(
  '/tmp/motir-acceptance-github-merge-control.json',
);
const MOTIR_GITHUB_MERGE_JOURNAL_PATH = path.resolve(
  '/tmp/motir-acceptance-github-merge-journal.jsonl',
);
process.env['MOTIR_GITHUB_MERGE_CONTROL_PATH'] ??= MOTIR_GITHUB_MERGE_CONTROL_PATH;
process.env['MOTIR_GITHUB_MERGE_JOURNAL_PATH'] ??= MOTIR_GITHUB_MERGE_JOURNAL_PATH;
// …and the JOB WORKER installs the same merge seam, with the App credentials the
// merge needs (MOTIR-5837). The CI promotion dispatches an approval carried to a
// later green verdict as `pull-request/auto-merge.requested` — a JOB — and
// `system.pull-request-reconcile` reads the same host, so without this the
// worker either refused (`GITHUB_APP_NOT_CONFIGURED`) or, with the credentials
// alone, reached the REAL api.github.com. The two halves only ever travel
// together: `githubMergeSeamEnv` in `tests/e2e/_helpers/job-worker-process.ts`.
process.env['E2E_JOB_WORKER_GITHUB_MERGE_SEAM'] ??= '1';
// Story MOTIR-9800 · MOTIR-12140 — a TAKEOVER's GitHub calls (the owner's id, Actions
// re-enabled, the repository's secrets, variables and environment deleted, the
// transfer), answered by `lib/test-github-takeover-mock.ts`. A Fly takeover makes them
// in the webServer and the AWS handover's steps in the worker, so the seam is
// stateless and journals to one file both processes append to — and the worker
// installs it through `githubTakeoverSeamEnv`. NO REAL REPOSITORY IS EVER TRANSFERRED.
const MOTIR_GITHUB_TAKEOVER_JOURNAL_PATH = path.resolve(
  '/tmp/motir-acceptance-github-takeover-journal.jsonl',
);
process.env['MOTIR_GITHUB_TAKEOVER_JOURNAL_PATH'] ??= MOTIR_GITHUB_TAKEOVER_JOURNAL_PATH;
process.env['E2E_JOB_WORKER_GITHUB_TAKEOVER_SEAM'] ??= '1';

// ── The GitHub FLEET ORG CI seam (Story MOTIR-8699 · MOTIR-8717) ─────────────
//
// `/admin/fleet-settings` reads its readiness verdict and flips the org's
// `MOTIR_RUNNER` variable server-side, so the fake GitHub for it lives in the Next
// process (lib/test-github-fleet-org-ci-mock.ts, behind E2E_TEST_GITHUB_FLEET_ORG_CI=1).
// It answers only the orgs its control names, through the Studio App credentials
// the repos and merge seams' lane already carries (`GITHUB_STUDIO_APP_*` below), so
// the App JWT and the installation-token mint run for real. Its control and journal
// are on the runner too: the spec WRITES what GitHub says and READS what was called.
// The webServer is NOT given `MOTIR_FLEET_MAX_IN_FLIGHT`, so the readiness kill-switch
// condition can be met (`0` would engage it; unset is no ceiling).
//
// Not mirrored onto the job worker: no fleet-settings call is a job.
const E2E_GITHUB_FLEET_ORG_CI_CONTROL = path.resolve(
  '/tmp/motir-acceptance-github-fleet-org-ci-control.json',
);
const E2E_GITHUB_FLEET_ORG_CI_JOURNAL = path.resolve(
  '/tmp/motir-acceptance-github-fleet-org-ci-journal.jsonl',
);
process.env['E2E_GITHUB_FLEET_ORG_CI_CONTROL'] ??= E2E_GITHUB_FLEET_ORG_CI_CONTROL;
process.env['E2E_GITHUB_FLEET_ORG_CI_JOURNAL'] ??= E2E_GITHUB_FLEET_ORG_CI_JOURNAL;

// ── The HOSTED RUN seams (Story MOTIR-683 · MOTIR-6452) ──────────────────────
//
// `hostedRunService.start` calls three real services this lane cannot reach:
// the GATEWAY (mints/revokes the run's model key), motir-ai (the offered-model
// list, the credit pre-flight, the run's usage and its machine-time charge) and
// GitHub (the repo-level installation read `repositoriesForItems` makes). None
// of those were stubbed here before this card — `card-MOTIR-6452.md`'s own
// "lane reachability" note is what found the gap, checked at `84b69443e`.
//
// The fleet half was ALREADY reachable (`MOTIR_FLEET_ORCHESTRATOR` below,
// mirroring the main lane's own `??= 'fake'`, `playwright.config.ts` L165); this
// section is the rest of it, `lib/test-hosted-run-mock.ts` behind
// `E2E_TEST_HOSTED_RUN=1`. NO REAL GATEWAY, motir-ai OR GITHUB CALL IS EVER MADE
// by this suite.
//
// Fixture + journal, same two-file split as every sibling seam: the fixture
// (models / credit pre-flight / repo-installation / usage) is re-read on every
// request so the model-withdrawn case can change it MID-TEST; the journal is
// how the spec — a separate process — proves each stub actually answered.
process.env['MOTIR_FLEET_ORCHESTRATOR'] ??= 'fake';
process.env['MOTIR_GATEWAY_URL'] ??= 'http://motir-gateway.e2e.local';
// The container-facing origin (MOTIR-7656); the fake orchestrator boots nothing.
process.env['MOTIR_GATEWAY_RUN_URL'] ??= 'http://gateway-run.e2e.local';
process.env['MOTIR_RUN_KEY_MINT_SECRET'] ??= 'e2e-acceptance-run-key-secret';
const MOTIR_HOSTED_RUN_FIXTURE_PATH = path.resolve('/tmp/motir-acceptance-hosted-run-fixture.json');
const MOTIR_HOSTED_RUN_JOURNAL_PATH = path.resolve(
  '/tmp/motir-acceptance-hosted-run-journal.jsonl',
);
process.env['MOTIR_HOSTED_RUN_FIXTURE_PATH'] ??= MOTIR_HOSTED_RUN_FIXTURE_PATH;
process.env['MOTIR_HOSTED_RUN_JOURNAL_PATH'] ??= MOTIR_HOSTED_RUN_JOURNAL_PATH;
// The SELF-SERVE API seam (Story MOTIR-12472 · MOTIR-12945): the API keys page's motir-ai
// routes (on MOTIR_AI_URL) and the gateway's self-serve key API (on MOTIR_GATEWAY_URL)
// answer from ONE fixture the spec rewrites, with a journal the spec reads. The lane's
// own bearer secret is a literal of at least 32 characters, the same value on the runner
// and in the webServer env; the gateway refuses a shorter one as unconfigured.
const MOTIR_SELFSERVE_API_FIXTURE_PATH = path.resolve(
  '/tmp/motir-acceptance-selfserve-fixture.json',
);
const MOTIR_SELFSERVE_API_JOURNAL_PATH = path.resolve(
  '/tmp/motir-acceptance-selfserve-journal.jsonl',
);
const MOTIR_SELFSERVE_KEY_MINT_SECRET = 'e2e-acceptance-selfserve-key-mint-secret';
process.env['MOTIR_SELFSERVE_API_FIXTURE_PATH'] ??= MOTIR_SELFSERVE_API_FIXTURE_PATH;
process.env['MOTIR_SELFSERVE_API_JOURNAL_PATH'] ??= MOTIR_SELFSERVE_API_JOURNAL_PATH;
process.env['MOTIR_SELFSERVE_KEY_MINT_SECRET'] ??= MOTIR_SELFSERVE_KEY_MINT_SECRET;
// The gateway APP-KEY seam (Story MOTIR-8363 · MOTIR-13214): the build-directly launch's
// mint and revoke on `/api/motir/app-keys`, answered from ONE control file the spec
// rewrites (refuse the next mint) with a journal the spec reads. The lane's bearer is a
// non-blank literal, the same value on the runner and in the webServer env.
const MOTIR_APP_KEYS_CONTROL_PATH = path.resolve('/tmp/motir-acceptance-app-keys-control.json');
const MOTIR_APP_KEYS_JOURNAL_PATH = path.resolve('/tmp/motir-acceptance-app-keys-journal.jsonl');
const MOTIR_APP_KEY_MINT_SECRET = 'e2e-acceptance-app-key-mint-secret';
process.env['MOTIR_APP_KEYS_CONTROL_PATH'] ??= MOTIR_APP_KEYS_CONTROL_PATH;
process.env['MOTIR_APP_KEYS_JOURNAL_PATH'] ??= MOTIR_APP_KEYS_JOURNAL_PATH;
process.env['MOTIR_APP_KEY_MINT_SECRET'] ??= MOTIR_APP_KEY_MINT_SECRET;
// The EXPIRY SWEEP of directly built apps (Story MOTIR-8365 · MOTIR-13400) runs in the job
// worker and revokes each expired app's key there, on the same control and journal files, and
// archives its repository through `lib/test-github-archive-mock.ts`, which journals here.
process.env['MOTIR_GITHUB_ARCHIVE_JOURNAL_PATH'] ??= path.resolve(
  '/tmp/motir-acceptance-github-archive-journal.jsonl',
);
process.env['E2E_JOB_WORKER_EXPIRY_SWEEP_SEAM'] ??= '1';
// The SCIP upload-credential seam (Story MOTIR-12262 · MOTIR-12345): ONE state file
// the webServer's motir-ai routes, the spec's maintenance tick and its code-graph
// stand-in all answer from (`lib/test-scip-upload-mock.ts`). Set on the runner so the
// spec process reads and writes the same file.
process.env['MOTIR_SCIP_UPLOAD_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.scip-upload-state.json',
);
// The job worker answers from it too (`scipUploadSeamEnv`): its hourly maintenance
// mints a hosted repository's credential, and the AWS handover withdraws it.
process.env['E2E_JOB_WORKER_SCIP_UPLOAD_SEAM'] ??= '1';
// The ORG TIER fixture (Story MOTIR-10838 · MOTIR-10849): ONE file both the
// planner-model seam (motir-ai's org override `qualifies`) and the hosted-run seam
// (motir-core's `POST /v1/admin/orgs/tiers`) answer from, in the webServer and in
// the job worker, so the org AI models room and the run-side resolver agree
// (`lib/test-org-tier-fixture.ts`). Set on the runner so the spec writes it and
// `hostedRunSeamEnv` mirrors it into the worker.
const MOTIR_AI_ORG_TIER_FIXTURE_PATH = path.resolve('/tmp/motir-acceptance-org-tier-fixture.json');
process.env['MOTIR_AI_ORG_TIER_FIXTURE_PATH'] ??= MOTIR_AI_ORG_TIER_FIXTURE_PATH;
// The fake orchestrator's cross-process container store (MOTIR-3828's shape,
// this lane's own copy — never the main/index-writer lane's `out/` path, which
// belongs to a different `webServer`). A hosted run BOOTS in the webServer
// (`start`) and is POLLED/SETTLED in the worker (`supervise`), so both processes
// — and the runner, which reads a booted container's launcher env to learn the
// run's own credential (`MOTIR_RUN_TOKEN`), exactly as the real container would
// receive it — must agree on one file.
process.env['MOTIR_FAKE_CONTAINER_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-containers.json',
);
// Story MOTIR-9359 · MOTIR-9429 — the FAKE AWS: every `aws` fleet account's EC2
// is one state file (`lib/test-fake-aws.ts`) behind the REAL AWS adapter and
// inventory, shared by the webServer (boot), the worker (poll, settle, reap) and
// the runner (the spec reads it and writes its controls into it). The switch
// fixture is the agent-runner Fly↔AWS switch, re-read on every admission, because
// a spec cannot change the server's environment between tests. The image is
// digest-shaped because a fake-AWS boot builds REAL container user-data, which
// takes nothing else; no lane process ever pulls it.
process.env['MOTIR_FAKE_AWS_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-aws.json',
);
process.env['MOTIR_FAKE_FLEET_SWITCH_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-fleet-switch.json',
);
// Story MOTIR-9797 · MOTIR-10040 — a PRODUCTION RELEASE. A merge's release is
// a JOB, so the worker reads the hosting manifest, deploys and posts the GitHub
// deployment; the rollback after it runs in the webServer; the spec holds a
// deploy open to see it building. So the hosting fake's cross-process store is
// one file all three share (the runner writes its hold sidecar), and the GitHub
// seam is the worker's (`productionReleaseSeamEnv`), steered through a control
// file the spec writes and read back through a journal. A PREVIEW (Story
// MOTIR-5766 · MOTIR-10098) shares the same store: the worker deploys it, the
// webServer's gate reads its release, and the spec arranges both through
// `tests/e2e/_helpers/preview-hosting.ts`.
process.env['MOTIR_FAKE_HOSTING_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-hosting.json',
);
// Story MOTIR-9800 · MOTIR-12142 — THE GRACE WINDOW. The worker creates a
// production database and deletes it at the grace-window stop, the webServer
// deletes it on Stop now and exports it on demand, and the spec asks whether it
// still exists — so the database fake's store is one file all three share. The
// export lands in the object store from the worker AND the webServer, so the
// blob mock is file-backed here too. The export spawns `pg_dump`, which is the
// lane's fake (`tests/e2e/_fakes/bin`, prepended to PATH): the export service
// hands its child only PATH, PGPASSWORD and PGCONNECT_TIMEOUT, so that fake
// falls back to EXACTLY this database path when the variable does not reach it
// — keep the two in step.
process.env['MOTIR_FAKE_DATABASE_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-database.json',
);
process.env['MOTIR_FAKE_BLOB_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-blob.json',
);
// Story MOTIR-9800 · MOTIR-12141 — THE TAKEOVER HANDOVER's AWS tenant. The
// webServer starts the handover and takes the owner's email code, the worker
// advances its steps, and the spec seeds and reads the account — so the fake
// tenant (CloudFormation, IAM, Organizations behind the shipped factories,
// `lib/test-fake-aws-tenant.ts`) is one file all three share. The management
// role is a placeholder ARN: the factories never reach AWS while the fake is
// installed, and the handover reads only the account id out of it.
process.env['MOTIR_FAKE_AWS_TENANT_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-aws-tenant.json',
);
process.env['AWS_ORG_ADMIN_ROLE_ARN'] ??= E2E_AWS_ORG_ADMIN_ROLE_ARN;
{
  const fakeBin = path.resolve('tests/e2e/_fakes/bin');
  const current = process.env['PATH'] ?? '';
  if (!current.split(path.delimiter).includes(fakeBin)) {
    process.env['PATH'] = current ? `${fakeBin}${path.delimiter}${current}` : fakeBin;
  }
}
process.env['MOTIR_PRODUCTION_RELEASE_CONTROL_PATH'] ??= path.resolve(
  '/tmp/motir-acceptance-production-release-control.json',
);
process.env['MOTIR_PRODUCTION_RELEASE_JOURNAL_PATH'] ??= path.resolve(
  '/tmp/motir-acceptance-production-release-journal.jsonl',
);
process.env['E2E_JOB_WORKER_PRODUCTION_RELEASE_SEAM'] ??= '1';
// Story MOTIR-9539 · MOTIR-9617 — the CAPACITY FAKE: the gateway capacity API's
// limits, lane usage and mode (live, counter store down, unreachable) in one file
// (`lib/gateway/capacityFakeState.ts`). THREE processes read it on every call:
// the webServer (the capacity screen and its poll route, each bundle its own
// module copy), the job worker (`system.capacity-alert-evaluation`, every minute,
// inheriting it through `startJobWorker`'s `...process.env`), and the runner (the
// spec writes it through `tests/e2e/_helpers/capacity-fake.ts`). The lane holds
// no gateway token; the fake answers without one.
process.env['MOTIR_E2E_FAKE_GATEWAY_CAPACITY'] ??= '1';
process.env['MOTIR_E2E_FAKE_GATEWAY_CAPACITY_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-gateway-capacity.json',
);
// Story MOTIR-9541 · MOTIR-9632 — SHORT AGENT-RUN CAPACITY WINDOWS for the lane,
// so the Run hosted picker's no-capacity label can clear inside one spec: the
// verdict's cache (production 5 s) and the window a provider 429 holds a model
// for (production 60 s). Set on the runner and in the webServer's env below.
process.env['MOTIR_AGENT_CAPACITY_CACHE_MS'] ??= '1000';
process.env['MOTIR_AGENT_CAPACITY_429_WINDOW_MS'] ??= '8000';
process.env['MOTIR_HOSTED_AGENT_IMAGE'] ??=
  'ghcr.io/motir-co/motir-hosted-agent@sha256:e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0';
// Story MOTIR-6860 · MOTIR-6877 — the agent instances' PERSISTENT fake fleet, on
// the same terms: the webServer's route bundles each hold their own module copy,
// so the machines and volumes must live in one file they all read, and the runner
// arms a provider failure through that file's sidecar for the webServer to meet.
process.env['MOTIR_FAKE_PERSISTENT_STATE_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-persistent.json',
);
// Story MOTIR-6862 · MOTIR-6955 — the published-image catalog's fake answers (the
// newest version per profile, and "could not check"), in one file the spec writes
// and the webServer reads on every list, so a release can be "published" mid-test.
process.env['MOTIR_FAKE_IMAGE_CATALOG_PATH'] ??= path.resolve(
  'out/playwright-output-acceptance/.fake-image-catalog.json',
);
// Story MOTIR-5766 · MOTIR-5781 — the PREVIEW HOST, served in this lane the way
// production serves it. `preview.localhost` because a browser resolves it to
// loopback; the spec maps it onto its HTTPS front (`preview-tls-front.ts`) so the
// gate's `https://<host>` redirects and its `__Host-` cookie work unchanged — no
// `MOTIR_PREVIEW_SCHEME`. The two keys are test values: the gate's admission
// signing key, and the key a release's origin secret derives from, which the job
// worker (deploy) and the app server (forward) must share. Set on the RUNNER, so
// the worker inherits them, and handed to the webServer below.
process.env['MOTIR_PREVIEW_DOMAIN'] ??= 'preview.localhost';
process.env['MOTIR_HOSTING_GATE_SIGNING_KEY'] ??= 'e2e-preview-gate-signing-key';
process.env['MOTIR_HOSTING_ORIGIN_SECRET_KEY'] ??= 'e2e-preview-origin-secret-key';
process.env['E2E_PREVIEW_TLS_PORT'] ??= '3293';
// …and a preview's GitHub calls (its deployment, statuses and hosting manifest),
// which the lifecycle makes from the JOB WORKER: `lib/test-github-preview-mock.ts`,
// mirrored there by `githubPreviewSeamEnv` beside the merge seam that mints its token.
process.env['MOTIR_GITHUB_PREVIEW_CONTROL_PATH'] ??= path.resolve(
  '/tmp/motir-acceptance-github-preview-control.json',
);
process.env['MOTIR_GITHUB_PREVIEW_JOURNAL_PATH'] ??= path.resolve(
  '/tmp/motir-acceptance-github-preview-journal.jsonl',
);
process.env['E2E_JOB_WORKER_GITHUB_PREVIEW_SEAM'] ??= '1';
// The stall watchdog's test-only config seam (`hostedRunStallWindowMs`,
// `lib/hostedRuns/limits.ts`) — shortened from the real 15 minutes so the
// "stalled" case can run in this lane at all. Read directly by whichever
// process runs `stallDetail` (the worker, via `supervise`); see
// `hostedRunSeamEnv` for why it also has to reach that process by hand.
// 25 s, not less: the window is lane-wide, and the paced happy path leaves a
// few seconds (its video beats) between the boot and its first event — at 4 s
// the supervisor rightly ended THAT run as stalled. 25 s clears those gaps and
// still ends the stall case well inside its 90 s wait.
process.env['E2E_HOSTED_RUN_STALL_WINDOW_MS'] ??= '25000';
// …and the JOB WORKER installs the same three seams, because the stall/cancel
// end path's gateway revoke and machine-time charge run inside `supervise`'s
// durable job — see `hostedRunSeamEnv` in `tests/e2e/_helpers/job-worker-process.ts`.
process.env['E2E_JOB_WORKER_HOSTED_RUN_SEAM'] ??= '1';

// ── The AGENT TERMINAL (Story MOTIR-6861 · MOTIR-6943) ───────────────────────
//
// A browser reaches an agent's shell through two more processes
// (`docs/decisions/agent-terminal.md` Q1–Q4), so this lane starts both as
// webServers below: the REAL relay (`scripts/relay.ts`, built as the image
// builds it) and the fake fleet's terminal servers
// (`tests/e2e/_helpers/agent-terminal/host.ts` — `packages/cli`'s real server,
// one per fake machine, on a Python PTY so CI needs no node-pty build).
//
// The master key is set on the RUNNER as well as the web server: the job worker
// inherits the runner's env, and the boot settle it runs probes the terminal
// server only while the terminal is configured. Setting it turns the terminal ON
// for the whole lane — machines get the terminal config, and the fake's `exec`
// answers the probe with exit 0 — which changes nothing an older spec asserts.
const RELAY_PORT = Number(process.env['E2E_RELAY_PORT'] ?? 3291);
const TERMINAL_HOST_PORT = Number(process.env['MOTIR_E2E_TERMINAL_HOST_PORT'] ?? 3292);
process.env['MOTIR_TERMINAL_MASTER_KEY'] ??= 'e2e-acceptance-terminal-master-key-0123456789';
process.env['MOTIR_RELAY_URL'] ??= `ws://localhost:${RELAY_PORT}/v1/terminal`;
process.env['MOTIR_FAKE_TERMINAL_URL'] ??= `ws://127.0.0.1:${TERMINAL_HOST_PORT}`;
process.env['MOTIR_E2E_TERMINAL_HOST_PORT'] ??= String(TERMINAL_HOST_PORT);
// The chat (Story MOTIR-6863 · MOTIR-7019): the agents' home volumes and the
// per-agent setup sidecar the host boots each machine with — set on the RUNNER
// too, because the spec is the other half: it seeds the sidecar and reads what
// the stub CLIs recorded under the homes (`_helpers/agent-terminal/host.ts`).
process.env['MOTIR_E2E_AGENT_HOMES'] ??= path.join(os.tmpdir(), 'motir-e2e-agent-homes');
process.env['MOTIR_E2E_AGENT_SETUP_PATH'] ??= path.join(os.tmpdir(), 'motir-e2e-agent-setup.json');
// The boot's clones (Story MOTIR-7393 · MOTIR-7402): the spec holds or refuses a
// repository's clone through this sidecar, and the host answers each clone exec
// from it — RUNNER and host, the same two-sided path as the setup sidecar.
process.env['MOTIR_E2E_CLONE_SCRIPT_PATH'] ??= path.join(
  os.tmpdir(),
  'motir-e2e-clone-script.json',
);

// ── A CARD'S RUN IN AN AGENT (Story MOTIR-6864 · MOTIR-7031) ─────────────────
//
// Motir starts a run in an agent through the orchestrator's `exec` — the sign-in
// query, the launcher, the stop (`agent-instance-run.md` §1, §4). The fake
// persistent orchestrator ROUTES every exec nothing scripted to the terminal
// host above, which runs the real `motir agent-terminal` commands against the
// machine's real server — so the run session a browser attaches to is a real
// one. Set on the RUNNER too: the launch job runs in the job worker, which
// inherits this env. Every exec answered 0-and-empty before this; the host
// answers the probes 0 and every command it does not own 0-and-empty still.
process.env['MOTIR_FAKE_EXEC_URL'] ??= `http://127.0.0.1:${TERMINAL_HOST_PORT}/exec`;
// …and the launch job writes the run's API origin into the run's credentials
// (`resolveBaseUrlTrimmed`), so the WORKER must know this lane's origin: without
// it the run in the agent would report to localhost:3000.
process.env['MOTIR_BASE_URL'] ??= BASE_URL;

// Story MOTIR-12632: Motir Gateway's website as Motir's first-party sign-in
// client, on this lane's own stand-in port. Set on the RUNNER (which starts the
// job worker and the stand-in site) and handed to the app server below.
const GATEWAY_SITE_ENV = e2eGatewaySiteEnv('acceptance');
for (const [name, value] of Object.entries(GATEWAY_SITE_ENV)) process.env[name] ??= value;

/** The Studio App's credentials. The private key is GENERATED per run rather than
 *  committed: `createAppJwt` really signs RS256 with it (the shipped path runs
 *  unchanged), and a PEM in the repo is a secret-scanner finding for no benefit.
 *  The id is shared with the job worker's merge-seam mirror (`github-const.ts`). */
const { privateKey: E2E_STUDIO_APP_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** The user-facing GitHub App's credentials, for the Git room's account and
 *  repository pickers (Story MOTIR-8216 · MOTIR-8225): the repository read and
 *  the link mint an installation token with them, and `/user/installations` is
 *  filtered to this App id. Generated per run, like the Studio App's key above. */
const E2E_USER_APP_ID = '515151';
const { privateKey: E2E_USER_APP_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/**
 * The app webServer's environment — named, so the job worker can be handed the same
 * one (Bug MOTIR-10425). GitHub webhook deliveries are processed by the
 * `system.github-webhook-delivery` JOB now, so every handler that used to run in the
 * app server runs in the worker.
 * `tests/e2e/_helpers/job-worker-process.ts` (`appServerEnv`) hands the worker the
 * keys of it a webhook handler reads, and nothing else.
 */
const APP_SERVER_ENV = {
  ...GATEWAY_SITE_ENV,
  // MOTIR-1682: production-harness flag — re-relaxes the NODE_ENV=production
  // test seams the prod server trips (see lib/e2eProdHarness.ts). Test-only,
  // never a real deploy.
  E2E_PROD_HARNESS: '1',
  // Story 10.2 (MOTIR-7333): the system-health board's three providers,
  // bound to their in-memory fakes so the walk films populated cards without
  // calling Sentry, ECS or the gateway. Read server-side at call time, so they
  // must reach THIS process; each is refused in a production build unless
  // E2E_PROD_HARNESS is also set. AWS_EXECUTION_ENV / MOTIR_ECS_CLUSTER give the
  // Hosting card the Fargate identity it reports beside the fake services
  // (MOTIR-10952). AWS_REGION is deliberately left unset, so no AWS SDK client
  // in the server gains a region it would not have outside this lane.
  MOTIR_E2E_FAKE_ERROR_COUNT: '1',
  MOTIR_E2E_FAKE_DEPLOYMENT_STATUS: '1',
  MOTIR_E2E_FAKE_GATEWAY_STATUS: '1',
  AWS_EXECUTION_ENV: 'AWS_ECS_FARGATE',
  MOTIR_ECS_CLUSTER: 'motir-core',
  // `next build` is memory-heavy; give V8 old-space headroom (harmless for
  // the lightweight `next start` that follows). Inside the CI 16 GB budget.
  // MOTIR-1753 — size the libuv THREADPOOL for a Node-served build.
  // `next start` reads every static chunk off disk through the threadpool,
  // whose libuv default is FOUR. Measured here: 125 outstanding
  // `fs/promises` requests against those 4 threads — a ~31x queue depth.
  // Everything else that shares the pool then queues behind it, including
  // the completions Prisma's in-flight INTERACTIVE transactions are waiting
  // on, so a transaction sits `idle in transaction` (Postgres reporting
  // `Client/ClientRead` — waiting on US) until it blows Prisma's 5s budget
  // and the render 500s with P2028 / "commit cannot be executed on an
  // expired transaction". A/B on this lane: pool 4 -> 8s stalls + failure;
  // pool 64 -> zero stalls, green, 4.5x faster.
  // Same exposure applies to any deployment where Node serves the assets
  // (self-host `next start`); behind a CDN the static reads never reach it.
  UV_THREADPOOL_SIZE: '64',
  NODE_OPTIONS: '--max-old-space-size=6144',
  EMAIL_PROVIDER: 'file',
  // The GitHub webhook secret (Story MOTIR-2725 · MOTIR-2730). The
  // acceptance lane had never needed it — no acceptance story drove a
  // webhook until a card's completion depended on TWO merges arriving as
  // real `pull_request` deliveries. Without it `/api/github/webhook`
  // answers 500 `GITHUB_WEBHOOK_NOT_CONFIGURED` before verifying anything.
  //
  // The SAME synthetic literal the main lane sets and the spec signs with
  // (`tests/e2e/_helpers/github-const.ts`), so the real 7.10.4 signature
  // gate runs here exactly as it does there — the acceptance clip records
  // the shipped path, not a relaxed one.
  GITHUB_WEBHOOK_SECRET: E2E_GITHUB_WEBHOOK_SECRET,
  EMAIL_OUTBOX_PATH: path.resolve('/tmp/motir-test-emails.jsonl'),
  MOTIR_BASE_URL: BASE_URL,
  // MOTIR-3886 — the moved public surfaces' redirect destination. A
  // synthetic public origin so the redirect FIRES here and points at a
  // host that need not be reachable (the spec asserts the Location header
  // without following it). Must differ from MOTIR_BASE_URL above, which is
  // the gate `publicSiteRedirect` reads. Test-only, never a real deploy.
  MOTIR_PUBLIC_SITE_URL: 'https://public.motir.e2e',
  E2E_DISABLE_RATE_LIMIT: '1',
  E2E_DISABLE_DEV_INDICATOR: '1',
  // Mock the object store so any in-app upload the spec drives never needs
  // a real store (mirrors the main lane; CI has no real credentials).
  // MOTIR-2389: the store is S3-compatible; the endpoint is the host
  // lib/test-blob-mock.ts intercepts, so it must match there.
  E2E_TEST_BLOB: '1',
  // MOTIR-7176: the cimd plugin's document fetch is answered from
  // `lib/test-cimd-mock.ts`'s table (Claude, Claude Code, and a document
  // calling itself Claude from example.org) — the hardened transport
  // refuses a local fixture server, so the seam replaces the transport.
  E2E_TEST_CIMD: '1',
  // The placeholders are shared with the job worker (MOTIR-12142), whose
  // grace-window stop writes an export through the same seam.
  ...E2E_OBJECT_STORE_ENV,
  // ⚠️ THE DOCS ROW IS CONFIGURATION NOW (MOTIR-4167 / #2530, MOTIR-4257).
  //
  // `lib/docs/links.ts` resolves the rail's Docs row from an operator's
  // absolute `MOTIR_DOCS_URL` and returns `null` when it is unset, so the
  // row does not render at all — the shape the Legal row beside it already
  // took when MOTIR-3932 moved the public reading surface to
  // motir-marketing.
  //
  // `regression-legal-manifest.spec.ts` reads that row as its CONTROL: its
  // chapter asserts the rail offers Docs and NOT Legal, and the Docs half
  // is what makes Legal's absence mean *this build did not configure it*
  // rather than *the rail is empty*. Once the row became conditional, a
  // lane that configures no URL had no control — and the spec went red on
  // `main` for reasons that had nothing to do with legal documents.
  //
  // This lane is the CLOUD-ON arm, and a cloud build has its docs
  // configured, so setting it is what the arm is supposed to represent.
  // The ASSERTION is untouched: a receipt records what was accepted, and
  // relaxing it to match today is the reflex `acceptance-receipt-lifecycle.md`
  // forbids.
  MOTIR_DOCS_URL: 'https://motir.co/docs',
  // Cloud billing + the motir-ai boundary mock (the billing-lane vocabulary).
  MOTIR_CLOUD: 'true',
  // ── The public-address story's two seams (MOTIR-3878 · MOTIR-4225) ──
  //
  // ⚠️ WITHOUT THESE THE SPEC CANNOT REACH THE STATES IT ASSERTS, and
  // `plan-rules/type-test.md` tell (d) is exactly that: a lane that cannot
  // reach the asserted state stays green for ever.
  //
  // The BASE DOMAIN, because the pane renders an operator explanation and
  // no claim field when it is unset — the walk would film that instead of
  // the room.
  MOTIR_PUBLIC_TENANT_DOMAIN: 'motir.e2e',
  // The edge's bearer on the host contract (Story MOTIR-11284 · MOTIR-12979):
  // without it every caller is anonymous and no `upstream` is ever answered, so
  // the motir.site walk could not assert the credentialed half of any case. One
  // literal, shared with the spec that presents it.
  MOTIR_EDGE_CONTRACT_TOKEN: E2E_EDGE_CONTRACT_TOKEN,
  // The two PORTS the flow crosses that leave this machine: the certificate
  // platform and public DNS. `lib/publicAddresses/providers.ts` binds
  // in-memory versions on this flag — and REFUSES to, whatever the flag
  // says, when `NODE_ENV === 'production'`, which is what makes an env var
  // an operator could set by accident harmless. Asserted in
  // `tests/publicAddresses/dnsResolverPort.test.ts`.
  MOTIR_E2E_FAKE_PUBLIC_ADDRESS_PROVIDERS: '1',
  // The records that point a customer domain at Motir (MOTIR-9533).
  // `lib/publicAddresses/pointingRecords.ts` omits a row whose variable is
  // unset, so without these the customer-domain walk could not assert the
  // CNAME a subdomain is offered or the A/AAAA pair an apex is. Documentation
  // addresses (RFC 5737 / RFC 3849): nothing here routes anywhere.
  MOTIR_PUBLIC_ADDRESS_CNAME_TARGET: 'edge.motir.e2e',
  MOTIR_PUBLIC_ADDRESS_A_RECORDS: '192.0.2.10',
  MOTIR_PUBLIC_ADDRESS_AAAA_RECORDS: '2001:db8::10',
  E2E_TEST_BILLING: '1',
  MOTIR_AI_URL,
  E2E_TEST_CODE_HEALTH: '1',
  MOTIR_AI_CODE_HEALTH_FIXTURE_PATH: CODE_HEALTH_FIXTURE,
  // The console's AI planning page (Story MOTIR-7220 · MOTIR-7235): the
  // `/v1/planner-model-settings` intercept, from the same file the spec
  // seeds (`tests/e2e/_helpers/planner-model-fixture.ts`).
  E2E_TEST_PLANNER_MODEL: '1',
  MOTIR_AI_PLANNER_MODEL_FIXTURE_PATH: path.join(
    __dirname,
    'out',
    'e2e-planner-model-fixture.json',
  ),
  // The console's planning-lessons pages (Story MOTIR-1408 · MOTIR-1413):
  // the `/v1/admin/lessons…` + `/v1/admin/lesson-retention…` intercept, from
  // the same file the spec seeds (`tests/e2e/_helpers/platform-lessons-fixture.ts`).
  E2E_TEST_PLATFORM_LESSONS: '1',
  MOTIR_AI_PLATFORM_LESSONS_FIXTURE_PATH: path.join(
    __dirname,
    'out',
    'e2e-platform-lessons-fixture.json',
  ),
  // The console's planner-findings pages (Story MOTIR-10353 · MOTIR-10529): the
  // `/v1/admin/planner-findings…` intercept, the promote's lesson create and the
  // plan jobs the fixture names, from the files the spec seeds and reads
  // (`tests/e2e/_helpers/planner-findings-fixture.ts`).
  E2E_TEST_PLANNER_FINDINGS: '1',
  MOTIR_AI_PLANNER_FINDINGS_FIXTURE_PATH: path.join(
    __dirname,
    'out',
    'e2e-planner-findings-fixture.json',
  ),
  MOTIR_AI_PLANNER_FINDINGS_JOURNAL_PATH: path.join(
    __dirname,
    'out',
    'e2e-planner-findings-journal.jsonl',
  ),
  // The Sharpen seam (MOTIR-1101 · MOTIR-8179) — installed BEFORE the jobs seam
  // by `lib/test-mock-seams.ts`. An ending turn makes core's REAL write-back,
  // `PUT /api/internal/ai/plan-sharpening`, under `CORE_CALLBACK_SECRET` below.
  E2E_TEST_SHARPEN: '1',
  MOTIR_AI_SHARPEN_CONTROL_PATH,
  E2E_TEST_AI_JOBS: '1',
  MOTIR_AI_JOBS_FIXTURE_PATH,
  // Page search by meaning (MOTIR-9577) — the query's embedding; the worker
  // mirrors the same seam for a page's (`embeddingsSeamEnv`).
  E2E_TEST_EMBEDDINGS: '1',
  MOTIR_AI_EMBEDDINGS_CONTROL_PATH,
  MOTIR_AI_EMBEDDINGS_JOURNAL_PATH,
  // A person's SCIP upload credentials on an imported repository (MOTIR-12345) —
  // see its block above.
  E2E_TEST_SCIP_UPLOAD: '1',
  MOTIR_SCIP_UPLOAD_STATE_PATH: process.env['MOTIR_SCIP_UPLOAD_STATE_PATH']!,
  MOTIR_AI_SERVICE_TOKEN: 'e2e-acceptance-placeholder-token',
  // The seat push the agent-billing walk makes (MOTIR-6924) — the literal
  // lives with the helper that signs with it.
  MOTIR_AI_TO_CORE_SERVICE_TOKEN: E2E_AI_TO_CORE_SERVICE_TOKEN,
  // The §4a service bearer the job-token routes check (Story MOTIR-7797 ·
  // MOTIR-7809): the confirmed-bug walk plays motir-ai's `log_bug` through
  // the REAL `POST /api/internal/ai/log-bug`, which fails closed — every
  // call 401 — while this is unset. The literal lives with the helper that
  // presents it.
  CORE_CALLBACK_SECRET: E2E_CORE_CALLBACK_SECRET,
  MOTIR_AI_BILLING_FIXTURE_PATH,
  E2E_TEST_PLATFORM_USAGE: '1',
  MOTIR_AI_PLATFORM_FIXTURE_PATH,
  // The GitHub repo-provisioning + collaborator boundary (MOTIR-1785).
  E2E_TEST_GITHUB_REPOS: '1',
  MOTIR_GITHUB_CONTROL_PATH,
  MOTIR_GITHUB_JOURNAL_PATH,
  E2E_TEST_GITHUB_MERGE: '1',
  MOTIR_GITHUB_MERGE_CONTROL_PATH,
  MOTIR_GITHUB_MERGE_JOURNAL_PATH,
  // A takeover's GitHub calls (MOTIR-12140) — see the block above.
  E2E_TEST_GITHUB_TAKEOVER: '1',
  MOTIR_GITHUB_TAKEOVER_JOURNAL_PATH: process.env['MOTIR_GITHUB_TAKEOVER_JOURNAL_PATH']!,
  // The fleet settings journey's GitHub (MOTIR-8717) — see the block above.
  E2E_TEST_GITHUB_FLEET_ORG_CI: '1',
  E2E_GITHUB_FLEET_ORG_CI_CONTROL: process.env['E2E_GITHUB_FLEET_ORG_CI_CONTROL']!,
  E2E_GITHUB_FLEET_ORG_CI_JOURNAL: process.env['E2E_GITHUB_FLEET_ORG_CI_JOURNAL']!,
  // The pinned runner image whose tool list the readiness verdict reads
  // (MOTIR-10290) — `FLEET_E2E_RUNNER_IMAGE` in that seam, which answers its
  // registry. A mismatch reads image coverage as unknown and fails case 4.
  MOTIR_RUNNER_IMAGE: `registry.fleet-e2e.motir.test/motir-ci-runner@sha256:${'e2e10290'.repeat(8)}`,
  GITHUB_FALLBACK_ORG: E2E_PROVISIONING_ORG,
  GITHUB_STUDIO_APP_ID: E2E_STUDIO_APP_ID,
  GITHUB_STUDIO_APP_PRIVATE_KEY: E2E_STUDIO_APP_PRIVATE_KEY,
  // The Git room's account + repository pickers (Story MOTIR-8216 ·
  // MOTIR-8225) — `lib/test-github-accounts-mock.ts`.
  E2E_TEST_GITHUB_ACCOUNTS: '1',
  GITHUB_APP_ID: E2E_USER_APP_ID,
  GITHUB_APP_PRIVATE_KEY: E2E_USER_APP_PRIVATE_KEY,
  // The identity/installation the seed binds are read back on this surface;
  // the App slug is what the settings pane the step hands off to renders.
  GITHUB_TOKEN_ENCRYPTION_KEY: E2E_GITHUB_TOKEN_ENCRYPTION_KEY,
  // A repository's environment secrets (Story MOTIR-9795 · MOTIR-9968) are
  // sealed under their OWN key, which never falls back to the GitHub one.
  ENVIRONMENT_CONFIG_ENCRYPTION_KEY: E2E_ENVIRONMENT_CONFIG_ENCRYPTION_KEY,
  // The hosted-run gateway/motir-ai/GitHub seams (Story MOTIR-683 ·
  // MOTIR-6452) — see the "HOSTED RUN seams" block above this config for
  // why each of these exists.
  MOTIR_FLEET_ORCHESTRATOR: process.env['MOTIR_FLEET_ORCHESTRATOR']!,
  E2E_TEST_HOSTED_RUN: '1',
  MOTIR_GATEWAY_URL: process.env['MOTIR_GATEWAY_URL']!,
  MOTIR_GATEWAY_RUN_URL: process.env['MOTIR_GATEWAY_RUN_URL']!,
  MOTIR_RUN_KEY_MINT_SECRET: process.env['MOTIR_RUN_KEY_MINT_SECRET']!,
  MOTIR_HOSTED_RUN_FIXTURE_PATH,
  MOTIR_HOSTED_RUN_JOURNAL_PATH,
  E2E_TEST_SELFSERVE_API: '1',
  MOTIR_SELFSERVE_API_FIXTURE_PATH,
  MOTIR_SELFSERVE_API_JOURNAL_PATH,
  MOTIR_SELFSERVE_KEY_MINT_SECRET: process.env['MOTIR_SELFSERVE_KEY_MINT_SECRET']!,
  E2E_TEST_APP_KEYS: '1',
  MOTIR_APP_KEYS_CONTROL_PATH,
  MOTIR_APP_KEYS_JOURNAL_PATH,
  MOTIR_APP_KEY_MINT_SECRET: process.env['MOTIR_APP_KEY_MINT_SECRET']!,
  MOTIR_AI_ORG_TIER_FIXTURE_PATH: process.env['MOTIR_AI_ORG_TIER_FIXTURE_PATH']!,
  MOTIR_FAKE_CONTAINER_STATE_PATH: process.env['MOTIR_FAKE_CONTAINER_STATE_PATH']!,
  MOTIR_FAKE_PERSISTENT_STATE_PATH: process.env['MOTIR_FAKE_PERSISTENT_STATE_PATH']!,
  // The preview host (MOTIR-5781) — see its block above this config.
  MOTIR_PREVIEW_DOMAIN: process.env['MOTIR_PREVIEW_DOMAIN']!,
  MOTIR_HOSTING_GATE_SIGNING_KEY: process.env['MOTIR_HOSTING_GATE_SIGNING_KEY']!,
  MOTIR_HOSTING_ORIGIN_SECRET_KEY: process.env['MOTIR_HOSTING_ORIGIN_SECRET_KEY']!,
  // The fake AWS (MOTIR-9429) — see its block above this config.
  MOTIR_FAKE_AWS_STATE_PATH: process.env['MOTIR_FAKE_AWS_STATE_PATH']!,
  MOTIR_FAKE_FLEET_SWITCH_PATH: process.env['MOTIR_FAKE_FLEET_SWITCH_PATH']!,
  // The hosting fake's store — a production release's (MOTIR-10040) and a
  // preview's (MOTIR-10098); see its block above.
  MOTIR_FAKE_HOSTING_STATE_PATH: process.env['MOTIR_FAKE_HOSTING_STATE_PATH']!,
  // The grace window's database and object stores (MOTIR-12142) — see their
  // block above; PATH carries the fake `pg_dump`.
  MOTIR_FAKE_DATABASE_STATE_PATH: process.env['MOTIR_FAKE_DATABASE_STATE_PATH']!,
  MOTIR_FAKE_BLOB_STATE_PATH: process.env['MOTIR_FAKE_BLOB_STATE_PATH']!,
  PATH: process.env['PATH']!,
  // The takeover handover's fake AWS tenant (MOTIR-12141) — see its block above.
  MOTIR_FAKE_AWS_TENANT_STATE_PATH: process.env['MOTIR_FAKE_AWS_TENANT_STATE_PATH']!,
  AWS_ORG_ADMIN_ROLE_ARN: process.env['AWS_ORG_ADMIN_ROLE_ARN']!,
  // A production release made HERE, not in the worker: an idle-policy switch
  // redeploys the serving release from the request (Story MOTIR-9799 ·
  // MOTIR-12112), reading the manifest at its commit as a merge's release does.
  // The seam claims only the repositories its control file names, and with
  // `E2E_TEST_GITHUB_REPOS` on it leaves the installation read to that seam.
  E2E_TEST_PRODUCTION_RELEASE: '1',
  MOTIR_PRODUCTION_RELEASE_CONTROL_PATH: process.env['MOTIR_PRODUCTION_RELEASE_CONTROL_PATH']!,
  MOTIR_PRODUCTION_RELEASE_JOURNAL_PATH: process.env['MOTIR_PRODUCTION_RELEASE_JOURNAL_PATH']!,
  // The capacity fake (MOTIR-9617) — see its block above this config.
  MOTIR_E2E_FAKE_GATEWAY_CAPACITY: process.env['MOTIR_E2E_FAKE_GATEWAY_CAPACITY']!,
  MOTIR_E2E_FAKE_GATEWAY_CAPACITY_STATE_PATH:
    process.env['MOTIR_E2E_FAKE_GATEWAY_CAPACITY_STATE_PATH']!,
  // The short capacity windows (MOTIR-9541) — see beside the capacity fake above.
  MOTIR_AGENT_CAPACITY_CACHE_MS: process.env['MOTIR_AGENT_CAPACITY_CACHE_MS']!,
  MOTIR_AGENT_CAPACITY_429_WINDOW_MS: process.env['MOTIR_AGENT_CAPACITY_429_WINDOW_MS']!,
  MOTIR_HOSTED_AGENT_IMAGE: process.env['MOTIR_HOSTED_AGENT_IMAGE']!,
  E2E_HOSTED_RUN_STALL_WINDOW_MS: process.env['E2E_HOSTED_RUN_STALL_WINDOW_MS']!,
  // Story MOTIR-4928 · MOTIR-5264 — the MONITORING room's connect walk.
  // ⚠️ THE FAKE IS SELECTED HERE OR NOWHERE. This server is spawned, so a
  // `vi.mock` cannot reach it; `lib/monitors/index.ts` re-registers the fake
  // provider under `sentry` when this switch is '1'. Without it every
  // exchange would reach the real adapter and fail on missing credentials —
  // a lane that could never reach a connected state. The slug and web base
  // make the start route build an install URL at all (it answers
  // `not_configured` without a slug); the base is a `.invalid` host the spec
  // intercepts in the browser, so nothing ever leaves for sentry.io. The
  // token key is the GitHub one above, which the monitor crypto falls back to.
  MOTIR_MONITOR_FAKE_PROVIDER: '1',
  SENTRY_APP_SLUG: 'motir-e2e',
  SENTRY_WEB_BASE_URL: 'https://sentry-install.e2e.invalid',
  GITHUB_APP_SLUG: E2E_GITHUB_APP_SLUG,
  // The access step's "connect" is a REAL identity OAuth round-trip, not a
  // seeded row: the recorded journey's whole point is that a user with no
  // GitHub account connects one and the invitation follows. Same seam
  // github.spec.ts drives (test-oauth-mock's synthetic `e2e-octocat`).
  E2E_TEST_OAUTH: '1',
  GITHUB_APP_CLIENT_ID: E2E_GITHUB_CLIENT_ID,
  GITHUB_APP_CLIENT_SECRET: E2E_GITHUB_CLIENT_SECRET,
  // The agent terminal (see "The AGENT TERMINAL" above): the ticket route
  // needs the master key, and hands the browser the lane's relay.
  MOTIR_TERMINAL_MASTER_KEY: process.env['MOTIR_TERMINAL_MASTER_KEY']!,
  MOTIR_RELAY_URL: process.env['MOTIR_RELAY_URL']!,
  // A card's run in an agent: the exec door (see "A CARD'S RUN IN AN AGENT").
  MOTIR_FAKE_EXEC_URL: process.env['MOTIR_FAKE_EXEC_URL']!,
};
process.env['E2E_WORKER_APP_ENV'] = JSON.stringify(APP_SERVER_ENV);

// THE ACCEPTANCE FRAME (MOTIR-11471) — every receipt is recorded at ONE size,
// and the page is that size from the first frame to the last. It is both the
// viewport and the video size below, so a clip is never a scaled copy of a
// differently-sized page. 1920×1080 because the surfaces receipts walk (admin
// tables, the board's columns) need the width; a spec never resizes it, and a
// responsive check belongs in a spec outside this lane.
// `tests/e2e-acceptance-lane-viewport.test.ts` holds all of that.
const ACCEPTANCE_FRAME = { width: 1920, height: 1080 } as const;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: ['**/acceptance*.spec.ts'],
  // MOTIR-921: resolve `server-only` to an empty stub for the RUNNER only (see
  // tsconfig.node.json). A spec that seeds through a service reaching
  // lib/ai/motirAiClient otherwise dies at import, before collection. Same
  // decision, same stub, as vitest.config.ts; the Next build still enforces the
  // real boundary.
  tsconfig: './tsconfig.node.json',
  // ⚠️ ADDED BY MOTIR-3418, AND THE LANE DOES NOT WORK WITHOUT IT. `globalSetup`
  // starts the Postgres engine's worker (and `globalTeardown` drains it) — the
  // executor that replaced the vendor dev server this config used to boot as a
  // second `webServer`. It is not a `webServer` entry because it binds no port.
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  timeout: 90_000,
  // Assertion headroom for CI load. This lane now runs a PRODUCTION build (see
  // webServer below, MOTIR-1682), so there is NO on-demand cold-compile cost on
  // the first `/items/[id]` hit — the source of the old test-1 flake. A generous
  // 20s is kept anyway as a margin under heavy CI contention (retries:0).
  expect: { timeout: 20_000 },
  fullyParallel: false,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0, // never retry — a retry would record a second (confusing) clip
  workers: 1,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'out/playwright-report-acceptance' }],
  ],
  outputDir: 'out/playwright-output-acceptance',
  use: {
    baseURL: BASE_URL,
    // Record the GREEN run — the whole point of this lane — at the lane's one
    // fixed frame (ACCEPTANCE_FRAME above): the clip is exactly the viewport,
    // so nothing is scaled or letterboxed.
    video: { mode: 'on', size: ACCEPTANCE_FRAME },
    trace: 'on',
    screenshot: 'only-on-failure',
  },
  // The frame is set AFTER the device spread, so the device's own 1280×720
  // viewport cannot win, and `deviceScaleFactor: 1` keeps one CSS pixel one
  // video pixel. Contexts a spec opens itself (`browser.newContext()`) inherit
  // both, and are never recorded: only the `page` / `context` fixture records.
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: ACCEPTANCE_FRAME, deviceScaleFactor: 1 },
    },
  ],
  webServer: [
    {
      // MOTIR-1682: run the acceptance lane against a PRODUCTION build (`next
      // build` + `next start`), NOT `next dev` — mirroring the main lane
      // (playwright.config.ts, MOTIR-1679). `next dev`'s resident on-demand
      // compiler made the FIRST test to hit `/items/[id]` pay a cold-compile
      // cost that, under CI load, blew even the 60s assertion timeout (the
      // test-1 flake). A production server is fully pre-compiled and stable.
      // `next start` forces NODE_ENV=production; E2E_PROD_HARNESS=1 re-relaxes
      // ONLY the test seams (Secure cookies / `/api/_test` 404 gate / 'file'
      // email — see lib/e2eProdHarness.ts). This lane seeds via `/api/_test`, so
      // it MUST set the flag. `prisma generate` guards a fresh worktree.
      // ⚠️ `build:worker` IS PART OF THE SERVER COMMAND, and this lane needs it
      // (MOTIR-3418). `globalSetup` starts the engine's worker from the SHIPPED
      // bundle at `.worker/worker.mjs` — never the TypeScript source — so a lane
      // that does not build it fails in globalSetup before a single spec runs.
      // The main config's command has carried this since MOTIR-3427; this one did
      // not need it while the executor was a second `webServer`.
      // MOTIR-5697: the server must outlive the runner's idle sockets — see the helper.
      command: `pnpm exec prisma generate && pnpm exec next build && pnpm run build:worker && pnpm exec next start --port ${PORT} ${NEXT_START_KEEP_ALIVE_FLAG}`,
      // `/sign-in`, NOT the root: with `MOTIR_PUBLIC_SITE_URL` set (below) the
      // root 308s onto the unreachable public origin, and Playwright's
      // ready-check follows it — so the server would never read as ready. A
      // non-redirected auth route is a stable, 200-answering probe.
      url: `${BASE_URL}/sign-in`,
      reuseExistingServer: !process.env['CI'] && !USING_CUSTOM_ORIGIN,
      // Generous: now covers a full `next build` (minutes) before the server binds.
      timeout: 600_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: APP_SERVER_ENV,
    },
    {
      // The terminal relay, from the SAME bundle the `motir-relay` app runs. It
      // dials agents through the fake adapter (MOTIR_FAKE_TERMINAL_URL) and
      // accepts only this lane's Origin.
      command: 'pnpm run build:relay && node .relay/relay.mjs',
      port: RELAY_PORT,
      reuseExistingServer: !process.env['CI'] && !USING_CUSTOM_ORIGIN,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        PORT: String(RELAY_PORT),
        MOTIR_BASE_URL: BASE_URL,
        MOTIR_TERMINAL_MASTER_KEY: process.env['MOTIR_TERMINAL_MASTER_KEY']!,
        MOTIR_FLEET_ORCHESTRATOR: process.env['MOTIR_FLEET_ORCHESTRATOR']!,
        MOTIR_FAKE_TERMINAL_URL: process.env['MOTIR_FAKE_TERMINAL_URL']!,
        MOTIR_FAKE_PERSISTENT_STATE_PATH: process.env['MOTIR_FAKE_PERSISTENT_STATE_PATH']!,
      },
    },
    {
      // The fake fleet's terminal servers — what each agent's machine would run.
      command: 'pnpm exec tsx tests/e2e/_helpers/agent-terminal/host.ts',
      port: TERMINAL_HOST_PORT,
      reuseExistingServer: !process.env['CI'] && !USING_CUSTOM_ORIGIN,
      timeout: 60_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        MOTIR_E2E_TERMINAL_HOST_PORT: String(TERMINAL_HOST_PORT),
        MOTIR_FAKE_PERSISTENT_STATE_PATH: process.env['MOTIR_FAKE_PERSISTENT_STATE_PATH']!,
        MOTIR_E2E_AGENT_HOMES: process.env['MOTIR_E2E_AGENT_HOMES']!,
        MOTIR_E2E_AGENT_SETUP_PATH: process.env['MOTIR_E2E_AGENT_SETUP_PATH']!,
        MOTIR_E2E_CLONE_SCRIPT_PATH: process.env['MOTIR_E2E_CLONE_SCRIPT_PATH']!,
      },
    },
  ],
});
