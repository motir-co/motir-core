import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { OrgControl, type OrgControlActiveOrg } from './OrgControl';
import { ProjectTier } from './ProjectTier';
import type { WorkspaceSummaryDTO } from '@/lib/dto/workspaces';
import type { OrganizationDTO } from '@/lib/dto/organizations';
import type { ProjectDTO } from '@/lib/dto/projects';
import type { CreateProjectOffer } from '@/lib/projects/createProjectOffer';
import { isWorkspaceTierRevealed } from '@/lib/workspaces/tierDisclosure';
import { orgCan } from '@/lib/organizations/capabilities';

// The shell's CONTEXT PATH — `org › workspace › project`, the one row that says
// where you are (Story 6.10.5, then MOTIR-2556 · `design/shell/design-notes.md`
// § *The context row*). Used by the TopNav (`placement="bar"`) and by the mobile
// SidebarDrawer's header (`placement="drawer"`), which carry DIFFERENT parts of
// the path — see below.
//
// ════════════════════════════════════════════════════════════════════════════
// TWO REVEAL AXES — count AND width. Both are load-bearing; neither is a detail.
//
//   COUNT (Story 6.10.5, unchanged): the ORG is always rendered — the permanent
//   anchor, an OPC being just an org of one — and the WORKSPACE switcher only
//   when the active org has ≥2 workspaces. Below that the middle tier is
//   implicit and never shown; there is no "individual" mode. `workspaces` is
//   already scoped to the active org by the layout, so its length IS the test.
//
//   WIDTH (MOTIR-2556): the row is one elastic line and the path is three things
//   that want it, so ancestors collapse from the left as it narrows —
//   the breadcrumb convention, and the only arrangement that MEASURES:
//
//     < md    the PROJECT alone. The ancestors are not lost: the drawer header
//             (this component at placement="drawer") carries `org › workspace`
//             at every width, one tap behind the hamburger.
//     md–xl   `org › project`, the org as its NAME.
//     ≥ xl    the full `org › workspace › project`.
//
//   ⚠️ AMENDED by MOTIR-2679: the org used to appear here as its MARK, with the
//   name `xl:inline`. `docs/decisions/entity-marks.md` §2 deletes that mark —
//   an organization cannot have one — and a tier whose only content WAS the mark
//   would have become a ghost button holding a chevron. The name now renders
//   from `md`: measured at +2px against the old mark form at 768px and +7px at
//   1024px, with zero row overflow at any band (MOTIR-2674).
//
// THE RULE FOR THE NEXT TIER (design § *The ladder*): the bar's path is closed
// at ONE tier below `md`, TWO from `md`, THREE from `xl`. A tier added to it is
// an `xl`-and-up tier by default; to appear earlier it must displace one, and
// the displaced one needs a drawn home — which is why the drawer header keeps
// the full ancestor path.
//
// The numbers behind that, measured in Chromium against the build's own CSS
// (design § *The measurement*): at `md` the labelled-at-`lg` right cluster
// leaves the left one ~220px and three tiers need ~330px, so the third tier
// cannot appear before `xl`. And the two-tier bar that ships today OVERFLOWS by
// 47px at 320px — the tier nav's assumed 68px floor is unreachable, because
// `OrgControl` and `WorkspaceSwitcher` cannot compress below 112px between
// them. The one-tier band is what closes that.
//
// THE TRUNCATION BUDGET (MOTIR-4897 · design § *The context path's truncation
// budget*). The ladder decides which tiers are PRESENT; it cannot decide how wide
// they are, because a name is data. So every tier is elastic — `min-w-0`, its
// name truncated inside its cap — and the ANCESTORS (`OrgControl`,
// `WorkspaceSwitcher`) carry `shrink-3` against the project's `shrink`, so they
// yield width first and the most specific tier stays the most legible. Before
// this the ancestors could not shrink at all: at `xl`, with names as long as a
// new tenant is given, the row overflowed and the project tier — last in it —
// passed UNDER the `flex-none` right cluster, visible and unclickable.
// ════════════════════════════════════════════════════════════════════════════

