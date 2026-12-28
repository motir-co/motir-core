import { createTranslator } from 'next-intl';
import type { Prisma } from '@/generated/prisma/client';
import {
  BuildLaunchChoiceNotFoundError,
  BuildLaunchNotBuildDirectlyError,
} from '@/lib/buildDirectly/errors';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import {
  buildDirectlyHostingValues,
  deriveHostingUseCase,
  matchBuildDirectlyStarter,
} from '@/lib/hosting/buildDirectlyUseCase';
import { limitsFor } from '@/lib/hosting/buildDirectlyLimits';
import { GENERATION_ENV } from '@/lib/generationJob/vocabulary';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { PLANNER_MODEL_FALLBACK } from '@/lib/ai/types';
import { getMessagesFor } from '@/lib/i18n/messages';
import type { Locale } from '@/lib/i18n/locales';
import { workspaceRepository } from '@/lib/repositories/workspaceRepository';
import { billingService } from '@/lib/services/billingService';
import { environmentConfigService } from '@/lib/services/environmentConfigService';
import {
  BUILD_LAUNCH_CLAIM_STALE_MS,
  buildClaimOf,
  buildRecordService,
  type BuildClaim,
  type BuildProgressFields,
} from '@/lib/services/buildRecordService';
import { generationJobService } from '@/lib/services/generationJobService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { projectRepoCreationService } from '@/lib/services/projectRepoCreationService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectsService } from '@/lib/services/projectsService';
import { seedRegistryService } from '@/lib/services/seedRegistryService';
import { tenantAppKeyService } from '@/lib/services/tenantAppKeyService';
import { workspaceNameClaimService } from '@/lib/services/workspaceNameClaimService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE BUILD-DIRECTLY LAUNCH (Story MOTIR-8363 · MOTIR-13210).
//
// ONE idempotent action keyed on a recorded onboarding choice. It composes the shipped
// services — choice, billing, project, repository creation, app-key mint, generator job,
// build record — and re-decides none of what they decide. It owns only the ORDER and the
// COMPENSATION:
//
//   1. the gates (the choice, the permission, the credit, the live-app cap) before any write, so
//      a refusal leaves nothing behind;
//   2. the CLAIM on the choice, before the first thing is created — the one thing that
//      keeps a second launch from creating a second project, repository, key or job;
//   3. the LIMITS that apply to this builder: the expiry goes onto the record first, so an
//      app whose launch then fails is still released at it, and the mint gets the same one;
//   4. project → repository row → the workspace's name → gateway key → job, each written onto the record as it
//      comes to exist so a launch that dies leaves behind what a later one needs;
//   5. the settle, last.
//
// ⚠️ THE KEY VALUE LIVES IN ONE LOCAL VARIABLE. It is handed to the job start and nowhere
// else: not returned, not recorded (the record carries only the numeric key id), not
// logged. Nothing here reads or stores a provider API key.

const WAIT_TIMEOUT_MS = 60_000;
const WAIT_INTERVAL_MS = 1_000;

const NAME_MAX = 60;
const REPO_NAME_MAX = 100;
const FALLBACK_PROJECT_NAME = 'New app';
const FALLBACK_REPO_NAME = 'app';

/** Where a refused choice is sent back to. */
export type BuildDirectlyEntrance = 'onboarding_choice' | 'create_project';

export type BuildDirectlyRefusalCode = 'no_credit' | 'budget_exhausted' | 'live_app_cap';

export type BuildDirectlyLaunchResult =
  | { outcome: 'launched'; projectId: string; repositoryId: string | null; jobId: string }
  | {
      outcome: 'refused';
      choiceId: string;
      code: BuildDirectlyRefusalCode;
      message: string;
      entrance: BuildDirectlyEntrance;
    }
  | {
      outcome: 'failed';
      projectId: string | null;
      failureCode: string;
      failureMessage: string;
      /** The entrance the choice was made on, for a route that sends the person back. */
      entrance: BuildDirectlyEntrance;
    }
  | { outcome: 'in_progress'; projectId: string | null; entrance: BuildDirectlyEntrance };

