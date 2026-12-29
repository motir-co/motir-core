'use client';

import { useRef } from 'react';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { AppsReadError } from './AppsReadError';
import { BuildActivityList } from './BuildActivityList';
import { BuildDeployNotice } from './BuildDeployNotice';
import { BuildElapsedTime } from './BuildElapsedTime';
import { BuildHeader } from './BuildHeader';
import { BuildPageLayout } from './BuildPageLayout';
import { ChangeConversation } from './ChangeConversation';
import { CheckInCallout } from './CheckInCallout';
import { buildPhaseOf, type BuildDeploy, type BuildPhase, type RunningApp } from './buildPhase';
import { BuildPreview } from './BuildPreview';
import { BuildStageList } from './BuildStageList';
import { BuildStoppedStates, stoppedStateOf } from './BuildStoppedStates';
import { useGenerationProgress, useServerPoll } from './useGenerationProgress';
import { useStopBuild } from './useStopBuild';

// THE BUILD PAGE'S VIEW (Story MOTIR-8364 · MOTIR-13277; the preview and the deploy are
// MOTIR-13489's, design/build-directly § 19). It shows ONE JOB and that build's
// own deploy: every stage comes from the reading the server rendered or the poll fetched, and
// every deploy state from the server render, never from this browser's memory.
//
// ⚠️ THE JOB'S POLL ENDS WHEN THE JOB DOES. From there the page reads its own server render
// again, and only while a deploy is GOING ONLINE: every other state changes when somebody
// presses something, so polling it would never end.

export interface BuildProgressViewProps {
  /** The project the app belongs to; the change conversation reads its one thread. */
  projectId: string;
  /** The build this page is about; null before the launch has recorded one. */
  buildRecordId: string | null;
  /** The job to show; null before the launch has named one. */
  jobId: string | null;
  outcome: BuildRecordDTO['outcome'] | null;
  failureMessage: string | null;
  /** The job's reading as the server rendered it. */
  initialReading: GenerationJobProgressDto | null;
  /** The app's current change as the server rendered it; null when it has none. A change's
   *  run and its deploy are shown by the conversation's own turn, never by this page's
   *  header, stages or notice, which keep describing the first build. */
  initialChangeRun: ChangeRunReadingDto | null;
  /** The idea the app was built from, in the person's words. */
  idea: string | null;
  /** The first build's own deploy; null when it has none. */
  deploy: BuildDeploy | null;
  /** The version of the app that is running now; null when none is. */
  running: RunningApp | null;
  /** The app expired, or is being taken down: it can be read about and nothing asked of it. */
  appExpired: boolean;
  /** The reader may put this app online. */
  canDeploy: boolean;
  /** The reader may create a project, which is what both ways on from a stop do. */
  canCreateProject: boolean;
}

/** The app to preview. A build still running owns no version of it yet, and an app that is
 *  online with nothing on record about where reads as one that cannot be reached. */
function liveApp(phase: BuildPhase, running: RunningApp | null): RunningApp | null {
  if (phase === 'building') return null;
  if (phase === 'online') return running ?? { releaseId: 'unknown', address: null };
  return running;
}

export function BuildProgressView({
  projectId,
  buildRecordId,
  jobId,
  outcome,
  failureMessage,
  initialReading,
  initialChangeRun,
  idea,
  deploy,
  running,
  appExpired,
  canDeploy,
  canCreateProject,
}: BuildProgressViewProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { reading, unreadable } = useGenerationProgress({
    jobId,
    initial: initialReading,
    launchFailed: outcome === 'failed',
  });
  const phase = buildPhaseOf({ reading, serverReading: initialReading, deploy, running });
  useServerPoll(phase === 'going_online');
  const stop = useStopBuild({ jobId, state: reading?.state ?? null, canDeploy });
  if (unreadable || phase === 'unreadable') return <AppsReadError />;

  const stopped = stoppedStateOf(reading, outcome);
  const undeployed = phase === 'failed' || phase === 'not_deployed';
  const live = liveApp(phase, running);
  return (
    <BuildPageLayout
      header={
        <BuildHeader
          phase={stopped ? null : phase}
          stage={reading?.currentStage ?? null}
          idea={idea}
          appHref={live && buildRecordId ? builtAppPageHref(buildRecordId) : null}
          action={stop.control}
          actionAlert={stop.alert}
          headingRef={headingRef}
        />
      }
      notices={
        stopped ? (
          <BuildStoppedStates
            state={stopped}
            reading={reading}
            launchFailureMessage={failureMessage}
            canCreateProject={canCreateProject}
          />
        ) : reading?.state === 'paused' ? (
          <CheckInCallout
            key={reading.jobId}
            jobId={reading.jobId}
            canDeploy={canDeploy}
            withStatus
          />
        ) : undeployed ? (
          <BuildDeployNotice
            deploy={deploy}
            previousVersionRuns={live !== null && !appExpired}
            retryable={!appExpired && !deploy?.later}
            canDeploy={canDeploy}
            onMoved={() => headingRef.current?.focus()}
          />
        ) : null
      }
      preview={
        <BuildPreview running={live} waiting={stopped || undeployed ? 'notOnline' : 'expected'} />
      }
      rail={
        <>
          {reading ? (
            <BuildElapsedTime startedAt={reading.startedAt} endedAt={reading.endedAt} />
          ) : null}
          <BuildStageList reading={reading} phase={phase} address={live?.address ?? null} />
          {reading ? <BuildActivityList reading={reading} /> : null}
          {/* Only an app whose first build succeeded can be changed. Before that there is
              nothing of the conversation: no composer, no disabled control, no empty place. */}
          {reading?.state === 'succeeded' ? (
            <ChangeConversation
              projectId={projectId}
              canDeploy={canDeploy}
              appExpired={appExpired}
              buildRecordId={buildRecordId}
              initialChangeRun={initialChangeRun}
            />
          ) : null}
        </>
      }
    />
  );
}
