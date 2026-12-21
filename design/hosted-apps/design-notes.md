# Hosted apps — a built app's own place in Motir

**Design system.** Read `package.json` (depends on `@motir/design-system`, `workspace:*`) and
`app/globals.css` (imports `@motir/design-system/theme.css`): **both checks hold, so this is on Motir
Design.** The mock is drawn at the defaults the shipped settings mocks use: `warm-editorial` · `motir` ·
`motir`, light theme. It is **rendered with `renderMock`** from `@motir/design-system/mock`, over the
shipped parts (`Button`, `Card`, `Pill`, `EmptyState`, `ErrorState`), the shipped settings pane skeleton
(`components/settings/SettingsPaneFrame.tsx`) and the **real** `SidebarNav` rail. Every colour, radius,
padding and height is a token the style and palette axes flip.

**Surface.** `hosted-apps.mock.html` (14 panels) — the **Apps** room of project settings. A new area and a
new surface: no earlier mock draws it, so this is a full mock, not a delta.

**What it replaces.** The done design of the labelled internal-tool or MVP page and its generation
progress (published as MOTIR-8369) placed the app's entry as a row in the project's repositories list (its
Panel 17, with per-row building, stopped and expired states). **That one entry placement is withdrawn by
this design and is not built.** Nothing else of that design is redrawn or changed: the app's page, its band,
credit, expiry and the stopped states stay as it fixed them. The repositories room and the Production room
are neither removed nor reworded.

**Drawn against** (composed, not redrawn):

- the settings rail registry — `lib/settings/projectSettingsNav.ts` — and the rail that renders it,
  `app/(authed)/_components/SidebarNav.tsx`; the area layout `app/(authed)/settings/project/layout.tsx`;
- the Production room's grammar (`design/hosting/design-notes.md`, § _Where it lives, and why it is its own
  room_): a centred `max-w-[46rem]` column, a serif title and lede, in-page loading, a room-level
  not-found;
- the shipped long-list pattern (a page of rows, a **Show more** control under it, no control on the last
  page), the same shape the release-history list uses;
- the hide-or-disable rule of `design/projects/design-notes.md` § _Amendment 2026-08-08_: hide an entry
  point the actor cannot use, guard the destination.

## Where it lives, and why it is its own room

A hosted app was reachable only per repository: the Production room is picked by a repository row and the way
in crosses the Repositories room. A person who built an internal tool or an MVP from an idea should not have
to know a repository exists. So — exactly as Environment and Production were added — the surface is **its own
project settings room**, listing every built app of the project, with nothing picked and nothing named:

| Registry field   | Value                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `id`             | `apps`                                                                                            |
| `group`          | `general`, directly after `production`                                                            |
| `href`           | `/settings/project/apps`                                                                          |
| `icon`           | lucide `AppWindow` (a glyph no settings rail entry draws today)                                   |
| `labelKey`       | `nav.apps` → **Apps**                                                                             |
| `viewPermission` | `project:browse` — every member who can browse the project sees the row and the list              |
| hidden when      | the project holds no repository Motir hosts — the filter Environment and Production already carry |

**The rail row is the shipped settings rail rendered from the registry, not bespoke nav markup**: one typed
entry in `PROJECT_SETTINGS_NAV`, and the registry's totality test pairs the new settings page with exactly
that one entry. The project settings area layout guards the page. **Who may OPEN an app at its address is that
app's own access setting**; this room lists the project's running apps and links to their pages, and decides
no access.

## The entry path

Project settings rail → **Apps rail entry** (after Production) → Apps room → an **App row**'s **Open app page
control** → the app's page in Motir: the labelled internal-tool or MVP page of the done design, whose
reserved slots are filled by their own design cards. Panel 1 draws the whole path with the rail lit and the
transition into the app's page named and **not redrawn**. The path never passes through a list of code
locations.

## Elements (named once each)

- **Apps rail entry** — the Apps row in the project settings rail, directly after Production (panels 1, 2).
- **Apps header** — the serif title **Apps** and a one-line lede.
- **Apps list** — the `Card` holding one **App row** per app, one page of rows at a time; a semantic list.
- **App row** — the app's name, the **Use-case pill** and the **Open app page control**.
- **Use-case pill** — the shipped `Pill`: _Internal tool_ (`severity="info"`) or _MVP_ (`tone="private"`).
- **Open app page control** — the trailing secondary `Button`, rendered as a link, that opens that app's page
  in Motir. The only link in the row.