export interface BuildDirectlyLaunchInput {
  choiceId: string;
  userId: string;
  workspaceId: string;
  /** The person's resolved interface locale: the refusal copy is recorded in it. */
  locale: Locale;
  /** How long a launch that did not get the claim waits for the other one. Tests shorten it. */
  wait?: { timeoutMs: number; intervalMs: number };
}

/** A stated failure: the code and message the build record keeps. */
class LaunchFailure extends Error {
  constructor(
    readonly failureCode: string,
    readonly failureMessage: string,
  ) {
    super(failureMessage);
    this.name = 'LaunchFailure';
  }
}

/** This launch's claim was taken over: it writes nothing more and answers the record. */
class ClaimLost extends Error {}

const GENERIC_FAILURE_MESSAGE = 'The build could not be started.';

export function launchFailureOf(err: unknown): { failureCode: string; failureMessage: string } {
  if (err instanceof LaunchFailure) return err;
  if (err instanceof Error) {
    const typed = err as Error & { code?: unknown; reason?: unknown };
    const message = err.message.trim() || GENERIC_FAILURE_MESSAGE;
    if (typeof typed.code === 'string' && typed.code.trim()) {
      return { failureCode: typed.code.trim(), failureMessage: message };
    }
    if (typeof typed.reason === 'string' && typed.reason.trim()) {
      return { failureCode: `app_key_${typed.reason.trim()}`, failureMessage: message };
    }
    // An untyped error (a raw Prisma or third-party one) is named, never passed through.
    console.error(`[buildDirectlyLaunchService] launch failed (${err.name})`);
  }
  return { failureCode: 'launch_failed', failureMessage: GENERIC_FAILURE_MESSAGE };
}

export function buildDirectlyProjectName(idea: string): string {
  const line = idea.split('\n').find((l) => l.trim() !== '') ?? '';
  const clean = line.replace(/\s+/g, ' ').trim();
  if (!clean) return FALLBACK_PROJECT_NAME;
  return clean.length > NAME_MAX ? `${clean.slice(0, NAME_MAX - 1).trimEnd()}…` : clean;
}

export function buildDirectlyRepositoryName(slug: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, REPO_NAME_MAX);
  return clean || FALLBACK_REPO_NAME;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isFresh(record: BuildRecordDTO, now: Date): boolean {
  return now.getTime() - record.claimedAt.getTime() < BUILD_LAUNCH_CLAIM_STALE_MS;
}

/** The result a settled (or running) record answers. */
function resultOf(
  record: BuildRecordDTO,
  entrance: BuildDirectlyEntrance,
): BuildDirectlyLaunchResult {
  if (record.outcome === 'launched' && record.projectId && record.generationJobId) {
    return {
      outcome: 'launched',
      projectId: record.projectId,
      repositoryId: record.repositoryId,
      jobId: record.generationJobId,
    };
  }
  if (record.outcome === 'failed') {
    return {
      outcome: 'failed',
      projectId: record.projectId,
      failureCode: record.failureCode ?? 'launch_failed',
      failureMessage: record.failureMessage ?? GENERIC_FAILURE_MESSAGE,
      entrance,
    };
  }
  return { outcome: 'in_progress', projectId: record.projectId, entrance };
}

async function waitForOutcome(
  choiceId: string,
  scope: { workspaceId: string },
  wait: { timeoutMs: number; intervalMs: number },
  entrance: BuildDirectlyEntrance,
): Promise<BuildDirectlyLaunchResult> {
  const deadline = Date.now() + wait.timeoutMs;
  let record = await buildRecordService.getByChoiceId(choiceId, scope);
  while (record && record.outcome === 'launching' && Date.now() < deadline) {
    await sleep(wait.intervalMs);
    record = await buildRecordService.getByChoiceId(choiceId, scope);
  }
  return record
    ? resultOf(record, entrance)
    : { outcome: 'in_progress', projectId: null, entrance };
}

