# Apps — where a person finds and opens a built app in a regular project

**Design system.** Read `package.json` (depends on `@motir/design-system`, `workspace:*`) and
`app/globals.css` (imports `@motir/design-system/theme.css`): **both checks hold, so this is on Motir
Design.** The mock is drawn at the defaults the shipped settings mocks use: `warm-editorial` · `motir`
· `motir`, light theme, and is **rendered with `renderMock`** from the package's parts (`Button`,
`buttonVariants`, `Card`, `Pill`, `EmptyState`, `ErrorState`, `Spinner`). Tailwind is compiled over the
markup with the package's `theme.css`, so every colour, radius, padding and height in it is a token the
style and palette axes flip.

**Surface.** `hosted-apps.mock.html` (14 panels, cited below as **Panel N**). One new area, one new
surface; no mock draws a project settings room for built apps yet, so this is a full mock, not a delta.

**Drawn against.** The shipped project settings shell: `lib/settings/projectSettingsNav.ts` (the rail
registry; the rail in the mock is rendered from its real entries, with the Apps entry added),
`app/(authed)/settings/project/layout.tsx` (the area guards),
`app/(authed)/settings/project/production/page.tsx` (the room grammar: header, in-page loading,
not-found), `components/settings/SettingsPaneFrame.tsx` (the loading frame), and
`design/hosting/design-notes.md` § _Where it lives, and why it is its own room_ (the recorded way a
member-view hosting surface is added to the settings rail).

**Reads.** The published design of the build-directly progress and app page
(its notes and mock, at the commit it was published from: 66ebca887d9f): the labelled
internal-tool or MVP page, its header band and reserved slots, and the stopped states. This design
**withdraws one thing from it** and changes nothing else (see _What was replaced_).

**Revision 2026-12-21.** The lede and the empty-state line first said the apps were "built directly
from an idea". In a regular project that is untrue: these are simply the apps Motir hosts for the
project. The copy now says that, in English and Chinese; nothing else changed.

## Where it lives, and why it is its own room

A built app was reachable only per Motir repository: the Production room is selected by a repository
row and the way in crosses the project's repositories room. A person who built an app from an idea
should find it from Motir itself. An app here is simply **an app Motir hosts for the project**, however
it came to be (the room's copy never says it came from an idea, because in a regular project that is
not the point). So **Apps is its own project settings room**, listing every Motir-hosted app of the
project, with no repository picked and none named:

| Registry field   | Value                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | `apps`                                                                                                                                |
| `group`          | `general`, directly after `production`                                                                                                |
| `href`           | `/settings/project/apps`                                                                                                              |
| `icon`           | lucide `AppWindow` (a glyph no settings rail entry draws today)                                                                       |
| `labelKey`       | `nav.apps` → **Apps**                                                                                                                 |
| `viewPermission` | `project:browse` — every member who can browse the project sees the row and the list                                                  |
| hidden when      | the project is a build-directly project, or it holds no repository Motir hosts (the existing filter Environment and Production carry) |

The rail row is **the shipped settings rail rendered from the registry** (`SidebarNav` reads
`PROJECT_SETTINGS_NAV`), never bespoke navigation markup; the mock draws the rail from the registry's
real entries. A room is mounted by adding one entry, and the totality test pairs the new page with it.
The project settings area layout guards the page. Who may OPEN an app at its address is the app's own
access setting; this room lists running apps and links to their pages, and decides no access.

**The room belongs to a regular project only.** A build-directly project holds one app: it lands on that
app's page and reaches it from its own navigation (drawn by its own design), so it has **no Apps rail
entry** and the room's address answers the **Apps not-found state** (Panel 11). Most Apps rooms
therefore belong to a build-directly project that was turned into a regular one. **The use case on the
pill is derived by Motir from the idea; it is never asked** — no string on this surface asks whether an
app is an internal tool or an MVP.

## The entry path

