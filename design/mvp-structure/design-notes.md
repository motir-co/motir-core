# MVP structure panel: entities and screens linked to plan cards, and the switch to a plan (`design/mvp-structure/`)

**Design system check.** Read `package.json` (`"@motir/design-system": "workspace:*"`) and `app/globals.css`
(`@import '@motir/design-system/theme.css'`). Both hold, so this is **on Motir Design**. Installed version
`0.25.0` (`packages/design-system/package.json`), which exports `@motir/design-system/mock`, so the mock is built
with `renderMock` from the package's real parts. The project's own axes are read from `app/layout.tsx`
(`data-style` / `data-palette` / `data-type` from the applied appearance): the mock draws at the defaults
(`warm-editorial` · `motir` · `motir`). The board is full width.

**Asset files (two):** `design-notes.md` (this file) and `mvp-structure-panel.mock.html`. No image export and no
drawing-tool source.

## What this surface is

The **structure panel** of an **MVP**: a side drawer opened from the labelled MVP page. It lists what the
generator produced (entities and screens) and, per row, the plan card that row maps back to. It also carries the
**switch-to-plan control**, which moves the person from the MVP to the plan path on the same starter.

It exists for an **MVP only**. An internal tool is kept and changed by asking, never switched to a plan, so neither
the panel entry nor the control is offered on an internal tool's page.

**Requirement lines this design answers.** The settled requirement is the build-directly epic's two use cases:

| Line                                                                                                       | Behaviour it settles                                                                                                                 | Where it is drawn                                     |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| **D4** — two use cases, internal tool and MVP; an MVP can switch to the plan path, an internal tool cannot | The panel and the control exist on an MVP only; the control moves the MVP to the plan path on the same starter and Motir repository  | Panels 1, 6, 8                                        |
| **D4** — an MVP's entities and screens map back to plan cards (the handoff)                                | One row per generated entity and screen, each with a link chip to its plan card                                                      | Panels 2, 3, 4, 7                                     |
| **R6** — the retired name for an MVP is gone                                                               | Every string says **MVP** or **internal tool**; the retired name appears nowhere in the drawn copy                                   | All panels                                            |
| **R6** — expiry only for an anonymous or free MVP                                                          | The panel is unreachable once an anonymous or free MVP has expired; a paid MVP never expires. The expired state is an exclusion here | Panel 9, and the anonymous disabled reason in panel 6 |

## Entry path (drawn in panel 1)

The labelled MVP page's header band has a **switch-to-plan slot** (placed by the labelled-page design; this design
fills it and does not redraw the band). The slot holds, left to right:

1. **What was built** (secondary small button, a list-tree glyph, with the count of entities and screens). It opens
   the structure panel as a side drawer over the page, 480px wide on a desktop, a full-height sheet on a phone.
2. **Make a plan for this project** (the switch control, primary small button).

The switch control is **mirrored at the top of the open panel**, in the same state, so the person can act without
closing it. Closing the drawer (the close button, or Escape) returns to the running MVP. On an internal tool the
slot is absent (panel 8).

## The row

One list row per generated entity or screen, grouped under an **Entities** and a **Screens** group header (a
count pill, collapsible).

| Element                                            | Shipped part                                                                                                            | Token roles                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Row box                                            | a `<li>` with the control row padding                                                                                   | `px-(--spacing-control-x-12) py-(--spacing-control-y-8)`, divider `--el-border-soft` |
| Kind glyph                                         | `lucide` `Database` (entity) / `AppWindow` (screen), decorative                                                         | `--el-text-secondary`                                                                |
| Name                                               | text                                                                                                                    | `--el-text`, `font-medium`                                                           |
| Meta: field count (entity) or route (screen, mono) | text                                                                                                                    | `--el-text-secondary`                                                                |
| Plan-card link chip                                | the shipped `.wi-chip` of `WorkItemRefChip` (type icon, mono key, title, status dot), reused as is; opens the plan card | `--el-border`, `--el-surface-soft`, `--el-link` key, `--radius-control`              |
| **Linked** marker                                  | `Pill severity="success"` with a check glyph                                                                            | mint tint, `--el-text-strong`                                                        |
| **Card changed** marker                            | `Pill severity="warning"` with an alert glyph; the chip's border turns dashed                                           | peach tint, `--el-text-strong`                                                       |
| **Not planned yet**                                | text, no link, no marker                                                                                                | `--el-text-secondary`                                                                |

The plan-card chip is the product's existing work-item chip (`design/work-items/internal-links.mock.html`). It is
cited and reused, not redrawn as a new table style.

## States

| State                                 | Panel | What is drawn                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Populated                             | 2     | Every row links to its plan card, each with **Linked**; the control reads **Open plan**                                                                                                                                                                                                                       |
| Row with no card yet                  | 3     | **Not planned yet**, no link. Two shapes: before any plan (all rows, control default), and after a plan for a row generated later (control stays **Open plan**)                                                                                                                                               |
| Row whose card was removed or changed | 4     | Dashed chip plus **Card changed**; the footer counts the rows that no longer match                                                                                                                                                                                                                            |
| Empty, generation running             | 5     | `EmptyState` "Nothing built yet"; rows appear as the generator writes them                                                                                                                                                                                                                                    |
| Empty, generation failed              | 5     | `EmptyState` "Nothing to show: the build did not finish", with **See what happened**, which hands off to the failed state drawn by the labelled-page design (not redrawn)                                                                                                                                     |
| Loading                               | 5     | Skeleton rows (`--el-muted`), `aria-busy`                                                                                                                                                                                                                                                                     |
| Error                                 | 5     | `ErrorState` with **Try again**; nothing was changed                                                                                                                                                                                                                                                          |
| Not offered on an internal tool       | 8     | The band with neither the panel entry nor the control                                                                                                                                                                                                                                                         |
| Expired                               | 9     | Exclusion only; the panel is unreachable                                                                                                                                                                                                                                                                      |
| Many rows                             | 7     | 14 entities and 26 screens: header, control and filter stay fixed, the list scrolls (`max-h`), groups show their first rows plus **Show N more**, a group can be collapsed and still reports how many of its rows need attention; a `Segmented` filter (All / Not planned / Changed) and a find box narrow it |

