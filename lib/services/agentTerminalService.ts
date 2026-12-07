import {
  AgentInstanceNoTerminalServerError,
  AgentInstanceNotRunningError,
  AgentInstancesUnavailableError,
  AgentTerminalNotOwnerError,
} from '@/lib/agentInstances/errors';
import { terminalMasterKey } from '@/lib/agentInstances/terminal';
import {
  TERMINAL_TICKET_TTL_MS,
  addressForChannel,
  terminalRelayUrl,
  type AgentTerminalChannel,
} from '@/lib/agentTerminal/protocol';
import { hashTerminalTicket, mintTerminalTicket } from '@/lib/agentTerminal/ticket';
import type { AgentTerminalTicketDto } from '@/lib/dto/agentTerminal';
import { toAgentTerminalTicketDto } from '@/lib/mappers/agentTerminalMappers';
import { agentInstanceRepository } from '@/lib/repositories/agentInstanceRepository';
import { agentTerminalTicketRepository } from '@/lib/repositories/agentTerminalTicketRepository';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { agentTerminalClock } from '@/lib/services/agentTerminalRelayService';
import { projectsService } from '@/lib/services/projectsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { wakeAndHold } from '@/lib/services/serviceWakeHoldService';
import type { AgentInstance } from '@/generated/prisma/client';

// THE AGENT TERMINAL'S TICKET (Story MOTIR-6861 · MOTIR-6940,
// `docs/decisions/agent-terminal.md` Q3) — what the ticket route calls. The
// relay's half (redeem, re-read, dial target, connection rows, the sweep) is
// `agentTerminalRelayService`, kept apart because this file reaches
// `projectsService` → … → `lib/auth`, which the relay app cannot load.
//
// `issueTicket` checks, in order: `instance:use`; OWNERSHIP — the owner only,
// a manager refused like anyone else (`agent-instances.md` §8), and the same
// `not_owner` for an agent that does not exist, so nothing leaks; the image
// serving a terminal; the agent `running`. It never wakes the AGENT: the panel
// calls the existing Wake route first (Q6), so waking an agent stays in one place.
//
// THE RELAY WAKE (MOTIR-12659, story MOTIR-12567): the relay service may sleep at
// 0 tasks. Once the checks pass, `issueTicket` raises the relay and HOLDS until
// it answers (`wakeAndHold`), and only then mints the ticket — so its 60-second
// life starts after the relay is up and is never spent on the wake. A refused
// request wakes nothing. The checks run again in the write transaction, because
// the agent may stop while the relay starts. A relay that does not answer in the
// bound is `ServiceStartingError`, which the route answers as a retryable 503
// `relay_starting`; nothing is written. Waking an awake relay costs no AWS call.
//
// THE CHANNEL (`agent-chat.md` Q4 · MOTIR-7013): a ticket names the socket it
// opens — `terminal` (the default) or `chat` — with the SAME checks for both, and
// is stored with it. The relay redeems it only on that channel's path. The chat
// server is the terminal server's own process, so an image without the terminal
// server has no chat either; an image with an older server is the relay's 4411.
//
// ⚠️ THE TICKET IS A CREDENTIAL. It exists in memory for one call, is returned
// to its owner once, and is stored only as its SHA-256. Nothing logs it.

/** The relay wake — an object so tests can spy on it, as `agentTerminalClock`. */
export const agentTerminalRelayWake = {
  wake: (): Promise<void> => wakeAndHold('terminal-ticket', ['relay']),
};

/** The ticket's gates on the agent's row; answers the row when every one passes. */
function assertTicketable(
  row: AgentInstance | null,
  projectId: string,
  instanceId: string,
): AgentInstance {
  if (!row || row.projectId !== projectId) throw new AgentTerminalNotOwnerError(instanceId);
  if (row.terminalServer === 'absent') throw new AgentInstanceNoTerminalServerError(row.id);
  if (row.state !== 'running') throw new AgentInstanceNotRunningError(row.id, row.state);
  return row;
}

function requireMasterKey(): void {
  if (!terminalMasterKey()) {
    throw new AgentInstancesUnavailableError('the agent terminal is not configured');
  }
}

export const agentTerminalService = {
  /**
   * `POST /api/projects/:key/instances/:id/terminal-ticket` — mint a 60-second,
   * single-use ticket for the caller's OWN running agent.
   *
   * Refusals: `PermissionDeniedError` (no `instance:use`), then
   * `AgentTerminalNotOwnerError` for an agent that is not the caller's — or does
   * not exist, or is deleted, one answer for all three — then
   * `AgentInstanceNoTerminalServerError`, then `AgentInstanceNotRunningError`.
   * `channel` is already validated by the route; it defaults to `terminal`.
   * After the checks it wakes the relay and holds until it answers; a relay that
   * does not answer in the bound throws `ServiceStartingError` (retryable).
   */
  async issueTicket(
    projectKey: string,
    instanceId: string,
    ctx: ServiceContext,
    channel: AgentTerminalChannel = 'terminal',
  ): Promise<AgentTerminalTicketDto> {
    const project = await projectsService.getByKey(projectKey, ctx);
    await projectAccessService.assertPermission(project.id, ctx, 'instance:use');
    requireMasterKey();

    const scope = { userId: ctx.userId, workspaceId: ctx.workspaceId, projectId: project.id };
    // Refuse before waking anything: a request that will be refused wakes nothing.
    await withWorkspaceContext(scope, async (tx) =>
      assertTicketable(
        await agentInstanceRepository.findLiveForOwner(instanceId, ctx.userId, tx),
        project.id,
        instanceId,
      ),
    );
    await agentTerminalRelayWake.wake();
    // Minted only now, so the ticket's lifetime starts once the relay answers.
    const ticket = mintTerminalTicket();
    const now = agentTerminalClock.now();
    const expiresAt = new Date(now.getTime() + TERMINAL_TICKET_TTL_MS);
    // One transaction: the ownership read that gates the write, and the write.
    await withWorkspaceContext(scope, async (tx) => {
      const row = assertTicketable(
        await agentInstanceRepository.findLiveForOwner(instanceId, ctx.userId, tx),
        project.id,
        instanceId,
      );
      await agentTerminalTicketRepository.create(
        {
          workspaceId: row.workspaceId,
          instanceId: row.id,
          userId: ctx.userId,
          tokenHash: hashTerminalTicket(ticket),
          channel,
          expiresAt,
        },
        tx,
      );
    });
    return toAgentTerminalTicketDto({
      url: addressForChannel(terminalRelayUrl(), channel),
      ticket,
      channel,
      expiresAt,
    });
  },
};