**Settings rail → Apps rail entry → Apps room → an App row's Open app page control → that app's page in
Motir.** Panel 1 draws the whole path with its labels and positions: the rail with the entry active, the
list, the control focused on the first row, and — below, named and not redrawn — the app's page. The
app's page is the labelled internal-tool or MVP page of the published build-directly design; its band,
credit, expiry and stopped states and its reserved slots are drawn there and by their own designs.

## Elements (named once each)

- **Apps rail entry** — the Apps row in the project settings rail, directly after Production (Panels 1, 2).
- **Apps header** — the serif title **Apps** and a one-line lede (the shipped settings header markup).
- **Apps list** — the card holding one **App row** per app, as a semantic list, one page of rows at a time.
- **App row** — the app's name, the **Use-case pill** and the **Open app page control**, in that order,
  the control at the trailing edge.
- **Use-case pill** — the shipped `Pill`: _Internal tool_ (`severity="info"`) or _MVP_ (`tone="private"`),
  the mapping the build-directly design fixes. It reads as text; colour is never the only signal.
- **Open app page control** — the trailing secondary small button-styled link that opens the app's page
  in Motir. It is **identical** on an internal tool's row and on an MVP's row.
- **No apps yet state** — the shipped `EmptyState`: heading, one line, and the **Start from an idea action**.
- **Start from an idea action** — the empty state's primary button, opening the onboarding entrance,
  where an idea is described and the build-or-plan choice is made.
- **Show more apps control** — a secondary small button under the list that extends it by one page.
- **Apps loading skeleton** — the shipped settings pane skeleton in the list area, with a status line.
- **Apps read error state** — the shipped `ErrorState` with **Try again**.
- **Apps not-found state** — what the room's direct address answers for a project that is a
  build-directly project or holds no repository Motir hosts (the shipped settings not-found grammar).

**No App row carries the switch-to-plan control, the change request entry or the access setting.** All
three live on the app's page.

## Panels and states

| #   | State                                  | What it shows                                                                                                    |
| --- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1   | Entry path                             | Rail with Apps active after Production; the list; Open app page focused; the app's page named below, not redrawn |
| 2   | Access path, member                    | Rail for a member who can browse: Environment, Production, Apps — the same Apps room                             |
| 3   | No apps yet                            | Header, the empty state, **Start from an idea**; no rows, no Show more apps                                      |
| 4   | One app — an internal tool             | One row, pill _Internal tool_                                                                                    |
| 5   | One app — an MVP                       | One row, pill _MVP_; the same control                                                                            |
| 6   | Several apps                           | Both pills in one list, in the order the room's read returns                                                     |
| 7   | Many apps                              | A page of ten rows and **Show more apps** under the list                                                         |
| 8   | Many apps, last page                   | Every row, the control absent                                                                                    |
| 9   | Loading                                | Header paints first; skeleton in the list area; status line; no rows, no empty state                             |
| 10  | Read error                             | `ErrorState` with **Try again**, header kept; never the empty state                                              |
| 11  | Not found                              | Rail without Apps; the address answers the not-found state                                                       |
| 12  | Keyboard                               | The Open app page control is the row's only link; a visible focus ring                                           |
| 13  | Chinese — list                         | The room, rail entry, pills and control in zh, to check line lengths                                             |
| 14  | Chinese — empty, error, Show more apps | The three non-list states in zh                                                                                  |

The list never grows unbounded: it shows a page of rows and **Show more apps** extends it by one page,
the shape the shipped release-history list uses. The mock draws a page of ten; the page size is the
building story's to fix. On the last page the control is absent.

## Surface by state

