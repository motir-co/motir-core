import { createHash } from 'node:crypto';
import { directBuildArtifactRef } from '@/lib/hosting/directBuildImage';
import { getHostingDeployPort } from '@/lib/orchestrator/hosting';
import { selectedOrchestratorProvider } from '@/lib/orchestrator/provider';
import {
  buildAndPushImage,
  type BuildAndPushImageInput,
  type PushedImage,
} from '@/lib/hosting/directBuildImageBuilder';

// The release image of ONE commit of a directly built app (Story MOTIR-13272 ·
// MOTIR-13487): its one name, and the build that makes it.

export { directBuildArtifactRef };

export type BuildAndPushImage = (input: BuildAndPushImageInput) => Promise<PushedImage>;

/** The build under the fake orchestrator: the reference the real one would push to
 *  and a digest fixed by it, with no container and no registry. */
async function fakeBuildAndPushImage(input: BuildAndPushImageInput): Promise<PushedImage> {
  const { imageRepository } = await getHostingDeployPort('serverless').ensurePushNamespace({
    repositoryId: input.projectRepositoryId,
    kind: 'production',
  });
  const ref = directBuildArtifactRef(imageRepository, input.commitSha);
  return { ref, digest: `sha256:${createHash('sha256').update(ref).digest('hex')}` };
}

/** The build this deployment runs, chosen the way the hosting port chooses its fake. */
export function defaultBuildAndPushImage(): BuildAndPushImage {
  return selectedOrchestratorProvider() === 'fake' ? fakeBuildAndPushImage : buildAndPushImage;
}
