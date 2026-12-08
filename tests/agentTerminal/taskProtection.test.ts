import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EXPIRES_IN_MINUTES,
  DEFAULT_RENEW_INTERVAL_MS,
  DEFAULT_REPLACEMENT_CHECK_MS,
  DEFAULT_RETRY_DELAYS_MS,
  TASK_PROTECTION_PATH,
  createTaskProtection,
  taskProtectionFromEnv,
  type TaskProtection,
  type TaskProtectionDeps,
} from '@/lib/agentTerminal/relay/taskProtection';

// THE RELAY'S ECS TASK SCALE-IN PROTECTION (MOTIR-12649). The relay holds its
// task's protection exactly while a session is open, so the terminal policy's
// scale-in (motir-infra) can stop idle tasks without cutting a live terminal.
// The ECS agent's endpoint is faked here: each PUT is recorded and answered by
// the next queued answer (a confirmation of what was asked when none is queued).

const AGENT = 'http://169.254.170.2/api/task-id';
const URL_ = `${AGENT}${TASK_PROTECTION_PATH}`;

interface Call {
  url: string;
  method: string | undefined;
  body: { ProtectionEnabled: boolean; ExpiresInMinutes?: number };
}

type Answer =
  | { status: number; json: unknown }
  | { status: number; text: string }
  | { reject: Error }
  | { hold: Promise<void> };

let calls: Call[];
let answers: Answer[];
let logs: string[];
let reported: Error[];

const confirms = (enabled: boolean) => ({
  status: 200,
  json: {
    protection: {
      ProtectionEnabled: enabled,
      ExpirationDate: '2026-12-08T12:00:00Z',
      TaskArn: 'arn:aws:ecs:eu-west-1:123:task/core/abc',
    },
  },
});

