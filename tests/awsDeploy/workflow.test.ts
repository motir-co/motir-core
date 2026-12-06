import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { requestsFleetRunner } from '@/lib/ciFleet/jobCoverage';
import { requestsOnDemandRunner } from '@/lib/ciFleet/config';

// MOTIR-9928: the AWS deploy workflow. Workflow YAML is neither type-checked nor
// executed by any suite, so the properties the card promises are pinned here by
// reading the file: independence from the Fly deploy, OIDC only, the digest
// (never a tag) handed to the deploy, and the first-run `--no-roll` switch.

const WORKFLOWS = join(process.cwd(), '.github/workflows');
const source = readFileSync(join(WORKFLOWS, 'aws-deploy.yml'), 'utf8');

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  'continue-on-error'?: boolean;
  'timeout-minutes'?: number;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Job {
  'runs-on': string;
  if?: string;
  needs?: unknown;
  environment?: unknown;
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  'timeout-minutes': number;
  env?: Record<string, string>;
  steps: Step[];
}
const workflow = parse(source) as {
  on: { push: { branches: string[] }; workflow_dispatch: unknown };
  jobs: Record<string, Job>;
};
const jobs = Object.entries(workflow.jobs);
const job = workflow.jobs['aws-deploy']!;
const steps = job.steps;

/** The text of the workflow with comments stripped, so prose cannot satisfy or trip a check. */
const code = source
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

function stepIndex(predicate: (s: Step) => boolean): number {
  const i = steps.findIndex(predicate);
  expect(i, 'step not found').toBeGreaterThan(-1);
  return i;
}

