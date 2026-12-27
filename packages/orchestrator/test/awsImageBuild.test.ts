import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAwsOrchestrator, imageBuildExitCode, type ContainerSpec } from '../src/index';
import { AwsEc2Fake } from './contract/awsEc2Fake';
import { AWS_AMI_ID, AWS_SHARD_TAG, AWS_SPEC } from './contract/awsHarness';

// AN APP IMAGE BUILD ON EC2 (MOTIR-13510): the runner AMI in its image-build mode,
// one on-demand VM with a Docker disk, and the exit code EC2 does not keep, read
// from the line the AMI prints on the console as the VM powers off.

const IMAGE = `ghcr.io/motir-co/motir-direct-build@sha256:${'d'.repeat(64)}`;
const SPEC: ContainerSpec = {
  ...AWS_SPEC,
  workload: 'direct_build_image',
  workflowJobId: null,
  image: IMAGE,
  dockerVolumeGb: 20,
  env: {
    SOURCE_URL: 'https://codeload.example.com/a?token=short%20lived&x=1',
    IMAGE_REF: 'registry.example.com/app:abc',
    REGISTRY: 'registry.example.com',
    REGISTRY_USERNAME: 'AWS',
    REGISTRY_PASSWORD: 'push-only==',
  },
};
/** The report as journald writes it to the console. */
const report = (status: string) =>
  `[  61.2] motir-runner-report-exit[901]: [motir-runner-exit] boot mode image-build ended (result=exit-code ${status}); powering off\n`;

let ec2: AwsEc2Fake;
const adapter = () =>
  createAwsOrchestrator({
    ec2,
    region: 'us-east-1',
    shardTag: AWS_SHARD_TAG,
    amiId: AWS_AMI_ID,
    spotInstanceTypes: ['m6i.large'],
  });
const consoleReads = () => ec2.calls.filter((c) => c.method === 'getConsoleOutput').length;

beforeEach(() => {
  ec2 = new AwsEc2Fake();
  ec2.seedShardNetwork(AWS_SHARD_TAG, ['us-east-1a']);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('the launch', () => {
  it('boots the runner AMI in image-build mode, on-demand, tagged as an image build', async () => {
    const handle = await adapter().provision({ ...SPEC, capacity: 'spot' });
    expect(handle).toMatchObject({ provider: 'aws', reportsExitCode: true });
    const { request, tags } = ec2.instances.get(handle.id)!;
    expect(request).toMatchObject({
      imageId: AWS_AMI_ID,
      instanceInitiatedShutdownBehavior: 'terminate',
      blockDeviceMappings: [{ deviceName: '/dev/sdb', volumeSizeGb: 20 }],
    });
    expect(request.market).toBeUndefined();
    expect(tags).toContainEqual({ key: 'motir_fleet', value: 'direct-build-image' });
    expect(ec2.userData.get(handle.id)!.split('\n')).toEqual([
      'MOTIR_BOOT_MODE=image-build',
      `MOTIR_CONTAINER_IMAGE=${IMAGE}`,
      ...Object.keys(SPEC.env)
        .sort()
        .map((key) => `MOTIR_ENV_${key}=${SPEC.env[key]}`),
      '',
    ]);
  });

  it('refuses a build without its whole environment before any launch', async () => {
    await expect(
      adapter().provision({ ...SPEC, env: { ...SPEC.env, REGISTRY_PASSWORD: '' } }),
    ).rejects.toMatchObject({ reason: 'missing_key', key: 'REGISTRY_PASSWORD' });
    expect(ec2.instances.size).toBe(0);
  });
});

describe('the exit code', () => {
  it.each(['terminated', 'shutting-down'])('is the one a %s VM reported', async (state) => {
    const handle = await adapter().provision(SPEC);
    ec2.consoles.set(handle.id, `building\n${report('exited=30')}`);
    ec2.setState(handle.id, state);
    expect(await adapter().describe(handle)).toMatchObject({ terminal: true, exitCode: 30 });
  });

  it('is not asked of a running VM, nor of any other workload', async () => {
    const handle = await adapter().provision(SPEC);
    expect((await adapter().describe(handle)).exitCode).toBeNull();
    const runner = await adapter().provision(AWS_SPEC);
    ec2.setState(runner.id, 'terminated');
    expect((await adapter().describe(runner)).exitCode).toBeNull();
    expect(consoleReads()).toBe(0);
  });

  it('is unknown until EC2 posts the console, and then known', async () => {
    const handle = await adapter().provision(SPEC);
    ec2.setState(handle.id, 'terminated');
    expect((await adapter().describe(handle)).exitCode).toBeNull();
    ec2.consoles.set(handle.id, report('exited=0'));
    expect((await adapter().describe(handle)).exitCode).toBe(0);
  });

  it('is unknown, never a throw, when the console may not be read', async () => {
    const handle = await adapter().provision(SPEC);
    ec2.setState(handle.id, 'terminated');
    ec2.failNext('getConsoleOutput', 'UnauthorizedOperation', 403);
    expect(await adapter().describe(handle)).toMatchObject({ terminal: true, exitCode: null });
    vi.spyOn(ec2, 'getConsoleOutput').mockRejectedValue(new Error('socket'));
    expect((await adapter().describe(handle)).exitCode).toBeNull();
  });

  it('is the LAST report, so the app’s own output cannot come after it', () => {
    expect(imageBuildExitCode(report('exited=0') + report('exited=40'))).toBe(40);
    expect(imageBuildExitCode(report('killed=KILL'))).toBeNull();
    expect(
      imageBuildExitCode('[motir-runner-exit] boot mode container ended (result=success exited=0)'),
    ).toBeNull();
    expect(imageBuildExitCode(null)).toBeNull();
  });
});