export interface ShellTierNavProps {
  activeOrg: OrgControlActiveOrg | null;
  orgs: OrganizationDTO[];
  workspaces: WorkspaceSummaryDTO[];
  activeWorkspaceId: string | null;
  /** True on a Motir cloud build — gates the org menu's "Billing & plans" row
   *  (Story 8.1.7). Resolved server-side and threaded down to OrgControl. */
  cloudBilling: boolean;
  /** Whether the account may create an organization (§4.5, resolved in the
   *  layout) — threaded to OrgControl, which offers "Create organization" on it
   *  alone (MOTIR-8779). */
  canCreateOrganization?: boolean;
  /**
   * WHICH host this instance renders in, and therefore which part of the path
   * it carries. `bar` (the default) is the full ladder above. `drawer` is the
   * ANCESTORS only — `org › workspace`, unconditionally, with no project tier:
   * the drawer is where the bar's below-`md` band sends them, so a project tier
   * here would be the second copy of a control that already has exactly one
   * host.
   */
  placement?: 'bar' | 'drawer';
  /** The active project — the path's last tier. Bar placement only. */
  activeProject?: ProjectDTO | null;
  /** Non-archived projects in the workspace (the switch targets). Bar only. */
  projects?: ProjectDTO[];
  /** Whether AI planning is configured — gates the switcher's "Plan a new
   *  project with AI" door. Bar only. */
  aiConfigured?: boolean;
  /** Whether the empty switcher offers "Create project" when there is no active
   *  project (MOTIR-6548). Bar only. */
  canCreateProject?: CreateProjectOffer;
}

/** The `›` between two tiers. `aria-hidden`: the path's meaning is carried by
 *  the tiers' own accessible names, and a screen reader announcing "single
 *  right-pointing angle quotation mark" between them is noise. */
function Separator({ className }: { className?: string }) {
  return (
    <span aria-hidden className={`text-(--el-text-faint) px-0.5 text-sm ${className ?? ''}`}>
      ›
    </span>
  );
}

export function ShellTierNav({
  activeOrg,
  orgs,
  workspaces,
  activeWorkspaceId,
  cloudBilling,
  canCreateOrganization = false,
  placement = 'bar',
  activeProject = null,
  projects = [],
  aiConfigured = false,
  canCreateProject = true,
}: ShellTierNavProps) {
  // The reveal test, shared with the settings entry points and the standalone
  // route's own 404 gate (MOTIR-3502 · `lib/workspaces/tierDisclosure.ts`). The
  // literal `>= 2` used to live here and was the only statement of the rule;
  // it now has three other readers that must agree with it.
  const showWorkspaceSwitcher = isWorkspaceTierRevealed(workspaces.length);
  // Who may CREATE a workspace (MOTIR-6312): an Owner or Admin of the active
  // org, or someone with no org at all (they create their own). Read off the
  // role this component is already handed — no second fetch.
  const canCreateWorkspace = !activeOrg || orgCan(activeOrg.role, 'manageWorkspaces');
  const orgControl = (
    <OrgControl
      activeOrg={activeOrg}
      orgs={orgs}
      cloudBilling={cloudBilling}
      workspaceTierRevealed={showWorkspaceSwitcher}
      canCreateOrganization={canCreateOrganization}
    />
  );
  const workspaceSwitcher = (
    <WorkspaceSwitcher
      workspaces={workspaces}
      activeWorkspaceId={activeWorkspaceId}
      canCreateWorkspace={canCreateWorkspace}
    />
  );

  // The drawer carries the ancestors, unconditionally and unchanged — this is
  // exactly the cluster that shipped before the project tier existed.
  if (placement === 'drawer') {
    return (
      <div className="flex min-w-0 items-center gap-1">
        {orgControl}
        {showWorkspaceSwitcher ? (
          <>
            <Separator />
            {workspaceSwitcher}
          </>
        ) : null}
      </div>
    );
  }

  // The bar. `display: contents` is what makes a whole tier — its separator
  // included — leave the flex row without nesting it in a box that would take
  // width of its own; the wrappers are layout-invisible above their breakpoint
  // and `display: none` below it.
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="hidden md:contents">{orgControl}</span>
      {showWorkspaceSwitcher ? (
        <span className="hidden xl:contents">
          <Separator />
          {workspaceSwitcher}
        </span>
      ) : null}
      <span className="hidden md:contents">
        <Separator />
      </span>
      <ProjectTier
        activeProject={activeProject}
        projects={projects}
        aiConfigured={aiConfigured}
        canCreateProject={canCreateProject}
        workspaceName={workspaces.find((w) => w.id === activeWorkspaceId)?.name}
      />
    </div>
  );
}
