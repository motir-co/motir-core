import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentTerminalNotOwnerError } from '@/lib/agentInstances/errors';
import { db } from '@/lib/db';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { agentInstanceLifecycleService as lifecycle } from '@/lib/services/agentInstanceLifecycleService';
import { agentTerminalService } from '@/lib/services/agentTerminalService';
import { WAKE_BOUND_MS } from '@/lib/services/serviceWakeHoldService';
import { adminDb } from '../../helpers/adminDb';
import { AI, fx, otherMember, setUpHarness, tearDownHarness } from '../../agentInstances/_harness';
import {
  asleep,
  drive,
  driveToError,
  GATE_ORIGINS,
  GATE_RELAY_WS_URL,
  healthProbesOf,
  installWakeWorld,
  logsOf,
  startsAnswering,
  useVirtualTime,
  world,
} from './_wakeWorld';

// ═══════════════════════════════════════════════════════════════════════════════
// THE WAKE STORY GATE — the terminal ticket (MOTIR-12668, story MOTIR-12567)
// ═══════════════════════════════════════════════════════════════════════════════
//
// `agentTerminalService.issueTicket` over the REAL wake service and hold, for an
// owned, running agent seeded by the agent-instance harness (the fake persistent
// fleet, motir-ai stubbed at `fetch`). The relay sleeps in `./_wakeWorld.ts` and
// answers its health only after its start time. The ticket is a 60-second
// credential, so it must be minted — and its row written — only once the relay
// has answered: its expiry counts from that answer, not from the request.

const MASTER = 'm'.repeat(48);
const TTL_MS = 60_000;

const ticketRows = () => adminDb.agentTerminalTicket.findMany();

let agentId: string;

beforeEach(async () => {
  await setUpHarness();
  vi.stubEnv('MOTIR_TERMINAL_MASTER_KEY', MASTER);
  vi.stubEnv('MOTIR_RELAY_URL', GATE_RELAY_WS_URL);
  // Seeded before the wake map exists: the agent's own boot wakes nothing.
  const dto = await lifecycle.create(
    fx.projectIdentifier,
    { name: 'gate-agent', profileId: 'claude' },
    fx.ctx,
  );
  expect(dto.state).toBe('running');
  agentId = dto.id;
  installWakeWorld({ conversation: AI, relay: GATE_ORIGINS.relay });
  useVirtualTime();
});

afterEach(async () => {
  vi.useRealTimers();
  await tearDownHarness();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const issue = (ctx = fx.ctx, id = agentId) =>
  agentTerminalService.issueTicket(fx.projectIdentifier, id, ctx, 'terminal');

describe('a terminal ticket while the relay sleeps', () => {
  it('writes ONE row, only after the relay answered, and its 60 s count from that answer', async () => {
    asleep('relay', { answersAfterMs: 5_000 });
    const start = Date.now();

    const ticket = await drive(issue());

    const rows = await ticketRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.instanceId).toBe(agentId);

    const probes = healthProbesOf('relay');
    const answered = probes.at(-1)!;
    expect(answered.awake.has('relay')).toBe(true);
    expect(probes.slice(0, -1).every((p) => !p.awake.has('relay'))).toBe(true);
    expect(answered.at - start).toBeGreaterThanOrEqual(5_000);
    expect(new Date(ticket.expiresAt).getTime()).toBe(answered.at + TTL_MS);
    expect(rows[0]!.expiresAt.getTime()).toBe(answered.at + TTL_MS);

    expect(logsOf('relay')).toMatchObject([{ trigger: 'terminal-ticket', outcome: 'answered' }]);
    expect(Math.abs(logsOf('relay')[0]!.waitedMs! - 5_000)).toBeLessThanOrEqual(1_000);
    // No line carries the ticket.
    expect(world.rawLines.some((l) => l.includes(ticket.ticket))).toBe(false);
  });

  it.each([
    ['another member asks for the owner’s agent', async () => issue(await otherMember())],
    ['the agent does not exist', async () => issue(fx.ctx, 'cm-not-an-agent')],
  ])('%s: the same refusal as before, no ECS command and no row', async (_, ask) => {
    asleep('relay', { answersAfterMs: 5_000 });

    const err = await driveToError(ask());

    expect(err).toBeInstanceOf(AgentTerminalNotOwnerError);
    expect(world.commands).toEqual([]);
    expect(healthProbesOf('relay')).toEqual([]);
    expect(await ticketRows()).toEqual([]);
  });

  it('a relay that never answers in the bound throws the hold’s retryable error with no row; the retry once it answers mints ONE ticket', async () => {
    asleep('relay', { neverAnswers: true });
    const start = Date.now();

    const err = await driveToError(issue());

    expect(err).toBeInstanceOf(ServiceStartingError);
    expect(err).toMatchObject({ service: 'relay', trigger: 'terminal-ticket' });
    expect(Date.now() - start).toBeGreaterThanOrEqual(WAKE_BOUND_MS);
    expect(await ticketRows()).toEqual([]);
    expect(logsOf('relay')).toMatchObject([{ outcome: 'timed_out' }]);

    startsAnswering('relay');
    await drive(issue());
    expect(await ticketRows()).toHaveLength(1);
  });
});