- **No apps yet state** — the shipped `EmptyState` with its heading, one line of body and the action.
- **Start from an idea action** — the empty state's primary `Button`, opening the onboarding entrance where an
  idea is described and the build-or-plan choice is made.
- **Show more apps control** — the secondary `Button` under the list that extends it by one page.
- **Apps loading skeleton** — the shipped settings pane skeleton in the list area.
- **Apps read error state** — the shipped `ErrorState` with **Try again**.
- **Apps not-found state** — what the room's direct address answers for a project with no repository Motir
  hosts: the shipped settings not-found grammar (the header, then a `Card` holding an `EmptyState`).

**One row for both use cases.** An internal tool and an MVP get the same App row and the same Open app page
control; only the pill differs (panels 3, 4). **No App row carries the switch-to-plan control, the change
request entry or the access setting — all three live on the app's page.**

## Panels

| #   | Panel                  | What it shows                                                                                     |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Entry path             | Rail with Apps active → the room → an Open app page control → the app's page (named, not redrawn) |
| 2   | Rail row               | Apps after Production: inactive while Production is open, active in the Apps room                 |
| 3   | One app, internal tool | One App row, pill _Internal tool_                                                                 |
| 4   | One app, MVP           | The same row, pill _MVP_; the control is identical                                                |
| 5   | Several apps           | Both pills in one list; each control's accessible name carries its app                            |
| 6   | Many apps              | A page of ten rows and **Show more apps** under the list                                          |
| 7   | Many apps, last page   | Every row loaded; the control is absent                                                           |
| 8   | No apps yet            | The empty state with **Start from an idea**; no rows, no Show more                                |
| 9   | Loading                | Header first; a status line and the skeleton; no rows and no empty state                          |
| 10  | Read error             | The error state with **Try again**; the header stays; never the empty state                       |
| 11  | Hidden and not-found   | The rail without the Apps row; the direct address answers the not-found state                     |
| 12  | Keyboard and focus     | Focus ring on the first control; tab order stated                                                 |
| 13  | Chinese copy           | The rail entry, room, pills, empty, error, Show more and not-found in zh                          |
| 14  | Stated exclusions      | What lives on the app's page, listed                                                              |

The rail in the mock is a member's: a project holding an app Motir hosts shows Apps to everyone who can
browse it. An administrator's rail carries more rows above, unchanged.

## Surface by state

| State                    | Header | Rail row     | List area                          | Control(s)                       |
| ------------------------ | ------ | ------------ | ---------------------------------- | -------------------------------- |
| No apps yet              | shown  | Apps, active | No apps yet state                  | Start from an idea               |
| One app, internal tool   | shown  | Apps, active | one App row, pill _Internal tool_  | Open app page                    |
| One app, MVP             | shown  | Apps, active | one App row, pill _MVP_            | Open app page                    |
| Several apps             | shown  | Apps, active | rows in the order the read returns | Open app page per row            |
| Many apps                | shown  | Apps, active | a page of ten rows                 | Open app page per row, Show more |
| Many apps, last page     | shown  | Apps, active | every row                          | Open app page per row            |
| Loading                  | shown  | Apps, active | status line and skeleton, no rows  | none                             |
| Read error               | shown  | Apps, active | error state, never the empty state | Try again                        |
| Entry hidden / not-found | shown  | no Apps row  | Apps not-found state               | none                             |
| Keyboard and focus       | shown  | Apps, active | rows; first control ringed         | Open app page, Show more         |
| Chinese copy             | shown  | 应用, active | as above, in zh                    | as above, in zh                  |

## Copy (en and zh)

| Key                     | en                                                                               | zh                                                 |
| ----------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------- |
| `nav.apps` / room title | Apps                                                                             | 应用                                               |
| `lede`                  | The internal tools and MVPs you built directly from an idea.                     | 你从想法直接构建的内部工具和 MVP。                 |
| `pill.internal`         | Internal tool                                                                    | 内部工具                                           |
| `pill.mvp`              | MVP                                                                              | MVP                                                |
| `row.open`              | Open app page                                                                    | 打开应用页                                         |
| `row.open.aria`         | Open app page for {name}                                                         | 打开{name}的应用页                                 |
| `empty.title`           | No apps yet                                                                      | 还没有应用                                         |
| `empty.body`            | Build an internal tool or an MVP directly from an idea, and it will appear here. | 从一个想法直接构建内部工具或 MVP，它会出现在这里。 |
| `empty.action`          | Start from an idea                                                               | 从想法开始                                         |
| `error.title`           | We couldn’t load your apps                                                       | 无法加载应用                                       |
| `error.body`            | Something went wrong while reading your apps. Your apps are unchanged.           | 读取应用时出了问题。你的应用没有变化。             |
| `error.retry`           | Try again                                                                        | 重试                                               |
| `showMore`              | Show more apps                                                                   | 显示更多应用                                       |
| `loading.status`        | Loading apps…                                                                    | 正在加载应用…                                      |
| `notFound`              | This settings page is not available for this project.                            | 此项目没有这个设置页。                             |

