import { describe, expect, it } from 'vitest';
import { POLL_INTERVAL_MS } from '@/scripts/aws-deploy/migrateRun';
import {
  WARM_HOST_PULL_WAIT_MS,
  placedOnHosts,
  reportWarmHostPull,
  sendWarmHostPull,
} from '@/scripts/aws-deploy/warmHostPull';
import type { CoreService } from '@/scripts/aws-deploy/rollingDeploy';
import { CORE_REPO, DIGEST, FakeDeployAws, OLD_DIGEST, TARGET } from './fakeDeployAws';

// MOTIR-12577 — the warm-host pull's own rules: which services count as on the
// hosts, and the outcome read's bound. The deploy's order is awsDeploy.test.ts's.

const IMAGE = `${CORE_REPO}@${DIGEST}`;
const SENT = { commandId: 'command-1', image: IMAGE };
const WARM = { document: 'd', autoScalingGroup: 'g', tag: 't' };

const service = (
  capacityProviders: string[],
  images = [`${CORE_REPO}@${OLD_DIGEST}`],
): CoreService => ({
  name: 'relay',
  previousTaskDefinition: 'relay:7',
  containers: ['relay'],
  capacityProviders,
  images,
});

describe('placedOnHosts', () => {
  it('counts any provider but Fargate and Fargate Spot, and no launch-type service', () => {
    expect(placedOnHosts(service(['motir-core-warm']))).toBe(true);
    expect(placedOnHosts(service(['FARGATE', 'motir-core-warm']))).toBe(true);
    expect(placedOnHosts(service(['FARGATE', 'FARGATE_SPOT']))).toBe(false);
    expect(placedOnHosts(service([]))).toBe(false);
  });
});

describe('sendWarmHostPull', () => {
  it('sends when one of several images on a hosted service is not the new one', async () => {
    const aws = new FakeDeployAws();
    const lines: string[] = [];
    const sent = await sendWarmHostPull(
      aws,
      { ...TARGET, warmHosts: WARM },
      [service(['motir-core-warm'], [IMAGE, `${CORE_REPO}@${OLD_DIGEST}`])],
      IMAGE,
      (l) => lines.push(l),
    );
    expect(sent).toEqual({ commandId: 'command-1', image: IMAGE });
    expect(aws.pulls).toEqual([{ target: WARM, images: [IMAGE] }]);
  });

  it('skips a warmHosts section whose field is not a string', async () => {
    const aws = new FakeDeployAws();
    const lines: string[] = [];
    const target = { ...TARGET, warmHosts: { ...WARM, tag: 7 as unknown as string } };
    expect(
      await sendWarmHostPull(aws, target, [service(['w'])], IMAGE, (l) => lines.push(l)),
    ).toBeNull();
    expect(lines).toEqual([
      "warm-host pull: skipped, the deploy target's warmHosts has no tag; the next task pulls its own image",
    ]);
  });

  it('logs a non-Error rejection generically', async () => {
    const aws = new FakeDeployAws();
    aws.sendWarmHostPull = () => Promise.reject('refused' as unknown as Error);
    const lines: string[] = [];
    const target = { ...TARGET, warmHosts: WARM };
    expect(
      await sendWarmHostPull(aws, target, [service(['w'])], IMAGE, (l) => lines.push(l)),
    ).toBeNull();
    expect(lines).toEqual(['warm-host pull: not sent (failed); the next task pulls its own image']);
  });
});

describe('reportWarmHostPull', () => {
  it('reads nothing when nothing was sent', async () => {
    const aws = new FakeDeployAws();
    await reportWarmHostPull(aws, null, () => undefined);
    expect(aws.calls).toEqual([]);
  });

  it('polls while a host is still pulling, then reports it', async () => {
    const aws = new FakeDeployAws();
    aws.pullOutcome = (read) => [
      { instanceId: 'i-1', status: read < 2 ? 'InProgress' : 'Success' },
    ];
    const lines: string[] = [];
    await reportWarmHostPull(aws, SENT, (l) => lines.push(l));
    expect(aws.pullReads).toBe(3);
    expect(aws.now()).toBe(2 * POLL_INTERVAL_MS);
    expect(lines).toEqual([`warm-host pull: 1 of 1 hosts hold ${IMAGE}`]);
  });

  it('never waits past the bound, and names the hosts still pulling then', async () => {
    const aws = new FakeDeployAws();
    aws.pullOutcome = () => [{ instanceId: 'i-1', status: 'InProgress' }];
    const lines: string[] = [];
    await reportWarmHostPull(aws, SENT, (l) => lines.push(l));
    expect(aws.now()).toBe(WARM_HOST_PULL_WAIT_MS);
    expect(WARM_HOST_PULL_WAIT_MS).toBeLessThanOrEqual(2 * 60_000);
    expect(lines).toEqual([
      'warm-host pull: i-1 InProgress',
      `warm-host pull: 0 of 1 hosts hold ${IMAGE}`,
    ]);
  });

  it('reads an empty list after one poll as no warm host running', async () => {
    const aws = new FakeDeployAws();
    aws.pullOutcome = () => [];
    const lines: string[] = [];
    await reportWarmHostPull(aws, SENT, (l) => lines.push(l));
    expect(aws.pullReads).toBe(2);
    expect(aws.now()).toBe(POLL_INTERVAL_MS);
    expect(lines).toEqual(['warm-host pull: no warm host ran it; none is running']);
  });

  it('logs a non-Error read failure generically', async () => {
    const aws = new FakeDeployAws();
    aws.warmHostPullOutcome = () => Promise.reject('boom' as unknown as Error);
    const lines: string[] = [];
    await reportWarmHostPull(aws, SENT, (l) => lines.push(l));
    expect(lines).toEqual(['warm-host pull: outcome not read (failed)']);
  });
});