| Surface                | No apps yet                   | One / several / many                                                              | Loading                           | Read error           | Not found (no entry)                     |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------- | --------------------------------- | -------------------- | ---------------------------------------- |
| Apps rail entry        | Present, active               | Present, active                                                                   | Present, active                   | Present, active      | Absent; no row to activate               |
| Apps header            | Drawn                         | Drawn                                                                             | Drawn first                       | Drawn                | Not drawn; the not-found state stands in |
| Apps list              | Not drawn                     | One card, one row per app                                                         | Not drawn; the skeleton stands in | Not drawn            | Not drawn                                |
| App row                | Not drawn                     | Name, pill, control                                                               | Not drawn                         | Not drawn            | Not drawn                                |
| Use-case pill          | Not drawn                     | _Internal tool_ or _MVP_                                                          | Not drawn                         | Not drawn            | Not drawn                                |
| Open app page control  | Not drawn                     | One per row, name in its accessible name                                          | Not drawn                         | Not drawn            | Not drawn                                |
| No apps yet state      | Drawn with Start from an idea | Not drawn                                                                         | Not drawn                         | Not drawn            | Not drawn                                |
| Show more apps control | Not drawn                     | Present while more apps exist; absent on the last page and with one or a few rows | Not drawn                         | Not drawn            | Not drawn                                |
| Apps loading skeleton  | Not drawn                     | Not drawn                                                                         | Drawn with a status line          | Not drawn            | Not drawn                                |
| Apps read error state  | Not drawn                     | Not drawn                                                                         | Not drawn                         | Drawn with Try again | Not drawn                                |
| Apps not-found state   | Not drawn                     | Not drawn                                                                         | Not drawn                         | Not drawn            | Drawn                                    |

## What was replaced

The published build-directly design placed an app's entry as **a row in the project's repositories
list** (its Panel 17), with per-row building, stopped and expired states. **That placement is
withdrawn by this design and is not built.** Progress, the stopped states and the expired tombstone stay
where that design and the expiry rules put them: the progress page, the app's page and the address.
**Nothing else of that design is redrawn or changed**, and the project's repositories room and the
Production room are neither removed nor reworded — the app now has a way to be reached that does not
pass through them.

## Excluded — drawn elsewhere

The app's page and its band, credit, expiry and stopped states; the structure panel and the
switch-to-plan control; the change request panel and the access setting; the expired tombstone;
generation progress and the failed and no-credit states. The room lists **running** apps: an app still
generating, failed, stopped or expired is not a row here.

## Copy (message keys under `settings.apps`)

| Key                  | English                                               | 中文                                   |
| -------------------- | ----------------------------------------------------- | -------------------------------------- |
| `nav.apps` / `title` | Apps                                                  | 应用                                   |
| `lede`               | The apps Motir hosts for this project.                | Motir 为此项目托管的应用。             |
| `pill.internal`      | Internal tool                                         | 内部工具                               |
| `pill.mvp`           | MVP                                                   | MVP                                    |
| `row.open`           | Open app page                                         | 打开应用页                             |
| `row.openAria`       | Open app page for {name}                              | 打开{name}的应用页                     |
| `list.label`         | Apps                                                  | 应用                                   |
| `empty.title`        | No apps yet                                           | 还没有应用                             |
| `empty.body`         | An app Motir hosts for this project will appear here. | Motir 为此项目托管的应用会出现在这里。 |
| `empty.action`       | Start from an idea                                    | 从想法开始                             |
| `error.title`        | We couldn’t load your apps                            | 无法加载应用                           |
| `error.body`         | Nothing was changed. Try again in a moment.           | 没有任何改动。请稍后再试。             |
| `error.retry`        | Try again                                             | 重试                                   |
| `showMore`           | Show more apps                                        | 显示更多应用                           |
| `loading.status`     | Loading apps…                                         | 正在加载应用…                          |
| `notFound.title`     | Page not found                                        | 找不到页面                             |
| `notFound.body`      | This settings page is not available for this project. | 此项目没有这个设置页。                 |
| `notFound.back`      | Back to project settings                              | 返回项目设置                           |

The room's strings land in `messages/en.json` and `messages/zh.json` together. No drawn string, in
English or Chinese, names a repository or a retired word for an early build. The word "repository"
appears on a drawn rail only on the unrelated shipped Repositories row of an administrator's rail,
which this design does not touch; the Apps entry, the room and its entry path never use it.

## Tokens and parts, element by element