The strings land in `messages/en.json` and `messages/zh.json` together. No drawn string, in en or zh, names a
code location, and none uses the retired word for these apps. The page size (ten in the mock) is the building
story's to fix.

## Tokens and primitives

| Element            | Part                              | Colour                                                                                | Shape                                                                      |
| ------------------ | --------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Rail row           | shipped `SidebarNav` (registry)   | text `--el-text-secondary`; active `--el-sidebar-item-bg-active`                      | `--radius-control`, `px-(--spacing-control-x)`, `py-(--spacing-control-y)` |
| Apps header        | product-local (as Production's)   | title `--el-text`, lede `--el-text-secondary`                                         | —                                                                          |
| Apps list          | `Card`                            | `--el-border`, row dividers `--el-border-soft`                                        | `--radius-card`, `px-(--spacing-card-padding)`                             |
| Use-case pill      | `Pill`                            | `info` → `--el-tint-sky`; `private` → `--el-privacy-private`; text `--el-text-strong` | `--radius-badge`                                                           |
| Open app page      | `buttonVariants` secondary, small | text `--el-text`, border `--el-button-border`                                         | `--radius-btn`, `--height-btn-sm`                                          |
| Show more apps     | `Button` secondary                | as above                                                                              | `--radius-btn`, `--height-btn-md`                                          |
| No apps yet        | `EmptyState`                      | icon `--el-icon-muted`                                                                | `--radius-card`                                                            |
| Start from an idea | `buttonVariants` primary          | `--el-accent` / `--el-accent-text`                                                    | `--radius-btn`                                                             |
| Read error         | `ErrorState`                      | danger glyph from the part                                                            | `--radius-card`                                                            |
| Loading            | `SettingsPaneFrame`               | `--el-muted` blocks                                                                   | `--radius-control`                                                         |

Colour is `--el-*` only and shape is the element-semantic shape tokens only; no raw colour values. **Parts the
package lacks:** none — the app-page stub in panel 1 is a dashed placeholder drawn from tokens, standing in
for a page this design does not draw.

## Accessibility

The list is a semantic list with one item per app. The **Use-case pill** reads as text (_Internal tool_ /
_MVP_), never colour alone. The **Open app page control** is the row's only link, and its accessible name
includes the app's name, so two rows never offer two identically named controls. Focus is visible (panel 12).
Loading is announced as a status (`role="status"`) and the read error as an alert (`role="alert"`). Nothing
animates under reduced motion.

## Why a list with Show more, not a grid

Lovable's dashboard documentation (Dashboard overview, docs.lovable.dev/introduction/dashboard-overview, read
December 2026) records that a person's projects appear as a list and that **Show more** extends the list when
more match. The design takes the Show more control for the many-apps state and leaves the card grid and any
filter out: the requirement asks for a list of apps with a use-case label and a control that opens the app's
page, and the shipped settings rooms draw rows in a card.

## Excluded — not drawn here

The app's page and its band, credit, expiry and stopped states; the structure panel and the switch-to-plan
control; the change request panel and the access setting; the expired tombstone; generation progress and the
failed and no-credit states. Each is owned by the done design, a sibling design, or the expiry story.

## Assumptions

- The room lists running apps; one still generating, failed, stopped or expired is not listed here.
- The control opens the app's page in Motir, not the running app at its address; opening the running app stays
  the page's own action.
- The room's address is `/settings/project/apps`; the app page's own route is left to the story that builds it.
- The row carries no per-app state pill; those states belong to the done design and the expiry story.

## Requirement lines this came from

A person reaches their running app from Motir itself, never through the project's repositories list or a
repository page; one row per app with a use-case label and a control that opens its page; the same control for
both use cases; the row offers no switch-to-plan, change request or access control.