## The switch-to-plan control (panel 6)

| State               | Shown                                                                                                                                                                                                                                                                                  | Notes                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Default             | **Make a plan for this project** (primary) and **What changes** (ghost). The click-open explanation lists: same starter, same Motir repository, the real planning path (review and approve), the setup step switches the pipeline on, the MVP keeps running, rows then gain plan cards | Opens on click, never on hover. Escape or a second click closes it |
| In progress         | Primary button in its loading state, **Starting the plan…**, with a line saying the person can leave                                                                                                                                                                                   | The control is not clickable; the list stays readable              |
| Done                | **Open plan** (secondary, arrow-out glyph) and a **Plan ready** pill                                                                                                                                                                                                                   | Every row now links to a card                                      |
| Failed to start     | Danger-bordered notice on `--el-danger-surface`, ink `--el-text`, glyph `--el-danger-on-surface`: nothing changed, no credit used; **Try again**                                                                                                                                       |                                                                    |
| Disabled, no credit | Disabled button, lock glyph, "No credit left", and **Top up credit**                                                                                                                                                                                                                   | Credit facts come from the metering gateway; the MVP keeps running |
| Disabled, anonymous | Disabled button, lock glyph, "Sign in to make a plan" and what signing in changes: a plan needs a project, and a signed-in MVP no longer expires and no longer carries the anonymous lower caps. **Sign in** button                                                                    | R6: expiry and the lower caps are anonymous or free only           |

`--el-danger-text` is not used anywhere (it is ink for a danger fill only).

## Access (panels 1b and 1c)

**Where the labelled MVP page is.** It is a page of the Motir app, in the authed shell under the project, at
`/builds/<build>`, with the breadcrumb **Project settings › Repositories › the build's name** (panel 1 draws the
address bar, breadcrumb and heading above the band). It is a proposed address, chosen here because the
labelled-page design places the page in the authed content region and in the Repositories list but names no route;
a build is not an admin settings page, so it lives outside the admin-guarded settings area and any member can open
it. The building story owns the final route and keeps the `?panel=structure` convention below.

**Address.** The panel has no page of its own. Its address is the labelled page's address plus `?panel=structure`, so
reload, back and a shared link reopen it, and closing the drawer removes the parameter. On an internal tool the
parameter is ignored.

**Routes in.** Every route ends on the labelled MVP page, then one click on **What was built**: (1) the build's row in
the project's repositories list (**Open MVP**; **Watch progress** while it is still generating, when the panel is not
reachable); (2) **Open MVP** on the completed progress state. A plan card never leads into the panel; the row's chip
leads out to the card.

**Who.** Opening the panel needs only what opening the labelled page needs; using the switch needs the right to
create a plan in the project. The running MVP is public by address and is not governed here.

| Who                                                  | Panel                                                                    | Switch                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------ |
| Owner or admin of the project                        | Opens                                                                    | Offered, any state                               |
| Other member                                         | Opens, readable                                                          | Disabled: only owners and admins can make a plan |
| Anonymous person who built it (same browser session) | Opens                                                                    | Disabled: sign in first                          |
| Signed-out visitor with a copied address             | Not shown; after signing in as a member it reopens at `?panel=structure` | Not shown                                        |
| Signed in, not a member                              | Not shown, no row read; the page's own no-access state answers           | Not shown                                        |
| Anyone, on an internal tool                          | Not offered                                                              | Not offered                                      |

## Scope notes

- **Nothing of the labelled page is redrawn.** Panel 1 and panel 8 outline the band in dashed boxes labelled with
  what the labelled-page design draws; only the switch-to-plan slot is drawn in full. The internal tool's change
  request and access controls are named as outlines and belong to their own design.
- How the mapping between a row and a card is stored is not decided here; the design only shows the result.
- The generation progress, credit against budget, no-credit and failed generation states, and the expired page are
  the labelled-page design's, and are not drawn.

## Ink and tokens

Every colour is an `--el-*` token or comes from a shipped part; shape is the element-semantic shape tokens. Captions
use `--el-text-secondary` (never `--el-text-muted` or `--el-text-faint` on a tinted surface). The CSS the chip needs
(`components/ui/markdown-editor.css`) is inlined into the mock, pruned to the rules the board matches.

## Parts the package lacks

- **Structure panel / drawer shell:** _product-local component_. The package has `Card`, `Modal` and `Popover`, but no
  side drawer; the panel composes `Card` as the drawer body, and the build follows the product's existing drawer
  pattern (`SidebarDrawer`).
- **Plan-card link chip:** _product-local component_ already shipped (`WorkItemRefChip`).
