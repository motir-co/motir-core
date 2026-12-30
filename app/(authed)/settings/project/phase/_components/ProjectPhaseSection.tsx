import { projectPhaseService } from '@/lib/services/projectPhaseService';
import type { ProjectPhase } from '@/lib/dto/projects';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import { ProjectPhaseCard } from './ProjectPhaseCard';
import { ProjectPhaseError } from './ProjectPhaseError';

// The part of the Phase room that waits on the read (Story MOTIR-7137 · MOTIR-13810).
// It renders inside the page's `<Suspense>`, under a header that is already painted.

export async function ProjectPhaseSection({
  projectKey,
  actor,
  canChange,
}: {
  projectKey: string;
  actor: WorkspaceContext;
  canChange: boolean;
}) {
  let phase: ProjectPhase;
  try {
    phase = await projectPhaseService.getProjectPhase({ key: projectKey, ctx: actor });
  } catch (err) {
    console.error('[settings/project/phase] failed to read the phase', err);
    return <ProjectPhaseError />;
  }
  return <ProjectPhaseCard phase={phase} canChange={canChange} />;
}