/** Each refusal's own sentence in the catalogue: total, so no code borrows another's words. */
const REFUSAL_COPY_KEYS: Readonly<Record<BuildDirectlyRefusalCode, string>> = {
  no_credit: 'noCredit',
  budget_exhausted: 'exhausted',
  live_app_cap: 'liveAppCap',
};

/** One sentence of the launch's copy, in the builder's language. */
function launchCopy(key: string, locale: Locale): string {
  const t = createTranslator({
    locale,
    messages: getMessagesFor(locale),
    namespace: 'onboarding.build.refusal',
  }) as unknown as (key: string) => string;
  return t(key);
}

function refusalCopy(code: BuildDirectlyRefusalCode, locale: Locale): string {
  return launchCopy(REFUSAL_COPY_KEYS[code], locale);
}

/** What the app's gateway key is minted with. */
type KeyLimits = Pick<
  Parameters<typeof tenantAppKeyService.mintAppKey>[0],
  'expiresAt' | 'quota' | 'models'
>;

/**
 * Read the builder's limits once and write the expiry onto the record: the row's lifetime in
 * scope, none out of scope, which also clears one an earlier attempt wrote. The value written
 * is the value the key is minted with, and both are counted from the claim, so an app's
 * lifetime is exactly the row's. A key needs an expiry even where the app has none, so
 * out of scope it gets the rotation horizon. `perAppCreditBudget` is null when the builder's
 * organisation holds a plan, and the key is then minted with no ceiling of its own.
 */
async function applyLimits(run: Run, recordId: string): Promise<KeyLimits> {
  const limits = await limitsFor({
    userId: run.input.userId,
    workspaceId: run.input.workspaceId,
  });
  const now = run.claim.claimedAt.getTime();
  const expiresAt = limits.lifetimeMs === null ? null : new Date(now + limits.lifetimeMs);
  const { record } = await buildRecordService.recordExpiry(recordId, expiresAt, run.scope);
  if (record.expiredAt || record.releaseStartedAt) {
    // The app was taken down, or is being, and its record says so for good; a new one needs a
    // new choice.
    throw new LaunchFailure('build_expired', launchCopy('expired', run.input.locale));
  }
  if (limits.standingUnreadable) {
    await buildRecordService.recordStandingUnreadable(recordId, run.scope);
  }
  return {
    expiresAt: expiresAt ?? new Date(now + limits.keyExpiryHorizonMs),
    quota: limits.perAppCreditBudget,
    models: [PLANNER_MODEL_FALLBACK],
  };
}

/** Everything a running launch holds. */
interface Run {
  input: BuildDirectlyLaunchInput;
  claim: BuildClaim;
  scope: { workspaceId: string };
  /** Created by this run and so owed a compensation if the launch fails. */
  mintedKeyId: number | null;
  repositoryRowId: string | null;
  entrance: BuildDirectlyEntrance;
}

