import type { TenantCloudFormation } from './clients';
import { StackWaitTimeoutError, resourcesLeftByDelete } from './errors';
import type { TenantClientsFactory } from './factory';
import { REGISTRY_STACK_PREFIX } from './registry';
import { NETWORK_STACK_NAME, isStackInProgress } from './stackRunner';

// THE IDLE NETWORK'S REMOVAL (MOTIR-13738): what Motir's sweep
// (`tenantNetworkSweepService`) reads of a tenant account, and the one stack it
// may delete there. The network costs about the same whether or not an app runs
// in it, so an account that has held nothing for the idle period gives it up;
// `ensureTenantNetwork` builds it again on the next use.
//
// WHAT USES THE NETWORK is read from CloudFormation, the record of everything
// the hosting adapter makes: a release (production or preview), an application
// database, a preview database. A registry stack is not a use — it lies outside
// the network, and it stays, with its images. Any `motir-` stack this module
// does not know counts as a use, so a stack added later holds the network until
// someone decides otherwise. A final database snapshot belongs to no stack and
// is neither read nor touched.
//
// THE DELETE IS ASKED FOR, NOT WAITED FOR. Taking a NAT gateway, a load balancer
// and a CloudFront distribution down lasts many minutes; the call returns once
// CloudFormation has begun, which is when `applyStack` starts waiting for it.

/** The network stack as it stands. */
export interface TenantNetworkStack {
  readonly status: string;
  /** What a failed delete left behind, when CloudFormation named it. */
  readonly leftBehind: readonly string[];
}

/** What one tenant account holds, as far as its network's removal goes. */
export interface TenantNetworkReading {
  /** The stacks that use the network, or may. */
  readonly usedBy: readonly string[];
  /** The network stack, or null when the account has none. */
  readonly network: TenantNetworkStack | null;
}

export interface TenantNetworkRemoval {
  /** What uses the account's network, and how the network stack stands. */
  read(accountId: string): Promise<TenantNetworkReading>;
  /** Ask CloudFormation to delete the network stack, and return once the
   *  delete has begun — with the stack as it then stands, null once gone. */
  requestDelete(accountId: string): Promise<TenantNetworkStack | null>;
}

export interface TenantNetworkRemovalDeps {
  /** The tenant account's clients, under its deploy role. */
  readonly clientsFor: TenantClientsFactory;
  readonly region: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Did the stack's delete end with some of its resources left behind? */
export const isDeleteFailed = (status: string) => status === 'DELETE_FAILED';

const usesNetwork = (stackName: string) =>
  stackName.startsWith('motir-') &&
  stackName !== NETWORK_STACK_NAME &&
  !stackName.startsWith(REGISTRY_STACK_PREFIX);

/** How long a requested delete may take to show in the stack's status. */
const BEGIN_POLLS = 10;
const BEGIN_POLL_MS = 2_000;

async function networkStackOf(cfn: TenantCloudFormation): Promise<TenantNetworkStack | null> {
  const stack = await cfn.describeStack(NETWORK_STACK_NAME);
  if (!stack || stack.status === 'DELETE_COMPLETE') return null;
  return {
    status: stack.status,
    leftBehind: isDeleteFailed(stack.status) ? resourcesLeftByDelete(stack.statusReason) : [],
  };
}

export function createTenantNetworkRemoval(deps: TenantNetworkRemovalDeps): TenantNetworkRemoval {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cloudformation = (accountId: string) =>
    deps.clientsFor({ accountId, region: deps.region }).cloudformation;

  return {
    async read(accountId) {
      const cfn = cloudformation(accountId);
      const network = await networkStackOf(cfn);
      const stacks = await cfn.listStacks();
      return {
        usedBy: stacks
          .map((s) => s.name)
          .filter(usesNetwork)
          .sort(),
        network,
      };
    },

    async requestDelete(accountId) {
      const cfn = cloudformation(accountId);
      const before = await networkStackOf(cfn);
      if (!before || before.status === 'DELETE_IN_PROGRESS') return before;
      await cfn.deleteStack(NETWORK_STACK_NAME);
      for (let poll = 0; poll < BEGIN_POLLS; poll += 1) {
        const stack = await networkStackOf(cfn);
        // A stack that had already failed to delete still reads so until the new
        // delete shows; one that had not has begun, or ended, on any DELETE_*.
        if (!stack || stack.status === 'DELETE_IN_PROGRESS') return stack;
        if (isDeleteFailed(stack.status) && !isDeleteFailed(before.status)) return stack;
        await sleep(BEGIN_POLL_MS);
      }
      const last = await networkStackOf(cfn);
      if (last && !last.status.startsWith('DELETE_')) {
        throw new StackWaitTimeoutError(NETWORK_STACK_NAME, last.status);
      }
      return last;
    },
  };
}

/** Is another run still working on the stack, so it must be left alone? */
export const isNetworkStackBusy = (stack: TenantNetworkStack) =>
  isStackInProgress(stack.status) || stack.status === 'REVIEW_IN_PROGRESS';