const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as Call['body'];
  calls.push({ url: String(url), method: init?.method, body });
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  let answer = answers.shift() ?? confirms(body.ProtectionEnabled);
  if ('hold' in answer) {
    await answer.hold;
    answer = confirms(body.ProtectionEnabled);
  }
  if ('reject' in answer) throw answer.reject;
  if ('text' in answer) return new Response(answer.text, { status: answer.status });
  return new Response(JSON.stringify(answer.json), {
    status: answer.status,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof globalThis.fetch;

function make(overrides: Partial<TaskProtectionDeps> = {}): TaskProtection {
  return createTaskProtection({
    agentUri: AGENT,
    fetch: fakeFetch,
    log: (line) => logs.push(line),
    reportError: (err) => reported.push(err),
    ...overrides,
  });
}

/** Let the queued fetch answers and their `.finally` hops run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
};

const asked = () => calls.map((c) => c.body.ProtectionEnabled);

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  answers = [];
  logs = [];
  reported = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('holding the protection while a session is open', () => {
  it('calls nothing until the first session opens', async () => {
    const p = make();
    p.sessionsChanged(0);
    await settle();
    expect(calls).toEqual([]);
    expect(p.protected).toBe(false);
  });

  it('protects at the first session, with a short expiry, and releases at the last close', async () => {
    const p = make();
    p.sessionsChanged(1);
    await settle();
    expect(calls).toEqual([
      {
        url: URL_,
        method: 'PUT',
        body: { ProtectionEnabled: true, ExpiresInMinutes: DEFAULT_EXPIRES_IN_MINUTES },
      },
    ]);
    expect(p.protected).toBe(true);
    expect(logs).toEqual([
      `[relay] scale-in protection on (expires in ${DEFAULT_EXPIRES_IN_MINUTES} min, renewed while a session is open)`,
    ]);

    p.sessionsChanged(2);
    p.sessionsChanged(1);
    await settle();
    expect(calls).toHaveLength(1); // more sessions on a protected task need no call

    p.sessionsChanged(0);
    await settle();
    expect(calls[1]!.body).toEqual({ ProtectionEnabled: false });
    expect(p.protected).toBe(false);
    expect(logs[1]).toBe('[relay] scale-in protection off (no session open)');
    expect(reported).toEqual([]);
  });

  it('strips a trailing slash from the agent URI', async () => {
    const p = make({ agentUri: `${AGENT}/` });
    p.sessionsChanged(1);
    await settle();
    expect(calls[0]!.url).toBe(URL_);
  });

  it('renews the protection while a session stays open, quietly, and stops renewing once released', async () => {
    const p = make();
    p.sessionsChanged(1);
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS);
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS);
    await settle();
    expect(asked()).toEqual([true, true, true]);
    expect(logs).toHaveLength(1); // a renewal logs nothing

    p.sessionsChanged(0);
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS * 3);
    await settle();
    expect(asked()).toEqual([true, true, true, false]);
  });

  it('applies only the latest wanted state after a burst of opens and closes', async () => {
    let release!: () => void;
    answers.push({ hold: new Promise<void>((r) => (release = r)) });
    const p = make();
    p.sessionsChanged(1); // in flight, held
    await settle();
    p.sessionsChanged(0);
    p.sessionsChanged(1);
    p.sessionsChanged(0);
    expect(calls).toHaveLength(1);
    release();
    await settle();
    expect(asked()).toEqual([true, false]);
    expect(p.protected).toBe(false);
  });
});

describe('a failing agent', () => {
  it('reports a refusal by its code only, and retries with a backoff until it lands', async () => {
    answers.push(
      { status: 400, json: { error: { Arn: 'arn:secret', Code: 'TASK_NOT_VALID', Message: 'x' } } },
      { status: 200, json: { failure: { Arn: 'arn:secret', Reason: 'TASK_NOT_VALID' } } },
    );
    const p = make();
    p.sessionsChanged(1);
    await settle();
    expect(calls).toHaveLength(1);
    expect(p.protected).toBe(false);
    expect(reported.map((e) => e.message)).toEqual([
      'relay: setting scale-in protection failed (TaskProtectionRefused TASK_NOT_VALID)',
    ]);
    expect(reported[0]!.name).toBe('TerminalRelayError');

    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS[0]! - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(calls).toHaveLength(2); // the 200 carrying a failure is a failure too
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS[1]!);
    await settle();
    expect(asked()).toEqual([true, true, true]);
    expect(p.protected).toBe(true);
    expect(reported).toHaveLength(2);
    expect(reported.every((e) => !e.message.includes('arn'))).toBe(true);
  });

  it('treats an HTTP error, an unreadable answer, a wrong state and a network error as failures', async () => {
    answers.push(
      { status: 503, text: 'not json' },
      { status: 200, json: { protection: { ProtectionEnabled: false } } },
      { reject: new TypeError('fetch failed') },
    );
    const delays = [10];
    const p = make({ retryDelaysMs: delays });
    p.sessionsChanged(1);
    for (let i = 0; i < 4; i++) {
      await settle();
      await vi.advanceTimersByTimeAsync(10);
    }
    await settle();
    expect(reported.map((e) => e.message)).toEqual([
      'relay: setting scale-in protection failed (TaskProtectionRefused HTTP_503)',
      'relay: setting scale-in protection failed (TaskProtectionRefused UNEXPECTED_ANSWER)',
      'relay: setting scale-in protection failed (TypeError)',
    ]);
    expect(asked()).toEqual([true, true, true, true]);
    expect(p.protected).toBe(true);
  });

  it('keeps the last backoff step for every later retry', async () => {
    for (let i = 0; i < 6; i++) answers.push({ status: 500, json: {} });
    const p = make({ retryDelaysMs: [5, 50] });
    p.sessionsChanged(1);
    await settle();
    await vi.advanceTimersByTimeAsync(5);
    await settle();
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(49);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    await vi.advanceTimersByTimeAsync(50);
    await settle();
    expect(calls).toHaveLength(4);
    expect(p.protected).toBe(false);
  });

  it('a count change that leaves nothing to do drops the pending retry', async () => {
    answers.push({ status: 500, json: {} });
    const p = make();
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(0); // back where ECS already is: nothing to retry
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS.at(-1)! * 2);
    await settle();
    expect(asked()).toEqual([true]);
    expect(p.protected).toBe(false);
  });

  it('a count change that still needs the call keeps its backoff', async () => {
    answers.push({ status: 500, json: {} });
    const p = make();
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(2);
    p.sessionsChanged(3);
    await settle();
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS[0]!);
    await settle();
    expect(asked()).toEqual([true, true]);
    expect(p.protected).toBe(true);
  });

  it('a failed renewal is retried, and keeps the protection as ECS last confirmed it', async () => {
    const p = make({ renewIntervalMs: 1_000, retryDelaysMs: [100] });
    p.sessionsChanged(1);
    await settle();
    answers.push({ status: 500, json: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(asked()).toEqual([true, true]);
    expect(p.protected).toBe(true);
    expect(reported).toHaveLength(1);
    p.sessionsChanged(2); // still owed a renewal: the retry stays
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(asked()).toEqual([true, true, true]);
    expect(logs).toHaveLength(1);
  });

  it('a failed release is reported as clearing', async () => {
    const p = make();
    p.sessionsChanged(1);
    await settle();
    answers.push({ status: 500, json: {} });
    p.sessionsChanged(0);
    await settle();
    expect(reported.map((e) => e.message)).toEqual([
      'relay: clearing scale-in protection failed (TaskProtectionRefused HTTP_500)',
    ]);
    expect(p.protected).toBe(true);
  });
});

describe('stopping', () => {
  it('clears a protection still held, then calls nothing more', async () => {
    const p = make();
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(0);
    await p.stop();
    expect(asked()).toEqual([true, false]);
    expect(p.protected).toBe(false);
    p.sessionsChanged(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS * 2);
    await settle();
    expect(asked()).toEqual([true, false]);
  });

  it('waits for the call in flight, then makes one last attempt with no retry', async () => {
    let release!: () => void;
    answers.push({ hold: new Promise<void>((r) => (release = r)) });
    const p = make();
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(0);
    answers.push({ status: 500, json: {} }, { status: 500, json: {} });
    const stopped = p.stop();
    release();
    await stopped;
    expect(asked()).toEqual([true, false]);
    expect(p.protected).toBe(true);
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS.at(-1)! * 2);
    await settle();
    expect(calls).toHaveLength(2);
  });

  it('drops a pending retry, and sets no protection on the way out', async () => {
    answers.push({ status: 500, json: {} });
    const p = make();
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(2);
    await settle();
    await p.stop(); // still wanted on, but a stop never protects
    await vi.advanceTimersByTimeAsync(DEFAULT_RETRY_DELAYS_MS.at(-1)! * 2);
    expect(asked()).toEqual([true]);
    expect(p.protected).toBe(false);

    const idle = make();
    await idle.stop();
    expect(calls).toHaveLength(1);
  });

  it('leaves a renewal timer behind for nothing', async () => {
    const p = make();
    p.sessionsChanged(1);
    await settle();
    await p.stop(); // still open at stop: the protection lapses on its own
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS * 3);
    await settle();
    expect(asked()).toEqual([true]);
  });
});

describe('a newer deployment replacing the task', () => {
  /** A probe answering from `deployed`, or throwing while `probeDown` is set. */
  let deployed: boolean;
  let probeDown: Error | null;
  let asks: number;
  const isReplaced = async () => {
    asks += 1;
    if (probeDown) throw probeDown;
    return deployed;
  };
  beforeEach(() => {
    deployed = false;
    probeDown = null;
    asks = 0;
  });

  it('asks before protecting, and once a minute while protected', async () => {
    const p = make({ isReplaced });
    p.sessionsChanged(1);
    await settle();
    expect(asks).toBe(1);
    expect(p.protected).toBe(true);
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS * 3);
    await settle();
    expect(asks).toBe(4);
    expect(asked()).toEqual([true]);
    expect(p.replaced).toBe(false);
  });

  it('releases the protection within a minute of a deploy, and never protects again', async () => {
    const p = make({ isReplaced });
    p.sessionsChanged(1);
    await settle();
    deployed = true;
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS);
    await settle();
    expect(asked()).toEqual([true, false]);
    expect(p.protected).toBe(false);
    expect(p.replaced).toBe(true);
    expect(logs).toContain(
      '[relay] a newer deployment replaced this task: scale-in protection released for good',
    );
    expect(logs.at(-1)).toBe('[relay] scale-in protection off (task replaced)');

    p.sessionsChanged(0);
    p.sessionsChanged(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS * 3);
    await settle();
    expect(asked()).toEqual([true, false]);
  });

  it('a renewal that finds the task replaced releases instead', async () => {
    const p = make({ isReplaced, replacementCheckMs: DEFAULT_RENEW_INTERVAL_MS * 10 });
    p.sessionsChanged(1);
    await settle();
    deployed = true;
    await vi.advanceTimersByTimeAsync(DEFAULT_RENEW_INTERVAL_MS);
    await settle();
    expect(asked()).toEqual([true, false]);
    expect(p.replaced).toBe(true);
  });

  it('a task already replaced when its first session opens is never protected', async () => {
    deployed = true;
    const p = make({ isReplaced });
    p.sessionsChanged(1);
    await settle();
    expect(asked()).toEqual([false]);
    expect(p.protected).toBe(false);
    expect(p.replaced).toBe(true);
  });

  it('sets no protection it could not confirm: a failed ask is a failed call, retried', async () => {
    probeDown = Object.assign(new Error('AccessDenied'), { code: 'NOT_A_SAFE CODE' });
    const p = make({ isReplaced, retryDelaysMs: [100] });
    p.sessionsChanged(1);
    await settle();
    expect(calls).toEqual([]);
    expect(reported.map((e) => e.message)).toEqual([
      'relay: setting scale-in protection failed (Error)',
    ]);
    probeDown = null;
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(asked()).toEqual([true]);
  });

  it('a protection it cannot renew lapses at its expiry, and the relay knows it', async () => {
    const p = make({ isReplaced, retryDelaysMs: [60_000] });
    p.sessionsChanged(1);
    await settle();
    probeDown = new Error('down');
    await vi.advanceTimersByTimeAsync(DEFAULT_EXPIRES_IN_MINUTES * 60_000 - 1);
    expect(p.protected).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.protected).toBe(false);
    expect(asked()).toEqual([true]); // nothing set since the ask started failing
    probeDown = null;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(asked()).toEqual([true, true]);
    expect(p.protected).toBe(true);
  });

  it('a failing minute check is reported once per streak and keeps the protection', async () => {
    const p = make({ isReplaced, renewIntervalMs: DEFAULT_REPLACEMENT_CHECK_MS * 100 });
    p.sessionsChanged(1);
    await settle();
    probeDown = new Error('down');
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS * 3);
    await settle();
    expect(reported.map((e) => e.message)).toEqual([
      'relay: reading whether a deployment replaced the task failed (Error)',
    ]);
    probeDown = null;
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS);
    await settle();
    probeDown = new Error('down again');
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS);
    await settle();
    expect(reported).toHaveLength(2);
    expect(p.protected).toBe(true);
    expect(asked()).toEqual([true]);
  });

  it('stops checking once released, and once stopped', async () => {
    const p = make({ isReplaced });
    p.sessionsChanged(1);
    await settle();
    p.sessionsChanged(0);
    await settle();
    const before = asks;
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS * 5);
    expect(asks).toBe(before);

    const q = make({ isReplaced });
    q.sessionsChanged(1);
    await settle();
    await q.stop();
    const atStop = asks;
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS * 5);
    expect(asks).toBe(atStop);
  });

  it('a check that lands after a stop reschedules nothing', async () => {
    let answer!: (v: boolean) => void;
    const slow = () => new Promise<boolean>((r) => (answer = r));
    let first = true;
    const p = make({
      isReplaced: () => (first ? ((first = false), Promise.resolve(false)) : slow()),
    });
    p.sessionsChanged(1);
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS); // the check is now waiting
    await p.stop();
    answer(false);
    await settle();
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLACEMENT_CHECK_MS * 5);
    expect(asked()).toEqual([true]);
  });
});

