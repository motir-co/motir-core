import { dailyHealthCheck } from './definitions/dailyHealthCheck';
import { emailSend } from './definitions/emailSend';
import {
  mentionNotifyOnCommentCreated,
  mentionNotifyOnWorkItemMentioned,
} from './definitions/mentionNotify';
import {
  watcherNotifyOnCommentCreated,
  watcherNotifyOnTransitioned,
} from './definitions/watcherNotify';
import {
  notificationFanInOnCommentCreated,
  notificationFanInOnWorkItemMentioned,
  notificationFanInOnTransitioned,
} from './definitions/notificationFanIn';
import { pageCommentNotificationFanIn } from './definitions/pageCommentNotificationFanIn';
import { pageCommentEmailOnCommentCreated } from './definitions/pageCommentEmail';
import { attachmentGc } from './definitions/attachmentGc';
import { publicAddressCertificateRefresh } from './definitions/publicAddressCertificateRefresh';
import { rateLimitSweep } from './definitions/rateLimitSweep';
import { oauthSweep } from './definitions/oauthSweep';
import { workItemEmbeddingSweep } from './definitions/workItemEmbeddingSweep';
import { codeGraphBranchReconcile } from './definitions/codeGraphBranchReconcile';
import { codeGraphOffboardSweep } from './definitions/codeGraphOffboardSweep';
import { filterSubscriptionTick } from './definitions/filterSubscriptionTick';
import { filterSubscriptionDeliver } from './definitions/filterSubscriptionDeliver';
import { publicFollowDigestTick } from './definitions/publicFollowDigestTick';
import { publicFollowDigestDeliver } from './definitions/publicFollowDigestDeliver';
import {
  automationEngineOnCreated,
  automationEngineOnFieldChanged,
  automationEngineOnTransitioned,
  automationEngineOnCommented,
  automationRetentionSweep,
} from './definitions/automationEngine';
import { billingSeatSync } from './definitions/billingSeatSync';
import { platformMeterReport } from './definitions/platformMeterReport';
import { codeGraphIndex } from './definitions/codeGraphIndex';
import { codeGraphRefresh } from './definitions/codeGraphRefresh';
import { codeGraphForward } from './definitions/codeGraphForward';
import { codeGraphPrHeadIndex } from './definitions/codeGraphPrHeadIndex';
import { outwardBugTelemetryOnCreated } from './definitions/outwardBugTelemetry';
import { monitorBugEnrichOnCreated } from './definitions/monitorBugEnrich';
import { monitorBugEnrichBackfill } from './definitions/monitorBugEnrichBackfill';
import { autoPlanCadenceTick } from './definitions/autoPlanCadenceTick';
import { ciMinutesReconcile } from './definitions/ciMinutesReconcile';
import { ciLiveCharge } from './definitions/ciLiveCharge';
import { ciActionsGateSweep } from './definitions/ciActionsGateSweep';
import { ciRunnerProvisionSweep, ciRunnerBoot } from './definitions/ciRunnerFleet';
import { fleetAttribution } from './definitions/fleetAttribution';
import { fleetDebitMonitor } from './definitions/fleetDebitMonitor';
import { fleetShardHeadroom } from './definitions/fleetShardHeadroom';
import { capacityAlertEvaluation } from './definitions/capacityAlertEvaluation';
import { platformAlarmReminder } from './definitions/platformAlarmReminder';
import { fleetPoolGrowth } from './definitions/fleetPoolGrowth';
import { awsCostFetch } from './definitions/awsCostFetch';
import { hostAccountReconcile } from './definitions/hostAccountReconcile';
import { hostAccountState } from './definitions/hostAccountState';
import { hostingTenantAccountReconcile } from './definitions/hostingTenantAccountReconcile';
import { hostingTenantNetworkSweep } from './definitions/hostingTenantNetworkSweep';
import { hostingTenantHandoverAdvance } from './definitions/hostingTenantHandoverAdvance';
import { productionHealthProbe } from './definitions/productionHealthProbe';
import { hostedReleaseSweep } from './definitions/hostedReleaseSweep';
import { productionUsageAccrual } from './definitions/productionUsageAccrual';
import { hostedRunAdmit } from './definitions/hostedRunAdmit';
import { generationChange } from './definitions/generationChange';
import { generationFirstBuild } from './definitions/generationFirstBuild';
import { hostedRunSupervise } from './definitions/hostedRunSupervise';
import {
  statusDerivationOnChildSetChanged,
  statusDerivationOnCreated,
  statusDerivationOnRequested,
  statusDerivationOnTransitioned,
} from './definitions/statusDerivation';
import { planDriftOnTransitioned } from './definitions/planDrift';
import { migrateOnboardingSweep } from './definitions/migrateOnboardingSweep';
import { workItemEmbeddingRequested } from './definitions/workItemEmbedding';
import { pageEmbeddingRequested } from './definitions/pageEmbedding';
import { planTargetLockSweep } from './definitions/planTargetLockSweep';
import { impersonationExpirySweep } from './definitions/impersonationExpirySweep';
import { supervisionSweep } from './definitions/supervisionSweep';
import { abandonedPlanSweep } from './definitions/abandonedPlanSweep';
import { scipUploadCredentialMaintenance } from './definitions/scipUploadCredentialMaintenance';
import { codeGraphDriftSweep } from './definitions/codeGraphDriftSweep';
import { previewEnablementSweep } from './definitions/previewEnablementSweep';
import { previewEffect, previewReaper, previewStart } from './definitions/previewLifecycle';
import { previewUsageAccrual } from './definitions/previewUsageAccrual';
import { codeGraphIndexCatchUp } from './definitions/codeGraphIndexCatchUp';
import { jobRunReap } from './definitions/jobRunReap';
import { jobQueueRetention } from './definitions/jobQueueRetention';
import { dataExportBuild } from './definitions/dataExportBuild';
import { importRun } from './definitions/importRun';
import { dataExportExpirySweep } from './definitions/dataExportExpirySweep';
import {
  hostedApplicationExport,
  hostedApplicationExportExpire,
} from './definitions/hostedApplicationExport';
import { directBuildBudgetSweep } from './definitions/directBuildBudgetSweep';
import { directRunCreditSweep } from './definitions/directRunCreditSweep';
import { directBuildExpirySweep } from './definitions/directBuildExpirySweep';
import { hostedApplicationGraceStop } from './definitions/hostedApplicationGraceStop';
import { hostedApplicationGraceNotice } from './definitions/hostedApplicationGraceNotice';
import { hostedApplicationGraceNoticeSweep } from './definitions/hostedApplicationGraceNoticeSweep';
import { publicHostnameReservationSweep } from './definitions/publicHostnameReservationSweep';
import { dispatchRunSweep } from './definitions/dispatchRunSweep';
import { runLivenessSweep } from './definitions/runLivenessSweep';
import { pullRequestReconcile } from './definitions/pullRequestReconcile';
import {
  githubWebhookDelivery,
  githubWebhookInboxSweep,
} from './definitions/githubWebhookDelivery';
import { pullRequestAutoMerge } from './definitions/pullRequestAutoMerge';
import {
  reviewBotPost,
  reviewBotReconcile,
  reviewBotReconcileOnDismissal,
} from './definitions/reviewBotPost';
import { designAutoRerun } from './definitions/designAutoRerun';
import { gateResume } from './definitions/gateResume';
import { planOfferRequirementPage } from './definitions/planOfferRequirementPage';
import { pullRequestBaseMoved } from './definitions/pullRequestBaseMoved';
import { directDeploy } from './definitions/directDeploy';
import { productionMergeRelease } from './definitions/productionMergeRelease';
import { productionConfigRedeploy } from './definitions/productionConfigRedeploy';
import { releaseDeploymentStatus } from './definitions/releaseDeploymentStatus';
import { githubBranchApprovalsRefresh } from './definitions/githubBranchApprovalsRefresh';
import { pullRequestHeadMoved } from './definitions/pullRequestHeadMoved';
import {
  monitorConnectionPoll,
  monitorIssueReconcileTick,
} from './definitions/monitorIssueReconcile';
import { monitorIssueResolveOnTransitioned } from './definitions/monitorIssueResolve';
import { accountErasureSweep } from './definitions/accountErasureSweep';
import { organizationDeletionReminders } from './definitions/organizationDeletionReminders';
import { organizationErasureSweep } from './definitions/organizationErasureSweep';
import { organizationRetentionPurge } from './definitions/organizationRetentionPurge';
import { dlqStandingDepthSweep } from './definitions/dlqStandingDepthSweep';
import { agentInstanceIdleCheck } from './definitions/agentInstanceIdleCheck';
import { agentInstanceBoot } from './definitions/agentInstanceBoot';
import { agentInstanceUpdateSettle } from './definitions/agentInstanceUpdateSettle';
import { agentInstanceRunLaunch } from './definitions/agentInstanceRunLaunch';
import { agentInstanceRunSupervise } from './definitions/agentInstanceRunSupervise';
import { agentInstanceSweep } from './definitions/agentInstanceSweep';
import { agentInstanceStorageCharge } from './definitions/agentInstanceStorageCharge';

