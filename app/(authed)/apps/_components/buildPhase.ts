import type { DirectDeployFailureCode, DirectDeployState } from '@/generated/prisma/client';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import type { LaterDeploys } from '@/lib/dto/directDeploy';

// What the build page is showing (Story MOTIR-13272 · MOTIR-13489), from the job's reading
// and the first build's own deploy alone. Pure, and total over the deploy's states: a state
// it does not know answers `unreadable`, never the nearest one it does.

/** The first build's deploy as the page takes it: no commit, and no stored detail. */
export interface BuildDeploy {
  id: string;
  state: DirectDeployState;
  failureReason: DirectDeployFailureCode | null;
  /** What a later change's deploys came to; null while this one is the project's newest. */
  later: LaterDeploys | null;
}

/** The app as it runs now, whatever the first build's deploy came to. */
export interface RunningApp {
  /** The live release; a new one is a new version for the preview to open. */
  releaseId: string;
  address: string | null;
}

export type BuildPhase =
  | 'building'
  | 'going_online'
  | 'online'
  /** The first build's deploy failed, and no later change has gone online. */
  | 'failed'
  /** Built, with no deploy and nothing running: the person could no longer deploy when it
   *  finished, or it was built before apps went online by themselves. */
  | 'not_deployed'
  | 'unreadable';

export function buildPhaseOf({
  reading,
  serverReading,
  deploy,
  running,
}: {
  /** The newest reading, polled or rendered. */
  reading: GenerationJobProgressDto | null;
  /** The reading the server rendered with, read together with the deploy. */
  serverReading: GenerationJobProgressDto | null;
  deploy: BuildDeploy | null;
  running: RunningApp | null;
}): BuildPhase {
  if (reading?.state !== 'succeeded') return 'building';
  // The poll saw the build end before the server render did, so the deploy that came with
  // it has not been read yet. It is going online until a render says otherwise.
  if (!deploy && serverReading?.state !== 'succeeded') return 'going_online';
  if (!deploy) return running ? 'online' : 'not_deployed';
  switch (deploy.state) {
    case 'online':
      return 'online';
    case 'going_online':
    case 'failed':
      // A change put the app online since: what the first deploy came to is behind it.
      return deploy.later === 'online' ? 'online' : deploy.state;
    default:
      return 'unreadable';
  }
}