describe('taskProtectionFromEnv', () => {
  const deps = {
    fetch: fakeFetch,
    log: (line: string) => logs.push(line),
    reportError: (err: Error) => reported.push(err),
  };
  const META = 'http://169.254.170.2/v4/abc';
  const ON_ECS = { ECS_AGENT_URI: ` ${AGENT} `, ECS_CONTAINER_METADATA_URI_V4: META };

  it('is null off ECS: either endpoint missing or blank', () => {
    expect(taskProtectionFromEnv({}, deps)).toBeNull();
    expect(taskProtectionFromEnv({ ECS_AGENT_URI: AGENT }, deps)).toBeNull();
    expect(taskProtectionFromEnv({ ...ON_ECS, ECS_AGENT_URI: '  ' }, deps)).toBeNull();
    expect(
      taskProtectionFromEnv({ ...ON_ECS, ECS_CONTAINER_METADATA_URI_V4: '' }, deps),
    ).toBeNull();
  });

  it('protects through the agent ECS_AGENT_URI names, asking the probe built on the metadata URI', async () => {
    const probe = vi.fn(() => async () => false);
    const p = taskProtectionFromEnv(ON_ECS, deps, probe);
    expect(probe).toHaveBeenCalledWith(META, fakeFetch);
    p!.sessionsChanged(1);
    await settle();
    expect(calls[0]!.url).toBe(URL_);
    expect(p!.protected).toBe(true);
  });

  it('builds the ECS probe by default', () => {
    expect(taskProtectionFromEnv(ON_ECS, deps)).not.toBeNull();
  });
});