// EVERY JOB THIS IMAGE KNOWS (Story 1.6 · Subtask 1.6.2; re-based onto the
// Postgres engine by Story MOTIR-3418).
//
// Adding a new job = define it under `definitions/` and add it here. There is no
// serve route to mount them on any more — what this list does is FORCE THE
// MODULE EVALUATION that populates the engine's own tables. `defineJob` registers
// a definition as its module is evaluated (`lib/jobs/engine/registry.ts`,
// `lib/jobs/engine/manifest.ts`, `lib/jobs/schedules.ts`), so those tables hold
// only the jobs something has imported — and importing THIS module is what makes
// them complete. `scripts/worker.ts` does exactly that, for the side effect
// rather than the value.
//
// ⚠️ THE ARRAY IS NOT A SECOND SOURCE OF TRUTH. Its members are the very objects
// `registerEngineJob` recorded, returned by `defineJob`; `engineJobs()` is the
// same set read back out of the registry. The array survives the retirement
// because it is the RITUAL — a new job that nobody adds here is a job the worker
// never evaluates — and because a test asserting "this job ships" has something
// to name.
export const jobDefinitions = [
  dailyHealthCheck,
  emailSend,
  mentionNotifyOnCommentCreated,
  mentionNotifyOnWorkItemMentioned,
  watcherNotifyOnCommentCreated,
  watcherNotifyOnTransitioned,
  notificationFanInOnCommentCreated,
  notificationFanInOnWorkItemMentioned,
  notificationFanInOnTransitioned,
  pageCommentNotificationFanIn,
  pageCommentEmailOnCommentCreated,
  attachmentGc,
  publicAddressCertificateRefresh,
  rateLimitSweep,
  oauthSweep,
  workItemEmbeddingSweep,
  codeGraphOffboardSweep,
  codeGraphBranchReconcile,
  filterSubscriptionTick,
  filterSubscriptionDeliver,
  publicFollowDigestTick,
  publicFollowDigestDeliver,
  automationEngineOnCreated,
  automationEngineOnFieldChanged,
  automationEngineOnTransitioned,
  automationEngineOnCommented,
  automationRetentionSweep,
  billingSeatSync,
  platformMeterReport,
  codeGraphIndex,
  codeGraphRefresh,
  codeGraphForward,
  codeGraphPrHeadIndex,
  outwardBugTelemetryOnCreated,
  monitorBugEnrichOnCreated,
  monitorBugEnrichBackfill,
  autoPlanCadenceTick,
  ciMinutesReconcile,
  ciLiveCharge,
  ciActionsGateSweep,
  ciRunnerProvisionSweep,
  ciRunnerBoot,
  fleetAttribution,
  fleetDebitMonitor,
  fleetShardHeadroom,
  capacityAlertEvaluation,
  // Production alarms still on are reminded of every 4 hours (MOTIR-13115).
  platformAlarmReminder,
  fleetPoolGrowth,
  hostAccountReconcile,
  awsCostFetch,
  hostAccountState,
  hostingTenantAccountReconcile,
  // A tenant account's network goes after 7 idle days (MOTIR-13738).
  hostingTenantNetworkSweep,
  hostingTenantHandoverAdvance,
  hostedRunAdmit,
  hostedRunSupervise,
  generationFirstBuild,
  generationChange,
  planDriftOnTransitioned,
  statusDerivationOnTransitioned,
  statusDerivationOnCreated,
  statusDerivationOnChildSetChanged,
  statusDerivationOnRequested,
  migrateOnboardingSweep,
  workItemEmbeddingRequested,
  pageEmbeddingRequested,
  planTargetLockSweep,
  impersonationExpirySweep,
  supervisionSweep,
  abandonedPlanSweep,
  codeGraphDriftSweep,
  // Motir keeps a hosted repository's SCIP upload credential (MOTIR-12357).
  scipUploadCredentialMaintenance,
  // The preview enablement sweep (Story MOTIR-5766 · MOTIR-5775).
  previewEnablementSweep,
  // The preview lifecycle (Story MOTIR-5766 · MOTIR-5776).
  previewEffect,
  previewStart,
  previewReaper,
  // Preview usage metered into the CI pool (Story MOTIR-5766 · MOTIR-5777).
  previewUsageAccrual,
  // A live app's health and crashes (Story MOTIR-9799 · MOTIR-12106).
  productionHealthProbe,
  // Production hosting charged in credits (Story MOTIR-9799 · MOTIR-12108).
  productionUsageAccrual,
  hostedReleaseSweep,
  codeGraphIndexCatchUp,
  jobRunReap,
  jobQueueRetention,
  dataExportBuild,
  // An issue import, apart from the page that started it (MOTIR-13898).
  importRun,
  dataExportExpirySweep,
  hostedApplicationExport,
  hostedApplicationExportExpire,
  hostedApplicationGraceStop,
  // Directly built apps taken down at their expiry (Story MOTIR-8365 · MOTIR-13397).
  directBuildExpirySweep,
  directBuildBudgetSweep,
  directRunCreditSweep,
  hostedApplicationGraceNotice,
  hostedApplicationGraceNoticeSweep,
  publicHostnameReservationSweep,
  dispatchRunSweep,
  runLivenessSweep,
  accountErasureSweep,
  organizationDeletionReminders,
  organizationErasureSweep,
  organizationRetentionPurge,
  pullRequestReconcile,
  githubWebhookDelivery,
  githubWebhookInboxSweep,
  pullRequestAutoMerge,
  // Motir's App bot posts each agent verdict and dismisses its own Request changes
  // (Story MOTIR-10327 · MOTIR-10335).
  reviewBotPost,
  reviewBotReconcile,
  reviewBotReconcileOnDismissal,
  designAutoRerun,
  // The automatic hosted resume after a held gate is approved (MOTIR-7710).
  gateResume,
  // The confirmed plan offer's requirement page, saved after the start (MOTIR-10091).
  planOfferRequirementPage,
  pullRequestBaseMoved,
  // The head-push re-read beside it (MOTIR-7063): a push onto a base already moved.
  pullRequestHeadMoved,
  githubBranchApprovalsRefresh,
  // A merge starts a production release (Story MOTIR-9797 · MOTIR-10031).
  productionMergeRelease,
  // A directly built app goes online (Story MOTIR-13272 · MOTIR-13488).
  directDeploy,
  // A production config change redeploys the live release (MOTIR-10032).
  productionConfigRedeploy,
  // Every production release posts its GitHub deployment status (MOTIR-10033).
  releaseDeploymentStatus,
  // The monitor-issue reconciler (Story MOTIR-4929 · MOTIR-5581): the tick and
  // its per-connection fan-out.
  monitorIssueReconcileTick,
  monitorConnectionPoll,
  // Resolve-back (Story MOTIR-4931 · MOTIR-5703): a done bug resolves its
  // linked monitor issues, off `work-item/transitioned`.
  monitorIssueResolveOnTransitioned,
  // The DLQ standing-depth filer (MOTIR-5869): one bug per job function whose
  // dead letters have stood seven days, re-armed only when that depth drains.
  dlqStandingDepthSweep,
  // Agent instances (Story MOTIR-6860 · MOTIR-6873): the per-instance idle timer
  // and the 30-minute sweep beneath it.
  agentInstanceIdleCheck,
  agentInstanceBoot,
  // An agent's image update, settled the moment its machine allows (MOTIR-8954).
  agentInstanceUpdateSettle,
  agentInstanceRunLaunch,
  agentInstanceRunSupervise,
  agentInstanceSweep,
  // Agent storage (Story MOTIR-6914 · MOTIR-6919): one debit per agent per UTC day.
  agentInstanceStorageCharge,
];