describe('the AWS deploy workflow (MOTIR-9928)', () => {
  it('runs on a push to main and on a manual dispatch', () => {
    expect(workflow.on.push.branches).toEqual(['main']);
    expect('workflow_dispatch' in workflow.on).toBe(true);
  });

  it('has exactly one job, holding id-token write and contents read only', () => {
    expect(jobs.map(([id]) => id)).toEqual(['aws-deploy']);
    expect(job.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
  });

  it('skips, rather than fails, until the deploy role variable is set', () => {
    expect(job.if).toBe("vars.AWS_DEPLOY_ROLE_ARN != ''");
  });

  it('is independent of the CI workflow: no needs, no workflow_run, no reference to ci.yml', () => {
    expect(job.needs).toBeUndefined();
    expect('workflow_run' in workflow.on).toBe(false);
    expect(steps.some((s) => s.uses?.startsWith('./.github/workflows/'))).toBe(false);
    expect(code).not.toMatch(/ci\.yml|needs:/);
  });

  // 80: the 20-minute stack wait of MOTIR-10436 on top of the deploy's 60;
  // 110 since MOTIR-11718, for the arm64 half built and smoked under QEMU; 125
  // since MOTIR-12575, for the SOCI conversion's own 15.
  it('has no environment, a non-cancelling concurrency group and a 125-minute ceiling', () => {
    expect(job.environment).toBeUndefined();
    expect(job.concurrency).toEqual({ group: 'aws-deploy', 'cancel-in-progress': false });
    expect(job['timeout-minutes']).toBe(125);
  });

  it('reads no AWS key or secret: role ARNs, region and prefix come from vars', () => {
    expect(code).not.toMatch(/AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN/);
    expect(code).not.toMatch(/secrets\.AWS/);
    expect(job.env).toEqual({
      AWS_REGION: '${{ vars.AWS_REGION }}',
      AWS_DEPLOY_NAME_PREFIX: '${{ vars.AWS_DEPLOY_NAME_PREFIX }}',
    });
  });

  // MOTIR-11059: the guards the retired deploy job carried. The secret checks refuse
  // before any AWS session or image build; the Sentry release check reads the
  // build's result after the roll, so a Sentry outage cannot hold a release back.
  it('refuses on a missing monitoring secret or salt before it assumes a role or builds', () => {
    const monitoring = stepIndex(
      (s) => s.name === 'Assert the monitoring build-time secrets are present',
    );
    const salt = stepIndex((s) => s.name === 'Assert the Server Action salt is pinned');
    const firstRole = stepIndex(
      (s) => !!s.uses?.startsWith('aws-actions/configure-aws-credentials'),
    );
    const build = stepIndex((s) => s.id === 'build');
    expect([monitoring, salt]).toEqual([0, 1]);
    expect(salt).toBeLessThan(firstRole);
    expect(salt).toBeLessThan(build);
    expect(steps[monitoring]!.if).toBeUndefined();
    expect(steps[salt]!.if).toBeUndefined();
  });

  it('checks the Sentry release last, after the roll, on every run that reaches it', () => {
    const check = stepIndex((s) => s.name === 'Assert Sentry received this release');
    const deploy = stepIndex((s) => !!s.run?.includes('deploy:aws'));
    expect(check).toBe(steps.length - 1);
    expect(check).toBeGreaterThan(deploy);
    expect(steps[check]!.if).toBeUndefined();
  });

  it('hands the Sentry auth token to the build only as a BuildKit secret', () => {
    const build = steps[stepIndex((s) => s.id === 'build')]!;
    expect(build.with?.['secrets']).toContain('SENTRY_AUTH_TOKEN=${{ secrets.SENTRY_AUTH_TOKEN }}');
    expect(build.with?.['build-args']).not.toContain('SENTRY_AUTH_TOKEN');
  });

  it('assumes the push role, then pushes, then assumes the deploy role in a separate step', () => {
    const roles = steps
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.uses?.startsWith('aws-actions/configure-aws-credentials'));
    // MOTIR-11241: the deploy role is assumed once BEFORE the push role too, only
    // to read the static-asset origin the build bakes in as `assetPrefix`.
    expect(roles.map(({ s }) => s.with?.['role-to-assume'])).toEqual([
      '${{ vars.AWS_DEPLOY_ROLE_ARN }}',
      '${{ vars.AWS_ECR_PUSH_ROLE_ARN }}',
      '${{ vars.AWS_DEPLOY_ROLE_ARN }}',
      '${{ vars.AWS_DEPLOY_ROLE_ARN }}',
    ]);
    const [originRole, push, deployRole] = roles.map(({ i }) => i);
    const origin = stepIndex((s) => s.id === 'static');
    const build = stepIndex((s) => !!s.uses?.startsWith('docker/build-push-action'));
    const deploy = stepIndex((s) => !!s.run?.includes('deploy:aws'));
    expect(originRole).toBeLessThan(origin);
    expect(origin).toBeLessThan(push!);
    expect(push).toBeLessThan(build);
    expect(build).toBeLessThan(deployRole!);
    expect(deployRole).toBeLessThan(deploy);
  });

  it('builds the image once and hands the deploy the digest ECR tags with this commit, validated', () => {
    expect(steps.filter((s) => s.uses?.startsWith('docker/build-push-action'))).toHaveLength(1);
    const take = steps[stepIndex((s) => s.id === 'digest')]!;
    expect(take.run).toContain('^sha256:[a-f0-9]{64}$');
    expect(take.run).toContain('exit 1');
    const deploy = steps[stepIndex((s) => !!s.run?.includes('deploy:aws'))]!;
    expect(deploy.env?.DIGEST).toBe('${{ steps.digest.outputs.digest }}');
    expect(deploy.run).toContain('--digest "$DIGEST"');
  });

  // MOTIR-11274: with `load: true` the action's `digest` output is the untagged
  // linux/amd64 child of the index it tags with the commit. Deployed, ECS ran an
  // image the Services page could not name the commit of, so the digest is read
  // back from ECR by the commit tag and refused unless ECR lists that tag on it.
  it("resolves the digest from ECR by this commit's tag, never from the push result (MOTIR-11274)", () => {
    const take = steps[stepIndex((s) => s.id === 'digest')]!;
    const run = take.run!;
    expect(run).toContain('set -euo pipefail');
    expect(run).toMatch(/aws ecr describe-images[^\n]*\\\n\s*--image-ids "imageTag=\$GITHUB_SHA"/);
    expect(run).toContain("--query 'imageDetails[0].imageDigest'");
    // The push result is reported, never deployed: `digest=` is only ever the ECR read.
    expect(run).not.toMatch(/digest="?\$\{?(PUSHED|EXISTING)/);
    expect(take.env?.EXISTING).toBeUndefined();
    expect(take.env?.REPOSITORY).toBe('${{ vars.AWS_DEPLOY_NAME_PREFIX }}/motir-core');
  });

  it('refuses to deploy a digest ECR does not tag with this commit', () => {
    const run = steps[stepIndex((s) => s.id === 'digest')]!.run!;
    expect(run).toContain('--image-ids "imageDigest=$digest"');
    expect(run).toContain("--query 'imageDetails[0].imageTags'");
    expect(run).toMatch(
      /if ! tr '\\t' '\\n' <<<"\$tags" \| grep -qxF "\$GITHUB_SHA"; then\n[^\n]*::error::[^\n]*\n\s*exit 1/,
    );
    // ...and the deploy checks it again on the digest it is handed.
    const deploy = steps[stepIndex((s) => !!s.run?.includes('deploy:aws'))]!;
    expect(deploy.run).toContain('--commit "$GITHUB_SHA"');
  });

  it("tolerates an immutable tag already pushed by reading that commit's image digest", () => {
    const existing = steps[stepIndex((s) => s.id === 'existing')]!;
    expect(existing.run).toContain('aws ecr describe-images');
    expect(existing.run).toContain('imageTag=$GITHUB_SHA');
    const build = steps[stepIndex((s) => s.id === 'build')]!;
    expect(build.if).toBe("steps.existing.outputs.digest == ''");
  });

  // MOTIR-10436. The check needs the deploy role's credentials, so it runs after they
  // are assumed, and the deploy may run only on its answer. The check can wait 20
  // minutes of an hour-long session, so the roll takes a fresh one.
  it('rolls only on the answer of the check it runs just before, in a fresh session', () => {
    const gate = stepIndex((s) => s.id === 'gate');
    const deploy = stepIndex((s) => !!s.run?.includes('deploy:aws'));
    const deployRole = stepIndex(
      (s) =>
        s.with?.['role-to-assume'] === '${{ vars.AWS_DEPLOY_ROLE_ARN }}' &&
        stepIndex((t) => !!t.uses?.startsWith('docker/build-push-action')) < steps.indexOf(s),
    );
    expect(gate).toBeGreaterThan(deployRole);
    expect(deploy).toBe(gate + 2);
    expect(steps[gate]!.run).toBe('bash scripts/aws-deploy/deploy-gate.sh');
    expect(steps[gate]!.env?.['DEPLOY_STACKS']).toBe('${{ vars.AWS_DEPLOY_NAME_PREFIX }}-services');
    const fresh = steps[gate + 1]!;
    expect(fresh.uses).toMatch(/^aws-actions\/configure-aws-credentials@/);
    expect(fresh.with?.['role-to-assume']).toBe('${{ vars.AWS_DEPLOY_ROLE_ARN }}');
    expect(fresh.if).toBe("steps.gate.outputs.deploy == 'true'");
    expect(steps[deploy]!.if).toBe("steps.gate.outputs.deploy == 'true'");
  });

  it('adds --no-roll only when AWS_DEPLOY_NO_ROLL is true', () => {
    const deploy = steps[stepIndex((s) => !!s.run?.includes('deploy:aws'))]!;
    expect(deploy.env?.NO_ROLL).toBe(
      "${{ vars.AWS_DEPLOY_NO_ROLL == 'true' && '--no-roll' || '' }}",
    );
    expect(deploy.run).toContain('--digest "$DIGEST" --commit "$GITHUB_SHA" $NO_ROLL');
  });

  // MOTIR-10883: the deploy writes every image pin in `infra/image-pins/` into its
  // secret before it rolls, from THIS commit's checkout, so a merged pin pull
  // request is applied by its own deploy and a revert by the revert's.
  it('hands the deploy the checked-in image pins, on the gated roll step, from this commit', () => {
    const deploy = steps[stepIndex((s) => !!s.run?.includes('deploy:aws'))]!;
    expect(deploy.run).toContain('--pins infra/image-pins');
    expect(deploy.if).toBe("steps.gate.outputs.deploy == 'true'");
    const checkout = steps[stepIndex((s) => !!s.uses?.startsWith('actions/checkout@'))]!;
    expect(checkout.with?.ref).toBeUndefined();
    expect(code.match(/deploy:aws/g)).toHaveLength(1);
  });

  it('writes the digest and the result line to the job summary', () => {
    expect(code.match(/GITHUB_STEP_SUMMARY/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

// MOTIR-11241: a tab left open across a deploy keeps working. The build bakes in
// the static-asset origin, the release's `_next/static` is uploaded and checked
// before any task rolls, and the live app is checked after the roll.
describe('the static-asset origin in the AWS deploy (MOTIR-11241)', () => {
  const at = (id: string) => stepIndex((s) => s.id === id);
  const named = (name: string) => stepIndex((s) => s.name === name);
  const upload = named("Upload this release's static files to the origin");
  const verifyUpload = named("Check the origin serves this release's files");
  const verifyRelease = named('Assert the app loads this release from the static origin');
  const build = stepIndex((s) => !!s.uses?.startsWith('docker/build-push-action'));
  const deploy = stepIndex((s) => !!s.run?.includes('deploy:aws'));

  it('reads the origin before the build and bakes it in as a build argument', () => {
    expect(steps[at('static')]!.run).toBe('pnpm --silent deploy:static target');
    expect(at('static')).toBeLessThan(build);
    const args = steps[build]!.with!['build-args']!;
    expect(args).toContain('MOTIR_ASSET_PREFIX=${{ steps.static.outputs.url }}');
    // The commit SHA is both the Sentry release and Next's deploymentId.
    expect(args).toContain('MOTIR_RELEASE=${{ github.sha }}');
    // MOTIR-11718: two platforms in one push, so nothing is loaded locally.
    expect(steps[build]!.with!['load']).toBeUndefined();
  });

  it('uploads and checks the files after the digest and before the gate and the roll', () => {
    const digest = at('digest');
    expect(digest).toBeLessThan(upload);
    expect(upload).toBeLessThan(verifyUpload);
    expect(verifyUpload).toBeLessThan(at('previous'));
    expect(at('previous')).toBeLessThan(at('gate'));
    expect(at('gate')).toBeLessThan(deploy);
    for (const i of [upload, verifyUpload, at('previous')]) {
      expect(steps[i]!.if).toBe("steps.static.outputs.url != ''");
    }
  });

  it('copies the files out of the image, immutable, never deleting an earlier release', () => {
    const run = steps[upload]!.run!;
    expect(run).toContain('docker cp "$cid:/app/.next/static"');
    expect(run).toContain('s3://$BUCKET/_next/static/');
    expect(run).toContain('--cache-control "public, max-age=31536000, immutable"');
    expect(run).toContain('set -euo pipefail');
    expect(code).not.toMatch(/--delete\b/);
    expect(steps[upload]!.env?.['BUCKET']).toBe('${{ steps.static.outputs.bucket }}');
  });

  it("copies from the amd64 child of the commit's index, pulled by digest, on a fresh push and a re-run alike", () => {
    // MOTIR-11718: the runner's Docker holds no two-platform image, and both
    // children carry the same `.next/static`, so the amd64 one is pulled.
    const run = steps[upload]!.run!;
    expect(steps[upload]!.env?.['DIGEST']).toBe('${{ steps.digest.outputs.digest }}');
    expect(run).toContain('image="$REPOSITORY@$DIGEST"');
    expect(run).toContain('docker pull --quiet --platform linux/amd64 "$image"');
    expect(run).toContain('cid="$(docker create --platform linux/amd64 "$image")"');
    expect(run).not.toContain('docker image inspect');
  });

  it('checks the origin serves the upload before the roll', () => {
    expect(steps[verifyUpload]!.run).toBe(
      'pnpm --silent deploy:static verify-upload --url "$STATIC_URL" --dir "$RUNNER_TEMP/release-static"',
    );
    expect(steps[at('previous')]!.run).toBe(
      'pnpm --silent deploy:static capture-previous --url "$STATIC_URL"',
    );
  });

  it('goes red after the roll unless the app loads this build and the previous file survives', () => {
    const step = steps[verifyRelease]!;
    expect(verifyRelease).toBeGreaterThan(deploy);
    expect(step.if).toBe(
      "steps.gate.outputs.deploy == 'true' && steps.static.outputs.url != '' && vars.AWS_DEPLOY_NO_ROLL != 'true'",
    );
    expect(step.env?.['PREVIOUS']).toBe('${{ steps.previous.outputs.previous }}');
    expect(step.run).toContain('deploy:static verify-release');
    expect(step.run).toContain('--previous "$PREVIOUS"');
    expect(step['continue-on-error' as keyof typeof step]).toBeUndefined();
  });
});

// MOTIR-11718: one image index for linux/amd64 and linux/arm64, so the services
// may run on Graviton from the same digest, and each CPU's image is started
// against a database before anything rolls.
describe('the two-CPU image in the AWS deploy (MOTIR-11718)', () => {
  const at = (id: string) => stepIndex((s) => s.id === id);
  const named = (name: string) => stepIndex((s) => s.name === name);
  const build = stepIndex((s) => !!s.uses?.startsWith('docker/build-push-action'));
  const qemu = stepIndex((s) => !!s.uses?.startsWith('docker/setup-qemu-action'));
  const buildx = stepIndex((s) => s.uses === './.github/actions/buildx');
  const platforms = named('Check the image lists both CPUs');
  const postgres = named('Start Postgres for the image smoke');
  const smoke = named("Start each CPU's web, worker and relay against it");
  const IMAGE =
    '${{ steps.ecr.outputs.registry }}/${{ vars.AWS_DEPLOY_NAME_PREFIX }}/motir-core@${{ steps.digest.outputs.digest }}';

  it('pushes both platforms from one build, by digest (MOTIR-12575)', () => {
    expect(steps[build]!.with!['platforms']).toBe('linux/amd64,linux/arm64');
    expect(steps[build]!.with!['outputs']).toBe(
      'type=image,name=${{ steps.ecr.outputs.registry }}/${{ vars.AWS_DEPLOY_NAME_PREFIX }}/motir-core,push-by-digest=true,name-canonical=true,push=true',
    );
  });

  it('registers the arm64 emulator from the mirror before the builder boots', () => {
    expect(qemu).toBeLessThan(buildx);
    expect(steps[qemu]!.with!['image']).toBe('mirror.gcr.io/tonistiigi/binfmt:latest');
    expect(steps[qemu]!.with!['platforms']).toBe('arm64');
  });

  it("checks the commit's index and smokes each child after the digest is resolved, before anything rolls", () => {
    expect(at('digest')).toBeLessThan(platforms);
    expect(platforms).toBeLessThan(postgres);
    expect(postgres).toBeLessThan(smoke);
    expect(smoke).toBeLessThan(named("Upload this release's static files to the origin"));
    expect(smoke).toBeLessThan(at('gate'));
    // The push role (which can pull) is still the active session.
    const deployRole = named('Assume the deploy role');
    expect(smoke).toBeLessThan(deployRole);
    for (const i of [platforms, postgres, smoke]) expect(steps[i]!.if).toBeUndefined();
  });

  it('addresses the image by the digest ECR tags with this commit, and smokes it against the job Postgres', () => {
    expect(steps[platforms]!.env?.['IMAGE']).toBe(IMAGE);
    expect(steps[platforms]!.run).toBe('pnpm --silent deploy:image platforms --image "$IMAGE"');
    expect(steps[postgres]!.uses).toBe('./.github/actions/postgres');
    expect(steps[smoke]!.env?.['IMAGE']).toBe(IMAGE);
    expect(steps[smoke]!.run).toBe(
      'pnpm --silent deploy:image smoke --image "$IMAGE" --database-url postgresql://prodect:prodect@127.0.0.1:5432/prodect',
    );
  });
});

describe('the deploy job never runs on a Spot runner (MOTIR-11727)', () => {
  /**
   * What GitHub resolves `runs-on` to, for the one expression shape the job uses:
   * `vars.MOTIR_RUNNER && fromJSON(format('<template>', vars.MOTIR_RUNNER)) ||
   * '<fallback>'`. An unset variable is `''`, which is falsy, so the fallback wins.
   */
  function resolveRunsOn(runsOn: string, motirRunner: string): unknown {
    const match =
      /^\$\{\{ vars\.MOTIR_RUNNER && fromJSON\(format\('(.+)', vars\.MOTIR_RUNNER\)\) \|\| '([^']+)' \}\}$/.exec(
        runsOn,
      );
    expect(match, `runs-on is not the expected expression: ${runsOn}`).not.toBeNull();
    if (motirRunner === '') return match![2];
    return JSON.parse(match![1]!.replace('{0}', motirRunner)) as unknown;
  }

  it('asks for both fleet labels when vars.MOTIR_RUNNER is set, and ubuntu-latest when it is not', () => {
    expect(resolveRunsOn(job['runs-on'], 'motir-runner')).toEqual([
      'motir-runner',
      'motir-on-demand',
    ]);
    expect(resolveRunsOn(job['runs-on'], '')).toBe('ubuntu-latest');
    expect(requestsOnDemandRunner(resolveRunsOn(job['runs-on'], 'motir-runner') as string[])).toBe(
      true,
    );
  });

  it('is read as a fleet request by job coverage', () => {
    expect(requestsFleetRunner(job['runs-on'])).toBe(true);
  });
});

// MOTIR-12575: Fargate lazy-loads only a SOCI-enabled image (SOCI index manifest
// v2), a NEW index `soci convert` makes, so the commit tag moves to it; the plain
// build is pushed by digest; a failed conversion never fails the deploy.
describe('the SOCI-enabled image in the AWS deploy (MOTIR-12575)', () => {
  const at = (id: string) => stepIndex((s) => s.id === id);
  const build = at('build');
  const soci = at('soci');
  const fallback = stepIndex(
    (s) => s.name === 'Tag the plain build when the conversion did not succeed',
  );

  it('spends no tag on the plain build', () => {
    expect(steps[build]!.with!['tags']).toBeUndefined();
    expect(steps[build]!.with!['push']).toBeUndefined();
    expect(steps[build]!.with!['outputs']).toContain('push-by-digest=true');
  });

  it('converts the built digest for all platforms and pushes it under the commit tag', () => {
    expect(build).toBeLessThan(soci);
    const step = steps[soci]!;
    expect(step.if).toBe("steps.existing.outputs.digest == ''");
    expect(step.env?.BUILT).toBe('${{ steps.build.outputs.digest }}');
    expect(step.run).toContain('set -euo pipefail');
    expect(step.run).toContain('skopeo copy --all --preserve-digests "docker://$IMAGE@$BUILT"');
    expect(step.run).toMatch(/soci" convert --standalone --all-platforms --format oci-dir/);
    expect(step.run).toContain('"docker://$IMAGE:$GITHUB_SHA"');
  });

  it('installs a pinned soci release and checks it against its sha256', () => {
    const step = steps[soci]!;
    expect(step.env?.SOCI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(step.env?.SOCI_SHA256_AMD64).toMatch(/^[a-f0-9]{64}$/);
    expect(step.env?.SOCI_SHA256_ARM64).toMatch(/^[a-f0-9]{64}$/);
    expect(step.run).toContain('sha256sum -c -');
    // Standalone convert needs 0.13; its multi-platform fix is 0.14.
    const [major, minor] = step.env!.SOCI_VERSION!.split('.').map(Number);
    expect(major! > 0 || minor! >= 14).toBe(true);
  });

  it('can never fail the job: continue-on-error under its own timeout', () => {
    expect(steps[soci]!['continue-on-error']).toBe(true);
    expect(steps[soci]!['timeout-minutes']).toBeGreaterThan(0);
    expect(steps[soci]!['timeout-minutes']).toBeLessThanOrEqual(15);
  });

  it('tags the plain build with a warning when the conversion did not succeed', () => {
    expect(fallback).toBe(soci + 1);
    const step = steps[fallback]!;
    expect(step.if).toBe("steps.existing.outputs.digest == '' && steps.soci.outcome != 'success'");
    expect(step.run).toContain('::warning::');
    expect(step.run).toContain('GITHUB_STEP_SUMMARY');
    // A conversion that pushed its tag before failing keeps it (tags are immutable).
    expect(step.run).toContain('--image-ids "imageTag=$GITHUB_SHA"');
    expect(step.run).toContain('aws ecr put-image');
    expect(step.run).toContain('--image-tag "$GITHUB_SHA"');
    expect(step.env?.BUILT).toBe('${{ steps.build.outputs.digest }}');
    expect(fallback).toBeLessThan(at('digest'));
  });

  it('still resolves the deployed digest by the commit tag, and says whether it is SOCI-enabled', () => {
    const run = steps[at('digest')]!.run!;
    expect(run).toContain('application/vnd.amazon.soci.index.v2+json');
    expect(run).toContain('SOCI-enabled: **yes**');
    expect(run).toContain('SOCI-enabled: **no**');
  });

  it('skips the build and the conversion on a re-run of a commit already tagged', () => {
    for (const i of [build, soci]) expect(steps[i]!.if).toBe("steps.existing.outputs.digest == ''");
  });

  it('says why the tag moved, that no permission is added, and how the lifecycle rules treat both images', () => {
    expect(source).toContain('the COMMIT TAG MOVES');
    expect(source).toContain('ECR_PUSH_ACTIONS');
    expect(source).toMatch(/untagged-image lifecycle rule/);
  });
});