async function progress(
  run: Run,
  fields: BuildProgressFields,
  whenMoved?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<void> {
  const { moved } = await buildRecordService.recordProgress(
    run.claim,
    fields,
    run.scope,
    whenMoved,
  );
  if (!moved) throw new ClaimLost();
}

async function compensate(run: Run): Promise<void> {
  const ctx = { userId: run.input.userId, workspaceId: run.input.workspaceId };
  if (run.mintedKeyId !== null) {
    try {
      await tenantAppKeyService.revokeAppKeys({ keyId: run.mintedKeyId });
      run.mintedKeyId = null;
    } catch {
      console.error('[buildDirectlyLaunchService] a minted key could not be revoked');
    }
  }
  if (run.repositoryRowId !== null) {
    try {
      // Removing a row never touches the repository on the host: the retry's create door
      // adopts that same repository instead of creating a second.
      await projectRepoSetService.removeRow(run.repositoryRowId, ctx);
      run.repositoryRowId = null;
    } catch {
      console.error('[buildDirectlyLaunchService] the repository row could not be removed');
    }
  }
}

/**
 * The workspace's `motir.site` name, so the app has an address the moment it is
 * deployed (MOTIR-13495). Asked for once the repository exists, which the claim
 * requires, and before the job, so no launch with a job skipped it. Never fatal:
 * an app with no address is still an app, and a manager can claim one in settings.
 */
async function claimWorkspaceName(workspaceId: string): Promise<void> {
  let code: string;
  try {
    const claim = await workspaceNameClaimService.claimForDirectBuildLaunch(workspaceId);
    if (claim.outcome !== 'not_claimed') return;
    code = claim.code;
  } catch (err) {
    code = err instanceof Error ? err.name : 'unknown error';
  }
  console.warn('[buildDirectlyLaunchService] no name was claimed for the workspace', {
    workspaceId,
    code,
  });
}

async function runLaunch(
  run: Run,
  record: BuildRecordDTO,
  priorOutcome: BuildRecordDTO['outcome'] | null,
  ideaText: string,
): Promise<BuildDirectlyLaunchResult> {
  const { userId, workspaceId } = run.input;
  const ctx = { userId, workspaceId };

  // A launch that died after the job started: the build is running; only the settle is owed.
  if (record.generationJobId && record.projectId) {
    const settled = await buildRecordService.settleOutcome(
      run.claim,
      { outcome: 'launched' },
      run.scope,
    );
    return resultOf(settled.record, run.entrance);
  }

  const keyLimits = await applyLimits(run, record.id);

  // PROJECT — reused when the record carries one.
  let projectId = record.projectId;
  let identifier: string;
  let slug: string;
  if (projectId) {
    const existing = await projectsService.assertProjectInWorkspace(projectId, workspaceId);
    identifier = existing.identifier;
    slug = existing.slug;
  } else {
    const created = await projectsService.createProject({
      workspaceId,
      actorUserId: userId,
      name: buildDirectlyProjectName(ideaText),
      kind: 'build_directly',
    });
    projectId = created.id;
    identifier = created.identifier;
    slug = created.slug;
    await progress(run, { projectId });
  }
  await projectsService.setActiveProject({ userId, workspaceId, projectId });

  // A stale launch's key value is lost with its process: revoke whatever it minted.
  if (priorOutcome === 'launching') {
    await tenantAppKeyService.revokeAppKeys({ projectId });
  }

  // REPOSITORY ROW — one per project; a retry's create door adopts what the host holds.
  const entries = await seedRegistryService.listActiveEntries();
  const starterKey = matchBuildDirectlyStarter(ideaText, entries).key;
  const hosting = buildDirectlyHostingValues(ideaText);
  const created = await projectRepoCreationService.createProjectRepositoryFromStarter(
    {
      projectKey: identifier,
      name: buildDirectlyRepositoryName(slug),
      role: 'web',
      starterKey,
      hosting,
    },
    ctx,
    { directBuild: true },
  );
  if (created.outcome === 'failed') {
    throw new LaunchFailure(
      created.establish.failureCode?.trim() || 'repository_failed',
      created.establish.failureReason?.trim() || 'The repository could not be created.',
    );
  }
  const row = created.row;
  run.repositoryRowId = row.id;
  if (row.state !== 'created' && row.state !== 'connected') {
    throw new LaunchFailure(
      'repository_not_established',
      'The repository was not established, so the build was not started.',
    );
  }
  await progress(run, { repositoryId: row.id, hostingUseCase: hosting.useCase });

  await claimWorkspaceName(workspaceId);

  // GATEWAY KEY — bound to the new project and the workspace's paying organisation.
  const payingOrganizationId = await withWorkspaceServiceContext(workspaceId, (tx) =>
    workspaceRepository.findOrganizationId(workspaceId, tx),
  );
  if (!payingOrganizationId) {
    throw new LaunchFailure('no_organization', 'The workspace has no paying organization.');
  }
  const minted = await tenantAppKeyService.mintAppKey({
    projectId,
    payingOrganizationId,
    ...keyLimits,
  });
  run.mintedKeyId = minted.keyId;
  // The key's id and its value land together: the value is stored encrypted as the app's
  // own production secret, in the transaction that records the id, so a later change run
  // reads it back instead of minting a second key.
  await progress(run, { gatewayKeyRef: minted.keyId }, (tx) =>
    environmentConfigService.setSystemSecretInTx(tx, {
      workspaceId,
      projectRepositoryId: row.id,
      environment: 'production',
      name: GENERATION_ENV.gatewayToken,
      value: minted.key,
    }),
  );

  // JOB — the key value also reaches the first build's container as its gateway token.
  const { generationJobId } = await generationJobService.startFirstBuildGeneration({
    workspaceId,
    projectId,
    projectRepositoryId: row.id,
    idea: ideaText,
    gatewayToken: minted.key,
  });
  await progress(run, { generationJobId });

  const settled = await buildRecordService.settleOutcome(
    run.claim,
    { outcome: 'launched' },
    run.scope,
  );
  if (!settled.moved) throw new ClaimLost();
  return resultOf(settled.record, run.entrance);
}

async function launchHeld(
  run: Run,
  record: BuildRecordDTO,
  priorOutcome: BuildRecordDTO['outcome'] | null,
  ideaText: string,
): Promise<BuildDirectlyLaunchResult> {
  try {
    return await runLaunch(run, record, priorOutcome, ideaText);
  } catch (err) {
    if (err instanceof ClaimLost) {
      // Another launch holds the choice now, but a key THIS run minted is still ours to revoke.
      if (run.mintedKeyId !== null) {
        await tenantAppKeyService.revokeAppKeys({ keyId: run.mintedKeyId }).catch(() => undefined);
      }
      const current = await buildRecordService.getByChoiceId(run.input.choiceId, run.scope);
      return current
        ? resultOf(current, run.entrance)
        : { outcome: 'in_progress', projectId: null, entrance: run.entrance };
    }
    return failHeld(run, err);
  }
}

async function failHeld(run: Run, err: unknown): Promise<BuildDirectlyLaunchResult> {
  const { failureCode, failureMessage } = launchFailureOf(err);
  await compensate(run);
  const cleared: BuildProgressFields = {};
  if (run.mintedKeyId === null) cleared.gatewayKeyRef = null;
  if (run.repositoryRowId === null) cleared.repositoryId = null;
  const { moved } = await buildRecordService.recordProgress(run.claim, cleared, run.scope);
  if (!moved) {
    const current = await buildRecordService.getByChoiceId(run.input.choiceId, run.scope);
    return current
      ? resultOf(current, run.entrance)
      : { outcome: 'in_progress', projectId: null, entrance: run.entrance };
  }
  const settled = await buildRecordService.settleOutcome(
    run.claim,
    { outcome: 'failed', failureCode, failureMessage },
    run.scope,
  );
  return resultOf(settled.record, run.entrance);
}

/** Record the refusal on the choice, in the person's language, and send them back. */
async function refuse(
  input: BuildDirectlyLaunchInput,
  code: BuildDirectlyRefusalCode,
  entrance: BuildDirectlyEntrance,
): Promise<BuildDirectlyLaunchResult> {
  const message = refusalCopy(code, input.locale);
  await onboardingChoiceService.recordRefusal(
    input.choiceId,
    { code, message },
    { workspaceId: input.workspaceId },
  );
  return { outcome: 'refused', choiceId: input.choiceId, code, message, entrance };
}

/**
 * Does the builder already hold as many live apps as their row allows? Someone outside the
 * limits is never counted. The record this choice already holds takes no slot from its own
 * retry. It is a check and not a lock: launches started at the same instant can overshoot
 * the cap by the number in flight.
 */
async function isAtLiveAppCap(
  input: BuildDirectlyLaunchInput,
  own: BuildRecordDTO | null,
): Promise<boolean> {
  const { userId, workspaceId } = input;
  const { liveAppCap } = await limitsFor({ userId, workspaceId });
  if (liveAppCap === null) return false;
  const live = await buildRecordService.countLiveInScope(userId, { workspaceId });
  const ownSlot = own !== null && own.expiresAt !== null && own.expiredAt === null ? 1 : 0;
  return live - ownSlot >= liveAppCap;
}

async function resolveLaunch(input: BuildDirectlyLaunchInput): Promise<BuildDirectlyLaunchResult> {
  const scope = { workspaceId: input.workspaceId };
  const wait = input.wait ?? { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: WAIT_INTERVAL_MS };

  // GATE 1 — the choice, before any write.
  const choice = await onboardingChoiceService.getChoice(input.choiceId, {
    userId: input.userId,
    workspaceId: input.workspaceId,
  });
  if (!choice || choice.userId !== input.userId) throw new BuildLaunchChoiceNotFoundError();
  if (choice.choice !== 'build_directly') throw new BuildLaunchNotBuildDirectlyError();

  const entrance: BuildDirectlyEntrance = choice.projectId ? 'onboarding_choice' : 'create_project';

  // The record decides: a launched choice answers, a launch running now is waited for.
  const existing = await buildRecordService.getByChoiceId(choice.id, scope);
  if (existing?.outcome === 'launched') return resultOf(existing, entrance);
  if (existing?.outcome === 'launching' && isFresh(existing, new Date())) {
    return waitForOutcome(choice.id, scope, wait, entrance);
  }
  const priorOutcome = existing?.outcome ?? null;

  // GATE 2 — the create-project permission (MOTIR-13485). It is thrown rather than recorded:
  // past the claim every error settles as a failed build, and this person started none.
  await projectAccessService.assertCanCreateProject(input.workspaceId, {
    userId: input.userId,
    workspaceId: input.workspaceId,
  });

  // GATE 3 — the credit standing, before any side effect.
  let accessFailed = false;
  let refusal: BuildDirectlyRefusalCode | null = null;
  try {
    const access = await billingService.getAiAccessForContext({
      actorUserId: input.userId,
      workspaceId: input.workspaceId,
    });
    if (access.applicable && access.balance <= 0) {
      refusal = access.hasPaidAiPlan ? 'budget_exhausted' : 'no_credit';
    }
  } catch {
    accessFailed = true;
  }
  if (refusal !== null) {
    return refuse(input, refusal, entrance);
  }

  // GATE 4 — the live-app cap, before the claim, so a refusal leaves no record behind.
  if (await isAtLiveAppCap(input, existing)) return refuse(input, 'live_app_cap', entrance);

  // THE CLAIM — before anything is created.
  const claimed = await buildRecordService.claim(
    {
      choiceId: choice.id,
      userId: input.userId,
      hostingUseCase: deriveHostingUseCase(choice.ideaText),
    },
    scope,
  );
  if (!claimed.claimed) return waitForOutcome(choice.id, scope, wait, entrance);

  const run: Run = {
    input,
    claim: buildClaimOf(claimed.record),
    scope,
    mintedKeyId: null,
    repositoryRowId: null,
    entrance,
  };
  if (accessFailed) {
    return failHeld(
      run,
      new LaunchFailure(
        'billing_unavailable',
        'The credit standing could not be read, so the build was not started.',
      ),
    );
  }
  return launchHeld(run, claimed.record, priorOutcome, choice.ideaText);
}

/**
 * Make the build's own project the person's active one: every page the answer leads to shows
 * the ACTIVE project. It runs on every answer that carries a project, not only while a build is
 * being created, because a settled record answers without running the launch again
 * (MOTIR-13294). A project the person can no longer enter answers as an unknown choice does.
 */
async function openBuildProject(input: BuildDirectlyLaunchInput, projectId: string): Promise<void> {
  try {
    await projectsService.setActiveProject({
      userId: input.userId,
      workspaceId: input.workspaceId,
      projectId,
    });
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw new BuildLaunchChoiceNotFoundError();
    throw err;
  }
}

export const buildDirectlyLaunchService = {
  async launchBuildDirectly(input: BuildDirectlyLaunchInput): Promise<BuildDirectlyLaunchResult> {
    const result = await resolveLaunch(input);
    // A refusal sends the person back to the entrance, so it leaves the active project alone.
    if (result.outcome !== 'refused' && result.projectId) {
      await openBuildProject(input, result.projectId);
    }
    return result;
  },
};