| Element                | Part / markup                                  | Colour (`--el-*`)                                                    | Shape                                                                          |
| ---------------------- | ---------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Rail row               | product-local (SidebarNav's settings row)      | text `--el-text-secondary`; active `--el-surface` fill + `--el-text` | `--radius-control`, `px-(--spacing-control-x-8)`, `py-(--spacing-control-y-4)` |
| Page title / lede      | shipped settings header markup                 | `--el-text` / `--el-text-secondary`                                  | —                                                                              |
| Apps list              | `Card` holding a `<ul>`                        | package; row rules `--el-border-soft`                                | package; row `py-(--spacing-control-y-8)`                                      |
| App name               | text                                           | `--el-text`                                                          | —                                                                              |
| Use-case pill          | `Pill severity="info"` / `Pill tone="private"` | package                                                              | `--radius-badge`                                                               |
| Open app page control  | link carrying `buttonVariants` secondary small | package                                                              | package                                                                        |
| Show more apps control | `Button variant="secondary" size="sm"`         | package                                                              | package                                                                        |
| Empty state            | `EmptyState` with a primary `Button`           | package                                                              | package                                                                        |
| Read error             | `ErrorState`                                   | package                                                              | package                                                                        |
| Loading                | `Spinner` + skeleton bars                      | bars `--el-muted`                                                    | `--radius-control`, `--radius-badge`, `--radius-btn`                           |
| Not found              | `EmptyState` with a secondary `Button`         | package                                                              | package                                                                        |

Every caption and lede sits in `--el-text-secondary`, which clears AA on the page and on every surface;
`--el-text-muted` and `--el-text-faint` are not used, and `--el-danger-text` is not used.

**Parts the package lacks.** None proposed for `@motir/design-system`. Product-local: the settings rail
row (already shipped) and the app row (a composition of text, `Pill` and a button-styled link).

## Accessibility contract

- **List.** The apps are a semantic list (`<ul>` labelled _Apps_), one item per app.
- **Pill.** The use case reads as text — _Internal tool_ or _MVP_ — never as colour alone.
- **Control.** The **Open app page control** is the row's only link; the row is not one big link. Its
  accessible name includes the app's name (_Open app page for Studio bookings_), so two rows never offer
  two identically named controls. Focus is visible (Panel 12).
- **Loading and error.** The loading status line is `role="status"` and the list container is
  `aria-busy`; the error state is `role="alert"`; neither renders as the empty state.
- **Motion.** Nothing animates under reduced motion; the skeleton does not pulse.
- **Entry.** The rail entry carries `aria-current="page"` when active.

## What comparable builders do, and what this design takes and leaves

Lovable's dashboard documentation (Dashboard overview, docs.lovable.dev/introduction/dashboard-overview,
read December 2026) records that a person's projects appear as a list and that **Show more** extends the
list when more match. This design takes the Show more control for the many-apps state and leaves out the
card grid and any filter: the requirement asks for a list of apps with a use-case label and a control
that opens the app's page, and the shipped settings rooms draw rows in a card.

## Assumptions

- The hosted-apps surface is a new project settings room named Apps, directly after Production, because
  that is how a member-view hosting surface is added to the settings rail today; it needs one registry entry.
- The room lists the project's running built apps; one still generating, failed, stopped or expired is
  not listed here.
- The room is visible to any member who can browse the project and hidden in a build-directly project
  and when the project holds no repository Motir hosts.
- The control opens the app's page in Motir, not the running app at its address; opening the running app
  stays an action of the page.
- The many-apps state uses Show more over a page of rows, not a grid, search or filters.
- The empty state's action opens the onboarding entrance.
- A row carries no per-app state pill (building, stopped, expired): the list is of running apps.
- The icon is `AppWindow`; the settings path is `/settings/project/apps`; the app page's own route is
  left to the surface that builds it.

## Out of scope here

Any code; the page size of the list; any value or wording owned by the expiry rules. This design hands
on to the surface that builds the room, which claims the element names above, and to the designs inside
the app's page, which take the app's entry from here.
