# Pages — design notes

**Story MOTIR-5752 · design subtask MOTIR-7271.** The project's **Pages** section: a primary rail row,
the `/pages` index with **New page**, and the page at its own address, `/pages/<id>`, in every state
the story ships — fresh, being written, saved / saving / offline, refused as too large, read-only,
loading and not found.

| Surface                     | Asset                               | States | Gates                                                  |
| --------------------------- | ----------------------------------- | ------ | ------------------------------------------------------ |
| The rail row and index      | `pages.mock.html`                   | 1–5    | MOTIR-7300 (section, rail row, ⌘K, index, New page)    |
| The page at its address     | `page.mock.html`                    | 6–12   | MOTIR-7275 (editor, toolbar, indicator), MOTIR-7280    |
| A page’s history            | `page--history.mock.html`           | 1–14   | MOTIR-5754 (History control, panel, compare, restore)  |
| The Linked work items strip | `page--linked-work-items.mock.html` | 1–12   | MOTIR-9200 (the strip), MOTIR-9202 (E2E + clip)        |
| Search from the page tree   | `pages--tree--search.mock.html`     | 1–10   | the page-search build (box, hit list, states)          |
| A page’s discussion         | `page--discussion.mock.html`        | 1–15   | MOTIR-10866 (control, panel, threads, resolve)         |
| Commenting on a passage     | `page--passage-comments.mock.html`  | 1–25   | MOTIR-10867 (action, composer, wash, quote, arrival)   |
| Archiving from the tree     | `pages--archive.mock.html`          | 1–5    | MOTIR-7423 (Archive… entry, confirm, Undo toast)       |
| An archived page            | `page--archived.mock.html`          | 1–7    | MOTIR-7423 (⋯ menu, banner, read-only, delete confirm) |
| The archived pages list     | `pages--archived-list.mock.html`    | 1–7    | MOTIR-7424 (`/pages/archived`, restore, delete)        |
| Mention a work item         | `page--work-item-mention.mock.html` | 1–5    | MOTIR-7568 (picker, toolbar button, chip)              |
| The page’s ⋯ menu           | `page--actions-menu.mock.html`      | 1–12   | MOTIR-13838 (Move to…, Delete… on a live page)         |
| Saving with a Save button   | `page--save-button.mock.html`       | 1–16   | MOTIR-13942 (Save, leave question, held actions)       |

## ⚠️ This is a REDRAW, and it follows a refusal

The first version of this card put **New page** in the `/items` toolbar and page rows in the work-item
tree. **Yue refused it on 2026-10-02**: _"wrong design, pages should not be in /items, it should have
its own page"_, then clarified: _"page will have its own nav item in the sidebar, but pages and items
share the same folder system — that's the same 'tree' about. but we don't need to show them in the
same tree yet"_.

So, binding on everything below and on the cards it gates:

- **Nothing is added to `/items`.** No toolbar button, no page rows, no filter. The work-item tree is
  untouched by this story.
- **Pages have their own section**: a primary rail row and their own index.
- **Pages and work items share the project's folder system** (a page can be filed in a folder,
  `page.folder_id`), but showing them in one tree is the next story, **MOTIR-5753**. Here a page is
  reached from the flat `/pages` index or by its address.

The area is new (`design/pages/` did not exist), so these are full mocks, not delta mocks.

## Conventions both assets follow

- **Colour** is `--el-*` only; **shape** is the element shape tokens (`--radius-*`, `--spacing-*`,
  `--height-*`, `--shadow-*`). The token block is copied from `packages/design-system/theme.css` and
  the Tier-3 layer is declared on every `[data-theme]` scope, so a nested dark board really is dark.
- **Ink.** Every secondary line is `--el-text-secondary` (AA on every surface in both themes).
  `--el-text-muted` appears only as placeholder ink directly on the white page (the title placeholder
  and the body placeholder). `--el-text-faint` is not used.
- **Every state is drawn in light and dark.** zh boards: panel 1 (dark), 2 (dark), 3 (light, viewer),
  6, 7, 8, 9 and 12 (dark).
- **Page content is the writer's and is never translated** — a zh board shows English page titles
  beside zh chrome, and the index carries one page titled in Chinese.
- **The rail** is `components/ui/Sidebar`'s expanded row grammar in `SidebarNav.tsx`'s real order.
  Panel 1 draws all fifteen rows; every other board draws the first five and an elided line.

---

## The ACCESS PATH (state 1)

### Position — directly after Work Items

The primary section becomes: Workbench · Work Items · **Pages** · Ready · Runs · My agents · Boards ·
Roadmap · Plans · Backlog · Dashboard · Triage · Reports · Approval records · Codebase.

- **Work Items are the work; Pages are what is written about it.** They are the only two surfaces that
  will share the project's folder system (MOTIR-5753 puts them in one tree), so they sit together.
- **It sits above the run surfaces, not among them.** Ready → Runs → My agents is a sequence ("Ready is
  where you dispatch, Runs is where you watch", then your own agents). Putting Pages anywhere inside it
  would break a run of rows that reads as one flow.
- **It is a primary row** because every top-level project view is one — the convention
  `SidebarNav.tsx` records in a comment on each row, and the one `design/runs/design-notes.md` §
  "The ACCESS PATH" applied to Runs.
- `tests/components/SidebarNav-primary-order.test.tsx` asserts the order; MOTIR-7300 updates it.

### Glyph — `NotebookText`

- **Unused anywhere in the app** (`git grep NotebookText` finds nothing).
- **Not `FileText`**, the obvious first choice: it is already the **`content` work-item type** glyph
  (`lib/issues/workItemTypeMeta.ts`) and the plan-page destination tag
  (`components/planning/PlanDestinationTag.tsx`). Once pages and work items share one tree, a page row
  drawn with the content-type glyph would read as a content-type work item.
- **Not a peer's glyph**: House (Workbench), CircleDot (Work Items), CirclePlay (Ready), Waypoints
  (Runs), SquareTerminal (My agents), Columns3 (Boards), Map (Roadmap), Sparkles (Plans), LayoutList
  (Backlog), LayoutDashboard (Dashboard), Inbox (Triage), BarChart3 (Reports), Stamp (Approval
  records), Code (Codebase), History (Resume onboarding), Settings. **Not `BookOpen`** — the Help
  menu's Docs. **Not `NotebookPen`** — the AI planning settings use it.
- The row comment MOTIR-7300 writes should say all of this, the way every peer's comment does.

### The nav-access row

`lib/settings/projectNavAccess.ts` gains:

```ts
{
  href: '/pages',
  requires: 'page:view',
  evidence:
    'MOTIR-7277: every `pagesService` read asserts `page:view`; the page and the index answer ' +
    '`notFound()` to a reader without it (`docs/decisions/pages.md`).',
},
```

Without the row, `canOfferNavDestination` answers **false** and the rail silently drops the entry.
A reader **without `page:view`** gets **no Pages row**; the rows below close up and nothing marks the
gap (no disabled row — panel 1, third rail). The ⌘K "Go to" list reads the same map, so it offers
**Pages** under the same rule and the same label key.

### Active state

`isActive(pathname, '/pages')` is a prefix test, so the row is active on `/pages` **and** on every
`/pages/<id>` — drawn in panel 1 (second rail) and on every board of `page.mock.html`.

| Element        | Primitive                | Colour / shape                                                                                                               |
| -------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Row, resting   | `Sidebar` row (expanded) | ink `--el-text-secondary`, glyph `--el-icon-muted` 18px · `h-(--height-control)` · `--radius-control`                        |
| Row, active    | `Sidebar` row, `active`  | bg `--el-sidebar-item-bg-active`, border `--el-sidebar-border`, `--shadow-subtle`, ink `--el-text`, glyph `--el-icon-active` |
| Review outline | board annotation only    | `--el-highlight` dashed outline — **not shipped**                                                                            |

| Key               | en    | zh   |
| ----------------- | ----- | ---- |
| `shell.nav.pages` | Pages | 页面 |

(The rail's keys live under `shell.nav.*` — `shell.nav.runs`, `shell.nav.myAgents`. The permission
catalog already carries the domain label `page` → "Pages" / "页面".)

---

## The index — `/pages` (states 2–5)

### Composition

- **Header** — every authed page's `<h1 class="font-serif text-2xl font-semibold">` (`--el-text`) and
  subtitle `<p class="text-sm">` (`--el-text-secondary`); **New page** at the header's trailing end,
  `Button` `variant="primary"` (`--el-accent` fill, `--el-accent-text` ink, `--radius-btn`,
  `--height-btn-md`, `--spacing-btn-x`) with a `Plus` glyph.
- **List** — a `<ul aria-label>` inside a Card frame (`--el-card`, `--el-border`, `--radius-card`), soft
  rules between rows (`--el-border-soft`). Each row is **one link** to `/pages/<id>`, padded
  `10px var(--spacing-card-padding)`:
  - `NotebookText` 18px, `--el-icon-muted`, decorative;
  - the **title**, 14px medium `--el-text`, one line, truncated with an ellipsis (the page's own heading
    carries the full title);
  - **untitled**: the copy _Untitled_, italic, `--el-text-secondary` — a blank page is still a findable
    row;
  - the **meta line**, 12.5px `--el-text-secondary`: _Edited {time} by {name}_, or _by you_ when the
    last editor is the reader. `{time}` is the app's relative-time formatter (`Intl.RelativeTimeFormat`
    in the active locale).
  - **hover**: the row takes `--el-surface-soft`; both inks clear AA on it (drawn on row 3).
- **Order**: newest edit first (`updated_at DESC`). **Flat** — no tree, no folders, no sub-pages
  (MOTIR-5753).
- **Data**: `PageSummaryDto` carries `updatedAt` but not who edited. MOTIR-7300 adds the last editor's
  display name (`page.updated_by_id` → `User.name`) to the summary.
- **Paging** is not drawn. If MOTIR-7300 pages the read, it uses the shipped "Show more" below the list
  at `PAGE_LEVEL_PAGE_SIZE` (50).

### New page

Pressing **New page** sends `POST /api/pages` (an empty page at the project root) and moves the browser
to `/pages/<id>`, where the title has focus (state 6). **No dialog and no title prompt** — the page
itself asks for its title first. While the POST is in flight the button is disabled and shows the
spinner with _Creating page…_ (panel 2, below the list). A failure is a `Toast` and the button returns.

### State 3 — empty

The design system's `EmptyState` (a Card: `NotebookText` 48px in `--el-icon-muted`, serif title in
`--el-text`, description in `--el-text-subtitle`). Member: the action is **New page** (primary) and the
header keeps its own New page too. Viewer: **no action anywhere**; the description says who writes
pages, so the empty room does not read as broken.

### State 4 — viewer, populated

Identical list and row links; the header has no button. Nothing is drawn disabled — a disabled button
is a promise the product then refuses. A viewer opens each page read-only (state 10).

### State 5 — loading

`PageSkeleton` **with a real header** (the heading, subtitle and — for a member — New page are known
before the read: static strings and a permission the gate has already resolved). The body is five
row-shaped `Block`s (`--el-muted`, `--radius-control`): an 18px glyph block, a title bar, a meta bar,
inside the same Card frame, so the list settles with no vertical shift. Mounted as an in-page
`<Suspense>` **after** the gate — never a `loading.tsx` (both page routes call `notFound()`;
`design/shell/design-notes.md` § The navigation-pending grammar). Announced once via the existing
`shell.pageLoading`; the blocks are `aria-hidden`.

### Copy — the index

| Key                          | en                                                                                                   | zh                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pages.index.title`          | Pages                                                                                                | 页面                                                                     |
| `pages.index.subtitle`       | Specs, runbooks and notes for this project — most recently edited first.                             | 此项目的规格说明、运行手册和笔记——最近编辑的排在最前。                   |
| `pages.index.newPage`        | New page                                                                                             | 新建页面                                                                 |
| `pages.index.creating`       | Creating page…                                                                                       | 正在创建页面…                                                            |
| `pages.index.createFailed`   | Couldn’t create the page. Try again.                                                                 | 无法创建页面，请重试。                                                   |
| `pages.index.listLabel`      | Pages in this project                                                                                | 此项目中的页面                                                           |
| `pages.untitled`             | Untitled                                                                                             | 无标题                                                                   |
| `pages.index.edited`         | Edited {time} by {name}                                                                              | {name}于{time}编辑                                                       |
| `pages.index.editedByYou`    | Edited {time} by you                                                                                 | 你于{time}编辑                                                           |
| `pages.index.empty.title`    | No pages yet                                                                                         | 还没有页面                                                               |
| `pages.index.empty.member`   | Write down a spec, a runbook or the notes from a meeting — it stays here, beside the project’s work. | 写下规格说明、运行手册或会议记录——它们会留在这里，与项目的工作放在一起。 |
| `pages.index.empty.viewer`   | When someone in this project writes a page, it appears here.                                         | 当项目成员写下页面后，它会显示在这里。                                   |
| `shell.pageLoading` (exists) | Loading page                                                                                         | 页面加载中                                                               |

`pages.untitled` is shared by the index row, the title placeholder and the browser tab of an untitled
page.

---

## The page — `/pages/<id>` (states 6–12)

### Layout

A reading column (`max-width: 760px`) inside `<main>`:

1. **"← Pages"** — the way back (below);
2. **the title** — a field for a writer, a plain `<h1>` for a viewer, at the same size and place;
3. **the toolbar** — sticky, with the **save indicator** at its trailing end (writer only);
4. **the body** — the Tiptap document, styled by the shipped `.motir-prose` rules.

### The way back — "← Pages" above the title

Drawn, not left to the rail. The rail's Pages row is active on the whole subtree, but the rail is
behind the drawer on a phone, and a reader who finishes a page has their eye at the top of it, not at
the rail. A quiet link — `ArrowLeft` 14px + _Pages_, 13px, `--el-text-secondary` — is enough. It is the
placeholder for the page's breadcrumb, which MOTIR-5753 adds with the tree and which replaces it.

### The title

- **Writer**: an unboxed `<input>` at the page heading's exact size (`font-serif text-2xl
font-semibold`, a 32px line box, `--el-text`), `maxLength={255}` (`PAGE_TITLE_MAX_LENGTH`, so
  `PAGE_TITLE_TOO_LONG` 422 cannot be reached from the UI), placeholder _Untitled_ in
  `--el-text-muted` on the page. Renames go through `PATCH /api/pages/<id>`, debounced like the body,
  and report through the same save indicator.
- **On arrival from New page**, focus is in the title. **Enter** moves focus to the body.
- **Viewer**: a plain `<h1>`, same class, so nothing moves between the two.

### The toolbar — composes `MarkdownEditor.tsx`'s

`components/ui/MarkdownEditor.tsx`'s `Toolbar`, size `full`, **button for button, in its order**:
`role="toolbar"`, `flex flex-wrap items-center gap-0.5 px-1.5 py-1`; each button
`rounded-(--radius-control) p-1.5` with a 16px lucide glyph, `aria-label` = `title` = its label.

| Group (in the shipped file)                                                        | Buttons                                                                                              | Glyph                               |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Inline marks                                                                       | Bold · Italic · Strikethrough                                                                        | `Bold`, `Italic`, `Strikethrough`   |
| Blocks (`fullExtras`)                                                              | Heading (H2) · Quote · Code block                                                                    | `Heading2`, `Quote`, `Code2`        |
| Lists (`fullExtras`)                                                               | Bulleted list · Numbered list · Task list                                                            | `List`, `ListOrdered`, `ListChecks` |
| Link                                                                               | Link                                                                                                 | `Link`                              |
| **Page adds** (after a hairline)                                                   | **Insert image** · **Insert table**                                                                  | `Image`, `Table`                    |
| **Page adds — table group** (only while the caret is in a table, after a hairline) | **+ Row · + Column · − Row · − Column · Delete table** — text buttons, each with a full `aria-label` | none                                |

What changes from the description editor, and why:

- **Attach file → Insert image.** A page has no attachment list; its images are uploads filed under the
  page (`attachment.page_id`, MOTIR-7279) and inserted as block image nodes. Paste and drop do the same.
- **Tables** are in the page schema and not in the description editor's, so the insert button and the
  table group are new. The table group uses **text** buttons because lucide has no unambiguous glyphs for
  row/column deletion; the labels are short and the `aria-label`s say the whole action.
- **Placement**: on a page the toolbar is a **sticky strip on the canvas** (`--el-page-bg`, top and bottom
  rules in `--el-border`), not the head of a boxed `--el-surface` field — the page _is_ the document.
- **Button ink** is `--el-icon-muted` (the icon role token; same value as the shipped `--el-text-muted`
  on these icon-only buttons). Hover: `--el-surface` fill, `--el-text` glyph.
- The **code block's Language field** is the shipped `markdownEditorCodeBlock.ts` node view and
  `markdown-editor.css` bar: it shows only while the caret is in that block (`data-focused`), label
  `markdownEditor.codeLanguage`, field `--el-page-bg` / `--el-input-border` / `--radius-control` /
  `--height-control`.
- **The page title is not in the toolbar's reach** — it is a separate field, outside the editor.

### The body — every node the schema carries (state 7)

`packages/pages/src/document/extensions.ts`: StarterKit (paragraph, headings 1–3, bold, italic, strike,
inline code, bullet and ordered lists, blockquote, code block with a `language`, horizontal rule, hard
break; no underline, no ProseMirror history), Image (block, no base64), Link (no open on click,
autolink), TaskList / TaskItem (nested), Table / TableRow / TableHeader / TableCell. All are drawn.
Body headings use H2/H3 (the title is the page's H1).

Styled by the shipped `.motir-prose` rules (`components/ui/markdown-editor.css`), with **two
deviations**, both for contrast on a reading surface:

- **Links take `--el-link`**, not `--el-highlight`. The description editor's brand pink is about 2.6:1 on
  the white page — under AA — and a page is mostly read.
- **Blockquotes take `--el-text-secondary`**, not `--el-text-muted`, so a quote stays AA wherever it lands.

The caret-in-a-cell mark is a 2px inset `--el-highlight` ring on the current cell. An image is a block
at full column width, `--radius-control`.

### State 6 — a fresh page

Focus in the empty title (placeholder _Untitled_), the body placeholder, the toolbar, and the indicator
already reading **Saved** — the page exists and is empty. Rail: Pages active.

### State 8 — the save indicator

**Where:** the trailing end of the toolbar (`margin-left: auto`). The toolbar is sticky, so the
indicator is in view wherever the writer is in a long page, at the place their eyes already are. It is a
polite live region (`role="status"`). Chip shape: `--radius-badge`, `--spacing-chip-x/y`, 12.5px, a
14px glyph. **Not rendered for a viewer.**

The behaviour is MOTIR-7275's autosave loop: local-origin Yjs updates are buffered and sent as one merged
update after **1 s of quiet**, capped at **5 s** of continuous typing, **one request in flight**.

| Value (`SaveStatus`) | Drawn as                                                                                                                                                | Means                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saved`              | `Check` + _Saved_, `--el-text-secondary`, no fill                                                                                                       | Nothing is waiting. The resting state, so the quietest.                                                                                                                                                    |
| `saving`             | `LoaderCircle` + _Saving…_, `--el-text-secondary`, no fill                                                                                              | A batch is in flight (or buffered and about to go).                                                                                                                                                        |
| `offline`            | `CloudOff` + _Offline — edits kept_, `--el-warning-surface` fill, `--el-warning-text` ink; tooltip (`Tooltip`, `--el-tooltip-bg/-text`) with the detail | The last save failed for lack of network. Edits stay buffered in the tab and are resent with backoff (2 s → 4 s → 8 s … capped at 30 s) and on the browser's `online` event; the next success reads Saved. |
| `too_large`          | `TriangleAlert` + _Not saved_, `--el-danger-on-surface`, 500                                                                                            | State 9.                                                                                                                                                                                                   |

`offline` is the only value with a fill because it is the only one that asks something of the writer:
the buffer lives in the tab, so the tooltip says to keep the tab open until it reads Saved.

### State 9 — refused as too large

`POST /api/pages/<id>/updates` answers **413** `{ code: 'PAGE_BODY_TOO_LARGE', error, limit, size }` when
the merged body would pass **2 MiB** (`PAGE_BODY_MAX_BYTES`) or one request passes **1 MiB**
(`PAGE_SAVE_MAX_BYTES`); nothing is written either way (`lib/pages/routeErrors.ts`,
`packages/pages/src/errors.ts`). The editor reports `too_large` and **stops sending** (MOTIR-7275) —
it does not resume on its own.

- **The indicator** reads **Not saved** (danger ink).
- **A callout** opens under the toolbar, `role="alert"`: `--el-danger-surface` fill, a 1px `--el-danger`
  border, `TriangleAlert` in `--el-danger-on-surface`, copy in `--el-danger-surface-text`,
  `--radius-card`. It says **what happened** (the edits since the last save are not saved, and nothing
  more will be from this tab) and **what to do**: copy out what to keep and reload to the last saved
  version; to make room, move long sections into a new page or remove large tables and pasted text.
- **The content stays in the editor** (still selectable) so it can be copied.
- **Two secondary buttons** (`Button variant="secondary" size="sm"`): **Reload saved version** (a full
  reload; the body has already said the unsaved edits go) and **New page in a new tab** (creates a page
  and opens it in a new tab, so a section can be pasted across without losing this tab's text). Neither
  is primary: neither is the right next step for every writer.
- The limit is shown as **2 MB** — the unit a writer reads; the constant is 2 MiB.

### State 10 — read-only

The read returns `canEdit: false`; `PageEditor` mounts with `editable: false`: **no toolbar, no save
indicator, no autosave subscription**. The title is a plain `<h1>` at the field's size and place. The
body is the same document, not editable; the code block shows no Language field, because a read-only
document never holds a caret (the block draws only its own frame: `--el-surface`, `--el-border`,
`--radius-input`). No "view only" label is added — the absent toolbar is the signal, and the index has
already said who writes.

### State 11 — loading

**No `loading.tsx`** above `/pages` or `/pages/<id>`: both decide existence (CLAUDE.md § _A
`loading.tsx` may NOT sit above a route that decides existence_). The page resolves the project and the
reader's access, then renders an in-page `<Suspense>` whose fallback is `PageSkeleton`:

- **"← Pages"** is static, so it paints above the boundary;
- the **generic header** pair of bars — the title is not known until the read returns. The page has no
  subtitle, so the settle moves up by the subtitle bar, the upward settle the grammar accepts;
- **paragraph bars** for the body;
- **no toolbar block** — whether there is a toolbar depends on `canEdit`, which the same read answers,
  and a frame must not promise a toolbar a viewer will not get.

Announced once via `shell.pageLoading`; the bars are `aria-hidden`.

### State 12 — not found, deliberately indistinguishable

An unknown id, a page in another project, and a non-member all get the routes' **same bytes**,
`404 { code: 'PAGE_NOT_FOUND', error: 'Page not found.' }` — `pageErrorResponse` maps a browse denial,
`ProjectNotFoundError` and `PageNotFoundError` to one body. The page does the same: it calls
`notFound()` in every case, and the shared **`app/(authed)/not-found.tsx`** boundary renders —
`EmptyState` with `FileQuestion`, `errors.notFound.title` / `.description`, and _Go to work items_. That
is the screen **every** unknown authed address gets, so it does not even confirm the address was a page.
**No page-specific copy is added** — a page-specific message would be the leak. A reader without
`page:view` gets the same screen (and has no Pages row). The rail's Pages row is still active (the path
is under `/pages`).

### Copy — the page

| Key                                        | en                                                                                                                                                                                                                                                                                                                            | zh                                                                                                                                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pages.page.back`                          | Pages                                                                                                                                                                                                                                                                                                                         | 页面                                                                                                                                                                                                                       |
| `pages.page.backLabel`                     | Back to Pages                                                                                                                                                                                                                                                                                                                 | 返回页面                                                                                                                                                                                                                   |
| `pages.page.titleLabel`                    | Page title                                                                                                                                                                                                                                                                                                                    | 页面标题                                                                                                                                                                                                                   |
| `pages.untitled` (title placeholder)       | Untitled                                                                                                                                                                                                                                                                                                                      | 无标题                                                                                                                                                                                                                     |
| `pages.editor.bodyPlaceholder`             | Start writing. Use the toolbar for headings, lists, tables, code and images.                                                                                                                                                                                                                                                  | 开始写作。使用工具栏添加标题、列表、表格、代码和图片。                                                                                                                                                                     |
| `pages.editor.toolbar.label`               | Formatting                                                                                                                                                                                                                                                                                                                    | 格式                                                                                                                                                                                                                       |
| `pages.editor.toolbar.bold`                | Bold                                                                                                                                                                                                                                                                                                                          | 粗体                                                                                                                                                                                                                       |
| `pages.editor.toolbar.italic`              | Italic                                                                                                                                                                                                                                                                                                                        | 斜体                                                                                                                                                                                                                       |
| `pages.editor.toolbar.strike`              | Strikethrough                                                                                                                                                                                                                                                                                                                 | 删除线                                                                                                                                                                                                                     |
| `pages.editor.toolbar.heading`             | Heading                                                                                                                                                                                                                                                                                                                       | 标题                                                                                                                                                                                                                       |
| `pages.editor.toolbar.quote`               | Quote                                                                                                                                                                                                                                                                                                                         | 引用                                                                                                                                                                                                                       |
| `pages.editor.toolbar.codeBlock`           | Code block                                                                                                                                                                                                                                                                                                                    | 代码块                                                                                                                                                                                                                     |
| `pages.editor.toolbar.bulletList`          | Bulleted list                                                                                                                                                                                                                                                                                                                 | 项目符号列表                                                                                                                                                                                                               |
| `pages.editor.toolbar.orderedList`         | Numbered list                                                                                                                                                                                                                                                                                                                 | 编号列表                                                                                                                                                                                                                   |
| `pages.editor.toolbar.taskList`            | Task list                                                                                                                                                                                                                                                                                                                     | 任务列表                                                                                                                                                                                                                   |
| `pages.editor.toolbar.link`                | Link                                                                                                                                                                                                                                                                                                                          | 链接                                                                                                                                                                                                                       |
| `pages.editor.toolbar.linkPrompt`          | Link URL                                                                                                                                                                                                                                                                                                                      | 链接地址                                                                                                                                                                                                                   |
| `pages.editor.toolbar.image`               | Insert image                                                                                                                                                                                                                                                                                                                  | 插入图片                                                                                                                                                                                                                   |
| `pages.editor.toolbar.table`               | Insert table                                                                                                                                                                                                                                                                                                                  | 插入表格                                                                                                                                                                                                                   |
| `pages.editor.table.addRow`                | + Row (`aria-label`: Add row below)                                                                                                                                                                                                                                                                                           | + 行（`aria-label`：在下方添加行）                                                                                                                                                                                         |
| `pages.editor.table.addColumn`             | + Column (`aria-label`: Add column to the right)                                                                                                                                                                                                                                                                              | + 列（`aria-label`：在右侧添加列）                                                                                                                                                                                         |
| `pages.editor.table.deleteRow`             | − Row (`aria-label`: Delete row)                                                                                                                                                                                                                                                                                              | − 行（`aria-label`：删除行）                                                                                                                                                                                               |
| `pages.editor.table.deleteColumn`          | − Column (`aria-label`: Delete column)                                                                                                                                                                                                                                                                                        | − 列（`aria-label`：删除列）                                                                                                                                                                                               |
| `pages.editor.table.deleteTable`           | Delete table                                                                                                                                                                                                                                                                                                                  | 删除表格                                                                                                                                                                                                                   |
| `markdownEditor.codeLanguage` (exists)     | Language                                                                                                                                                                                                                                                                                                                      | 语言                                                                                                                                                                                                                       |
| `pages.editor.status.saved`                | Saved                                                                                                                                                                                                                                                                                                                         | 已保存                                                                                                                                                                                                                     |
| `pages.editor.status.saving`               | Saving…                                                                                                                                                                                                                                                                                                                       | 正在保存…                                                                                                                                                                                                                  |
| `pages.editor.status.offline`              | Offline — edits kept                                                                                                                                                                                                                                                                                                          | 离线——编辑已保留                                                                                                                                                                                                           |
| `pages.editor.status.offlineDetail`        | Your last save didn’t reach Motir. Your edits are kept in this tab and are sent as soon as you’re back online — keep the tab open until it says Saved.                                                                                                                                                                        | 上次保存未能送达 Motir。你的编辑保留在此标签页中，网络恢复后会立即发送——在显示“已保存”之前请保持此标签页打开。                                                                                                             |
| `pages.editor.status.tooLarge`             | Not saved                                                                                                                                                                                                                                                                                                                     | 未保存                                                                                                                                                                                                                     |
| `pages.editor.tooLarge.title`              | This page is too large to save                                                                                                                                                                                                                                                                                                | 页面过大，无法保存                                                                                                                                                                                                         |
| `pages.editor.tooLarge.body`               | Your edits since the last save would take the page past its 2 MB limit, so they were not saved — and nothing more will be saved from this tab. Copy out anything you want to keep, then reload to go back to the last saved version. To make room, move long sections into a new page or remove large tables and pasted text. | 自上次保存以来的编辑会使页面超过 2 MB 的上限，因此未被保存——此标签页之后的编辑也不会再保存。请先复制需要保留的内容，然后重新加载以回到上次保存的版本。如需腾出空间，可将较长的部分移到新页面，或删除大型表格和粘贴的文本。 |
| `pages.editor.tooLarge.reload`             | Reload saved version                                                                                                                                                                                                                                                                                                          | 重新加载已保存版本                                                                                                                                                                                                         |
| `pages.editor.tooLarge.newPageNewTab`      | New page in a new tab                                                                                                                                                                                                                                                                                                         | 在新标签页中新建页面                                                                                                                                                                                                       |
| `pages.editor.imageUploadFailed`           | Couldn’t upload the image. Try again.                                                                                                                                                                                                                                                                                         | 无法上传图片，请重试。                                                                                                                                                                                                     |
| `shell.pageLoading` (exists)               | Loading page                                                                                                                                                                                                                                                                                                                  | 页面加载中                                                                                                                                                                                                                 |
| `errors.notFound.title` (exists)           | We couldn’t find that page                                                                                                                                                                                                                                                                                                    | 找不到该页面                                                                                                                                                                                                               |
| `errors.notFound.description` (exists)     | The address may be mistyped, or whatever it pointed at may have been deleted — or moved somewhere you can’t reach.                                                                                                                                                                                                            | 地址可能有误，或者它指向的内容已被删除——也可能被移到了你无权访问的位置。                                                                                                                                                   |
| `errors.notFound.workItemsAction` (exists) | Go to work items                                                                                                                                                                                                                                                                                                              | 前往工作项                                                                                                                                                                                                                 |

The `pages.editor.*` strings are the values of MOTIR-7275's `PageEditorMessages` prop: the package
renders no string of its own, and the app supplies en and zh. (The description editor's toolbar labels
are hard-coded English today; the page editor's are not.)

---

## Open questions handed to the cards

- **Leaving with unsent edits.** The offline buffer lives in the tab. MOTIR-7275 carries no leave-page
  guard; the tooltip asks the writer to keep the tab open. A `beforeunload` prompt while the status is
  `saving`, `offline` or `too_large` is the obvious complement and is MOTIR-7280's to decide.
- **Recovering from `too_large` without a reload.** The loop stops for good; trimming the page does not
  restart it. That is MOTIR-7275's stated behaviour and the copy is written to it.

## Not drawn here

- **The page tree, sub-pages, filing into folders, moving and reordering, the breadcrumb** — MOTIR-5753
  (_Pages in the project tree_). The "← Pages" link is the breadcrumb's placeholder.
- **History, versions and restore** — MOTIR-5754.
- **Archive, delete and restore** — MOTIR-5755, drawn in § _Archive, restore and delete_ below.
- **Mentions of work items, and the backlinks on a work item** — MOTIR-5747.
- **Co-editing, cursors and presence** — MOTIR-5750. **Page comments** — MOTIR-5749.
- **The mobile drawer** — the rail row is the same row in the drawer variant; nothing else changes.

---

## The page tree

**Story MOTIR-5753 · design subtask MOTIR-7367.** The `/pages` index becomes a TREE of the project's
folders and pages, and the page at `/pages/<id>` gains a sidebar tree and a breadcrumb. This section
**amends** two parts of the approved design above, by delta mock; the approved mocks are not edited:

| Amends                                                     | By                             | Panels |
| ---------------------------------------------------------- | ------------------------------ | ------ |
| § The index — `/pages` (states 2–5), `pages.mock.html`     | `pages--tree.mock.html`        | 1–12   |
| § The way back — "← Pages", `page.mock.html` (states 6–12) | `page--tree-sidebar.mock.html` | 1–5    |

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`, `workspace:*`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (version **0.8.0**, exports
  `./mock`), `app/layout.tsx` (the axes are the signed-in reader's own appearance —
  `data-style` / `data-palette` / `data-type` from `appearancePreferenceService` — so there is no single
  project axis to pin), `packages/design-system/theme.css`.
- **Verdict: ON MOTIR DESIGN (branch a)** — both checks hold.
- **How the mocks are built:** composed from the shipped parts' actual markup with the theme's tokens
  inlined, the same way the approved base (`pages.mock.html`, `page.mock.html`) is built, so the two
  deltas read as one design with it. `renderMock` from `@motir/design-system/mock` exists at 0.8.0 but no
  asset in `design/` uses it, and a delta drawn by a different method from its base could not be
  compared panel to panel. The token block is the base's (base palette, default style), plus five tokens
  copied from `theme.css` that the tree needs: `--el-tint-rose`, `--el-overlay-scrim`, `--radius-modal`,
  `--shadow-modal`, `--spacing-tooltip-x/y`.
- **Parts the package lacks:** none is proposed for the package. Everything drawn is the package's
  (`Button`, `Popover`, `Modal`, `EmptyState`, `PageSkeleton`, `Sidebar` row treatment) or the
  product's own (`TreeTable`, and `/items`' folder components, which MOTIR-7374 moves into a
  new shared `folders` directory under `components`). `PageTree`, `PageRowMenu`, `PagePlacementPicker`, `PageTreeDnd` and
  `PageBreadcrumb` are **product-local components** — they know pages and folders, which the package
  does not.

### What is fixed, and what it rests on

- **Nothing is drawn in `/items`, and `/items` does not change.** Pages and work items share the
  project's folders, but each surface shows its own kind (ADR `docs/decisions/pages.md` AMENDMENT 1,
  quoting Yue, 2026-10-02).
- **`/pages` shows every project folder**, including one that so far holds only work items: a folder is
  where a page is filed beside the work it describes. This settles the tree-view question AMENDMENT 1
  handed to MOTIR-5753 ("how a folder that holds only pages, or only work items, shows on the other
  surface").
- **A level is folders first, then pages**, each in position order (ADR §4 as amended); 50 per read,
  at most 100, one keyset cursor across both bands (ADR §4; MOTIR-7370 `listTreeLevel`).

### Access path (drawn)

1. The shipped **Pages** rail row (base § The ACCESS PATH) opens `/pages`, now the tree —
   `pages--tree.mock.html` panel 1.
2. A **page row's title is a link** to `/pages/<id>` — the same panel; it lands on
   `page--tree-sidebar.mock.html` panel 1.
3. On the page, the **breadcrumb's folder segment** links to `/pages?folder=<folderId>`, which opens
   the tree with that folder's path expanded and the folder focused — sidebar mock panel 4. The
   **Pages** segment and the sidebar's head link to `/pages`.

### `/pages` — the tree (`pages--tree.mock.html`)

**Composition.**

| Element                   | Primitive / source                                                                | Colour / shape                                                                                                                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header                    | the base header (`font-serif text-2xl`), subtitle changed                         | `--el-text`, subtitle `--el-text-secondary`                                                                                                                                                                                                                                              |
| New folder · New page     | `Button` secondary · `Button` primary, `FolderPlus` · `Plus` 16px                 | `--el-button-border` / `--el-accent` + `--el-accent-text`, `--radius-btn`, `--height-btn-md`, `--spacing-btn-x`                                                                                                                                                                          |
| Tree frame                | Card frame around `role="tree"`                                                   | `--el-card`, `--el-border`, `--radius-card`; rules between rows `--el-border-soft`                                                                                                                                                                                                       |
| Row                       | `TreeTable` row: 40px (`ROW_PX`), 22px per level (`INDENT_PX`), 16px chevron slot | ink `--el-text`; hover `--el-surface`; focus `--focus-ring-color` inset ring                                                                                                                                                                                                             |
| Chevron                   | `ChevronRight` 12px, rotated 90° when open                                        | `--el-icon-muted`, decorative                                                                                                                                                                                                                                                            |
| Folder row                | `/items`' folder row: `Folder` 16px + name, semibold                              | glyph `--el-text-secondary`, name `--el-text`. **Always expandable.** Its whole row toggles it.                                                                                                                                                                                          |
| Page row                  | `NotebookText` 16px (the rail's Pages glyph) + the title as a link                | glyph `--el-icon-muted`, title `--el-text`; untitled: _Untitled_ italic `--el-text-secondary`                                                                                                                                                                                            |
| Row menu trigger          | `FolderRowMenu`'s trigger: `Ellipsis` in a `--height-control` square              | `--el-text-secondary`, `--radius-control`, `--spacing-icon-btn`; open: `--el-border-soft` fill, `--el-text`                                                                                                                                                                              |
| Row menu                  | `FolderRowMenu` (`Popover`, width 220, `role="menu"`)                             | items `--height-control`, `--spacing-control-x`, `--radius-control`, 13px `--el-text`; glyph `--el-text-secondary`; danger `--el-danger-on-surface` + `--el-danger` glyph; disabled `--el-text-faint` on a `disabled` item                                                               |
| Inline name field         | `FolderNameField`, shipped                                                        | `--el-input-border`, `--radius-input`, focus ring                                                                                                                                                                                                                                        |
| Synthetic rows            | `/items`' empty / loading / load-more rows                                        | 13px `--el-text-secondary`; sentence `--el-text`; `Loader2` / `AlertCircle` (`--el-danger`) 14px; links `--el-link`                                                                                                                                                                      |
| Load more                 | text button, `ChevronDown` 14px                                                   | `--el-link`, count `--el-text-secondary`                                                                                                                                                                                                                                                 |
| Skeleton                  | `PageSkeleton` `Block`s inside the tree frame                                     | `--el-muted`, `--radius-control`, `aria-hidden`                                                                                                                                                                                                                                          |
| Empty project             | `EmptyState` (base state 3) + a second action                                     | as the base                                                                                                                                                                                                                                                                              |
| Move to… picker           | `FolderPickerPanel` in `FolderPickerPopover`, width 320                           | title 12px semibold `--el-text-secondary`; refusal box `--el-danger` border + glyph on `--el-tint-rose`, copy `--el-text-strong`; option `--spacing-control-x/y`, `--radius-control`, active `--el-surface`; disabled `--el-text-faint` on `aria-disabled`, reason `--el-text-secondary` |
| Drag handle               | `GripVertical` 16px in the row's left gutter                                      | `--el-icon-muted`, `aria-hidden`, out of the tab order                                                                                                                                                                                                                                   |
| Lifted row (drag overlay) | the row on a card                                                                 | `--el-card`, `--el-border-strong`, `--radius-control`, `--shadow-elevated`                                                                                                                                                                                                               |
| Origin slot               | dashed placeholder                                                                | `--el-border-strong` dashed on `--el-surface-soft`                                                                                                                                                                                                                                       |
| Drop before / after       | 2px line with an 8px ring dot, at the target level's indent                       | `--el-accent`                                                                                                                                                                                                                                                                            |
| Drop inside               | the target row tinted and ringed                                                  | `--el-tint-lavender` fill, 2px inset `--el-accent` ring                                                                                                                                                                                                                                  |
| Refused target            | dashed outline, `not-allowed` cursor, `Tooltip`                                   | `--el-danger` 2px dashed; tooltip `--el-tooltip-bg/-text`, `--spacing-tooltip-x/y`                                                                                                                                                                                                       |
| Root drop zone            | dashed box at the tree's foot, only while dragging                                | `--el-border-strong` dashed, `--el-text-secondary`, `--radius-control`                                                                                                                                                                                                                   |
| Refused-drop message      | `Toast`                                                                           | `--el-card`, `--el-border`, `--radius-card`, `--shadow-elevated`; glyph `--el-danger`, copy `--el-text`                                                                                                                                                                                  |
| Folder delete             | `FolderDeleteDialog` (`Modal`, `alertdialog`), count line changed                 | as shipped: `--el-tint-mint` box, `--el-text-strong`, `ArrowUp` `--el-success`; `Button` danger (`--el-danger` + `--el-danger-text`)                                                                                                                                                     |

**Rows and order (panel 1).** Folders first, then pages, each in position order. A folder row's whole
row expands it (as in `/items`); a page row's title opens the page, and its chevron expands its
sub-pages. A page with no sub-pages has no chevron; **a folder always has one**, because its emptiness is
only known after the read and is then said in words. The tree is `role="tree"` / `treeitem` with
`aria-level`, `aria-expanded` and arrow-key movement (MOTIR-7373). Page rows carry no "Edited…" line:
the tree is in position order, not recency, and the editor is on the page.

**New (panels 1, 2, 4).** **New page** (header, and the empty state) creates at the root; **New page here**
(folder menu, and a folder's _No pages here_ row) creates in that folder; **New sub-page** (page menu)
creates under that page. All three POST with a `parent` and move the browser to the new page with focus
in the title — no dialog, as the base decided. While the POST runs a pending row (_Creating page…_)
sits where the page will appear. A failure is the shipped `pages.index.createFailed` toast. **New
folder** (header, and the empty state) is the shipped root folder create with its inline name field.

**Row menus (panel 2).**

- **Page row:** New sub-page · Move to… | Move up · Move down. Move up / down reorder among **sibling
  pages** only (folders always lead a level, so a page never passes one). On the first sibling **Move
  up is absent**; on the last, **Move down is absent** — MOTIR-7374's acceptance criterion.
- **Folder row:** the shipped `/items` folder menu, composed unchanged, with **New page here** put
  first: New page here · New folder inside · Rename · Move to… | Move up · Move down | Delete…. The
  shipped folder Move up / Move down keep their shipped behaviour (drawn **disabled** on the first / last
  folder). See _Open questions_.

**States.** Folders but no pages (panel 3) · empty project (4) · loading — first level and an expanding
level (5) · error — first level and a level's expand, with retry on the row (6) · at scale — 50 rows then
Load more, with a count of rows _shown_ because a keyset cursor knows no total (7) · read-only viewer — no
New, no menu, no handle, nothing drawn disabled (8). The first-level frame is an in-page `<Suspense>`
after the gate, never a `loading.tsx`, because `/pages` calls `notFound()` (CLAUDE.md).

**Move to… (panels 9–10).** Composed from the shipped `FolderPickerPanel`: anchored to the row's menu
button, titled with `folders.pickerTitle`, a refusal slot at the top, a `listbox` of options, picking
commits, picking the current location writes nothing. Two differences, both because pages are many:
the options are a **lazily expanded tree** (each option's chevron reads that level through the tree
route), and there is **no search field** (this story has no page search). **Project root** is the first
option. **The moving page is disabled** with its reason and has no chevron, so its sub-pages are never
offered — the cycle is refused before anything is sent. A refusal the picker could not have known
renders in the refusal slot and the tree is unchanged:

| Refusal (route → code)                  | Key                               | Source                                        |
| --------------------------------------- | --------------------------------- | --------------------------------------------- |
| 422 `PAGE_CYCLE`                        | `pages.tree.refusal.cycle`        | ADR §4 · MOTIR-7368 (package) · MOTIR-7372    |
| 422 `PAGE_DEPTH_EXCEEDED` (`limit: 10`) | `pages.tree.refusal.depth`        | ADR §4 `PAGE_DEPTH_LIMIT` · MOTIR-7368 · 7372 |
| 422 `CROSS_PROJECT_PAGE_PARENT`         | `pages.tree.refusal.crossProject` | ADR §4 · MOTIR-7368 · MOTIR-7372              |
| 404 (folder or page parent gone)        | `pages.tree.refusal.gone`         | MOTIR-7372                                    |

**Drag (panel 11).** Only page rows are draggable, only for an editor; folder rows are drop targets and
never draggable (folders move with Move to…, as in `/items`). On a page row the top quarter means
**before**, the bottom quarter **after**, the middle half **inside**; a folder row is **inside** only.
Hovering a collapsed row for 600ms expands it. While a drag is live, a root drop zone appears at the
tree's foot (drop there → the project root, after the root's pages). A page over itself or anything inside
it is **refused before the drop** (dashed danger outline, `not-allowed`, a tooltip). Depth and
cross-project refusals only the server knows: the row **snaps back**, keeps focus, and a toast says the
move's own sentence. There is **no keyboard drag** — Move up / Move down / Move to… are the keyboard
path, so the handle is `aria-hidden` and not focusable.

**Folder delete (panel 12).** The shipped dialog, unchanged except that its count names pages too and its
last sentence says no page is deleted; deleting moves the folder's pages up with its work items and
folders (ADR §4).

### The page — sidebar and breadcrumb (`page--tree-sidebar.mock.html`)

| Element               | Primitive / source                                         | Colour / shape                                                                                                                |
| --------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Sidebar column        | `<aside>` between the rail and `<main>`, 248px             | `--el-surface-soft`, right rule `--el-border`                                                                                 |
| Sidebar head          | "Pages" link + hide button (`PanelLeftClose`, icon button) | 13px semibold `--el-text`; button `--el-text-secondary`, `--height-btn-sm` square, `--radius-control`                         |
| Sidebar rows          | `PageTree` at compact density: 32px rows, 14px per level   | `--el-text`, folder glyph `--el-text-secondary`, page glyph `--el-icon-muted`, `--radius-control`                             |
| Selected page         | `Sidebar`'s active-row treatment                           | `--el-sidebar-item-bg-active`, `--el-sidebar-border`, `--shadow-subtle`, 500 weight, glyph `--el-icon-active`                 |
| Breadcrumb            | `<nav>` of links, `ChevronRight` 14px separators           | links 13px `--el-text-secondary`; current `--el-text` 500, `aria-current="page"`; separators `--el-icon-muted`, `aria-hidden` |
| Folder segment        | `Folder` 14px + name (+ sr-only "Folder:")                 | as a link                                                                                                                     |
| "…" (hidden segments) | button + `Popover` menu (`FolderRowMenu` grammar)          | `--el-text-secondary`, `--radius-control`; open `--el-border-soft`; items as the row menu                                     |
| Show page tree        | icon button (`PanelLeftOpen`) leading the breadcrumb row   | as the hide button                                                                                                            |
| Narrow overlay        | the same `<aside>` as a drawer                             | `--el-overlay-scrim`, `--shadow-modal`                                                                                        |

- **Selected and expanded (panel 1).** `PageTree` with `selectedPageId` and an `expandedPath` built from
  the trail, so the path is open on first paint and only levels opened later load lazily. **The sidebar is
  navigation only**: no New, no row menu, no drag — arranging the tree happens in `/pages`, and a second
  set of actions on a 248px column would be the same actions in a worse place.
- **Breadcrumb (panels 1–2).** Root-first: **Pages** › folders › ancestor pages › this page, from
  `getPageTrail` (ADR §4: folders read from the topmost page's folder chain; pages from
  `ancestor_page_ids`). It always starts with **Pages**, so a root page keeps its way back, and it
  replaces "← Pages" and its two keys. **Middle truncation:** over five segments, keep Pages, the first
  segment, the parent and the page; fold the rest into "…", which opens the hidden segments root-first.
  Each segment truncates at 180px (the page at 220px) with its full text in `title`.
- **Collapsed (panel 3).** At **1280px and wider** the sidebar shows unless the reader hid it (a
  per-viewer `localStorage` convenience; empty storage means shown). **Below 1280px** it starts hidden and
  **Show page tree** opens it as an overlay drawer, closed by Esc, the scrim or choosing a page.
- **Breadcrumb → tree (panel 4).** A folder segment → `/pages?folder=<folderId>`: the tree opens with that
  folder's path expanded and the folder focused. A page segment → that page.
- **Sidebar states (panel 5).** The tree's own loading / failed / Load more rows at compact density. A
  page that 404s renders no sidebar and no breadcrumb (base state 12 unchanged); read-only is unchanged
  (base state 10) and the sidebar is the same for everyone.

### Copy — the page tree

New keys live under `pages.tree.*`. Shipped keys are reused where the words are the same, so the folder
commands read identically in `/items` and `/pages`.

| Key                               | en                                                                                                | zh                                                                | Built by   |
| --------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------- |
| `pages.tree.subtitle`             | Specs, runbooks and notes for this project, kept in folders and pages.                            | 此项目的规格说明、运行手册和笔记，按文件夹和页面整理。            | MOTIR-7373 |
| `pages.tree.label`                | Folders and pages in this project                                                                 | 此项目中的文件夹和页面                                            | MOTIR-7373 |
| `pages.tree.newPageHere`          | New page here                                                                                     | 在此新建页面                                                      | MOTIR-7373 |
| `pages.tree.newSubPage`           | New sub-page                                                                                      | 新建子页面                                                        | MOTIR-7373 |
| `pages.tree.pageActionsAria`      | Page actions for {title}                                                                          | “{title}”的页面操作                                               | MOTIR-7373 |
| `pages.tree.expandAria`           | Expand {title}                                                                                    | 展开“{title}”                                                     | MOTIR-7373 |
| `pages.tree.collapseAria`         | Collapse {title}                                                                                  | 收起“{title}”                                                     | MOTIR-7373 |
| `pages.tree.noPagesHere`          | No pages here                                                                                     | 这里还没有页面                                                    | MOTIR-7373 |
| `pages.tree.loadingLevel`         | Loading pages…                                                                                    | 正在加载页面…                                                     | MOTIR-7373 |
| `pages.tree.rootFailed`           | Couldn’t load the pages.                                                                          | 无法加载页面。                                                    | MOTIR-7373 |
| `pages.tree.levelFailed`          | Couldn’t load what’s inside.                                                                      | 无法加载其中的内容。                                              | MOTIR-7373 |
| `pages.tree.loadMore`             | Load more                                                                                         | 加载更多                                                          | MOTIR-7373 |
| `pages.tree.shown`                | {count} shown                                                                                     | 已显示 {count} 项                                                 | MOTIR-7373 |
| `pages.tree.picker.listLabel`     | Folders and pages                                                                                 | 文件夹和页面                                                      | MOTIR-7374 |
| `pages.tree.picker.loading`       | Loading folders and pages…                                                                        | 正在加载文件夹和页面…                                             | MOTIR-7374 |
| `pages.tree.picker.isThisPage`    | It’s this page — a page can’t move into itself or its sub-pages.                                  | 就是此页面——页面不能移动到其自身或其子页面中。                    | MOTIR-7374 |
| `pages.tree.refusal.cycle`        | A page can’t move into one of its own sub-pages. It stayed where it was.                          | 页面不能移动到其自身的子页面中。它保持在原位。                    | MOTIR-7374 |
| `pages.tree.refusal.depth`        | Pages nest at most {limit} levels deep, and this move would go past that. It stayed where it was. | 页面最多只能嵌套 {limit} 层，此次移动会超出该限制。它保持在原位。 | MOTIR-7374 |
| `pages.tree.refusal.crossProject` | That folder or page belongs to another project. The page stayed where it was.                     | 该文件夹或页面属于另一个项目。页面保持在原位。                    | MOTIR-7374 |
| `pages.tree.refusal.gone`         | That folder or page no longer exists. The page stayed where it was.                               | 该文件夹或页面已不存在。页面保持在原位。                          | MOTIR-7374 |
| `pages.tree.drop.root`            | Drop here to move it to the project root                                                          | 拖放到此处，将其移动到项目根目录                                  | MOTIR-7376 |
| `pages.tree.drop.refusedSelf`     | Can’t drop a page into its own sub-page.                                                          | 不能将页面拖放到其自身的子页面中。                                | MOTIR-7376 |
| `pages.tree.sidebar.label`        | Page tree                                                                                         | 页面树                                                            | MOTIR-7375 |
| `pages.tree.sidebar.hide`         | Hide page tree                                                                                    | 隐藏页面树                                                        | MOTIR-7375 |
| `pages.tree.sidebar.show`         | Show page tree                                                                                    | 显示页面树                                                        | MOTIR-7375 |
| `pages.tree.breadcrumb.label`     | Where this page is                                                                                | 此页面所在位置                                                    | MOTIR-7375 |
| `pages.tree.breadcrumb.more`      | Show {count} more levels                                                                          | 显示另外 {count} 层                                               | MOTIR-7375 |
| `pages.tree.breadcrumb.folder`    | Folder:                                                                                           | 文件夹：                                                          | MOTIR-7375 |

`{limit}` is `PAGE_DEPTH_LIMIT` (10), passed from the 422's `limit`. `pages.tree.expandAria` /
`collapseAria` are the page row chevron's labels (a folder row keeps `folders.expandAria` /
`collapseAria`).

**Reused, unchanged:** `pages.index.title` (header, breadcrumb root, sidebar head), `pages.index.newPage`,
`pages.index.creating`, `pages.index.createFailed`, `pages.index.empty.*`, `pages.untitled`,
`shell.pageLoading`, `common.retry` (_Try again_ / 重试), `common.cancel`, `common.close`, and from
`folders.*`: `newFolder`, `newFolderInside`, `rename`, `moveTo`, `moveUp`, `moveDown`, `delete`,
`pickerTitle`, `projectRoot`, `currentLocation`, `actionsAria`, `nameLabel`, `expandAria`, `collapseAria`,
`deleteTitle`, `deleteLead`, `deleteConfirm`.

**Changed (MOTIR-7371):** `folders.deleteMoves` gains a `pages` count and its last sentence becomes
_No work items or pages are deleted._ / _不会删除任何工作项或页面。_ — drawn with the counts filled in as
"**2 folders, 4 work items and 3 pages** will move to **Project root**." / "**2 个文件夹、4 个工作项和 3
个页面**将移动到**项目根目录**。".

**Retired:** `pages.index.subtitle` and `pages.index.listLabel` (MOTIR-7373, replaced by
`pages.tree.subtitle` / `pages.tree.label`); `pages.page.back` and `pages.page.backLabel` (MOTIR-7375,
replaced by the breadcrumb).

### Allocation — which card builds which element

No element is built twice; where two cards touch one component, the split is stated.

| Element (mock · panel)                                                                                                                      | Built by                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `PageTree`: rows, glyphs, indent, chevrons, `role="tree"`, keyboard, lazy expand, Load more (tree 1, 7)                                     | **MOTIR-7373**                             |
| Header subtitle and **New page**; empty state with New page (tree 1, 4)                                                                     | **MOTIR-7373**                             |
| The row Ellipsis trigger with its **New** entry only — New sub-page (page), New page here (folder) (tree 2)                                 | **MOTIR-7373**                             |
| _No pages here_ row with New page here; the pending _Creating page…_ row (tree 2, 3)                                                        | **MOTIR-7373**                             |
| Loading, error (with retry on the row), at-scale and read-only states (tree 5–8)                                                            | **MOTIR-7373**                             |
| Page menu's **Move to… · Move up · Move down** appended to the page row menu (tree 2)                                                       | **MOTIR-7374**                             |
| Folder row menu: the shared `FolderRowMenu` with the shipped folder commands after New page here (tree 2)                                   | **MOTIR-7374**                             |
| **New folder** in the header and the empty state; inline name field (tree 1, 2, 4)                                                          | **MOTIR-7374**                             |
| **Move to…** picker (`PagePlacementPicker`), disabled self, refusal slot and the four sentences (tree 9, 10)                                | **MOTIR-7374**                             |
| `usePageMove`: the placement call, `beforeId`/`afterId`, refreshing both levels, error → sentence mapping                                   | **MOTIR-7374**                             |
| Moving the five folder components to a shared `folders` directory under `components` (no visual change)                                     | **MOTIR-7374**                             |
| Folder delete counting pages, and the delete moving pages up (tree 12)                                                                      | **MOTIR-7371**                             |
| Drag handle, lifted row, origin slot, before/after line, inside tint, refused target + tooltip, root drop zone, snap-back + toast (tree 11) | **MOTIR-7376**                             |
| Sidebar column, its head, selected row, pre-expanded path (sidebar 1, 5)                                                                    | **MOTIR-7375**                             |
| Breadcrumb incl. middle truncation and "…" menu; removing "← Pages" (sidebar 1, 2)                                                          | **MOTIR-7375**                             |
| Collapse / show, the 1280px rule, the narrow overlay (sidebar 3)                                                                            | **MOTIR-7375**                             |
| `/pages?folder=<id>` opening the tree with that folder expanded and focused (sidebar 4)                                                     | **MOTIR-7375**                             |
| The level read, create-with-parent, move, the trail (no element; every panel reads them)                                                    | MOTIR-7370 (service) · MOTIR-7372 (routes) |

### Where each behaviour comes from

| Behaviour drawn                                                     | Source                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Pages in `/pages`, not `/items`; shared folders                     | ADR AMENDMENT 1 (Yue, 2026-10-02)                                                           |
| Folders first, then pages, each by position                         | ADR §4 _Order within a level_ (as amended) · MOTIR-7370 `listTreeLevel`                     |
| 50 per read (max 100), keyset across both bands, lazy per level     | ADR §4 _Paging per level_ · MOTIR-7370                                                      |
| A page's parent is a page, a folder or the root — never a work item | ADR §4 · MOTIR-7370 (`PAGE_PARENT_NOT_ALLOWED`)                                             |
| The three refusals, their codes and statuses                        | ADR §4 · MOTIR-7368 (package `movePage`) · MOTIR-7372 (route mapping)                       |
| Depth limit of 10 levels of pages; folders do not count             | ADR §4 · `PAGE_DEPTH_LIMIT`                                                                 |
| Self and descendants disabled in Move to…                           | MOTIR-7374 acceptance                                                                       |
| Move up / down absent on the first / last sibling page              | MOTIR-7374 acceptance                                                                       |
| Folder delete moves its pages up; the dialog counts pages           | ADR §4 · MOTIR-7371                                                                         |
| No New, no menu, no drag without `page:edit`                        | ADR §5 · MOTIR-7373 / 7374 / 7376 acceptance                                                |
| Drop bands, refused-drop snap-back, no folder drag                  | MOTIR-7376 (bands and timing fixed here)                                                    |
| Breadcrumb folders + ancestor pages, root-first                     | ADR §4 (`ancestor_page_ids`, folder chain at render) · MOTIR-7370 `getPageTrail`            |
| Sidebar pre-expanded to the page, breadcrumb replaces "← Pages"     | MOTIR-7375 · base § The way back                                                            |
| No `loading.tsx`; in-page `<Suspense>` after the gate               | CLAUDE.md § A `loading.tsx` may NOT sit above a route that decides existence · base state 5 |
| Archive / delete of a page                                          | MOTIR-5755 — drawn in § _Archive, restore and delete_ below                                 |

### Open questions handed to the cards

- **Folder Move up / Move down are drawn disabled, page Move up / Move down absent.** The folder menu is
  composed unchanged from `/items`, where the edge entries are disabled; MOTIR-7374's acceptance asks
  for page entries to be absent. Both are drawn as their sources say. If the two should agree, the
  smaller change is to make the page entries disabled too — MOTIR-7374's call, not the design's.
- **`/pages?folder=<id>`** is a new query parameter on `/pages`; MOTIR-7375 reads it (it already gives
  `PageTree` an `expandedPath`). A folder id that is not in the project is ignored, not a 404.
- **Hidden-sidebar preference** is per device (`localStorage`). A synced preference is not asked for.

### Not drawn here

- **`/items`** — unchanged by this story.
- **Archive, delete and restore of a page** — MOTIR-5755, drawn in § _Archive, restore and delete_ below.
- **A combined tree of folders, pages and work items** — deferred by ADR AMENDMENT 1.
- **Page search** — the Move to… picker has none in this story.

## History (MOTIR-5754 · MOTIR-7381)

**Story MOTIR-5754 · design subtask MOTIR-7381.** Any reader of a page (`page:view`) opens its
**history**: the list of saved versions, each opened on its own beside the current page; an editor
(`page:edit`) restores one. This section **amends** § _The page — `/pages/<id>` (states 6–12)_ above,
drawn in `design/pages/page.mock.html`, by a new delta mock; the approved mock is not edited. It composes
with MOTIR-7367's approved design for the same route (§ _The page tree_, `page--tree-sidebar.mock.html`):
the sidebar tree and the breadcrumb are that design's, drawn here only as context and not redrawn.

| Amends                                                     | By                        | Panels |
| ---------------------------------------------------------- | ------------------------- | ------ |
| § The page — `/pages/<id>` (states 6–12), `page.mock.html` | `page--history.mock.html` | 1–14   |

**References.** Confluence Cloud's page history (a list of versions with author and date; a version opened
on its own; _Restore this version_ makes a copy that becomes current and keeps every earlier one) for the
model. Notion's page-history side panel for the layout: history opens **beside** the page, not on a
separate screen.

**What it rests on** (`docs/decisions/pages.md` §6): a version is a snapshot with a number, an author,
`saved_at` and an optional `restored_from_version_id`; saves by one author within 10 minutes fold into one
version; a page keeps **100** versions (writing the 101st deletes the oldest); **restore creates a new
version** and rewinds nothing. Reading versions needs `page:view`; restoring needs `page:edit`.

### Conventions

The base design's (§ _Conventions both assets follow_): `--el-*` colour only, the element shape tokens,
the Tier-3 layer declared on every `[data-theme]` scope, every state in light and dark, zh on the dark board
of panels 1–6 and 8–14, and **page content never translated**. Every secondary line is
`--el-text-secondary`; `--el-text-muted` and `--el-text-faint` are not used anywhere in the asset.

### The access path — History in the title row (state 1)

- **Where:** the trailing end of the page's **title row**. The breadcrumb (MOTIR-7367) stays above the
  title; the title keeps the row's leading edge and its `font-serif text-2xl` 32px line box; **History**
  is top-aligned to that line box, so the row's height does not change.
- **What:** `Button variant="secondary" size="sm"` with the lucide **`History`** glyph and a visible label
  _History_. A visible label rather than an icon button, because the glyph alone reads as "recent" or
  "undo" and this is the only door to a feature a viewer has never seen.
- **Why the title row, not the toolbar:** the toolbar is a writer's (it is not rendered for a viewer, base
  state 10). History is every reader's, so it sits where a viewer and a writer both have something: the
  title row. A viewer gets the same control in the same place (state 14).
- **Open:** `aria-expanded="true"`, `aria-controls="page-history"`, and the pressed look —
  `--el-surface` fill, `--el-border-strong` border — while the panel is open. Pressing it again closes
  the panel.
- **The rail and the tree:** unchanged. The rail's Pages row stays active; the tree's selected row stays
  this page.

### The panel — where it opens, how it closes (states 2–6)

- **Wide, ≥ 1440px:** a right-hand column **beside** the page — rail · page tree (248px) · page · history
  (**340px**). It pushes the reading column instead of covering it, so the page stays readable while the
  list is open. `<aside id="page-history" aria-labelledby>`, `--el-page-bg`, a left rule in
  `--el-border`.
- **1280–1439px:** the same column; the **page tree sidebar hides while History is open** and returns
  when it closes. This does **not** write the reader's stored hide/show preference (MOTIR-7367's
  `localStorage` convenience) — it is a layout yield, not a choice.
- **Below 1280px** (where MOTIR-7367 already starts the tree hidden): History opens as an **overlay sheet
  from the right**, 340px, over `--el-overlay-scrim`, with `--shadow-modal` — the mirror of the tree's
  narrow drawer (panel 4, third board). Focus moves into the sheet and is returned to the History control
  on close.
- **Closes by:** the close button (`X` icon button, _Close history_), **Esc** (when no confirm is open; a
  first Esc inside compare closes compare, the next closes the panel), pressing **History** again, the
  scrim (narrow only), and **navigating away** — to another page through the tree or the breadcrumb, or
  anywhere else. The panel does not persist across pages: a page opens with history closed.
- **Head:** the `History` glyph 16px in `--el-text-secondary` + _History_, 14px semibold `--el-text`; the
  close button at its end. A 1px `--el-border` rule under it.

### A version row

One `<button aria-pressed>` per version in an `<ol aria-label="Versions of this page">`, newest first, 8px
list padding, 2px gaps. Padding `--spacing-control-y` / `--spacing-control-x`, `--radius-control`:

1. **Avatar** — 24px circle (`rounded-full`, genuinely circular), the author's initials, 10px bold
   `--el-text-strong` on one of `--el-avatar-lavender` / `-sky` / `-mint` (picked by the user id, the same
   person always the same tint). `aria-hidden`; the name beside it carries the meaning.
2. **Version** — `v{number}`, 13.5px semibold `--el-text`, tabular numerals; its accessible name is
   _Version {number}_.
3. **Current** — on the newest row only: a `Pill`-shaped chip, `--el-tint-lavender` fill,
   `--el-text-strong` ink, `--radius-badge`, `--spacing-chip-x/y`, 11.5px. The row also carries
   `aria-current="true"`. It is never compared and never restored; pressing it closes compare and returns
   to the page.
4. **Time** — at the trailing end of the first line, 12.5px `--el-text-secondary`, a `<time datetime>`
   of `saved_at` with the full timestamp in `title`. **Under 24 hours: relative** (`Intl.RelativeTimeFormat`
   in the active locale: _12 minutes ago_ / _12 分钟前_, _just now_ / _刚刚_ under a minute). **24 hours
   and older: absolute** (`Intl.DateTimeFormat`, medium date + short time: _28 Sep 2026, 11:05_ /
   _2026年9月28日 11:05_). The same formatter the index's _Edited {time}_ uses; no message key.
5. **Author** — the display name on the second line, 13px `--el-text-secondary`; _You_ / _你_ when the
   author is the reader.
6. **Restore line** (restore rows only) — `RotateCcw` 12px + _Restored from v{n}_, 12.5px
   `--el-text-secondary`. When v{n} has been pruned by the 100-version cap, _(no longer kept)_ follows in
   italic — the line still says what happened; it just cannot link to it (panel 5, v71; panel 12, v5).

| Row state | Treatment                                                                                      |
| --------- | ---------------------------------------------------------------------------------------------- |
| resting   | transparent                                                                                    |
| hover     | `--el-surface-soft` (every ink on it is `--el-text` / `--el-text-secondary`, AA)               |
| selected  | `--el-surface` + 1px `--el-border`, `aria-pressed="true"` — the version shown in compare       |
| new       | `--el-tint-mint` for the moment after a restore (state 10), then resting; reduced motion: none |
| focus     | the app's `--focus-ring-color` ring                                                            |

### Loading, one version, Load more, failed (states 2, 3, 5, 6)

- **2 · Loading.** The panel's head paints at once; the list is **six skeleton rows** — a 24px circle and
  two bars (70% / 45%), `--el-muted`, `--radius-control` — `aria-hidden`, with one polite
  _Loading history_ in a `role="status"`. The History control is already pressed.
- **3 · One version.** A page that has only been created: one row, **v1**, **Current**, and a line under
  the list (12.5px `--el-text-secondary`): _This is the only version so far. Each editing session adds
  one._ No Restore exists anywhere — there is nothing to restore to.
- **5 · At the page size.** The service pages versions **50 at a time** (`PAGE_LEVEL_PAGE_SIZE`, the same
  keyset-cursor read as the tree). When there are more, the list ends in **Load more** — `Button
variant="secondary" size="sm"`, full width — which appends the next 50 in place and keeps the
  selection; while it reads, the button shows the spinner. The foot also says _A page keeps its latest
  100 versions._, so a reader looking for something older knows why it is not there. With the 100 cap,
  Load more appears at most once.
- **6 · Load failed.** In place of the list: one inline row, `role="alert"` — `TriangleAlert` 16px in
  `--el-danger-on-surface`, _Couldn't load the history._ in `--el-text`, and **Try again** (secondary, sm).
  The page is untouched. A failed **Load more** puts the same row at the list foot and keeps the rows
  already shown.

### A version shown — before and after (state 7)

Pressing a row that is not Current opens **compare**:

- **The main column splits in two**, under the breadcrumb and title row: the **current page** on the
  left (where it already was — the reader's eye does not have to move to find it) and the **selected
  version** on the right, next to the panel. `role="region"`, _Comparing v{n} with the current page_.
  Each is a card frame (`--el-border`, `--radius-card`); the version's sits on **`--el-surface-soft`** so it
  never reads as the page.
- **Both are read-only**, rendered by the same `.motir-prose` rules as the page (base § _The body_), from
  the version's stored `body_state`. **No character diff** — two documents side by side, as the card asks.
  While compare is open the writer's editor is not mounted; closing compare returns to the editor with
  the caret where it was.
- **The page tree sidebar hides** while compare is open (MOTIR-7367's _Show page tree_ button leads the
  breadcrumb, panel 3 of that mock) and returns when compare closes; the stored preference is not
  written.
- **Current column head:** _Current page_ (13.5px semibold `--el-text`) · _v7_ (`--el-text-secondary`) ·
  for a writer, the **save indicator** (base state 8's chip, unchanged) at its end, because a save can
  still be in flight (state 13).
- **Version column head:** _v{n}_ · avatar + author · time · **Restore this version** (`Button
variant="secondary" size="sm"`, `RotateCcw`) — **editors only, never on the Current row** · a close
  icon button (_Close v{n}_).
- **Closes by:** the close button, **Esc**, pressing the selected row again, or pressing the Current row.
- **Viewer:** the same compare with **no Restore** and no save indicator. Nothing is drawn disabled.

### Restore (states 8–13)

- **8 · Confirm.** `Modal` size sm, `role="alertdialog"`, initial focus on **Cancel**. Title _Restore
  v3?_ (`font-serif text-xl`, `--el-text`); body _The page will show v3's content as a new version.
  Nothing is deleted._ (`--el-text-subtitle`); footer **Cancel** (secondary) and **Restore v3**
  (primary, `RotateCcw`). Esc / Cancel / × close it and nothing changes.
- **9 · Restoring.** The confirm stays open: **Restore v3** shows the spinner and _Restoring…_
  (`aria-busy`), Cancel and × are disabled — a restore cannot be abandoned half way. Behind it the panel is
  **`inert` + `aria-busy`**, with a 2px `--el-accent` indeterminate bar under its head: no row can be
  pressed while the request is in flight. Nothing is dimmed (dimming would lower the inks' contrast).
- **10 · Restored.** The modal and compare close. The page shows **v3's content**, now the body of the new
  version, in the editor (the save indicator reads _Saved_; a client holding newer state merges, ADR §6).
  The panel stays open with the **new row on top** — v8, the restorer, _just now_, **Current**,
  _Restored from v3_, briefly `--el-tint-mint` — and v7 loses its Current chip; **every earlier version is
  still listed**. A success `Toast` (border `--el-success`, `CircleCheck` in `--el-success`, title in
  `--el-text`): _Restored v3 as v8._ The tree sidebar returns.
- **11 · Refused, too large — `413 PAGE_BODY_TOO_LARGE`.** Restoring would take the page past its 2 MB
  limit (`PAGE_BODY_MAX_BYTES`, shown as **2 MB**, as in base state 9). The confirm closes and a **danger
  callout** opens under the version column's head, `role="alert"`: `--el-danger-surface` fill, 1px
  `--el-danger` border, `TriangleAlert` in `--el-danger-on-surface`, text in `--el-danger-surface-text`,
  `--radius-card`. It says what happened and that **nothing was changed**. Restore for that version is
  then disabled and described by the callout (it would fail the same way). No new row; v7 is still Current.
- **12 · Refused, the version is gone — `404 PAGE_VERSION_NOT_FOUND`.** The version was pruned between
  listing and restoring. The confirm and compare close (there is nothing left to show); the page is
  untouched; the panel **re-reads its list** and shows the same danger callout above it: the version is no
  longer kept, a page keeps its latest 100, nothing was changed, the list was refreshed. In the refreshed
  list the pruned rows are gone (pruning takes the oldest first, so in practice this happens only at the
  100-version cap, when other saves push the oldest out while the confirm is open) and any row restored
  from one now reads _(no longer kept)_.
- **13 · Unsaved edits — Restore held.** While the writer's save indicator is anything but **Saved**
  (`saving`, `offline`, `too_large` — `packages/pages/src/editor/SaveIndicator.tsx`'s `SaveStatus`),
  **Restore this version** is disabled and a line under the version's head (12.5px
  `--el-text-secondary`, `TriangleAlert` 14px, `aria-describedby` of the button) says why and when it
  returns: _Restore is held until your edits are saved. It becomes available as soon as the page says
  Saved._ It enables itself the moment the status is `saved`. A restore over a pending save would race
  it — the pending batch would land on top of the restored content. `too_large` never returns to `saved`
  without a reload, so Restore stays held there; base state 9's callout already tells the writer to
  reload.

### State 14 — viewer

`page:view` without `page:edit`: the title is the plain `<h1>`, there is no toolbar and no save indicator,
and **History** is the same control in the same place. The list is identical (the viewer's own versions,
if any, would read _You_). A version opened shows the same compare **with no Restore** (state 7, second
board). Nothing is drawn disabled for a viewer — a disabled control is a promise the product then refuses.

### Colour and shape — per element

| Element                 | Primitive / source                     | Colour                                                                                                          | Shape                                                                    |
| ----------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| History control         | `Button` secondary sm + `History` 16px | `--el-text`, border `--el-button-border`; open: `--el-surface` fill, `--el-border-strong`                       | `--radius-btn`, `--height-btn-sm`, `--spacing-btn-x-sm`                  |
| Panel                   | `<aside>`                              | `--el-page-bg`, left rule `--el-border`                                                                         | 340px                                                                    |
| Panel head              | heading + icon button                  | title `--el-text`, glyph `--el-text-secondary`; close `--el-text-secondary`, hover `--el-surface` / `--el-text` | close `--height-btn-sm` square, `--radius-control`, `--spacing-icon-btn` |
| Narrow sheet            | the same `<aside>` over the scrim      | `--el-overlay-scrim`                                                                                            | `--shadow-modal`                                                         |
| Version row             | `<button aria-pressed>`                | `--el-text` / `--el-text-secondary`; hover `--el-surface-soft`; selected `--el-surface` + `--el-border`         | `--radius-control`, `--spacing-control-x/y`                              |
| Avatar                  | initials circle                        | `--el-avatar-lavender/-sky/-mint`, ink `--el-text-strong`                                                       | 24px, `rounded-full`                                                     |
| Current chip            | `Pill` shape                           | `--el-tint-lavender`, ink `--el-text-strong`                                                                    | `--radius-badge`, `--spacing-chip-x/y`                                   |
| Restore line            | `RotateCcw` 12px + text                | `--el-text-secondary`                                                                                           | —                                                                        |
| New row (after restore) | the row                                | `--el-tint-mint`                                                                                                | as the row                                                               |
| Skeleton                | `PageSkeleton`'s `Block`               | `--el-muted`                                                                                                    | `--radius-control`; avatar block `rounded-full`                          |
| Load failed             | inline `ErrorState` grammar            | glyph `--el-danger-on-surface`, text `--el-text`; Try again secondary                                           | `--radius-btn`, `--height-btn-sm`                                        |
| Load more               | `Button` secondary sm, full width      | `--el-text`, `--el-button-border`                                                                               | `--radius-btn`, `--height-btn-sm`                                        |
| Busy bar                | 2px bar under the head                 | `--el-accent`                                                                                                   | —                                                                        |
| Compare columns         | card frames                            | current `--el-page-bg`; version `--el-surface-soft`; both `--el-border`                                         | `--radius-card`                                                          |
| Restore this version    | `Button` secondary sm + `RotateCcw`    | `--el-text`, `--el-button-border`; disabled at 50% opacity (the primitive's)                                    | `--radius-btn`, `--height-btn-sm`                                        |
| Hold line               | text + `TriangleAlert` 14px            | `--el-text-secondary` on `--el-surface-soft`                                                                    | —                                                                        |
| Confirm                 | `Modal` sm, `alertdialog`              | `--el-page-bg`, `--el-border`; title `--el-text`, body `--el-text-subtitle`; scrim `--el-overlay-scrim`         | `--radius-modal`, `--shadow-modal`, `--spacing-card-padding`             |
| Restore vN (confirm)    | `Button` primary                       | `--el-accent` / `--el-accent-text`                                                                              | `--radius-btn`, `--height-btn-md`                                        |
| Refusal callout         | base state 9's callout                 | `--el-danger-surface`, border `--el-danger`, glyph `--el-danger-on-surface`, text `--el-danger-surface-text`    | `--radius-card`                                                          |
| Toast                   | `Toast` success                        | `--el-page-bg`, border `--el-success`, glyph `--el-success`, title `--el-text`                                  | `--radius-card`, `--shadow-elevated`                                     |

`--el-danger-text` is not used (no danger fill exists on this surface). The board annotations
(`.ph-panelNote`, `.ph-boardTag`) are `--el-text-secondary` on `--el-surface`.

### Copy — history

New keys live under `pages.history.*`. ICU arguments as in the shipped catalogue (`{number}`, `{from}`).

| Key                              | en                                                                                                                        | zh                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `pages.history.open`             | History                                                                                                                   | 历史记录                                                                      |
| `pages.history.title`            | History                                                                                                                   | 历史记录                                                                      |
| `pages.history.close`            | Close history                                                                                                             | 关闭历史记录                                                                  |
| `pages.history.listLabel`        | Versions of this page                                                                                                     | 此页面的版本                                                                  |
| `pages.history.version`          | v{number}                                                                                                                 | v{number}                                                                     |
| `pages.history.versionLabel`     | Version {number}                                                                                                          | 第 {number} 版                                                                |
| `pages.history.current`          | Current                                                                                                                   | 当前                                                                          |
| `pages.history.you`              | You                                                                                                                       | 你                                                                            |
| `pages.history.restoredFrom`     | Restored from v{number}                                                                                                   | 从 v{number} 恢复                                                             |
| `pages.history.noLongerKept`     | (no longer kept)                                                                                                          | （已不再保留）                                                                |
| `pages.history.loading`          | Loading history                                                                                                           | 正在加载历史记录                                                              |
| `pages.history.loadFailed`       | Couldn’t load the history.                                                                                                | 无法加载历史记录。                                                            |
| `pages.history.retry`            | Try again                                                                                                                 | 重试                                                                          |
| `pages.history.loadMore`         | Load more                                                                                                                 | 加载更多                                                                      |
| `pages.history.keepsLatest`      | A page keeps its latest 100 versions.                                                                                     | 页面保留最近的 100 个版本。                                                   |
| `pages.history.onlyVersion`      | This is the only version so far. Each editing session adds one.                                                           | 这是目前唯一的版本。每次编辑会话都会新增一个版本。                            |
| `pages.history.compare.label`    | Comparing v{number} with the current page                                                                                 | 正在将 v{number} 与当前页面对比                                               |
| `pages.history.compare.current`  | Current page                                                                                                              | 当前页面                                                                      |
| `pages.history.compare.close`    | Close v{number}                                                                                                           | 关闭 v{number}                                                                |
| `pages.history.restore`          | Restore this version                                                                                                      | 恢复此版本                                                                    |
| `pages.history.confirm.title`    | Restore v{number}?                                                                                                        | 恢复 v{number}？                                                              |
| `pages.history.confirm.body`     | The page will show v{number}’s content as a new version. Nothing is deleted.                                              | 页面将以新版本的形式显示 v{number} 的内容。不会删除任何内容。                 |
| `pages.history.confirm.action`   | Restore v{number}                                                                                                         | 恢复 v{number}                                                                |
| `pages.history.restoring`        | Restoring…                                                                                                                | 正在恢复…                                                                     |
| `pages.history.restored`         | Restored v{from} as v{number}.                                                                                            | 已将 v{from} 恢复为 v{number}。                                               |
| `pages.history.refusal.tooLarge` | v{number} can’t be restored: the page would pass its 2 MB limit. Nothing was changed.                                     | 无法恢复 v{number}：页面将超过 2 MB 的上限。未做任何更改。                    |
| `pages.history.refusal.gone`     | v{number} is no longer kept — a page keeps its latest 100 versions. Nothing was changed, and the list has been refreshed. | v{number} 已不再保留——页面只保留最近的 100 个版本。未做任何更改，列表已刷新。 |
| `pages.history.unsavedHold`      | Restore is held until your edits are saved. It becomes available as soon as the page says Saved.                          | 在你的编辑保存之前无法恢复。页面显示“已保存”后即可恢复。                      |
| `common.cancel` (exists)         | Cancel                                                                                                                    | 取消                                                                          |
| `common.close` (exists)          | Close                                                                                                                     | 关闭                                                                          |
| `pages.editor.status.*` (exists) | Saved · Saving… · Offline — edits kept · Not saved                                                                        | 已保存 · 正在保存… · 离线——编辑已保留 · 未保存                                |

- **Times carry no key**: relative under 24 hours through `Intl.RelativeTimeFormat`, absolute after
  through `Intl.DateTimeFormat`, both in the active locale (§ _A version row_, item 4).
- `pages.history.unsavedHold` names **Saved** because that is the word the writer's indicator shows
  (`pages.editor.status.saved`); the zh string quotes 已保存 for the same reason. If the indicator's word
  changes, this string changes with it.
- `pages.history.retry` carries the same words as `common.retry`; a builder may reuse `common.retry`
  instead of adding the key — the words are what is specified.
- `{number}` in `pages.history.refusal.*` is the version the reader tried to restore; the 2 MB and 100 are
  written into the copy, as base state 9 writes 2 MB (`PAGE_BODY_MAX_BYTES`, `PAGE_VERSION_CAP`).

### Open questions handed to the cards

- **Esc order.** Drawn as: confirm → compare → panel, one layer per press. If the shell already binds Esc
  for something on this route, that binding wins and this order follows it.
- **The new-row tint** fades after a moment; the duration is the builder's (the toast's own lifetime is a
  fair default), and under `prefers-reduced-motion` the tint simply is not applied.
- **Restoring an agent's version.** An agent's markdown write is a save by the token's user (ADR §6), so
  its row shows that user; nothing marks it as an agent's. If agent authorship should be visible here,
  that is a model change, not a design one.

### Not drawn here

- **A character or block diff** between versions — out of scope by the card; compare is side by side.
- **Naming or pinning a version**, and **deleting a single version** — neither exists in the model.
- **History of an archived page** — MOTIR-5755, drawn in § _Archive, restore and delete_ below
  (`page--archived.mock.html` panel 5).
- **The page tree sidebar and breadcrumb** — MOTIR-7367's, unchanged; drawn only as context.
- **Co-editing while comparing** — MOTIR-5750.

## Embed a work item (MOTIR-7566 · MOTIR-9179)

Delta mock: [`page--work-item-embed.mock.html`](./page--work-item-embed.mock.html), thirteen panels, light and
dark on each state, zh on panel 13. It amends the page body drawn in `page.mock.html` and composes with the
comparison column of `page--history.mock.html`; neither is edited. Colour is `--el-*` only and shape is the
element shape tokens; the mock declares the Tier-3 block on every `[data-theme]` scope.

A work item embedded in a page is a **block**, the mention's block twin. It stores the item's id and its key
at insertion and nothing else (MOTIR-9180): the five facts below are read live, per reader, so a card never
shows a fact the reader may not see and never goes stale.

### The card

| Element          | Spec                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frame            | Block in the prose column, `--radius-card`, `--spacing-card-padding-12` × `-16`, `--el-card` fill, 1px `--el-border`, no shadow, 12px block rhythm like an image or table.                              |
| Meta line        | Type glyph (omitted when the type is null, no placeholder), key in mono `--el-text-identifier`, status `Pill`, assignee avatar and name at the trailing end.                                            |
| Type glyph       | `--el-type-<kind>` hue, `role="img"`, name `pages.embed.typeLabel`.                                                                                                                                     |
| Status           | The workflow status label, tone by category: `todo` lavender, `in_progress` sky, `done` mint, no category neutral. No status draws `pages.embed.noStatus` as a dashed chip so the slot keeps its width. |
| Assignee         | Avatar (`--el-avatar-*`) and the person's name. None draws a dashed ring and `pages.embed.unassigned`.                                                                                                  |
| Title            | `--el-text-strong`, 15px/600, two-line clamp with the full title in `title`. It is the only part that truncates.                                                                                        |
| Narrow (< 640px) | The assignee wraps to its own line under the title; nothing else truncates.                                                                                                                             |

### States

- **Edit, resting**: not a link (a link that follows a click in an editable document fights the caret).
  `contenteditable="false"`, `role="group"`, name `pages.embed.cardLabel`.
- **Edit, hover / selected**: a control cluster at the trailing top edge, Open and the ⋯ menu, both
  `--height-control-32` icon buttons. Selected adds the shipped focus ring (`--focus-ring-color`) and pins the
  cluster visible. The ⋯ menu holds _Show as inline mention_, a rule, then _Remove card_ in
  `--el-danger-on-surface` (never `--el-danger-text`). Backspace and Delete also remove it.
- **Read**: the whole card is ONE `<a>` whose name is its own content (key, title, type gloss, status word,
  assignee). No interactive descendant, so a link never nests in a link. Hover: `--el-surface-soft` fill and an
  underlined title.
- **Unavailable**: a deleted item, an item the reader may not browse and an id with no entry draw the same
  card, dashed border, warning glyph (`--el-warning-text`) and `pages.embed.unavailable`, with
  `pages.embed.unavailableTitle` as its tooltip. No key, title, type, status or assignee, and not a link in
  read. This is the rule `WorkItemChipView` already records. An item of another project the reader can browse
  renders live.
- **Archived but readable**: all five facts in an `--el-surface-soft` frame with a neutral _Archived_ pill; it
  still links.
- **Just inserted**: drawn from the picked row and identical to resting.
- **Placement**: anywhere a block can sit (list item, table cell). Not in a code block.
- **Viewer** (read-only page): the read card, no toolbar, cluster, menu or convert affordance.
- **History comparison**: the read card, live facts under the reader's access, never the facts as saved.

### Toolbar and picker

- The toolbar gains a text button, _Embed work item_ (`pages.editor.toolbar.embedWorkItem`), in the shipped
  `TEXT_BUTTON` grammar, straight after the shipped Work item control, which is unchanged. It opens the
  picker in **card** mode, is disabled inside a code block with `pages.editor.toolbar.embedWorkItemInCode` as
  its title, and shows the focus ring on keyboard focus.
- The picker gains an **insert-as band** at its foot: _Insert as_ with a two-segment control (Inline mention |
  Card) and `pages.embed.insertHint`. `@` opens it in mention mode (unchanged), the toolbar opens it in card
  mode. A segment switches by mousedown, and Tab switches while the picker is open, so focus never leaves the
  editor. Enter on a row inserts in the chosen form. Rows and the picker's error, empty and loading states are
  the shipped ones.

### Chip ↔ card

- **Chip → card**: the package wrapper adds one icon button (`pages.embed.toCard`) beside the live chip on
  hover and selection, never inside it; Mod-Enter does the same. One transaction splits the chip's paragraph
  around the card, selects it, and one undo returns the chip.
- **Card → chip**: the card's ⋯ menu (_Show as inline mention_), one transaction, one undo.

### Copy (new keys; page content is never translated)

| Key                                        | en                                               | zh                             |
| ------------------------------------------ | ------------------------------------------------ | ------------------------------ |
| `pages.embed.unavailable`                  | Work item unavailable                            | 工作项不可用                   |
| `pages.embed.unavailableTitle`             | This work item was deleted, or you can’t view it | 该工作项已被删除，或你无权查看 |
| `pages.embed.noStatus`                     | No status                                        | 无状态                         |
| `pages.embed.unassigned`                   | Unassigned                                       | 未分配                         |
| `pages.embed.archived`                     | Archived                                         | 已归档                         |
| `pages.embed.typeLabel`                    | Type: {type}                                     | 类型：{type}                   |
| `pages.embed.cardLabel`                    | Work item {key}                                  | 工作项 {key}                   |
| `pages.embed.open`                         | Open work item                                   | 打开工作项                     |
| `pages.embed.menu`                         | Card options                                     | 卡片选项                       |
| `pages.embed.toMention`                    | Show as inline mention                           | 显示为行内提及                 |
| `pages.embed.toCard`                       | Show as card                                     | 显示为卡片                     |
| `pages.embed.remove`                       | Remove card                                      | 移除卡片                       |
| `pages.embed.insertAs`                     | Insert as                                        | 插入为                         |
| `pages.embed.insertMention`                | Inline mention                                   | 行内提及                       |
| `pages.embed.insertCard`                   | Card                                             | 卡片                           |
| `pages.embed.insertHint`                   | Tab to switch · Enter to insert                  | 按 Tab 切换 · 按 Enter 插入    |
| `pages.editor.toolbar.embedWorkItem`       | Embed work item                                  | 嵌入工作项                     |
| `pages.editor.toolbar.embedWorkItemTip`    | Embed a work item as a card                      | 将工作项嵌入为卡片             |
| `pages.editor.toolbar.embedWorkItemInCode` | A card can’t go in a code block                  | 代码块中不能放置卡片           |

### Open questions handed to the cards

- The chip has no design asset of record, so panel 9 draws its hover and selected states; the builder keeps
  the shipped chip unchanged and adds only the wrapper control.
- Whether the mention-search result carries `type` and `assignee` is MOTIR-9181's (done); the picker rows
  draw them as context.

### Not drawn here

- Editing the work item from the card, a size or width variant, or a card for anything but a work item.
- The picker's error, empty and loading states (shipped).

## The page's Linked work items strip (MOTIR-7567 · hand links)

**Story MOTIR-7567 · design subtask MOTIR-9196.** A DELTA of `page.mock.html` states 6–12 (the page at its
own address, drawn by `PageView.tsx`): the **Linked work items** strip between the title row and the
editor — the work items linked to this page **by hand**, as the product's live work-item chips, with **Link
work item**, **Unlink** on each row, **Show more** when the read served a cursor, and — when there is
nothing to show and nobody to show it to — no strip at all. `page--linked-work-items.mock.html`, panels
1–12, each in light and dark.

The other end of the same link — the work item's **Pages** section — is the Pages-section design's
(MOTIR-9195, `design/work-items/design-notes.md`); this asset neither draws it nor allocates anything
inside it. The chip's spec of record would be `page--work-item-mention.mock.html`, which
`workItemMention.tsx` and `WorkItemPicker.tsx` cite and which does not resolve on `main`; the chip is
therefore drawn from those two components and `WorkItemRefChip.tsx` themselves, and **if that mock lands it
governs and this asset is corrected against it**.

### Panel table

| Panel | Frame                                        |
| ----- | -------------------------------------------- |
| 1     | Populated, a reader who may link             |
| 2     | Populated, a Viewer                          |
| 3     | Empty, a reader who may link                 |
| 4     | Hidden                                       |
| 5     | Loading, the linkable reader                 |
| 6     | First read failed                            |
| 7     | The row: live, archived, unavailable         |
| 8     | At the page size: Show more, pending, failed |
| 9     | The picker in six boards                     |
| 10    | Linking in flight, and the three refusals    |
| 11    | Unlink busy, unlinked, failed                |
| 12    | ~390px, the picker at 390px, compare mode    |

### Decisions

- **D1 — the strip is a bare band**, no card frame and no border, between the title row and the editor's
  `mt-3` slot. It touches neither the title row's controls nor the page menu.
- **D2 — one rule chooses among panels 1–4:** paint iff the page is live AND (the read served rows OR this
  reader may link). A loading frame is drawn only for a reader the capability says may link, and an
  archived page mounts no strip and issues no read (the story hides a page's hand links on both sides until
  it is restored).
- **D3 — the capability is its own value.** `PageView`'s `canEdit` is the page's own edit right and gates
  the title, the page menu and version restore, so it cannot answer for these controls. The route resolves
  `work_item:edit` from `ProjectPageContext.permissions()` before the first paint, so the frame can be
  drawn on it. Which key the write asserts is the write path's; this asset only renders it.
- **D4 — no control while loading.** A control must not appear over a list that has not answered, and a
  reader who may not link gets no frame at all (a promise the product would then withdraw).
- **D5 — an unanswered read never renders as _no links_** and never draws the control (panel 6).
- **D6 — three renderings of four data states** (panel 7). Live, archived (the shipped `is-archived` chip,
  still navigable — a hand link can predate the archive, so it is never drawn as unavailable), and
  Unavailable for both `accessible: false` and `summary: null`: chip-shaped, non-interactive, no key, no
  title, no status, keeping its Unlink. The strip cannot use the chip's bare-key fallback: that exists for
  a body token, where the author typed the key, and this row's only data is an id.
- **D7 — the strip never re-sorts.** Newest hand link first, the read's order, so a row that just arrived
  settles where it already is.
- **D8 — paging.** Fifty per read, capped at 100 (`levelPageSize`, behind
  `lib/pages/workItemPagesCursor.ts`). Show more appends in place and keeps scroll position and focus; no
  count line, since a keyset read knows no total; no hand-made row is ever truncated off the list. A failed
  page retries exactly the cursor that failed, never the first page.
- **D9 — the picker is its own popover over the project-scoped search** (`?q=&projectId=`, an eight-row
  window, the minimum-length floor and a 250 ms settle). **No candidate carries an already-linked mark:**
  the strip's rows are keyset-paged and a first page's knowledge would be a half-truth, so the write's
  refusal answers.
- **D10 — a window, not a total.** Exactly eight rows back shows one quiet line, _More work items match —
  keep typing to narrow._ — the search has no cursor, so the picker says it is a window.
- **D11 — a search failure is never the no-results line**, and offers one active option, Try again, so
  Enter retries without leaving the keyboard.
- **D12 — one press, no confirm, no toast.** Removing a hand link changes nothing but this list and is one
  click to remake; the row's arrival and its removal are the feedback, announced once through the polite
  live region.
- **D13 — already-linked is informational.** The pair was linked after this strip's read, from the work
  item's side or another tab: no second row appears and the existing one stays single.
- **D14 — compare mode.** Links belong to the page, not to a version: the strip spans the full content
  width **above** the two compare columns and is never duplicated inside either.

### Per-element colour and shape

| Element          | Primitive                                              | Colour and shape                                                                                                         |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Strip            | a bare band on the page canvas                         | spacing only                                                                                                             |
| Label            | 12.5px semibold                                        | `--el-text-secondary`                                                                                                    |
| Chip             | the shipped `.wi-chip`, `max-w-full`, title truncating | its own classes; `is-archived` and `is-noaccess` reused; 6px gaps                                                        |
| Unlink           | icon button OUTSIDE the chip's anchor                  | `--el-text-secondary`, hover `--el-danger-on-surface`; `--height-control` square, `--radius-control`                     |
| Link work item   | `Button` secondary sm + `Plus`                         | `--el-button-border`, `--el-text`; `--radius-btn`, `--height-btn-sm`                                                     |
| Skeleton bars    | two chip-shaped blocks, `aria-hidden`                  | `--el-muted`, `--radius-badge`                                                                                           |
| Inline alert row | `TriangleAlert` + sentence + action                    | glyph `--el-danger-on-surface`, text `--el-text`, action `--el-link`                                                     |
| Already linked   | informational line                                     | `--el-tint-sky` with `--el-text-strong`                                                                                  |
| Picker panel     | the `@` popover surface                                | `--el-page-bg`, `--el-border`, `--radius-card`, `--shadow-elevated`, max 22rem, capped to the viewport minus the gutters |
| Picker row       | type icon · mono key · title                           | `--el-text`; active `--el-surface`, `--radius-control`                                                                   |

**Ink.** Every secondary line is `--el-text-secondary`; `--el-text-faint` is not used; `--el-text-muted` is
the picker field's placeholder only. The shipped archived chip's own ink is `--el-text-faint`, which clears
AA on no surface (2.37–2.61:1); this asset draws the archived and unavailable chips in `--el-text-secondary`
and the build card should carry that correction, since the chip is its to restyle.

### Copy

Indicative key names under the build card's group; the words are this asset's and a value that differs is
drift to correct.

| Key                | en                                               | zh                                   |
| ------------------ | ------------------------------------------------ | ------------------------------------ |
| `title`            | Linked work items                                | 关联的工作项                         |
| `listAria`         | Work items linked by hand                        | 手动关联的工作项                     |
| `link`             | Link work item                                   | 关联工作项                           |
| `unlinkAria`       | Unlink {key}                                     | 取消关联 {key}                       |
| `empty`            | No work items linked by hand yet.                | 还没有手动关联的工作项。             |
| `loading`          | Loading linked work items…                       | 正在加载关联的工作项…                |
| `readFailed`       | Couldn’t load linked work items.                 | 无法加载关联的工作项。               |
| `showMore`         | Show more                                        | 显示更多                             |
| `loadMoreFailed`   | Couldn’t load the rest of the linked work items. | 无法加载其余的关联工作项。           |
| `unavailable`      | Unavailable                                      | 不可用                               |
| `unavailableTitle` | This work item isn’t available to you.           | 此工作项对你不可用。                 |
| `pickerLabel`      | Work items in this project                       | 此项目中的工作项                     |
| `typeToSearch`     | Type at least {min} characters to search.        | 至少输入 {min} 个字符开始搜索。      |
| `searching`        | Searching…                                       | 正在搜索…                            |
| `noResults`        | No work items match.                             | 没有匹配的工作项。                   |
| `moreMatch`        | More work items match — keep typing to narrow.   | 还有更多匹配项——继续输入可缩小范围。 |
| `searchFailed`     | Couldn’t search work items.                      | 无法搜索工作项。                     |
| `alreadyLinked`    | That work item is already linked to this page.   | 该工作项已与此页面关联。             |
| `writeFailed`      | Couldn’t link that work item. Try again.         | 无法关联该工作项，请重试。           |
| `refused`          | You can’t change this page’s links.              | 你无法更改此页面的关联。             |
| `gone`             | That work item no longer exists.                 | 该工作项已不存在。                   |
| `unlinkFailed`     | Couldn’t unlink that work item. Try again.       | 无法取消关联该工作项，请重试。       |

- **Reused, by key only:** Try again is `common.retry`; the word for a hand-made link, where the strip
  needs it, is `issueViews.pagesSourceManual`'s. Their values are read from the catalogue, never retyped.
- `{min}` is the picker's minimum query length, interpolated so it cannot drift from the search it
  describes. `{key}` is the identifier, never the title — a title can be long and can change between the
  read and the answer. The strip raises no toast, so no toast strings exist.

### Obligations handed to the cards

**To the strip's build card (MOTIR-9200):**

- mount the strip between the title row and the editor slot in `PageView`, and only for a live page;
- take the link capability as its own prop, resolved in `page.tsx` from `ProjectPageContext.permissions()`
  — **not** `PageView`'s `canEdit` — so the frame can paint before the read settles;
- draw rows in the shipped `wi-chip` classes and their `is-archived` / `is-noaccess` variants, with
  **Unlink** outside the chip's anchor and the same Unavailable drawing for both `accessible: false` and
  `summary: null`;
- build the picker as a popover with its own field over
  `GET /api/work-items/mention-search?q=&projectId=<this page's project>`, with the two-character floor and
  the 250 ms settle, and **do not mount `packages/pages/src/editor/WorkItemPicker.tsx`** — it is the `@`
  suggestion's listbox, takes its query as a prop and receives its keys from Tiptap, so it cannot live
  outside the editor;
- export or move the route's eight-row window beside the client fetcher so the full-window line can be
  drawn;
- page at fifty with **Show more** and the read's cursor, and write the `en` + `zh` entries above into the
  catalogue.

**From the page-side read (MOTIR-9198)** — per row the work item's id, its `linkedAt` and either the live
summary or the unavailable arm; once, `nextCursor` and `canLink`; and the archived-page answer (no rows, no
capability). **From the hand-link write path (MOTIR-9197)** — the two operations the controls call
(`POST /api/work-items/[id]/pages`, `DELETE /api/work-items/[id]/pages/[pageId]`) and the refusals this
asset words; it names the sentences, never the error codes. **To E2E and the clip (MOTIR-9202)** — panels
1, 2, 7, 10 and 11 are the page-side acceptance path, and the accessible names it resolves controls by come
from the copy table.

### Allocation sweep

**GIVES** the build and E2E cards the panels and copy above. **TAKES** from none. It composes with three
sibling cards: the Pages-section design (MOTIR-9195), the page-side read (MOTIR-9198) and the write path
(MOTIR-9197).

### What this does not decide

The work item's Pages section and its picker; the read's order beyond "newest hand link first"; the write
path's error names; embedded cards; and the page tree and breadcrumb (MOTIR-7367's, unchanged).

## Search from the page tree

One **Search box** above the `/pages` tree finds a
page by a word in its title or text, or by what it is about. While a query is active a result list
replaces the tree; clearing the box brings the tree back. This section **amends** § `/pages` — the tree
(`pages--tree.mock.html`) by delta mock; that mock is not edited:

| Amends                                                | By                              | Panels |
| ----------------------------------------------------- | ------------------------------- | ------ |
| § `/pages` — the tree, `pages--tree.mock.html` (1–12) | `pages--tree--search.mock.html` | 1–10   |

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/theme.css`, and the shipped surface:
  `app/(authed)/pages/page.tsx` (the header with Archived pages, New folder and New page, then the body
  in an in-page `<Suspense>`), `app/(authed)/pages/_components/PagesIndex.tsx`,
  `components/pages/tree/PageTree.tsx` (the failed-read row with Try again, Load more),
  `app/(authed)/items/[key]/_components/PagePlace.tsx` (the place breadcrumb) and `lib/dto/pages.ts`.
- **Verdict: ON MOTIR DESIGN (branch a)**, as § The page tree recorded. The mock is built the way its
  base is: the base's token block copied in, plus `--color-tint-yellow` / `--el-tint-yellow` and three
  density steps (`--spacing-control-x-12`, `--spacing-control-y-8`, `--spacing-card-padding-12`) copied
  from `theme.css`. The header is drawn as `/pages` ships it today, with Archived pages, which the tree
  mock predates.
- **Parts:** the input, `Button` and the alert row are the package's or the tree's own; the Hit row and
  the result list are **product-local components** (they know pages); the Hit place is the shipped
  `Place`. Nothing is proposed for the package.

### Access path (drawn, panel 1)

The shipped **Pages** rail row → `/pages` → the **Search box**, the first thing in the page body: under
the header, above the tree. A reader without `page:view` never reaches it: `/pages` answers its existing
404 (`notFound()` before the tree renders), and the search route refuses with no page data. So there is
**no in-page no-access state**, and none is drawn.

### Elements

| Element            | What it is                                                                                                                                                 | Colour / shape                                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Search box         | A search input, max 520px, with a leading `Search` glyph and the placeholder; `role="search"`, name `pages.search.label`                                   | `--el-input-border`, `--el-page-bg`, `--radius-input`, `--height-input`, `--spacing-input-x`; focus `--focus-ring-color` ring; glyph `--el-icon-muted` |
| Clear control      | `X` icon button at the trailing end, shown once the box holds any character (spaces included)                                                              | `--el-text-secondary`, `--height-btn-sm` square, `--radius-control`, `--spacing-icon-btn`                                                              |
| Pending indicator  | A spinner in the box before Clear, `role="status"`, announced once as `pages.search.pending`                                                               | `--el-text-secondary`                                                                                                                                  |
| Empty hint         | A helper line under the box while it holds focus and its query is empty or only spaces; info glyph                                                         | 12.5px `--el-text-secondary`; glyph `--el-icon-muted`                                                                                                  |
| Too-long hint      | The same helper line, naming the 200-character limit                                                                                                       | as the Empty hint: informational, never the danger tone                                                                                                |
| Hit row            | One link to `/pages/{id}`: the page glyph, then the Hit title, the Hit place and the Hit snippet; min 40px, the tree's row rhythm                          | `--spacing-control-y-8` × `--spacing-control-x-12`; hover `--el-surface`; focus inset `--focus-ring-color` ring; rules `--el-border-soft`              |
| Hit title          | The page title as written (never translated)                                                                                                               | 14px/500 `--el-text`, one line, ellipsis                                                                                                               |
| Hit place          | The shipped `Place`: the root crumb, each folder with its folder glyph, the parent page; the root crumb alone at the root; folds past five segments to "…" | 12px `--el-text-secondary`, separators `--el-icon-muted`                                                                                               |
| Hit snippet        | The service's plain text, two lines at most; absent when the snippet is `''`                                                                               | 13px `--el-text-secondary`; emphasis `--el-tint-yellow` fill + `--el-text-strong` + weight 600, `--radius-kbd`                                         |
| Result list        | A list in the tree's card frame, name `pages.search.results`                                                                                               | `--el-card`, `--el-border`, `--radius-card`                                                                                                            |
| Load more control  | The list's last band, a link-styled button with `ChevronDown`, as the tree's Load more; in flight it reads `pages.search.loading` with the spinner         | `--el-link`; band text `--el-text-secondary`                                                                                                           |
| Degraded note      | One line above the hits, info glyph, `role="note"`                                                                                                         | `--el-tint-sky` fill, `--el-text-strong` ink, `--radius-control`; never an error colour, icon, toast or modal                                          |
| No-results message | In the list's place: the sentence naming the query, and a secondary small `Button` with `X`, its clear control                                             | `--el-card` frame; text `--el-text`                                                                                                                    |
| Error state        | The tree's failed-read row: `AlertCircle`, one sentence, a secondary small Try again, its Retry control                                                    | glyph `--el-danger`, text `--el-text`, in the tree's card frame                                                                                        |

### Behaviour drawn

- **Idle (1):** the empty box above the unchanged tree. There is **no mode toggle**: the member never
  chooses full-text or meaning search.
- **Focused, empty or whitespace query (2):** the Empty hint shows; nothing is requested, no Pending
  indicator, and the tree stays. A blank query never lists every page.
- **Loading (3):** the first search shows the Pending indicator and three row-shaped blocks where the
  list will be. A later search keeps the previous hits visible and clickable until the new answer
  replaces them; an older answer never overwrites a newer one.
- **Results (4):** the three snippet cases. **Word match:** each query word found in the snippet is
  emphasised in the browser (the service's `ts_headline` carries no markers), by weight and tint, never
  colour alone. **Meaning only:** the body's opening words, nothing emphasised. **Empty body:** title
  and place only. `rank` is never shown; the list keeps the service's order.
- **Load more (5):** in flight it reads Loading… while the hits above stay put; a failed next page
  shows the Error state's sentence and Retry in that band, retrying the same page. The last page has no
  band, and no count is shown: the search knows no total.
- **Too long (6):** a query over 200 characters after trimming (`PAGE_SEARCH_QUERY_MAX_LENGTH`) shows
  the Too-long hint; the tree or the previous list stays. It is a hint, not an error screen.
- **No results (7):** the message names the query as typed; Clear search empties the box and brings the
  tree back. Distinct from Loading and from Error.
- **Degraded (8):** `full-text-only` and `not-indexed` each show the Degraded note above the hits; a
  `not-indexed` answer with no hits shows the No-results message under the note. The copy is the app's,
  keyed by `mode`; the service's English `message` is not shown.
- **Error (9):** any failure other than a named refusal. Retry repeats the same query; the header and the
  box stay usable, and editing the query searches again.
- **Keyboard (10):** the Search box → each hit, top to bottom → Load more, each with its focus ring.
  Down from the box moves to the first hit; Up and Down move between hits; Up from the first hit returns
  to the box; Enter opens the focused hit; Escape in the box, or Clear, empties it and brings the tree
  back; Escape on a hit returns focus to the box.

### Copy (new keys; page titles and snippets are never translated)

| Key                            | en                                                                       | zh                                           |
| ------------------------------ | ------------------------------------------------------------------------ | -------------------------------------------- |
| `pages.search.label`           | Search pages                                                             | 搜索页面                                     |
| `pages.search.placeholder`     | Search pages by a word or by meaning                                     | 按关键词或含义搜索页面                       |
| `pages.search.clear`           | Clear search                                                             | 清除搜索                                     |
| `pages.search.pending`         | Searching…                                                               | 正在搜索…                                    |
| `pages.search.emptyHint`       | Type a word or a phrase to search titles and page text.                  | 输入关键词或短语，搜索标题和页面正文。       |
| `pages.search.tooLong`         | Searches are limited to {limit} characters — shorten it to search.       | 搜索最多 {limit} 个字符，请缩短后再搜索。    |
| `pages.search.mode.fullText`   | Showing word matches only — meaning search didn’t run this time.         | 仅显示关键词匹配——本次未进行语义搜索。       |
| `pages.search.mode.notIndexed` | Showing word matches only — pages aren’t indexed for meaning search yet. | 仅显示关键词匹配——页面尚未建立语义搜索索引。 |
| `pages.search.noResults`       | No pages match “{query}”.                                                | 没有页面匹配“{query}”。                      |
| `pages.search.failed`          | Couldn’t search the pages.                                               | 无法搜索页面。                               |
| `pages.search.results`         | Search results                                                           | 搜索结果                                     |
| `pages.search.loading`         | Loading…                                                                 | 正在加载…                                    |

Reused: `common.retry` (Try again / 重试), `pages.tree.loadMore` (Load more / 加载更多),
`pages.tree.breadcrumb.*` through `Place`.

### Not drawn here

- An in-page no-access state, or a mode toggle.
- App-wide or command-palette search; filters, sort, saved searches or a similarity threshold;
  searching archived pages.
- The tree rows, the header and the rail, which are the approved mocks' and the shipped page's.

---

## Discussion (MOTIR-10866 · MOTIR-10870)

**Story MOTIR-10866 · design subtask MOTIR-10870.** A project member reading a page opens the page's
**discussion panel** beside it and talks about the page as a whole: reads the open threads, replies, writes
a comment with an @-mention, edits or deletes their own, resolves a settled thread and finds it again under
Resolved. A viewer reads the same panel with no controls. This section **amends** § _The page —
`/pages/<id>` (states 6–12)_ (`page.mock.html`) and sits beside § _History_ (`page--history.mock.html`),
whose right-hand column it shares, by a new delta mock. Neither mock is edited.

| Amends                                                     | By                           | Panels |
| ---------------------------------------------------------- | ---------------------------- | ------ |
| § The page — `/pages/<id>` (states 6–12), `page.mock.html` | `page--discussion.mock.html` | 1–15   |
| § History — the panel's column (states 2–6)                | `page--discussion.mock.html` | 12, 13 |

**References.** Google Docs' and Confluence's page comments for the model (a thread per question, replies
one level deep, **Resolve** moves a thread out of the way and keeps it findable). Notion's page-discussion
side panel for the layout: the discussion opens **beside** the page, as History already does here.

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (0.22.2, exports `./mock`), the
  shipped page — `app/(authed)/pages/[pageId]/page.tsx`, `_components/PageView.tsx` (the title row with
  History, the archived banner), `_components/PageHistoryPanel.tsx` (the column, its head and close
  grammar), `components/pages/tree/PageSidebarLayout.tsx`, `PageTree.tsx`, `PageBreadcrumb.tsx`,
  `components/pages/archive/PageArchivedBanner.tsx` — and the shipped work-item thread —
  `app/(authed)/items/[key]/_components/CommentsSection.tsx`, `CommentRow.tsx`, `CommentComposer.tsx`,
  `components/ui/MarkdownEditor.tsx`, `components/ui/markdownEditorMentions.tsx` (`MentionList`),
  `components/ui/MarkdownView.tsx`, `components/ui/markdown-editor.css` (the mention chip).
- **Verdict: ON MOTIR DESIGN (branch a).** Both checks hold. The mock is built with
  **`renderMock`** from `@motir/design-system/mock` at the app's default axes (`warm-editorial` ·
  `motir` · `motir`), `boardWidth: 'full'`, from the **real shipped parts** rendered with
  `react-dom/server`: `Button`, `Segmented`, `ErrorState` (package), and the app's own `CommentRow`,
  `Avatar`, `MarkdownView`, `MentionList`, `PageTree`, `PageBreadcrumb` and `PageArchivedBanner`.
  `components/ui/markdown-editor.css` is passed through so the prose and the mention chip render as
  they ship.
- **Drawn in place, because they do not render on the server:** the `MarkdownEditor` frame (Tiptap mounts
  client-side only, `immediatelyRender: false`) is drawn with its exact frame classes and its `compact`
  toolbar set; the delete confirm is `CommentRow`'s `Popover.Content` (Radix portals it) drawn in place;
  the History column is `PageHistoryPanel`'s shell in its loading state, flattened from `fixed` for the
  board. The sheet and column placements are drawn at fixed board widths (1440 / 1280 / 900px) because
  the shipped classes switch at `xl:` against the real viewport.
- **New parts (product-local, they know page comments):** the **Discussion control**, the **discussion
  panel** (`PageDiscussionPanel`), the **thread** wrapper with its **thread actions** and **resolved line**,
  the **read-only line** for the archived reason, and the **quote slot**. Nothing is proposed for the
  package.

### Conventions

The base design's: `--el-*` colour only, the element shape tokens, every state in light, a dark board
(panel 15) with zh beside en, and **page content never translated** (the zh boards show English
comments). Every secondary line is `--el-text-secondary`. `--el-text-muted` appears only where the shipped
`CommentRow` already puts it (its time, Edited marker and quiet actions, on the white `--el-page-bg` panel,
4.54:1); `--el-text-faint` only on the decorative `aria-hidden` empty-state glyphs and the shipped
action-row dots.

### Elements, by name

The names are the code's to claim.

| Element                | What it is                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Discussion control** | The door, in the title row **before History**: `Button variant="secondary" size="sm"`, `MessageSquare` 16px, the visible label _Discussion_ and a **count chip** of OPEN threads (no chip at 0). `aria-expanded`, `aria-controls="page-discussion"`; its accessible name carries the count (_Discussion, 3 open threads_). Pressed look while open: `--el-surface` fill, `--el-border-strong`. |
| **Discussion panel**   | `<aside id="page-discussion" aria-labelledby>`, 340px, `--el-page-bg`, left rule `--el-border` — History's column, by History's grammar (below).                                                                                                                                                                                                                                               |
| **Panel head**         | `MessageSquare` 16px `--el-text-secondary` + _Discussion_ (14px semibold `--el-text`) + the close icon button (_Close discussion_); under it the **Open / Resolved switch** — the shipped `Segmented`, each option's count as its `trailing`. A 1px `--el-border` rule under the head.                                                                                                         |
| **Page composer**      | The shipped `CommentComposer` `new`: at rest the one-line invitation _Comment on this page…_ led by the reader's avatar; focused, the `MarkdownEditor` in `compact` mode with its mention picker, and **Comment**. **One place: the top of the Open list**, so a new thread lands where the reader is looking (Open lists newest first). Not drawn on the Resolved list.                       |
| **Thread**             | `<article aria-label="Thread started by {name}">`: (quote slot) · root comment · replies on the shipped reply rail (`border-l-2 --el-border-soft`, 11px indent) · thread actions. Threads are separated by a 1px `--el-border-soft` rule, `py-4`.                                                                                                                                              |
| **Root comment**       | The shipped `CommentRow` with its Reply control.                                                                                                                                                                                                                                                                                                                                               |
| **Reply**              | The shipped `CommentRow` **without** `onStartReply` — so a reply carries no Reply control. One level deep.                                                                                                                                                                                                                                                                                     |
| **Comment meta**       | `CommentRow`'s own: the 22px initial avatar, author name (13px semibold), relative time (absolute in `title`), and the **Edited marker** _· Edited_ once `editedAt` is set (the edit time in `title`).                                                                                                                                                                                         |
| **Reply control**      | `CommentRow`'s quiet _Reply_, on the root only. It opens the **reply composer** (`CommentComposer` `reply`) at the foot of the rail, the root's author pre-mentioned, Cancel + Reply.                                                                                                                                                                                                          |
| **Comment actions**    | `CommentRow`'s quiet _Edit_ · _Delete_ — on the reader's own comments; on everyone's for a holder of `comment:moderate`. Edit swaps the body for `CommentComposer` `edit` in place (Cancel / Save). Delete opens the **delete confirm** (the shipped popover); on a root it names the replies that go with it.                                                                                 |
| **Thread actions**     | One ghost `Button` sm at the thread's foot: **Resolve** (`CircleCheck` 14px) on an open thread, **Reopen** (`RotateCcw` 14px) on a resolved one. For anyone with `comment:add`, on a live page.                                                                                                                                                                                                |
| **Resolved line**      | At the top of a resolved thread: `CircleCheck` 14px in `--el-success` + _Resolved by {name} · {time}_ (12.5px `--el-text-secondary`, absolute time in `title`); _Resolved {time}_ when the resolver's account is gone (`resolved_by_id` set null).                                                                                                                                             |
| **Quote slot**         | A reserved block above the root: 2px `--el-border-strong` left rule on `--el-surface-soft`, `--radius-control`, `--spacing-control-x/y`, 12px (`gap-3`) to the root. **Empty and not rendered for every page-level thread** (no anchor). The inline-comment work fills it with the quoted passage.                                                                                             |
| **Load more**          | `Button variant="secondary" size="sm"`, full width, _Load more threads_; pending shows the shipped spinner and _Loading…_; failed is the inline alert row (`TriangleAlert` `--el-danger-on-surface`, _Couldn't load more threads._, Try again) keeping the threads already shown.                                                                                                              |
| **Read-only line**     | The shipped `CommentsSection` read-only line (`--el-surface-soft`, 12px `--el-text-secondary`, `--radius-control`): `Eye` + the viewer copy, or `Archive` + the archived copy. At the top of the panel, where the composer would be.                                                                                                                                                           |

### The panel — where it opens, how it closes (panels 2, 12, 13)

- **It follows § History's grammar and shares its column.** Wide (≥ 1440px): a 340px column beside the
  page. **1280–1439px:** the same column, and the page tree yields while either panel is open (the stored
  hide/show preference is not written). **Below 1280px:** a 340px overlay sheet from the right over
  `--el-overlay-scrim` with `--shadow-modal`, `role="dialog"`; focus moves into it and returns to the
  Discussion control on close. The reading column widens beside an open panel exactly as it does for History
  (`data-history-open` today; the code may generalise it to either panel).
- **Only one right-hand column is open at a time.** Pressing Discussion while History is open closes History
  (and its compare) and opens Discussion; pressing History does the reverse. Each control shows pressed only
  while its own panel is open.
- **Closes by:** the close button, **Esc** (when no confirm or picker is open — an open mention picker or
  delete confirm takes the first Esc), pressing **Discussion** again, the scrim (narrow only), and
  **navigating away**. A page opens with the panel closed; the panel does not persist across pages.
- **The lists.** _Open_ is selected when the panel opens. Open threads list **newest first** (by the root's
  `created_at`); resolved threads list by **when they were resolved, newest first**. Each list is
  cursor-paged and ends in Load more while more remain.

### States

| #   | State                    | Panel | What it shows, and its copy                                                                                                                                                                                             |
| --- | ------------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Closed                   | 1     | The page with the Discussion control and its count chip; the control with no chip at 0 open threads; the pressed look.                                                                                                  |
| 2   | Open, populated          | 2     | Three open threads: one with two replies, one with a mention chip, one edited. The reader (Ana) sees Edit and Delete on her own comments only; Resolve on each thread.                                                  |
| 3   | Empty                    | 3     | Composer at rest, then `MessageSquare` (faint, `aria-hidden`), _No comments on this page yet_ (14px semibold `--el-text`) and _Ask a question or leave a note for the people working on it._                            |
| 4   | Empty Resolved list      | 3     | Resolved selected: `CircleCheck` (faint), _No resolved threads_, _Resolve a thread once it’s settled, and it moves here._                                                                                               |
| 5   | Loading                  | 4     | The head at once, the switch with no counts; three thread-shaped `--el-muted` frames, `aria-hidden`; one polite `role="status"` _Loading the discussion_. No composer block until permission is known.                  |
| 6   | List failed              | 4     | The shipped `ErrorState`: _Couldn’t load the discussion_ / _Something went wrong reading this page’s comments._ / Try again. No composer.                                                                               |
| 7   | Write failed             | 8     | The composer keeps its text and shows the shipped inline error (`--el-tint-rose`, `--el-text-strong`, `role="alert"`) saying what failed; a failed Resolve/Reopen shows the same line at the thread's foot. Copy below. |
| 8   | Composing                | 5     | The page composer focused with the picker open on `@b` (people + the work-item section, as on a work item); a chip inserted; a reply composer open with the root's author pre-mentioned.                                |
| 9   | Editing                  | 6     | A comment's body swapped for the editor in place, Cancel / Save.                                                                                                                                                        |
| 10  | Delete confirm           | 6     | On a reply: _Delete this comment? Comments can't be restored._ On a root with replies: _Delete this comment? Also deletes 2 replies — comments can't be restored._ Cancel (ghost) / Delete (danger).                    |
| 11  | Resolved list            | 7     | Threads with the resolved line and Reopen. A resolved thread reads until it is reopened: no Reply, Edit or Delete in it.                                                                                                |
| 12  | Moderator                | 9     | A `comment:moderate` holder sees Edit and Delete on Bo's and Devi's comments too.                                                                                                                                       |
| 13  | Read-only viewer         | 9     | Both lists, every thread, no composer, Reply, comment or thread actions; the line _You can read this discussion, but your role can’t comment on it._ Nothing drawn disabled.                                            |
| 14  | Archived page            | 10    | The shipped archived banner on the page; the panel's threads read-only for everyone (a manager too) with _This page is archived, so its discussion is read-only._ Restoring the page restores the controls.             |
| 15  | Long discussion          | 11    | Load more, its pending and failed looks.                                                                                                                                                                                |
| 16  | Narrow / History is open | 12–13 | 1280px with History open, then Discussion pressed (History closes); below 1280px the overlay sheet.                                                                                                                     |

### Colour and shape — per element

| Element                | Primitive / source                           | Colour                                                                                              | Shape                                                                         |
| ---------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Discussion control     | `Button` secondary sm + `MessageSquare` 16px | `--el-text`, `--el-button-border`; open: `--el-surface`, `--el-border-strong`                       | `--radius-btn`, `--height-btn-sm`, `--spacing-btn-x-sm`                       |
| Count chip             | span inside the control                      | `--el-muted` fill, `--el-text-secondary` ink (6.18:1)                                               | `--radius-badge`, `--spacing-chip-x-4`, 11.5px tabular                        |
| Panel                  | `<aside>`                                    | `--el-page-bg`, left rule `--el-border`                                                             | 340px                                                                         |
| Panel head             | heading + icon button                        | title `--el-text`, glyph `--el-text-secondary`, close `--el-icon-muted` → hover `--el-surface-soft` | close `--radius-control`, `--spacing-icon-btn`                                |
| Open / Resolved switch | `Segmented` (package)                        | the primitive's own; count `trailing` faint → `--el-accent` when active                             | the primitive's own                                                           |
| Narrow sheet           | the same `<aside>` over the scrim            | `--el-overlay-scrim`                                                                                | `--shadow-modal`                                                              |
| Composer (rest)        | `CommentComposer` `new`                      | `--el-surface`, `--el-border` → hover `--el-border-strong`, ink `--el-text-secondary`               | `--radius-input`, `--height-control`, `--spacing-control-x/y`                 |
| Editor                 | `MarkdownEditor` compact                     | `--el-surface`, `--el-border`, focused `--el-editor-focus`                                          | `--radius-input`; toolbar buttons `--radius-control`, `--spacing-control-x-6` |
| Mention picker         | `MentionList`                                | `--el-page-bg`, `--el-border`                                                                       | `--radius-card`, `--shadow-elevated`, `--spacing-card-padding-4`              |
| Mention chip           | `.motir-prose .mention-chip`                 | the shipped chip rule                                                                               | the shipped chip rule                                                         |
| Comment row            | `CommentRow`                                 | name `--el-text`; time / Edited / quiet actions as shipped; body `MarkdownView`                     | actions `--radius-control`, `--spacing-control-x-4` / `-y-2`                  |
| Reply rail             | border on the replies' column                | `--el-border-soft`                                                                                  | `border-l-2`, 11px indent                                                     |
| Thread separator       | `border-b`                                   | `--el-border-soft`                                                                                  | `py-4`                                                                        |
| Thread actions         | `Button` ghost sm                            | the primitive's ghost                                                                               | `--radius-btn`, `--height-btn-sm`                                             |
| Resolved line          | `CircleCheck` 14px + text                    | glyph `--el-success`, text `--el-text-secondary`                                                    | —                                                                             |
| Quote slot             | block                                        | `--el-surface-soft`, left rule `--el-border-strong`                                                 | `--radius-control`, `--spacing-control-x/y`                                   |
| Read-only line         | `CommentsSection`'s line                     | `--el-surface-soft`, `--el-text-secondary`                                                          | `--radius-control`, `--spacing-control-x`, `--spacing-control-y-8`            |
| Empty state            | glyph + two lines                            | glyph `--el-text-faint` (`aria-hidden`), title `--el-text`, body `--el-text-secondary`              | —                                                                             |
| Skeleton               | `CommentSkeleton`'s grammar                  | `--el-muted`                                                                                        | bars `--radius-control`, avatar `rounded-full`                                |
| List failed            | `ErrorState` (package)                       | the primitive's own                                                                                 | the primitive's own                                                           |
| Write-failed line      | `CommentComposer`'s error line               | `--el-tint-rose`, `--el-text-strong`                                                                | `--radius-control`, `--spacing-control-x/y`                                   |
| Delete confirm         | `Popover.Content` + `Button` ghost / danger  | `--el-page-bg`, `--el-border`; Delete `--el-danger` / `--el-danger-text`                            | `--radius-card`, `--shadow-elevated`                                          |
| Load more              | `Button` secondary sm, full width            | `--el-text`, `--el-button-border`                                                                   | `--radius-btn`, `--height-btn-sm`                                             |
| Load more failed       | History's failed row                         | glyph `--el-danger-on-surface`, text `--el-text`                                                    | —                                                                             |

`--el-danger-text` is used only on the danger `Button`'s fill, its one legal place. The board annotations
(`.dp-note`, `.dp-caption`) are `--el-text-secondary` on `--el-surface` / the page.

### Copy — discussion

New keys under `pages.discussion.*`. Reply, Edit, Delete, Save, _· Edited_, the delete confirms and Cancel
reuse the shipped `comments.*` and `common.*` keys, so the page thread reads exactly as the work-item one.

| Key                                       | en                                                                         | zh                                             |
| ----------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------- |
| `pages.discussion.open`                   | Discussion                                                                 | 讨论                                           |
| `pages.discussion.openCount`              | {count, plural, one {# open thread} other {# open threads}}                | {count} 个未解决讨论                           |
| `pages.discussion.title`                  | Discussion                                                                 | 讨论                                           |
| `pages.discussion.close`                  | Close discussion                                                           | 关闭讨论                                       |
| `pages.discussion.switchLabel`            | Show open or resolved threads                                              | 显示未解决或已解决的讨论                       |
| `pages.discussion.listOpen`               | Open                                                                       | 未解决                                         |
| `pages.discussion.listResolved`           | Resolved                                                                   | 已解决                                         |
| `pages.discussion.openThreadsLabel`       | Open threads                                                               | 未解决的讨论                                   |
| `pages.discussion.resolvedThreadsLabel`   | Resolved threads                                                           | 已解决的讨论                                   |
| `pages.discussion.threadLabel`            | Thread started by {name}                                                   | {name} 发起的讨论                              |
| `pages.discussion.composerLabel`          | Comment on this page                                                       | 评论此页面                                     |
| `pages.discussion.addPlaceholder`         | Comment on this page…                                                      | 评论此页面…                                    |
| `pages.discussion.comment`                | Comment                                                                    | 评论                                           |
| `pages.discussion.emptyTitle`             | No comments on this page yet                                               | 此页面还没有评论                               |
| `pages.discussion.emptyBody`              | Ask a question or leave a note for the people working on it.               | 提个问题，或给正在编写它的人留个言。           |
| `pages.discussion.emptyResolvedTitle`     | No resolved threads                                                        | 没有已解决的讨论                               |
| `pages.discussion.emptyResolvedBody`      | Resolve a thread once it’s settled, and it moves here.                     | 讨论有结论后将其标记为已解决，它就会移到这里。 |
| `pages.discussion.loading`                | Loading the discussion                                                     | 正在加载讨论                                   |
| `pages.discussion.loadFailedTitle`        | Couldn’t load the discussion                                               | 无法加载讨论                                   |
| `pages.discussion.loadFailedBody`         | Something went wrong reading this page’s comments.                         | 读取此页面的评论时出错。                       |
| `pages.discussion.loadMore`               | Load more threads                                                          | 加载更多讨论                                   |
| `pages.discussion.loadingMore`            | Loading…                                                                   | 加载中…                                        |
| `pages.discussion.loadMoreFailed`         | Couldn’t load more threads.                                                | 无法加载更多讨论。                             |
| `pages.discussion.resolve`                | Resolve                                                                    | 标记为已解决                                   |
| `pages.discussion.reopen`                 | Reopen                                                                     | 重新打开                                       |
| `pages.discussion.resolvedBy`             | Resolved by {name} · {time}                                                | {name} 标记为已解决 · {time}                   |
| `pages.discussion.resolvedByUnknown`      | Resolved {time}                                                            | 已解决 · {time}                                |
| `pages.discussion.writeFailed.post`       | Couldn’t post your comment. Your text is still here, so you can try again. | 评论未能发布。你的内容仍在这里，可以再试一次。 |
| `pages.discussion.writeFailed.reply`      | Couldn’t post your reply. Your text is still here, so you can try again.   | 回复未能发布。你的内容仍在这里，可以再试一次。 |
| `pages.discussion.writeFailed.edit`       | Couldn’t save your edit. Your text is still here, so you can try again.    | 修改未能保存。你的内容仍在这里，可以再试一次。 |
| `pages.discussion.writeFailed.resolve`    | Couldn’t resolve this thread. Try again.                                   | 无法将此讨论标记为已解决，请重试。             |
| `pages.discussion.writeFailed.reopen`     | Couldn’t reopen this thread. Try again.                                    | 无法重新打开此讨论，请重试。                   |
| `pages.discussion.writeFailed.archived`   | This page was archived, so its discussion is now read-only.                | 此页面已归档，其讨论现为只读。                 |
| `pages.discussion.writeFailed.replyDepth` | You can only reply to the first comment in a thread.                       | 只能回复讨论中的第一条评论。                   |
| `pages.discussion.readOnlyViewer`         | You can read this discussion, but your role can’t comment on it.           | 你可以阅读此讨论，但你的角色不能发表评论。     |
| `pages.discussion.readOnlyArchived`       | This page is archived, so its discussion is read-only.                     | 此页面已归档，其讨论为只读。                   |

A forbidden write uses the shipped `comments.errors.forbidden`, and an empty body the shipped
`comments.errors.empty`. Comment text is the writer's and is never translated.

### Behaviour the design fixes

- **Who sees what.** Every reader with `page:view` sees the control, the panel, both lists and every thread.
  `comment:add` adds the composer, Reply, Resolve and Reopen; Edit/Delete are the author's, or anyone's for
  `comment:moderate`. An archived page removes every write control for everyone. Controls are present or
  absent, never drawn disabled — the server refuses those writes either way.
- **A resolved thread reads until it is reopened.** No Reply, Edit or Delete inside it; Reopen is its one
  action. Resolve and Reopen move the thread between the lists in place and update both counts and the
  control's chip.
- **Mentions.** The composer writes the shipped `[@Name](mention:<userId>)` token and the body renders the
  shipped chip. Nothing in this panel notifies anyone.

### Not drawn here

The inline highlight, the text-selection affordance, focusing a thread from a link and the gone-passage
presentation (the inline-comment work, which fills the quote slot); notification surfaces; reactions and
likes; watchers; presence.

---

## Commenting on a passage (MOTIR-10867 · MOTIR-10896)

**Story MOTIR-10867 · design subtask MOTIR-10896.** A project member reading a page selects one sentence
and comments on it, not on the page. This section draws every surface that reader meets in the prose and
the panel's part in it: the **Selection action** beside a selection, the **Inline composer** beside the
passage, the **Passage wash** that keeps covering the passage while anyone edits the page (at rest, on
hover, emphasised, under the keyboard, and where two threads overlap), the filled **Quote slot**, the
thread that has lost its passage, and what a reader arriving from a link to one thread meets.

It **amends** § _Discussion (MOTIR-10866 · MOTIR-10870)_ (`page--discussion.mock.html`), whose panel it
composes and does not redraw, and § _The page — `/pages/<id>` (states 6–12)_ (`page.mock.html`), whose body
it draws decorations over, by a new delta mock. Neither mock is edited.

| Amends                                                    | By                                 | Boards      |
| --------------------------------------------------------- | ---------------------------------- | ----------- |
| § Discussion — the Quote slot, the thread, the panel head | `page--passage-comments.mock.html` | 8, 11–17    |
| § The page — `/pages/<id>` (states 6–12), the body        | `page--passage-comments.mock.html` | 1–10, 12–18 |

**References.** Google Docs and Notion for the model: select text, a floating Comment action, a composer
beside the passage, a tinted highlight that follows the text through edits, the comment kept with its quote
when its text is deleted. Confluence's inline comments for the "the passage is gone" fallback in the side
panel.

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (exports `./mock`),
  `packages/design-system/theme.css` (`--el-highlight`, `--glass-wash` and its contrast note, the tooltip and
  shadow tokens), the shipped page — `app/(authed)/pages/[pageId]/_components/PageView.tsx` (title row,
  Discussion and History controls, archived banner, the read-only body), `PageDiscussionPanel.tsx`,
  `PageCommentThread.tsx` (the quote slot, drawn only for an anchored thread), `PageCommentItem.tsx` —
  `packages/pages/src/editor/PageEditor.tsx` (the `data-mention-anchor` wrapper the floating surfaces sit in;
  the toolbar only while editable; the mention picker only while editable), `PageEditorToolbar.tsx`,
  `SaveIndicator.tsx`, `styles.ts` (`PAGE_EDITOR_CSS`), `components/pages/PageEditorHost.tsx` (its one
  capability prop, `canEdit`), and the shipped comment composer —
  `app/(authed)/items/[key]/_components/CommentComposer.tsx`, `components/ui/MarkdownEditor.tsx`,
  `components/ui/markdown-editor.css` (prose, the mention chip).
- **Verdict: ON MOTIR DESIGN (branch a).** Both checks hold. The mock is built with **`renderMock`** from
  `@motir/design-system/mock` at the app's default axes (`warm-editorial` · `motir` · `motir`),
  `boardWidth: 'full'`, from the real shipped parts rendered with `react-dom/server`: `Button`, `Segmented`
  (package), and the app's own `PageCommentItem`, `PageArchivedBanner` and the pages package's
  `SaveIndicator`. `markdown-editor.css` and `PAGE_EDITOR_CSS` are passed through so the body, the prose and
  the mention chip render as they ship.
- **Drawn in place, because they do not render on the server:** the page editor's toolbar (needs a live
  Tiptap editor) with its exact classes and the real `SaveIndicator` at its end; the `MarkdownEditor`
  `compact` frame inside the composer; the `MentionList` with its rendered markup; the panel shell
  (`PageDiscussionPanel` fetches on mount) with its exact head, `Segmented` and list frame. The **thread**
  is `PageCommentThread`'s layout and classes with the real `PageCommentItem` inside, plus the four
  additions below. Boards crop the page tree and draw the reading column with the panel beside it.
- **New parts (product-local, they know page comments and the editor):** Selection action, Inline
  composer, Passage wash (an editor decoration), Passage tooltip, Gone note, Arrival ring, Not-here line,
  Show in page. Nothing is proposed for the package.

### Conventions

The area's: `--el-*` colour only, the element shape tokens, every secondary line `--el-text-secondary`,
and **every state drawn in light and in dark** (each board is a light / dark pair). Page content is never
translated. `--el-text-muted` appears only where the shipped `CommentRow` already puts it (its time and quiet
actions on the white panel); the composer's empty-editor text is `--el-text-secondary`. `--el-text-faint`
appears only on the shipped action-row dots. The browser's own selection is drawn as a
`color-mix(--el-link 24%)` stand-in so a reviewer sees it; the product does not style `::selection`.

### Elements, by name

The names are the code's to claim.

| Element              | What it is                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Selection action** | `Button variant="secondary" size="sm"`, `MessageSquarePlus` 16px, label _Comment_, accessible name _Comment on the selected text_; filled `--el-page-bg`, `--shadow-elevated`. Drawn at the END of a non-empty selection, 4px under its last line, inside the body's `data-mention-anchor` wrapper (the mention picker's grammar). Below 1280px, ABOVE the selection. |
| **Inline composer**  | A card beside the passage: `role="group"` named _Comment on this passage_. Head: the Quote slot + a close icon button (_Close_). Body: the shipped comment editor (`MarkdownEditor` compact) with its mention picker. Foot: _Cancel_ (ghost sm) and _Comment_ (primary sm). The refusal line sits above the foot.                                                     |
| **Passage wash**     | An editor DECORATION under the passage an open inline thread is attached to: `color-mix(in srgb, var(--el-highlight) 6%, transparent)`, `box-decoration-break: clone`. Never a mark in the document, never a change to the ink or the metrics.                                                                                                                        |
| **Wash emphasis**    | The focused thread's passage: the wash at its ceiling step (7%) plus a 2px `--el-accent-on-surface` underline, offset 3px — a change of SHAPE, not only of tint.                                                                                                                                                                                                      |
| **Wash focus ring**  | A passage reached from the keyboard: `outline: 2px solid var(--focus-ring-color)`, offset 2px.                                                                                                                                                                                                                                                                        |
| **Passage tooltip**  | `role="tooltip"`, `--el-tooltip-bg` / `--el-tooltip-text`, 12px, `--radius-control`, `--spacing-tooltip-x/y`, `--shadow-elevated`; 8px above the passage's first line, inside the body wrapper. _Comment by {name}_, or _{count} comments here_ on an overlapped stretch. Never contains a control.                                                                   |
| **Overlap hairline** | A 1px `--el-accent-on-surface` hairline along the top edge (`inset 0 1px 0`) of the part of ONE wash that more than one thread covers.                                                                                                                                                                                                                                |
| **Quote slot**       | The panel design's reserved slot, filled: its frame unchanged (2px `--el-border-strong` rule on `--el-surface-soft`, `--radius-control`, `--spacing-control-x/y`, 13px `--el-text-secondary`), the text clamped to three lines with an ellipsis; accessible name _Quoted passage: {quote}_ with the whole quote. A page-level thread draws no slot.                   |
| **Gone note**        | One line under a gone thread's Quote slot: `Unlink` 14px (`aria-hidden`) + _The passage is no longer in this page._, 12.5px `--el-text-secondary`. Only on an unresolved thread.                                                                                                                                                                                      |
| **Arrival ring**     | The thread named in the address: `ring-2 ring-(--focus-ring-color)` around the thread, `--radius-card`, the thread padded 8px inside it; focus lands on the thread (`tabindex="-1"`).                                                                                                                                                                                 |
| **Not-here line**    | `role="status"` at the head of the Open list: the read-only line's frame (`--el-surface-soft`, 12px `--el-text-secondary`, `--radius-control`, `--spacing-control-x` / `--spacing-control-y-8`) with `Info` + _That comment is no longer on this page._                                                                                                               |
| **Show in page**     | Below 1280px only: a ghost `Button` sm with `TextSearch` 14px, _Show in page_, in an inline thread's action row beside Resolve. Closes the sheet and brings the passage into view, emphasised. Not drawn for a page-level, gone or resolved thread.                                                                                                                   |

### States

| #   | State                                     | Board | What it shows                                                                                                                                                                             |
| --- | ----------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Selection made, may comment               | 1     | A sentence selected in the second paragraph; the Selection action at the end of its line.                                                                                                 |
| 2   | Selection across blocks                   | 1     | From one paragraph through a heading into the next; the action at the end of the last line.                                                                                               |
| 3   | Action rest · hover · pressed · focused   | 2     | `--el-page-bg` · `--el-surface` · `--el-muted` + `--el-border-strong` · the focus ring.                                                                                                   |
| 4   | May not comment                           | 3     | The same selection, no action, no disabled look.                                                                                                                                          |
| 5   | Whitespace-only selection                 | 3     | Spaces across a line break; no action.                                                                                                                                                    |
| 6   | Collapsed selection                       | 3     | A caret; no action.                                                                                                                                                                       |
| 7   | Selection with no text                    | 3     | An empty table cell selected (the shipped 2px inset `--el-highlight` cell ring); no action.                                                                                               |
| 8   | Read-only body                            | 4     | No toolbar, no save indicator; the browser selection, the action, and the composer it opens.                                                                                              |
| 9   | Archived page                             | 5     | The archived banner; a selection, no action; the wash and the thread drawn; the panel's archived line.                                                                                    |
| 10  | Composer empty                            | 6     | Quote in the head, editor focused (its label as the empty text), Cancel / Comment, Close.                                                                                                 |
| 11  | Composer typing                           | 6     | A mention chip inserted, the picker open on “@d”, the composer at its maximum width.                                                                                                      |
| 12  | Composer flipped                          | 6     | The passage in the viewport's bottom third; the composer above it.                                                                                                                        |
| 13  | Composer submitting                       | 7     | Comment loading, Cancel disabled, the editor `aria-busy` and not editable, the words kept.                                                                                                |
| 14  | Composer refused (×5)                     | 7     | Blank body · anchor · archived · forbidden · failed — each the composer's own line, words kept, composer open.                                                                            |
| 15  | Posted                                    | 8     | Before (Comment pressed) → after (composer gone, passage washed, thread on top of Open with its Quote slot).                                                                              |
| 16  | Wash rest · hover · emphasised · keyboard | 9     | 6% · 7% + pointer + tooltip · 7% + underline · focus ring + tooltip.                                                                                                                      |
| 17  | Two threads over one stretch              | 10    | One wash over the union, the hairline on the overlapped part, _2 comments here_.                                                                                                          |
| 18  | Quote slot filled                         | 11    | A long quote clamped to three lines; a page-level thread with no slot.                                                                                                                    |
| 19  | Gone → restored                           | 12    | The thread kept in Open with its quote and the Gone note, no wash; then the note gone and the wash back where the passage now is.                                                         |
| 20  | Resolved → reopened                       | 13    | Resolved list, resolved line, Quote slot, no wash; then back in Open with the wash.                                                                                                       |
| 21  | Arrival ×5                                | 14    | Inline present (ring, emphasis, scrolled) · page-level (ring) · resolved (Resolved list selected) · gone (ring, Gone note, no scroll) · not on the page (Not-here line, nothing focused). |
| 22  | Arrival while History is open             | 15    | History open → History closed and the thread's panel in its column.                                                                                                                       |
| 23  | Viewer                                    | 16    | Washes and threads, no action, no thread actions; the panel's viewer line.                                                                                                                |
| 24  | Narrow width                              | 17    | The sheet with Show in page; the action above the selection; the composer at the body's width.                                                                                            |
| 25  | History view                              | 18    | A version with no wash.                                                                                                                                                                   |

### The wash — its steps, and the contrast check

The wash lies under the page's own ink, so it may cost that ink no contrast. `packages/design-system/theme.css`
records, on `--glass-wash`, that 12% is _"a CEILING set by contrast, not a taste"_ for a tint text sits on,
the worst pixel being _"4.60:1 at 12% (sienna light, --el-accent-on-surface), 4.46:1 at 14%"_. That was
measured on the glass canvas (two washes overlapping), not on this wash, so this design re-measured its own.

**Method.** Every palette in the registry (14) × light and dark: the page ink over
`color-mix(--el-highlight N%)` composited on `--el-page-bg`, for the four inks text sits in on a page —
`--el-text`, `--el-text-secondary`, `--el-accent-on-surface` and `--el-link` (the page's link ink).

| step | worst ratio | where                     | fails < 4.5:1 (of 112) |
| ---- | ----------- | ------------------------- | ---------------------- |
| 12%  | 4.24:1      | sienna light, `--el-link` | 5                      |
| 10%  | 4.34:1      | sienna light, `--el-link` | 2                      |
| 8%   | 4.48:1      | sienna light, `--el-link` | 1                      |
| 7%   | **4.52:1**  | sienna light, `--el-link` | **0**                  |
| 6%   | **4.60:1**  | sienna light, `--el-link` | **0**                  |

`--el-accent-on-surface` alone is 4.82:1 at 12% (sienna light) and `--el-text-secondary` 4.74:1 (midnight
light) — the binding ink is the link. **So the card's 10% / 12% are lowered, as its own instruction says
(lower a step, never raise the ceiling): 6% at rest, 7% on hover and at emphasis.** The emphasis already
carries its weight in the underline, so the one-point tint step costs it nothing. A future palette that
breaks 4.5:1 at 7% lowers the steps again; it never raises them. Every wash is a tint, never a solid fill.

### Behaviour the design fixes

- **Who sees the action.** A non-empty, non-whitespace selection with text in it, on a live page, for a
  reader holding `comment:add` — in the editable body and in the read-only body alike. Otherwise it is
  absent, never disabled. The page host binds a may-comment capability beside its existing props for this;
  the design draws only what that capability shows.
- **The action is reachable without a pointer.** A floating button beside a selection is not in the tab
  order, so the same action is bound to a key command on the current selection and opens the same composer
  (the binding is the code's choice).
- **The composer.** Opens below the selection, 8px under its last line, aligned to the passage's start;
  above it when the passage sits in the viewport's bottom third. 380px wide, never under 320px, never over
  420px or the body's width (held to the body's width below 1280px); the editor grows to 240px and then
  scrolls. It captures its quote once, at open, and stays anchored to that passage if the selection
  collapses. Focus moves into the editor. Closes on Cancel, Close, Esc (never posts) and a successful post;
  never closes itself mid-typing. While submitting: Comment loading, Cancel disabled, `aria-busy`.
- **The wash.** One wash per resolved range; overlapping ranges collapse into ONE wash over their union with
  the hairline on the overlapped part — nothing stacks, so thirty threads weigh the same as one. No wash for a
  resolved thread, a gone passage, or over a History version. A click on the wash opens that thread in the
  panel (on an overlap, the thread whose range begins first; the others are reached from the panel). A
  passage is never a tab stop per thread: the keyboard route is from the panel's thread, which emphasises its
  passage and draws the focus ring and tooltip.
- **Motion.** The tint and underline transition over `--transition-duration`; under
  `prefers-reduced-motion: reduce` they appear without a transition, and the arrival scroll is instant.
- **Arrival.** The thread named in the address is read by its id (it may sit on any page of either list).
  Resolved opens the Resolved list. The Not-here line is drawn only when that read answers not-found, never
  because the thread was not in the loaded page. Arriving while History is open closes History.
- **Gone and restored.** A gone passage changes nothing about its thread but the note: its place in Open,
  its actions and its quote stay. The same resolver, run again after an undo or a version restore, brings the
  wash back and removes the note.

### Accessibility contract

- **Selection action:** a real button with its accessible name; the panel controls' focus ring
  (`--focus-ring-color`, 2px, offset 2px); the key-command route above.
- **Inline composer:** focus into the editor on open; `aria-busy` while submitting; the refusal line
  `role="alert"`; Esc cancels and never posts; the Quote slot in its head named _Quoted passage: {quote}_.
- **Passage wash:** never meaning by colour alone — emphasis adds the underline, hover and focus add the
  tooltip's words, and the panel is the index of every thread. Neither absence (resolved, gone) is announced
  as an error.
- **Passage tooltip:** `role="tooltip"`, on hover and keyboard focus, dismissed by Esc, never a trap, never a
  control.
- **Overlap:** the count is in words in the tooltip, not only in the hairline.
- **Quote slot and Gone note:** the note is a sentence with an `aria-hidden` glyph; the clamp is visual only.
- **Arrival:** the ring takes `--focus-ring-color` and focus lands on the thread; the Not-here line is a
  `role="status"` sentence, not an alert.
- **Contrast:** every chrome ink is `--el-text-secondary` on its surface; the wash steps clear AA for every
  page ink in every palette and both modes (table above).

### Colour and shape — per element

| Element          | Primitive / source                          | Colour                                                                                                                    | Shape                                                                 |
| ---------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Selection action | `Button` secondary sm + `MessageSquarePlus` | `--el-page-bg` fill, `--el-text`, `--el-button-border`; hover `--el-surface`; pressed `--el-muted` / `--el-border-strong` | `--radius-btn`, `--height-btn-sm`, `--shadow-elevated`                |
| Inline composer  | card                                        | `--el-page-bg`, `--el-border`                                                                                             | `--radius-card`, `--spacing-card-padding-12`, `--shadow-elevated`     |
| Composer editor  | `MarkdownEditor` compact                    | `--el-surface`, `--el-border`, focused `--el-editor-focus`                                                                | `--radius-input`; toolbar `--radius-control`, `--spacing-control-x-6` |
| Composer close   | icon button                                 | `--el-icon-muted` → hover `--el-surface-soft`                                                                             | `--radius-control`, `--spacing-icon-btn`                              |
| Refusal line     | `CommentComposer`'s error line              | `--el-tint-rose`, `--el-text-strong`                                                                                      | `--radius-control`, `--spacing-control-x/y`                           |
| Passage wash     | decoration                                  | `--el-highlight` at 6% (rest) / 7% (hover, emphasis)                                                                      | none (inline, `box-decoration-break: clone`)                          |
| Wash emphasis    | decoration                                  | + 2px `--el-accent-on-surface` underline                                                                                  | offset 3px                                                            |
| Wash focus ring  | decoration                                  | `--focus-ring-color`                                                                                                      | 2px, offset 2px                                                       |
| Overlap hairline | decoration                                  | `--el-accent-on-surface`                                                                                                  | 1px top edge                                                          |
| Passage tooltip  | tooltip                                     | `--el-tooltip-bg`, `--el-tooltip-text`                                                                                    | `--radius-control`, `--spacing-tooltip-x/y`, `--shadow-elevated`      |
| Quote slot       | the panel's slot                            | `--el-surface-soft`, rule `--el-border-strong`, text `--el-text-secondary`                                                | `--radius-control`, `--spacing-control-x/y`                           |
| Gone note        | glyph + line                                | `--el-text-secondary`                                                                                                     | —                                                                     |
| Arrival ring     | ring on the thread                          | `--focus-ring-color`                                                                                                      | 2px, `--radius-card`                                                  |
| Not-here line    | the read-only line's frame                  | `--el-surface-soft`, `--el-text-secondary`                                                                                | `--radius-control`, `--spacing-control-x`, `--spacing-control-y-8`    |
| Show in page     | `Button` ghost sm + `TextSearch`            | the primitive's ghost                                                                                                     | `--radius-btn`, `--height-btn-sm`                                     |

The board annotations (`.dp-note`, `.dp-caption`) are `--el-text-secondary`.

### Copy — commenting on a passage

New keys under `pages.discussion.inline.*`. The composer's submit is the shipped `pages.discussion.comment`,
Cancel and Close are `common.cancel` / `common.close`, and the blank body, archived page, forbidden write and
failed post reuse the strings the panel already owns — so the locale pass has one source per sentence.

| Element / key                                | en                                                                   |
| -------------------------------------------- | -------------------------------------------------------------------- |
| Selection action · `inline.action`           | Comment                                                              |
| its accessible name · `inline.actionLabel`   | Comment on the selected text                                         |
| Composer editor label · `inline.editorLabel` | Comment on this passage                                              |
| Composer submit (reused)                     | `pages.discussion.comment` — Comment                                 |
| Composer cancel / close (reused)             | `common.cancel` — Cancel · `common.close` — Close                    |
| Anchor refused · `inline.anchorRefused`      | This passage can no longer be anchored. Select it again and comment. |
| Blank body (reused)                          | `comments.errors.empty`                                              |
| Archived page (reused)                       | `pages.discussion.writeFailed.archived`                              |
| Forbidden (reused)                           | `comments.errors.forbidden`                                          |
| Post failed (reused)                         | `pages.discussion.writeFailed.post`                                  |
| Passage tooltip · `inline.tooltipOne`        | Comment by {name}                                                    |
| Overlap tooltip · `inline.tooltipMany`       | {count} comments here                                                |
| Quote slot name · `inline.quoteLabel`        | Quoted passage                                                       |
| Gone note · `inline.gone`                    | The passage is no longer in this page.                               |
| Not-here line · `inline.notHere`             | That comment is no longer on this page.                              |
| Show in page · `inline.showInPage`           | Show in page                                                         |

The card proposed _Your comment could not be posted. Try again._ for a failed post; the panel already owns
`writeFailed.post` for exactly that refusal, so it is reused instead of authoring a second sentence.

### Not drawn here

How an anchor is created, encoded, stored or resolved; the decoration's re-resolution mechanics; reading and
writing the address; every route, DTO, permission and store; the panel's chrome and its own states (§
Discussion); notifications; reactions, watchers and page permissions; the MCP door; and the History view
beyond "a version carries no wash".

## Archive, restore and delete (MOTIR-5755 · MOTIR-7416)

**Story MOTIR-5755 · design subtask MOTIR-7416.** A writer (`page:edit`) **archives** a page from the
tree or from the page itself; the page and every sub-page under it leave the tree and search and keep
their history. Anyone who can edit **restores** the set from the page or from a new **Archived pages**
list. A Manager (`page:delete`) **deletes** an archived page — with its archived sub-pages and every
version — for good. This section **amends** three approved designs above, by delta mock; the approved
mocks are not edited:

| Amends                                                                                           | By                               | Panels |
| ------------------------------------------------------------------------------------------------ | -------------------------------- | ------ |
| § The page tree — `/pages` row menu (`pages--tree.mock.html` panel 2) and its header             | `pages--archive.mock.html`       | 1–5    |
| § The page — `/pages/<id>` (`page.mock.html`), § History's title row (`page--history.mock.html`) | `page--archived.mock.html`       | 1–7    |
| § The page tree — the `/pages` header (`pages--tree.mock.html` panel 1); a new route             | `pages--archived-list.mock.html` | 1–7    |

It composes with MOTIR-7367's sidebar and breadcrumb and MOTIR-7381's History control, drawn here only
as context and not redrawn.

**References.** The work-item archive this product already ships, for the grammar: `WorkItemActionsMenu`
archives with no dialog and offers **Undo** in a toast; `/items`' **Archived** toolbar link opens
`ArchivedWorkItemsList`, a table with Restore per row. Confluence Cloud for the page model: archiving
a page takes its children with it, and an archived page is readable at its address with a banner.

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`, `workspace:*`), `app/globals.css`
  (imports `@motir/design-system/theme.css`), `packages/design-system/package.json` (version **0.8.1**,
  exports `./mock`), `app/layout.tsx` (the axes are the signed-in reader's own appearance, so there is
  no single project axis to pin), `packages/design-system/theme.css`, and the package's `Toast`,
  `Modal`, `EmptyState`, `Button` and `Popover`.
- **Verdict: ON MOTIR DESIGN (branch a)** — both checks hold.
- **How the mocks are built:** the same way as the base and the two earlier deltas — the shipped parts'
  markup composed with the theme's tokens inlined (the tree delta's token block, plus `--el-info`, which
  the restored-elsewhere toast needs). `renderMock` is not used, for the reason § _The page tree_ gives:
  a delta drawn by a different method from its base cannot be compared panel to panel. Each mock's
  classes carry its own prefix (`pax-`, `pga-`, `pal-`), so no mock carries a class another declares.
- **Parts the package lacks:** none. Everything drawn is the package's (`Button`, `Popover`, `Modal`,
  `Toast`, `EmptyState`, `PageSkeleton`'s `Block`) or the product's own (`PageTree`, `PageRowMenu`,
  `PageBreadcrumb`, `PageHistoryPanel`, and the `ArchivedWorkItemsList` table grammar). The archived
  banner and the page actions menu are **product-local** — they know pages.
- **Step 3 (render what ships) was done by reading, not by running.** The dev server was not started;
  the shipped components (`PageTree`, `PageRowMenu`, the page route's title row, `ArchivedWorkItemsList`,
  `IssueListToolbar`'s Archived link) were read and the merged mocks of MOTIR-7367 and MOTIR-7381 were
  taken as what `main` renders.

### What it rests on

| Behaviour drawn                                                                                      | Source                                                                                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Archive and restore need `page:edit`; delete needs `page:delete` (Manager); a viewer has `page:view` | ADR `docs/decisions/pages.md` §5 · MOTIR-7419 (the `page:delete` permission)          |
| Archive before delete; delete only an archived page                                                  | ADR §7 · MOTIR-7418 (`PageNotArchivedError`, `PAGE_NOT_ARCHIVED` 409)                 |
| Archiving takes the whole sub-tree; every page in it records the root (`archive_root_id`)            | ADR §7 · MOTIR-7418                                                                   |
| Restore brings back exactly that set; restore and delete act on a ROOT only                          | ADR §7 · MOTIR-7418 (`PageArchiveRootRequiredError`, 409, carries `rootId`)           |
| The landing ladder: original parent → nearest live ancestor page → topmost ancestor's folder → root  | ADR §7 · MOTIR-7418 (`landing.kind`: `original` · `ancestorPage` · `folder` · `root`) |
| A rung that would nest past 10 levels is skipped                                                     | ADR §4 (`PAGE_DEPTH_LIMIT`) · MOTIR-7418                                              |
| Delete is permanent and takes every version and image                                                | ADR §7 · MOTIR-7418                                                                   |
| Save, rename, move and version restore refuse an archived page                                       | MOTIR-7418 (`PageArchivedError`, `PAGE_ARCHIVED` 409)                                 |
| Nothing can be created or moved under an archived page                                               | MOTIR-7418 (`PageParentArchivedError`, `PAGE_PARENT_ARCHIVED` 422)                    |
| `/pages/archived`, newest first, 50 per read, roots only                                             | MOTIR-7424                                                                            |

### Access path (drawn)

1. **From the tree.** The shipped **Pages** rail row opens `/pages`; a page row's **⋯** opens
   `PageRowMenu`, which now ends in **Archive…** — `pages--archive.mock.html` panel 1.
2. **From the page.** At `/pages/<id>`, the title row gains a **⋯** after **History**, holding
   **Archive…** — `page--archived.mock.html` panel 1.
3. **To the archive.** The `/pages` header gains **Archived pages**, left of New folder; it opens
   `/pages/archived` — `pages--archived-list.mock.html` panel 1. **Back to Pages** returns.
4. **To an archived page.** A bookmark, a link or the list's row title opens the archived page at its
   own address, with the banner — `page--archived.mock.html` panel 2.

### Surface 1 — Archive… in the row menu (`pages--archive.mock.html` panels 1–2)

- **Where:** last in `PageRowMenu`, **after a separator**, appended through the shipped
  `pageMenuEntries` seam: New sub-page · Move to… │ Move up · Move down │ **Archive…**. On the first or
  last sibling the absent Move entry is simply absent (MOTIR-7374) and the separator before Archive…
  stays.
- **Ink:** ordinary `--el-text`, glyph `Archive` 16px `--el-text-secondary`. Archive is reversible, so
  it is not a danger entry (the work-item menu does the same).
- **Folders:** unchanged. A folder row's menu has no Archive — ADR §7 archives pages only; a folder has its shipped delete (MOTIR-7371).
- **Roles:** a **viewer** has no ⋯ at all, as shipped; nothing is drawn disabled. A **member** and a
  **manager** see the same menu: a live page cannot be deleted, so there is no Delete… on it.
- **The sidebar tree on `/pages/<id>` is unchanged.** It is navigation-only (`PageTree` with
  `canEdit={false}`, MOTIR-7367's approved design) and has no row menu; the door on the page route is
  the page's own ⋯ (surface 2). See the open questions.

### Surface 2 — the page's ⋯ menu (`page--archived.mock.html` panel 1)

- **Where:** the title row's trailing end, **after History** (MOTIR-7381). An icon `Button` secondary
  sm, `Ellipsis` 16px, `aria-label` _Page actions for {title}_, `aria-haspopup="menu"`; it opens a
  `Popover` menu (`role="menu"`, width 220) anchored under it, right-aligned.
- **Holds:** **Archive…** alone. The same entry and behaviour as surface 1, the same confirm.
- **Viewer:** no ⋯ — it would hold nothing a viewer may do. **Manager:** the same as a member.
- **On an archived page there is no ⋯**: the banner carries that page's actions (surface 5).

### Surface 3 — the archive confirm (`pages--archive.mock.html` panel 3)

- **A page with sub-pages confirms; a page with none archives at once.** The count is the live
  descendant count the tree already holds. No dialog for a single page is the work-item precedent; Undo
  in the toast is its safety net.
- **The dialog:** `Modal` sm, `role="alertdialog"`, initial focus on **Cancel**. Title _Archive
  “{title}” and its {count} sub-pages?_ (`font-serif text-xl`, `--el-text`); body (`--el-text-subtitle`)
  says they leave the tree and search, keep their history, come back together on restore, and nothing is
  deleted. An **impact box** (`--el-surface-soft`, `--radius-card`, `Archive` 16px) states the total —
  _**5 pages** will be archived_ — and names the sub-pages, up to five, then _and {n} more_.
- **The action:** **Archive {total} pages** — `Button` **primary** (`--el-accent`), `Archive` glyph. Not
  a danger button: archiving is reversible. **Cancel** secondary; × closes.
- **Archiving:** the action shows the spinner and _Archiving…_, `aria-busy`; Cancel and × are disabled.

### Surface 4 — the toast with Undo (`pages--archive.mock.html` panel 4)

- **On success** the rows leave the tree (the island removes them locally; the `/pages` header count is
  not a surface), the dialog closes, and a success `Toast` says _Archived “{title}” and {n} sub-pages_
  (or _Archived “{title}”_), with the **Undo** action.
- **Undo** calls restore on the root. The set returns to where it was (it cannot land elsewhere in that
  instant unless another tab moved its parent), and the plain success toast says _Restored …_.
- **From the page itself** (surface 2), archiving does not navigate: the page re-reads and shows the
  banner (surface 5), and the same toast appears.
- **Failure:** an error toast, _Couldn’t archive “{title}”. Try again._; the rows stay.

### Surface 5 — the archived page at its address (`page--archived.mock.html` panels 2–5)

- **Composition:** the page route as shipped — the sidebar tree (which no longer lists the page or
  anything under it), the breadcrumb (its trail at archive time, so the reader sees where it was) — with
  an **archived banner** between the breadcrumb and the title row.
- **The banner:** `--el-surface-soft` fill, 1px `--el-border`, `--radius-card`, `Archive` 18px in
  `--el-text-secondary`; title _This page is archived_ (14px semibold `--el-text`); meta (13px
  `--el-text-secondary`): _Archived by **{name}** · {date} · It’s hidden from the page tree and search,
  and kept with its history._, then _Its {n} sub-pages were archived with it._ when there are any, then
  for an editor _Restore it to bring it back where it was._ `role="status"` region, labelled by its
  title. Neutral, not a warning: nothing is wrong with the page.
- **Actions, by role:** viewer — none, and no restore sentence; member — **Restore** (`Button` secondary
  sm, `RotateCcw`); manager — **Restore** and **Delete…** (`Button` secondary sm, `Trash2`, label and
  glyph `--el-danger-on-surface`, border `--el-border`). Restoring: the spinner and _Restoring…_, Delete…
  disabled until the answer.
- **Read-only:** the page renders as base state 10 (no toolbar, no save indicator, the title a plain
  `<h1>`) for everyone, editors included. No ⋯ in the title row.
- **History stays readable** (panel 5): the History control and panel work as MOTIR-7381 drew them,
  but **Restore this version is not rendered**; under the version column's head one line
  (`Info` 14px, 12.5px `--el-text-secondary`) says _Versions of an archived page can be read, not
  restored. Restore the page first._
- **Restored:** the banner goes, the editor becomes editable, the sidebar lists and selects the page;
  a success toast (_Restored “{title}” and {n} sub-pages_), or the restored-elsewhere toast (surface 8).
- **A sub-page of an archive** (panel 4): the banner reads _This page was archived with “{root}”_ and,
  for an editor, _Restore “{root}” to bring it back._; its one action is **Open “{root}”** (`ArrowRight`),
  a link to the root's address. No Restore and no Delete… — both act on the root only. A viewer sees the
  same banner with the viewer meta and the same link.

### Surface 6 — the Archived pages list (`pages--archived-list.mock.html` panels 1–5)

- **Route:** `/pages/archived`, the page's frame and rail as `/pages`. **Back to Pages** (`ArrowLeft`,
  `--el-link`) above a `font-serif text-2xl` title _Archived pages_ and a subtitle in
  `--el-text-secondary`.
- **Entry:** _Archived pages_ in the `/pages` header, a ghost link-button (`Archive` 16px +
  label, `--el-text-secondary`, `--height-control`, `--radius-btn`) left of New folder — the
  `IssueListToolbar` Archived link's grammar. Every role sees it (reading the archive is `page:view`).
- **The table** (`ArchivedWorkItemsList`'s grammar: `role="table"`, a card frame, a header row on
  `--el-surface-soft`, rules `--el-border-soft`): columns **Page** · **Came from** · **Archived by** ·
  **Archived** · actions.
  - **Page:** `NotebookText` 16px + the title (a link to the archived page) and, under it, _{n}
    sub-pages_ / _No sub-pages_ in 12.5px `--el-text-secondary`.
  - **Came from:** the trail at archive time — folder and page crumbs with `ChevronRight` 12px, wrapping;
    an ancestor that is itself archived is followed by _(archived)_ in italic `--el-text-secondary`;
    _Project root_ when there was no parent.
  - **Archived by:** the display name. **Archived:** relative under 24 hours, absolute after, the
    History formatter (no key).
  - **Actions:** member — **Restore** (secondary sm); manager — Restore and a **⋯** whose menu holds
    **Delete…** (`--el-danger-on-surface` label, `Trash2` in `--el-danger`); viewer — **no actions
    column**.
- **Rows are archive roots only**, newest first. A page archived with its parent appears only inside
  its root's count.
- **States:** **empty** — `EmptyState`, `Archive` 40px, _No archived pages_ and one sentence, the
  action **Back to Pages**; **loading** — the header row painted, four `Block` rows (`--el-muted`),
  an in-page `<Suspense>` after the gate, never a `loading.tsx`; **error** — one row, `AlertCircle` in
  `--el-danger-on-surface`, _Couldn’t load the archived pages._, **Try again**; **at 50** — **Load more**
  (`Button` secondary sm, `ChevronDown`) under the last row with _{n} shown_; **in flight** — the button
  shows the spinner and _Loading…_, rows stay; **load more failed** — the error row at the foot, rows
  stay.
- **A row mid-Restore** is `aria-busy`, its Restore shows the spinner, its ⋯ waits; other rows stay
  live. On success the row leaves and a toast appears. **A row mid-Delete** is disabled behind the
  confirm until the answer, then leaves.

### Surface 7 — the permanent-delete confirm (`page--archived.mock.html` panel 6; list panel 5)

- `Modal` sm, `role="alertdialog"`, initial focus on **Cancel**. Title _Delete “{title}” permanently?_
- **Body:** _This deletes **“{title}”** and its **{n} sub-pages**, with all of their history — every
  saved version and image. **This can’t be undone.**_ For a single page: _… and all of its history —
  every saved version and image. It has no sub-pages. **This can’t be undone.**_
- **Impact box:** _**{total} pages** will be deleted. All of them are already archived — nothing in the
  page tree changes._ (single: _**1 page** … It is already archived …_) and _Their versions and images go
  with them._ (`History` glyph).
- **Action:** **Delete {total} pages** / **Delete page** — `Button` **danger** (`bg-(--el-danger)
text-(--el-danger-text)`, the one legal use of that ink), `Trash2`. Deleting: spinner and
  _Deleting…_, Cancel and × disabled — an atomic delete cannot be abandoned half way.
- **Failed:** the dialog stays; a danger callout (`--el-danger-surface`, border `--el-danger`, glyph and
  text `--el-danger-on-surface` / `--el-danger-surface-text`) says nothing was deleted — try again.
- **Deleted:** from the page, the browser goes to `/pages` with the toast _Deleted “{title}” and {n}
  sub-pages_; from the list, the row leaves with the same toast.

### Surface 8 — the restored-elsewhere toast (`pages--archived-list.mock.html` panel 6)

The restore answer's `landing.kind` decides the toast:

| `landing.kind` | Toast                                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `original`     | **success** — _Restored “{title}” and {n} sub-pages_, with **Open**                                                          |
| `ancestorPage` | **info** — _Restored “{title}”_ / _Restored under “{landing}”, because “{parent}” is archived._                              |
| `folder`       | **info** — _Restored into the folder “{folder}”, because “{parent}” and the pages above it are archived._                    |
| `root`         | **info** — _Restored at the project root, because none of the pages or folders it was in is still in the tree._              |
| a depth skip   | **info** — _Restored under “{landing}”, because putting it back under “{parent}” would nest pages more than 10 levels deep._ |

Info toasts are the package `Toast` info variant (border and glyph `--el-info`), with **Open**
(`--el-link`, 12px semibold). The description is `--el-text-secondary` (see the open questions).

**Why the reason is never "no longer exists".** The card asked for a parent that _no longer exists_.
It cannot happen: deleting a page re-homes its separately-archived descendants (MOTIR-7418), and
deleting a folder moves its pages up (MOTIR-7371), so a stored parent always exists. It is either
archived, or the depth rule skipped it — the two reasons drawn.

### Surface 9 — refusals (`pages--archive` panel 5, `page--archived` panel 7, list panel 7)

Each is a stale-tab answer: what the reader acted on changed in another tab.

| Code (status)                      | Where it surfaces                                      | What the reader sees                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAGE_PARENT_ARCHIVED` (422)       | Move to… into an archived page; New sub-page under one | the picker's shipped refusal slot (or an error toast for New sub-page): _“{parent}” is archived, so nothing can be added under it. Nothing was changed._ The tree re-reads.                                |
| `PAGE_ARCHIVED` (409)              | Archive… on a page already archived                    | error toast _“{title}” is already archived_ / _Someone archived it a moment ago. The tree has been refreshed._                                                                                             |
| `PAGE_ARCHIVED` (409)              | a save or rename from a writer's open tab              | the editor stops sending, the indicator reads **Not saved**, and base state 9's danger callout says _This page was archived_, with **Reload page**                                                         |
| `PAGE_NOT_ARCHIVED` (409)          | Delete… on a stale banner or row                       | inside the dialog: _“{title}” isn’t archived any more — someone restored it — so it can’t be deleted. Archive it first._; the action disabled; the page re-reads. On the list, a toast and the row leaves. |
| `PAGE_ARCHIVE_ROOT_REQUIRED` (409) | Restore on a stale banner or row                       | error toast _Couldn’t restore “{title}”_ / _“{title}” is archived as part of “{root}”. Restore “{root}” to bring it back._ with **Open “{root}”** (the error's `rootId`)                                   |

### Roles

| Surface                       | Viewer (`page:view`)   | Member (`page:edit`) | Manager (`page:delete`)              |
| ----------------------------- | ---------------------- | -------------------- | ------------------------------------ |
| Row menu / page ⋯             | none                   | Archive…             | Archive… (no Delete… on a live page) |
| Archived banner               | text only              | Restore              | Restore · Delete…                    |
| Sub-page-of-archive banner    | Open “{root}”          | Open “{root}”        | Open “{root}”                        |
| `/pages/archived` link + list | yes, no actions column | Restore              | Restore · ⋯ → Delete…                |
| History of an archived page   | read                   | read, no Restore     | read, no Restore                     |

Nothing is drawn disabled for a role that lacks the permission.

### Colour and shape — per element

| Element                    | Primitive / source                 | Colour                                                                                                                                                | Shape                                                         |
| -------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Archive… / Delete… entries | `PageRowMenu` item, `Popover` menu | `--el-text`, glyph `--el-text-secondary`; Delete… `--el-danger-on-surface`, glyph `--el-danger`                                                       | `--height-control`, `--spacing-control-x`, `--radius-control` |
| Page ⋯                     | `Button` secondary sm, icon only   | `--el-text`, border `--el-button-border`; open `--el-surface`                                                                                         | `--radius-btn`, `--height-btn-sm`, `--spacing-icon-btn`       |
| Archived pages link        | ghost link-button                  | `--el-text-secondary`; hover `--el-surface` / `--el-text`                                                                                             | `--radius-btn`, `--height-control`                            |
| Archive / delete confirm   | `Modal` sm, `alertdialog`          | `--el-page-bg`, `--el-border`; title `--el-text`, body `--el-text-subtitle`; scrim `--el-overlay-scrim`                                               | `--radius-modal`, `--shadow-modal`, `--spacing-card-padding`  |
| Impact box                 | box inside the modal               | `--el-surface-soft`; text `--el-text-secondary`, counts `--el-text`                                                                                   | `--radius-card`                                               |
| Archive N pages            | `Button` primary                   | `--el-accent` / `--el-accent-text`                                                                                                                    | `--radius-btn`, `--height-btn-md`                             |
| Delete N pages             | `Button` danger                    | `--el-danger` / `--el-danger-text`                                                                                                                    | `--radius-btn`, `--height-btn-md`                             |
| Archived banner            | callout                            | `--el-surface-soft`, border `--el-border`; title `--el-text`, meta `--el-text-secondary`                                                              | `--radius-card`                                               |
| Banner Delete…             | `Button` secondary sm              | label and glyph `--el-danger-on-surface`, border `--el-border`                                                                                        | `--radius-btn`, `--height-btn-sm`                             |
| List table                 | `ArchivedWorkItemsList` grammar    | `--el-card`, `--el-border`; header `--el-surface-soft`; rules `--el-border-soft`; hover `--el-surface`                                                | `--radius-card`                                               |
| Skeleton                   | `Block`                            | `--el-muted`                                                                                                                                          | `--radius-control`                                            |
| Toasts                     | `Toast` success / info / error     | `--el-page-bg`; border + glyph `--el-success` / `--el-info` / `--el-danger`; title `--el-text`; description `--el-text-secondary`; action `--el-link` | `--radius-card`, `--shadow-elevated`                          |
| Refusal callout            | base state 9's callout             | `--el-danger-surface`, border `--el-danger`, glyph `--el-danger-on-surface`, text `--el-danger-surface-text`                                          | `--radius-card`                                               |

`--el-text-muted` and `--el-text-faint` are not used, except `--el-text-faint` on disabled controls. The
board annotations are `--el-text-secondary` on `--el-surface`.

### Allocation — which card builds which element

| Element (mock · panel)                                                                                 | Built by                                          |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Archive… in `PageRowMenu` (archive 1–2); the page ⋯ menu (archived 1)                                  | **MOTIR-7423**                                    |
| The archive confirm, the no-dialog path, the Undo toast and its failure (archive 3–4)                  | **MOTIR-7423**                                    |
| The archived page: banner by role, read-only, sub-page banner, history without Restore (archived 2–5)  | **MOTIR-7423**                                    |
| The permanent-delete confirm and its states, from the banner (archived 6)                              | **MOTIR-7423**                                    |
| The refusals on the tree and the page (archive 5, archived 7)                                          | **MOTIR-7423**                                    |
| The `/pages` Archived pages link and `/pages/archived` with every state (list 1–5)                     | **MOTIR-7424**                                    |
| The restored-elsewhere toasts (list 6) and the list's refusals (list 7); delete from the list (list 5) | **MOTIR-7424**                                    |
| Archive, restore, delete, the landing ladder and the codes (no element; every panel reads them)        | MOTIR-7418 (package) · MOTIR-7419 (`page:delete`) |

### Copy — archive, restore and delete

New keys live under `pages.archive.*`. ICU arguments: `{title}`, `{root}`, `{parent}`, `{landing}`,
`{folder}`, `{name}`, `{date}`, `{count}` (sub-pages), `{total}` (pages including the root). Counts use
ICU `plural`; the en strings below show the plural form.

| Key                                         | en                                                                                                                                                                                 | zh                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `pages.archive.menuItem`                    | Archive…                                                                                                                                                                           | 归档…                                                                                                                            |
| `pages.archive.pageActions`                 | Page actions for {title}                                                                                                                                                           | “{title}”的页面操作                                                                                                              |
| `pages.archive.confirm.title`               | Archive “{title}” and its {count} sub-pages?                                                                                                                                       | 归档“{title}”及其 {count} 个子页面？                                                                                             |
| `pages.archive.confirm.body`                | They leave the page tree and search, and keep their history. Restore brings all of them back to where they were. Nothing is deleted.                                               | 它们将从页面树和搜索中移除，历史记录会被保留。恢复后，它们会全部回到原来的位置。不会删除任何内容。                               |
| `pages.archive.confirm.impact`              | {total} pages will be archived: “{title}” and {names}.                                                                                                                             | 将归档 {total} 个页面：“{title}”以及 {names}。                                                                                   |
| `pages.archive.confirm.action`              | Archive {total} pages                                                                                                                                                              | 归档 {total} 个页面                                                                                                              |
| `pages.archive.archiving`                   | Archiving…                                                                                                                                                                         | 正在归档…                                                                                                                        |
| `pages.archive.archived`                    | Archived “{title}” and {count} sub-pages                                                                                                                                           | 已归档“{title}”及其 {count} 个子页面                                                                                             |
| `pages.archive.archivedOne`                 | Archived “{title}”                                                                                                                                                                 | 已归档“{title}”                                                                                                                  |
| `pages.archive.undo`                        | Undo                                                                                                                                                                               | 撤销                                                                                                                             |
| `pages.archive.archiveFailed`               | Couldn’t archive “{title}”. Try again.                                                                                                                                             | 无法归档“{title}”，请重试。                                                                                                      |
| `pages.archive.banner.title`                | This page is archived                                                                                                                                                              | 此页面已归档                                                                                                                     |
| `pages.archive.banner.meta`                 | Archived by {name} · {date} · It’s hidden from the page tree and search, and kept with its history.                                                                                | 由 {name} 于 {date} 归档 · 已从页面树和搜索中隐藏，其历史记录会被保留。                                                          |
| `pages.archive.banner.withSubPages`         | Its {count} sub-pages were archived with it.                                                                                                                                       | 它的 {count} 个子页面也一并归档。                                                                                                |
| `pages.archive.banner.restoreHint`          | Restore it to bring it back where it was.                                                                                                                                          | 恢复后它会回到原来的位置。                                                                                                       |
| `pages.archive.banner.subTitle`             | This page was archived with “{root}”                                                                                                                                               | 此页面随“{root}”一起归档                                                                                                         |
| `pages.archive.banner.subMeta`              | Archived by {name} · {date} · Restore “{root}” to bring it back.                                                                                                                   | 由 {name} 于 {date} 归档 · 恢复“{root}”即可让它回来。                                                                            |
| `pages.archive.openRoot`                    | Open “{root}”                                                                                                                                                                      | 打开“{root}”                                                                                                                     |
| `pages.archive.restore`                     | Restore                                                                                                                                                                            | 恢复                                                                                                                             |
| `pages.archive.restoreLabel`                | Restore “{title}”                                                                                                                                                                  | 恢复“{title}”                                                                                                                    |
| `pages.archive.restoring`                   | Restoring…                                                                                                                                                                         | 正在恢复…                                                                                                                        |
| `pages.archive.restored`                    | Restored “{title}” and {count} sub-pages                                                                                                                                           | 已恢复“{title}”及其 {count} 个子页面                                                                                             |
| `pages.archive.restoredOne`                 | Restored “{title}”                                                                                                                                                                 | 已恢复“{title}”                                                                                                                  |
| `pages.archive.landing.ancestorPage`        | Restored under “{landing}”, because “{parent}” is archived.                                                                                                                        | 已恢复到“{landing}”下，因为“{parent}”已归档。                                                                                    |
| `pages.archive.landing.folder`              | Restored into the folder “{folder}”, because “{parent}” and the pages above it are archived.                                                                                       | 已恢复到文件夹“{folder}”中，因为“{parent}”及其上级页面都已归档。                                                                 |
| `pages.archive.landing.root`                | Restored at the project root, because none of the pages or folders it was in is still in the tree.                                                                                 | 已恢复到项目根目录，因为它原先所在的页面和文件夹都已不在页面树中。                                                               |
| `pages.archive.landing.depth`               | Restored under “{landing}”, because putting it back under “{parent}” would nest pages more than 10 levels deep.                                                                    | 已恢复到“{landing}”下，因为放回“{parent}”下会使页面嵌套超过 10 层。                                                              |
| `pages.archive.open`                        | Open                                                                                                                                                                               | 打开                                                                                                                             |
| `pages.archive.restoreFailed`               | Couldn’t restore “{title}”. Try again.                                                                                                                                             | 无法恢复“{title}”，请重试。                                                                                                      |
| `pages.archive.history.readOnly`            | Versions of an archived page can be read, not restored. Restore the page first.                                                                                                    | 已归档页面的版本只能查看，不能恢复。请先恢复此页面。                                                                             |
| `pages.archive.delete.menuItem`             | Delete…                                                                                                                                                                            | 删除…                                                                                                                            |
| `pages.archive.delete.title`                | Delete “{title}” permanently?                                                                                                                                                      | 永久删除“{title}”？                                                                                                              |
| `pages.archive.delete.body`                 | This deletes “{title}” and its {count} sub-pages, with all of their history — every saved version and image. This can’t be undone.                                                 | 这将永久删除“{title}”及其 {count} 个子页面，以及它们的全部历史记录——每个已保存的版本和图片。此操作无法撤销。                     |
| `pages.archive.delete.bodyOne`              | This deletes “{title}” and all of its history — every saved version and image. It has no sub-pages. This can’t be undone.                                                          | 这将永久删除“{title}”及其全部历史记录——每个已保存的版本和图片。它没有子页面。此操作无法撤销。                                    |
| `pages.archive.delete.impact`               | {total} pages will be deleted. All of them are already archived — nothing in the page tree changes.                                                                                | 将删除 {total} 个页面。它们都已归档——页面树不会有任何变化。                                                                      |
| `pages.archive.delete.impactOne`            | 1 page will be deleted. It is already archived — nothing in the page tree changes.                                                                                                 | 将删除 1 个页面。它已归档——页面树不会有任何变化。                                                                                |
| `pages.archive.delete.history`              | Their versions and images go with them.                                                                                                                                            | 它们的版本和图片会一并删除。                                                                                                     |
| `pages.archive.delete.action`               | Delete {total} pages                                                                                                                                                               | 删除 {total} 个页面                                                                                                              |
| `pages.archive.delete.actionOne`            | Delete page                                                                                                                                                                        | 删除页面                                                                                                                         |
| `pages.archive.delete.deleting`             | Deleting…                                                                                                                                                                          | 正在删除…                                                                                                                        |
| `pages.archive.delete.failed`               | Couldn’t delete “{title}”. Nothing was deleted — try again.                                                                                                                        | 无法删除“{title}”。未删除任何内容——请重试。                                                                                      |
| `pages.archive.delete.deleted`              | Deleted “{title}” and {count} sub-pages                                                                                                                                            | 已删除“{title}”及其 {count} 个子页面                                                                                             |
| `pages.archive.list.link`                   | Archived pages                                                                                                                                                                     | 已归档页面                                                                                                                       |
| `pages.archive.list.title`                  | Archived pages                                                                                                                                                                     | 已归档页面                                                                                                                       |
| `pages.archive.list.back`                   | Back to Pages                                                                                                                                                                      | 返回页面                                                                                                                         |
| `pages.archive.list.subtitle`               | Hidden from the page tree and search, with their history kept. Restore one to put it back where it was.                                                                            | 已从页面树和搜索中隐藏，其历史记录会被保留。恢复后，页面会回到原来的位置。                                                       |
| `pages.archive.list.col.page`               | Page                                                                                                                                                                               | 页面                                                                                                                             |
| `pages.archive.list.col.cameFrom`           | Came from                                                                                                                                                                          | 原位置                                                                                                                           |
| `pages.archive.list.col.archivedBy`         | Archived by                                                                                                                                                                        | 归档人                                                                                                                           |
| `pages.archive.list.col.archivedAt`         | Archived                                                                                                                                                                           | 归档时间                                                                                                                         |
| `pages.archive.list.col.actions`            | Actions                                                                                                                                                                            | 操作                                                                                                                             |
| `pages.archive.list.subPages`               | {count} sub-pages                                                                                                                                                                  | {count} 个子页面                                                                                                                 |
| `pages.archive.list.noSubPages`             | No sub-pages                                                                                                                                                                       | 无子页面                                                                                                                         |
| `pages.archive.list.archivedAncestor`       | (archived)                                                                                                                                                                         | （已归档）                                                                                                                       |
| `pages.archive.list.projectRoot`            | Project root                                                                                                                                                                       | 项目根目录                                                                                                                       |
| `pages.archive.list.more`                   | More actions for “{title}”                                                                                                                                                         | “{title}”的更多操作                                                                                                              |
| `pages.archive.list.empty.title`            | No archived pages                                                                                                                                                                  | 没有已归档的页面                                                                                                                 |
| `pages.archive.list.empty.body`             | When a page is archived from the tree, it shows up here with its sub-pages until someone restores or deletes it.                                                                   | 从页面树中归档的页面会连同其子页面显示在这里，直到有人恢复或删除它。                                                             |
| `pages.archive.list.loadFailed`             | Couldn’t load the archived pages.                                                                                                                                                  | 无法加载已归档页面。                                                                                                             |
| `pages.archive.list.loadMore`               | Load more                                                                                                                                                                          | 加载更多                                                                                                                         |
| `pages.archive.list.loading`                | Loading…                                                                                                                                                                           | 正在加载…                                                                                                                        |
| `pages.archive.list.shown`                  | {count} shown                                                                                                                                                                      | 已显示 {count} 个                                                                                                                |
| `pages.archive.refusal.parentArchived`      | “{parent}” is archived, so nothing can be added under it. Nothing was changed.                                                                                                     | “{parent}”已归档，因此不能在其下添加任何内容。未做任何更改。                                                                     |
| `pages.archive.refusal.alreadyArchived`     | “{title}” is already archived                                                                                                                                                      | “{title}”已归档                                                                                                                  |
| `pages.archive.refusal.alreadyArchivedBody` | Someone archived it a moment ago. The tree has been refreshed.                                                                                                                     | 有人刚刚归档了它。页面树已刷新。                                                                                                 |
| `pages.archive.refusal.editingArchived`     | This page was archived                                                                                                                                                             | 此页面已被归档                                                                                                                   |
| `pages.archive.refusal.editingArchivedBody` | Someone archived it while you were editing, so your edits since the last save weren’t saved — and nothing more will be from this tab. Copy anything you want to keep, then reload. | 有人在你编辑时归档了它，因此自上次保存以来的编辑未被保存——此标签页之后的编辑也不会再保存。请先复制需要保留的内容，然后重新加载。 |
| `pages.archive.refusal.reload`              | Reload page                                                                                                                                                                        | 重新加载页面                                                                                                                     |
| `pages.archive.refusal.notArchived`         | “{title}” isn’t archived any more — someone restored it — so it can’t be deleted. Archive it first.                                                                                | “{title}”已不再处于归档状态——有人恢复了它——因此无法删除。请先归档。                                                              |
| `pages.archive.refusal.notArchivedList`     | “{title}” isn’t archived any more                                                                                                                                                  | “{title}”已不再处于归档状态                                                                                                      |
| `pages.archive.refusal.notArchivedListBody` | Someone restored it a moment ago, so there is nothing to restore or delete. The list has been refreshed.                                                                           | 有人刚刚恢复了它，因此无需恢复或删除。列表已刷新。                                                                               |
| `pages.archive.refusal.rootRequired`        | Couldn’t restore “{title}”                                                                                                                                                         | 无法恢复“{title}”                                                                                                                |
| `pages.archive.refusal.rootRequiredBody`    | “{title}” is archived as part of “{root}”. Restore “{root}” to bring it back.                                                                                                      | “{title}”是作为“{root}”的一部分归档的。恢复“{root}”即可让它回来。                                                                |
| `common.cancel` · `common.close` (exist)    | Cancel · Close                                                                                                                                                                     | 取消 · 关闭                                                                                                                      |
| `pages.history.retry` (exists)              | Try again                                                                                                                                                                          | 重试                                                                                                                             |

- **`{names}`** in `pages.archive.confirm.impact` is the sub-page titles joined with `Intl.ListFormat`
  in the active locale, up to five, then _and {n} more_ / _等另外 {n} 个_. Page titles are the writer's
  and are never translated.
- **Dates carry no key** — the History formatter (§ _A version row_, item 4).
- The list's refusal sentence drawn in panel 7 says _now archived_ (_“Deploy rollback” is now archived as
  part of “Engineering”_) because the row was live a moment ago; it is `rootRequiredBody` with that one
  word, and a builder may use `rootRequiredBody` unchanged.

### Open questions handed to the cards

- **The sidebar tree on the page route.** The card's surface 1 says Archive… appears in _the page
  route's sidebar tree_ too. The shipped sidebar has no row menu at all (`canEdit={false}`), and
  MOTIR-7367's approved design keeps it navigation-only. Drawn: the sidebar unchanged, and the page's
  own ⋯ as the door on that route. Adding a row menu to the sidebar is a change to MOTIR-7367's design
  and is MOTIR-7423's to raise, not this asset's to assume.
- **A count on the Archived pages link.** Not drawn: `/items`' Archived link carries none, and a count
  costs a query on every `/pages` render.
- **Separately-archived descendants in the delete dialog.** Delete re-homes a descendant that was
  archived on its own before its ancestor (MOTIR-7418); it is not deleted. The dialog's count is the
  root's own set, so this is correct, but the dialog does not mention it. If it should, one line in the
  impact box is enough.
- **Toast description ink.** The package `Toast` paints its description in `--el-text-muted`, which is
  AA only on the white page. The mocks draw `--el-text-secondary`; the toast sits on `--el-page-bg`, so
  either passes in practice, but the package line is the one to fix if it is ever placed on a surface.

### Not drawn here

- **Archiving a folder** — ADR §7 archives pages only; a folder keeps its shipped delete (MOTIR-7371).
- **Search over the archive** — the list has none in this story.
- **Bulk restore or delete** — one row at a time.
- **The mobile drawer** — unchanged.

## Mention a work item

**Design card MOTIR-7568.** Writing a page, a member with `page:edit` points at a work item: the page
editor gains a **work-item picker** with two doors (`@` at the caret, and a **Work item** toolbar
button) and an **inline chip**; every reader with `page:view` sees the chip in the read-only page. This
section **amends** § _The page — `/pages/<id>` (states 6–12)_ above — the toolbar (§ _The toolbar —
composes `MarkdownEditor.tsx`'s_), the body (state 7) and the read-only page (state 10) — by a new delta
mock; the approved `page.mock.html` is not edited. The tree sidebar and breadcrumb (§ _The page tree_)
and History (§ _History_) are unchanged and not redrawn.

| Amends                                                                                     | By                                  | Panels |
| ------------------------------------------------------------------------------------------ | ----------------------------------- | ------ |
| § The toolbar, § The body (state 7), § State 10 — read-only; `page.mock.html` (MOTIR-7271) | `page--work-item-mention.mock.html` | 1–5    |

**Composed sources.** Two approved designs, composed and not redrawn from scratch:

- **MOTIR-7271's `design/pages/page.mock.html`** — the page column, the toolbar strip and its groups, the
  save indicator, the read-only page.
- **`design/work-items/internal-links.mock.html`** — panel 3's unified `@` picker (its **Work items**
  section) and panels 1–2's chip: live type icon · key · title · status dot, and its archived / deleted /
  no-access states.

### Design system — what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`, `workspace:*`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (version **0.8.2**),
  `packages/design-system/theme.css` (the token values and `--el-type-*`), `packages/design-system/src/components/ui/Pill.tsx`.
- **Verdict: ON MOTIR DESIGN (branch a)** — both checks hold, as they did for § _The page tree_.
- **How the mock is built:** like its siblings in this folder — the shipped parts' markup with the theme's
  tokens inlined (base palette, default style), the token block and board chrome of
  `page--tree-sidebar.mock.html`, plus the tokens the chip and picker need from `theme.css`:
  `--el-type-{epic,story,task,bug,subtask}`, `--el-info`, `--el-tint-yellow`.
- **Parts the package lacks:** none is proposed. Every part is shipped: `MentionList`
  (`components/ui/markdownEditorMentions.tsx`), `WorkItemRefChip` (`components/markdown/WorkItemRefChip.tsx`),
  `IssueTypeIcon`, the package's `Pill` and `Tooltip`.

### What the code mounts

- **The picker is `MentionList`**, unchanged in structure: the listbox, the mono `WORK ITEMS` section
  label, and the work-item row (`IssueTypeIcon` 15px · mono key · title · status `Pill` at the trailing
  end). On a page it is mounted **work items only** — no People section: the page passes no mention
  candidates, so `people` is empty and only the Work items section renders, which is `MentionList`'s
  existing behaviour with an empty `people`.
- **The chip is the `motir:` chip renderer** — `lib/markdown/render.tsx` maps a `motir:` href to
  `WorkItemRefChip`, styled by `markdown-editor.css`'s `.wi-chip` rules. The page draws **that** chip in
  both the editor and the read-only page, so a page reads like a description. (This differs from the
  description _editor_, whose `workItemMention` node draws only the mono key; on a page the editor and the
  reader see the same live chip.)
- **Wiring through the package boundary.** `packages/pages` imports nothing from `@/…`, so both parts
  arrive from the host (`components/pages/PageEditorHost.tsx`) as props, the same way the save route, the
  image upload and the copy do: the work-item search, the `MentionList` renderer, and the chip node view.

### The picker offers only the page's project

The page belongs to one project, and the picker searches **only that project**. The shipped fetcher
(`lib/mentions/workItemMentionSearch.ts` → `/api/work-items/mention-search`) searches every project the
reader can browse; the page's search passes the page's project, and nothing outside it is offered. The
copy does not change (no project name is added to the rows). A key from another project can still be
pasted as text; it does not become a chip.

### The access path — two doors (panels 1–2)

- **Door A — `@` in the body.** Typing `@` opens the picker **at the caret**, anchored inside the editor's
  positioned wrapper 4px under the caret line (`MentionList`'s existing positioning — never a body portal).
  The typed `@query` keeps the description editor's `--el-tint-yellow` mark.
- **Door B — the Work item button.** In the toolbar's **page adds** group, **after Insert image and Insert
  table** and before the table group (which still appears only while the caret is in a table). The hairline
  that already starts the page adds group is the only one; no new hairline is added.
  - **Shape:** the toolbar's text-button grammar (`TEXT_BUTTON` in `PageEditorToolbar.tsx`:
    `--spacing-control-x/y`, `--radius-control`, 12.5px, `--el-text-secondary`) with a 14px lucide
    **`CircleDot`** glyph — the rail's Work Items glyph, so the button says what it inserts.
  - **Label:** visible **Work item**; `aria-label` **Mention a work item**; `aria-haspopup="listbox"`.
    A visible label rather than an icon-only button: `CircleDot` alone does not say "insert a reference",
    and this button is how a writer who has never typed `@` finds the feature.
  - **Tooltip** (the shipped `Tooltip`, `--el-tooltip-bg/-text`, `--spacing-tooltip-x/y`): **Mention a
    work item — or type @ in the text**. It teaches the faster door.
  - **Hover / focus:** `--el-surface` fill, `--el-text` ink; the focus ring is `--focus-ring-color`.
  - **What it does:** it writes an `@` at the caret and the suggestion opens there — the same picker,
    the same query; typing continues it. A selection is replaced by the `@`.
  - **Disabled** while the caret is in a code block (a mention is not allowed there):
    `disabled`, `--el-text-faint` ink (disabled text, which 1.4.3 exempts), and the tooltip says why —
    **Work items can't be mentioned inside a code block**.

### The picker — every state (panel 3)

States 1–5 are `MentionList`'s shipped states; **6 is new**.

| #   | State                                                                            | Drawn as                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Query under 2 characters (`QUICK_SEARCH_MIN_QUERY_LENGTH`), including a bare `@` | The hint row **Keep typing to search work items…** (`markdownEditor.mentionTypeToSearch`).                                                                                                                                                                                                                   |
| 2   | Loading — after the 250 ms debounce                                              | `Loader2` 14px (`--el-text-faint`, `aria-hidden`) + **Searching…**, in a `role="status"`.                                                                                                                                                                                                                    |
| 3   | Results                                                                          | Up to the endpoint's cap, from this project only. The first row is active (`--el-surface` fill, `aria-selected`, `aria-activedescendant`). Pill tones: `planned` (lavender), `in-progress` (sky), `done` (mint), `--el-text-strong` ink.                                                                     |
| 4   | No results                                                                       | **No work items match "{query}".** (`markdownEditor.mentionNoResults`).                                                                                                                                                                                                                                      |
| 5   | Keyboard focus                                                                   | ↑/↓ move the active row (wrapping), Enter inserts, Esc closes. Focus stays in the editor; the active row is the one with the fill.                                                                                                                                                                           |
| 6   | **Search failed** (new)                                                          | A `role="alert"` line — `TriangleAlert` 14px in `--el-danger-on-surface`, **Couldn't search work items.** in `--el-text` — and one option row, **Try again** (`RotateCw` 14px), active by default, so Enter retries. Today a failed search falls through to state 4, which tells the writer something false. |

State 6 is a change to `MentionList` itself, so the description editor and the comment composer gain it
too; its two strings join `MentionPickerLabels`.

**Ink.** The mock draws the hint rows (1, 2, 4) and the row key in `--el-text-secondary`. The shipped
`MentionList` uses `--el-text-muted` for these on the popover's `--el-page-bg` (4.54:1, AA) and steps the
key up to secondary on the active row; that is AA and may stay as shipped.

### The chip — editor and read-only page (panels 4–5)

`WorkItemRefChip`'s markup and `.wi-chip` styling: `--radius-control`, `--spacing-kbd-x/y`, a 1px
`--el-border`, `--el-surface-soft` fill; type icon 13px in its `--el-type-*` hue; key mono in `--el-link`;
title in `--el-text`; a 6px status dot.

| State                                                     | Editor (`page:edit`)                                                                                                                                                                                                                                                      | Read-only (`page:view`)                                                                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Live — to do**                                          | dot `s-todo`                                                                                                                                                                                                                                                              | same                                                                                                 |
| **Live — in progress**                                    | dot `s-inprogress` (`--el-info`)                                                                                                                                                                                                                                          | same                                                                                                 |
| **Live — done**                                           | dot `s-done` (`--el-success`)                                                                                                                                                                                                                                             | same                                                                                                 |
| **Selected**                                              | ProseMirror's `ProseMirror-selectednode` on the atom: a `--focus-ring-width` outline in `--focus-ring-color`, 1px offset. Backspace or Delete removes the whole chip; there is no partial edit. Clicking a chip **selects** it in the editor (it does not navigate).      | — (a read-only document holds no selection)                                                          |
| **Hovered**                                               | `--el-surface` fill, `--el-border-strong` border, title underlined, and a `Tooltip` below: **{title} · {status}** — the full title (the chip truncates a long one) and the status by name, so the status is not carried by the dot's hue alone.                           | same; a click opens the item's quick-view peek (`RelationshipPeekLink`), ⌘/ctrl-click the item page. |
| **Archived**                                              | The shipped archived chip: dashed border, no fill, `Archive` glyph (`aria-hidden`), key and title. Still opens the peek in read.                                                                                                                                          | same                                                                                                 |
| **Unavailable — deleted, or not readable by this reader** | The shipped struck-through chip (`.is-deleted`'s shape: no border, no fill, `line-through`, `cursor: default`, not a link), carrying the fixed label **Unavailable work item** — **neither key nor title**. Tooltip: **This work item was deleted, or you can't see it.** | same                                                                                                 |

- **Deleted and hidden are drawn the same**, on purpose. The shipped description chip keeps the bare key
  for both (`is-deleted`, `is-noaccess`); a page is read by more people than the item's project may admit,
  and a key alone names the project and confirms the item exists. Drawing both cases with one label and
  one tooltip means a reader cannot tell "deleted" from "hidden", as the page's own 404 does not tell
  "missing" from "denied" (§ _State 12_).
- **So the page's node stores the work item's id only.** A page body is a Yjs document every reader
  receives; a key or title stored in the node would reach a reader the chip is hiding it from. The key,
  title, kind and status are resolved at render, per reader, by the chip's summary read.
- **Ink lifts (AA).** The shipped `.is-deleted` paints its text `--el-text-faint` and `.is-archived`
  paints its key `--el-text-muted` and title `--el-text-faint` — under AA as text. The page's chips take
  `--el-text-secondary` for all of them; the archived glyph and the to-do dot stay faint (decorative,
  `aria-hidden`).

### Saving — the indicator is unchanged

**Inserting, selecting or deleting a chip changes nothing about the save indicator** (§ _State 8_). A
chip is an ordinary edit to the Yjs document: it is batched by the same autosave loop, and the indicator
reads **Saving…** then **Saved** (or **Offline — edits kept** / **Not saved**) exactly as for typed text.
It is not redrawn; the toolbars in panels 1, 2 and 4 show it at rest, reading **Saved**. Opening,
searching in or closing the picker writes nothing, so it does not move the indicator either. The
read-only page has no indicator, as before (§ _State 10_).

### Copy — mention a work item

| Key                                           | en                                                | zh                              |
| --------------------------------------------- | ------------------------------------------------- | ------------------------------- |
| `pages.editor.toolbar.workItem`               | Work item                                         | 工作项                          |
| `pages.editor.toolbar.workItemLabel`          | Mention a work item                               | 提及工作项                      |
| `pages.editor.toolbar.workItemTip`            | Mention a work item — or type @ in the text       | 提及工作项 — 或在正文中输入 @   |
| `pages.editor.toolbar.workItemInCode`         | Work items can't be mentioned inside a code block | 代码块中不能提及工作项          |
| `markdownEditor.mentionSearchFailed` (new)    | Couldn't search work items.                       | 无法搜索工作项。                |
| `markdownEditor.mentionRetry` (new)           | Try again                                         | 重试                            |
| `pages.mention.unavailable`                   | Unavailable work item                             | 不可用的工作项                  |
| `pages.mention.unavailableTitle`              | This work item was deleted, or you can't see it.  | 该工作项已删除，或你无权查看。  |
| `markdownEditor.mentionWorkItems` (exists)    | Work items                                        | 工作项                          |
| `markdownEditor.mentionTypeToSearch` (exists) | Keep typing to search work items…                 | 继续输入以搜索工作项…           |
| `markdownEditor.mentionSearching` (exists)    | Searching…                                        | 搜索中…                         |
| `markdownEditor.mentionNoResults` (exists)    | No work items match "{query}".                    | 没有与「{query}」匹配的工作项。 |

The hover tooltip **{title} · {status}** is data joined by a middle dot; it carries no message key.
Work-item keys, titles and status names are data and are not translated; on the zh boards they stay as
the project wrote them.

### Not drawn here

- **Mentioning a person** in a page — not in this card; the page's picker has no People section.
- **Mentioning another page** — not in this card.
- **The rail, the tree sidebar, the breadcrumb, History** — unchanged; the frames elide them.
- **The quick-view peek** a chip opens — the shipped peek, unchanged.

## Move and delete from the page's own menu (MOTIR-13837)

Delta mock: [`page--actions-menu.mock.html`](./page--actions-menu.mock.html), twelve panels, light, with the
new layers again in dark on panel 12. The page's own **⋯** menu, which held **Archive…** alone, gains
**Move to…** and **Delete…**. MOTIR-13838 builds it.

| Amends                                                                                                           | Panels |
| ---------------------------------------------------------------------------------------------------------------- | ------ |
| § _Archive, restore and delete_, Surface 2 (the page's ⋯ menu) and its Roles table (_no Delete… on a live page_) | 1–3    |
| § _Archive, restore and delete_, Surface 7 (the permanent-delete confirm), for a **live** page                   | 7–10   |
| § _The page tree_, "Move to…", as opened from the page                                                           | 4–6    |

**Unchanged:** the tree's row menus, the sidebar tree, the archived page's banner and its Delete…, and the
Archived pages list with its Delete…. No permission or role changes.

### Design system: what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`, `workspace:*`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (version **0.25.0**, exports
  `./mock`).
- **Verdict: ON MOTIR DESIGN.** Both checks hold.
- **How the mock is built:** `renderMock`, over the shipped components rendered for real: `SidebarNav`,
  `PageSidebarLayout`, `PageBreadcrumb`, `PageTree`, `PageView` with its editor, `FolderRowMenu`,
  `FolderPickerPopover`, `usePageMove`, `Modal`, `Button`, `Toast`. `PagePlacementPicker` and
  `DeletePageDialog` are the shipped components plus the differences listed below. Axes: `warm-editorial`,
  `motir`, `motir`. Portalled layers are drawn in place, where they open.
- **Parts the package lacks:** none.

### Access path (panel 1)

**Pages** in the rail, then a page, then the **⋯** that ends the title row, after Discussion and History.
Its place, size and name (_Page actions for {title}_) are as shipped.

### The menu (panels 1–3)

| Order | Entry        | Glyph (16px)  | Needs         | Ink                                                              |
| ----- | ------------ | ------------- | ------------- | ---------------------------------------------------------------- |
| 1     | **Move to…** | `FolderInput` | `page:edit`   | `--el-text`, glyph `--el-text-secondary`                         |
| 2     | **Archive…** | `Archive`     | `page:edit`   | `--el-text`, glyph `--el-text-secondary`                         |
| —     | rule         |               | `page:delete` | `--el-border`                                                    |
| 3     | **Delete…**  | `Trash2`      | `page:delete` | `--el-danger-on-surface`, glyph `--el-danger` (`tone: 'danger'`) |

- **One rule, above Delete….** What can be undone is on one side and what cannot is on the other. Move to…
  leads because it is the everyday action and it is the order the tree's row menu already has.
- **Who sees what.** The menu is there for a reader who holds `page:edit`. Delete… and its rule are there
  only with `page:delete`, which includes `page:edit`, so nobody has a menu with Delete… alone. A reader
  with neither has no ⋯. An entry a reader may not use is left out, never drawn disabled.
- While Delete… or Archive… is reading what would go, both are disabled, as Archive… is today.

### Move to… (panels 4–6)

It is the tree's own picker (`PagePlacementPicker` in `FolderPickerPopover`, 320px, end-aligned under the
⋯). Project root, every folder and every other page can be picked. The page itself is listed, disabled, with
its reason and without a chevron, so its sub-pages are never offered.

Two differences, both opt-in so that the tree's use stays as approved:

1. **It opens on the current place.** The folders and pages on the way to the page are already unfolded (the
   breadcrumb's trail names them), the current place carries _Current location_, is scrolled into view and is
   the active option. In the tree the row itself shows where the page is; here nothing else does. Picking it
   closes the picker and writes nothing, as shipped.
2. **A move shows that it is running.** The list is `aria-busy`. The picked row keeps `--el-text` and shows a
   `Loader2` and _Moving…_ at its end; the other rows turn `--el-text-secondary` with `aria-disabled`. Until the
   answer arrives, nothing else can be picked, and Esc or a click outside does not close the picker.

**When it worked (panel 6).** The picker closes and focus returns to the ⋯. The reader stays on the page; the
editor is not remounted, so unsaved words, the caret and the scroll position are kept. The breadcrumb and the
sidebar tree show the new place without a reload: the tree opens to it with the page selected. A success toast
names the place: _Moved “{title}” to “{place}”_, or _Moved “{title}” to the project root_. There is no Undo
(Move to… again is the way back). The toast is needed here because on a narrow screen the tree is hidden and the
breadcrumb can be folded.

**When it is refused (panel 5).** The page has not moved and nothing behind the picker changes. The picker stays
open with the reason in its shipped refusal slot and every row can be picked again.

| Answer                                        | What the reader sees                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| the place no longer exists                    | `pages.tree.refusal.gone`; the picker reads its list again, so the place is gone from it                               |
| nested past the limit                         | `pages.tree.refusal.depth`                                                                                             |
| into its own sub-page (moved there meanwhile) | `pages.tree.refusal.cycle`                                                                                             |
| another project's place                       | `pages.tree.refusal.crossProject`                                                                                      |
| the place was archived meanwhile              | `pages.archive.refusal.parentArchived`                                                                                 |
| no answer, or a server error                  | `issueViews.actionTransportError`                                                                                      |
| **this page** was archived meanwhile          | the picker closes, the shipped _already archived_ toast shows, and the page reads itself again into its archived state |

Loading, a level that failed to load and Load more are the picker's own shipped states.

### Delete… (panels 7–10)

Delete… reads first how many live sub-pages would go (the read Archive… does). If that read fails, no dialog
opens and an error toast says _Couldn’t delete “{title}”. Nothing was deleted — try again._ Otherwise the dialog
opens. It always opens: a delete never runs straight from the menu.

**The dialog** is `DeletePageDialog`: `Modal` sm, `alertdialog`, focus on **Cancel**, the same title, body and
danger action. Its body already names the page, counts the sub-pages, says that every saved version and image
goes, and that it can’t be undone. Only the box under it differs for a live page, whose shipped lines say
_already archived_:

- with sub-pages, a `Trash2` line names them: _These sub-pages go with it: {names}._ Up to five names, then _and
  {n} more_, as the archive confirm does;
- always, an `Archive` line says what can be undone: _To be able to get it back, use **Archive…** instead. An
  archived page keeps its history and can be restored._ It is text, not a third button: Archive… is one press
  away, in the menu the reader came from, and a second action beside a danger button invites a wrong press.

The shipped line _Their versions and images go with them._ is left out here, because the body above has just
said it. The archived page's own dialog keeps its approved lines.

**What goes.** The page and its live sub-pages, at every depth. A sub-page that was archived on its own earlier is
not counted and does not go: it stays on the Archived pages list and can still be restored.

**While it runs (panel 9).** Spinner and _Deleting…_; Cancel, × , Esc and the scrim do nothing, because a delete
cannot be abandoned half way.

**When it fails.** The dialog stays open and the callout says that nothing was deleted. Where the dialog is taller
than the window, the callout is scrolled into view.

| Answer                                            | What the reader sees                                                                                                   |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| no answer, or a server error                      | `pages.archive.delete.failed`; the action tries again                                                                  |
| this page holds a version approved for a decision | `delete.live.frozen`; the action is disabled, because trying again cannot help                                         |
| one of its sub-pages holds one                    | `delete.live.frozenSet`; the action is disabled                                                                        |
| archived meanwhile, as part of a page above it    | the dialog closes, the shipped _already archived_ toast shows, and the page reads itself again into its archived state |
| already deleted                                   | the browser goes to `/pages` with an info toast, `delete.live.gone`                                                    |

**After it worked (panel 10).** The reader lands on **`/pages`**, as after the delete of an archived page, and a
success toast says what went: _Deleted “{title}”_ or _Deleted “{title}” and {n} sub-pages_. Back does not
return to the deleted page (the address is replaced).

### Phone width (panel 11)

Nothing is re-laid out. The ⋯ ends the title row at the window's edge, so the 220px menu and the 320px picker
open under it, inside the window. The dialog is 90% of the width. The page tree is behind its button there, so the
breadcrumb and the toast carry the result of a move.

### Colour and shape, per element

| Element             | Source                         | Colour                                                                                                                                     | Shape                                                                                                    |
| ------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Menu, entries, rule | `FolderRowMenu`                | panel `--el-page-bg`, `--el-border`; active row `--el-surface`; inks above                                                                 | `--radius-card`, `--shadow-elevated`; rows `--height-control`, `--spacing-control-x`, `--radius-control` |
| Picker rows         | `PagePlacementPicker`          | `--el-text`; active row `--el-surface`; _Current location_ and reasons `--el-text-secondary`; the page itself `--el-text-faint` (disabled) | `--radius-control`, `--spacing-control-x`, `--spacing-control-y`                                         |
| _Moving…_ row (new) | the same row, `Loader2` 14px   | picked `--el-text`; _Moving…_ and the other rows `--el-text-secondary`                                                                     | as the row                                                                                               |
| Refusal             | the picker's shipped slot      | `--el-tint-rose`, border and glyph `--el-danger`, text `--el-text-strong`                                                                  | `--radius-control`, `--spacing-control-y-8`                                                              |
| Delete dialog       | `Modal` sm                     | `--el-page-bg`, `--el-border`, scrim `--el-overlay-scrim`                                                                                  | `--radius-modal`, `--shadow-modal`, `--spacing-card-padding`                                             |
| Box                 | `DeletePageDialog`             | `--el-surface-soft`; text and glyphs `--el-text-secondary`; **Archive…** `--el-text-strong`                                                | `--radius-card`, `--spacing-card-padding`                                                                |
| Failure callout     | `DeletePageDialog`             | `--el-danger-surface`, border `--el-danger`, glyph `--el-danger-on-surface`, text `--el-danger-surface-text`                               | `--radius-card`, `--spacing-card-padding`                                                                |
| Delete action       | `Button` danger                | `--el-danger` / `--el-danger-text`                                                                                                         | `--radius-btn`, `--height-btn-md`                                                                        |
| Toasts              | `Toast` success / info / error | `--el-page-bg`; border and glyph `--el-success` / `--el-info` / `--el-danger`                                                              | `--radius-card`, `--shadow-elevated`                                                                     |

### Copy

Reused unchanged: `folders.moveTo`, `folders.pickerTitle`, `folders.projectRoot`, `folders.currentLocation`,
`pages.archive.menuItem`, `pages.archive.delete.{menuItem,title,body,bodyOne,action,actionOne,deleting,failed,deleted}`,
`pages.archive.confirm.more` and every refusal sentence above. New, English (every locale is MOTIR-13838's):

| Key                                        | English                                                                                                                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pages.tree.picker.moving`                 | Moving…                                                                                                                                                                                                                                      |
| `pages.tree.moved`                         | Moved “{title}” to “{place}”                                                                                                                                                                                                                 |
| `pages.tree.movedToRoot`                   | Moved “{title}” to the project root                                                                                                                                                                                                          |
| `pages.archive.delete.live.subPages`       | one: This sub-page goes with it: {names}. · other: These sub-pages go with it: {names}.                                                                                                                                                      |
| `pages.archive.delete.live.archiveInstead` | one page: To be able to get it back, use **Archive…** instead. An archived page keeps its history and can be restored. · more: To be able to get them back, use **Archive…** instead. Archived pages keep their history and can be restored. |
| `pages.archive.delete.live.frozen`         | “{title}” can’t be deleted, because it holds the version a person approved for a decision. Nothing was deleted. Archive it instead.                                                                                                          |
| `pages.archive.delete.live.frozenSet`      | One of these pages can’t be deleted, because it holds the version a person approved for a decision. Nothing was deleted. Archive them instead.                                                                                               |
| `pages.archive.delete.live.gone`           | “{title}” was already deleted                                                                                                                                                                                                                |

### What MOTIR-13838 has to know

- The route's sidebar tree is keyed on the archive state alone. After a move it has to follow the new place too,
  and the editor must not remount with it.
- The client turns the frozen-version refusal (`PAGE_HOLDS_FROZEN_VERSION`, which carries the page's id) into the
  general failure today. It needs its own answer, so the two sentences above can be told apart.
- `docs/decisions/pages.md` §7 says _archive before delete_ and _there is no one-step delete_. This card's brief
  changes that rule, so the build records an amendment there.

### Not drawn here

- **Move up and Move down** on the page's menu. They order a page among its siblings, which the page does not show.
- **Delete… in the tree's row menus**, and any change to the archived page's banner or list.

## Saving a page with a Save button (MOTIR-13941)

Delta mock: [`page--save-button.mock.html`](./page--save-button.mock.html), sixteen panels. A page no longer
saves by itself. When the title or the text has changed, a **Save** button takes the place of **Saved** at the
end of the toolbar, and nothing is sent until it is pressed. MOTIR-13942 builds it.

| Amends                                                                                                      | Panels  |
| ----------------------------------------------------------------------------------------------------------- | ------- |
| `page.mock.html`, State 8 (the indicator, with its offline state) and State 9 (too large)                   | 1–6, 12 |
| The leave question of `page.mock.html`, which was only the browser's own                                    | 8       |
| § _Archive, restore and delete_, Surface 9 (archived while someone edits), and the page's ⋯ menu            | 7, 11   |
| `page--history.mock.html`, Restore held while the page is not saved                                         | 9       |
| § _Commenting on a passage_, the Comment action                                                             | 10      |
| Every sentence above this section that says a page, its title or its text saves on its own or after a pause | all     |

**Unchanged:** the toolbar's controls and their order, the title field, History and its list, the Discussion
panel, the tree, and every permission. A reader without edit rights, and an archived page, show neither Save nor
Saved, as today (panel 13).

### Design system: what was read, and the verdict

- **Read:** `package.json` (depends on `@motir/design-system`, `workspace:*`), `app/globals.css` (imports
  `@motir/design-system/theme.css`), `packages/design-system/package.json` (version **0.25.0**, exports `./mock`).
- **Verdict: ON MOTIR DESIGN.**
- **How the mock is built:** `renderMock`, over the shipped components rendered for real: `SidebarNav`,
  `PageSidebarLayout`, `PageBreadcrumb`, `PageTree`, `PageView` with its editor, `PageVersionView`, `FolderRowMenu`,
  `Modal`, `Button`. Axes: `warm-editorial`, `motir`, `motir`. Layers are drawn in place, where they open.
- **Parts the package lacks:** none.

### Access path (panel 1)

**Pages** in the rail, then a page. Save is at the right end of the editor's toolbar, exactly where Saved is.

### The toolbar's end (panels 1–4, 12)

| State                     | What stands there                                   | Pressing it                         |
| ------------------------- | --------------------------------------------------- | ----------------------------------- |
| Nothing to save           | `Check` and **Saved**, the shipped chip             | not a control                       |
| Title or text has changed | **Save**, `Button` primary `sm`                     | sends the title, the text, or both  |
| Saving                    | the same button, loading: spinner and **Saving…**   | nothing; the writer can keep typing |
| It failed, or too large   | **Save**                                            | tries again                         |
| The page was archived     | `TriangleAlert` and **Not saved**, the shipped chip | not a control                       |

- **One button for both.** A changed title alone brings up the same button, and one press saves everything that
  has changed. The title field has no save of its own.
- **Nothing moves.** The place always keeps the height of the small button, so the toolbar and the text below it
  stay where they are when Saved and Save change places.
- **Typing during a save.** When the save goes through, Save is back if anything was typed meanwhile. Saved shows
  only when everything on the screen is saved.
- **Changed back by hand.** A title typed back to the saved one is no longer a change. For the text, undoing back
  to the saved state may leave Save showing; pressing it is harmless.
- **The saved title is used everywhere else** until the save goes through: breadcrumb, tree and browser tab (panel 2).
- **A title that is too long** is refused and keeps its shipped line under the field. The text is saved all the same, and
  Save stays until the title fits. An empty title is allowed and reads _Untitled_, as today.
- **⌘S / Ctrl+S** presses Save, in the title and in the text. With nothing to save it does nothing, and the
  browser's own save window does not open.
- **Focus.** A mouse press leaves the caret where it was. After a press from the keyboard, focus goes to the text
  once Saved has replaced the button.
- **Read aloud.** One hidden `role="status"` beside the button says _Unsaved changes_, _Saving…_, _Saved_ or _Not
  saved_, once per change of state and never per key.
- **Narrow screens (panel 12).** The toolbar wraps as it does today, and Save ends its last row. The toolbar stays
  at the top of the window while the page scrolls, so Save is always in reach.

### The save failed, or there is no connection (panel 5)

Save is back at once. A line under the toolbar says what happened to the changes and what to do. It is part of the
toolbar's sticky block, so on a long page it stays in view with Save.

| What was saved | Line                        |
| -------------- | --------------------------- |
| nothing        | `pages.editor.failed.both`  |
| the title only | `pages.editor.failed.text`  |
| the text only  | `pages.editor.failed.title` |

`both` is also the line when only one of the two had changed and it was not saved. The next press sends only what is
still unsaved. Nothing is sent again by itself, not even when the connection returns. The line stays until Save is
pressed again. It is `role="alert"`.

### The save was refused (panels 6, 7)

- **Too large.** The shipped callout, with new words. **Save stays**, because the writer can make room and press it
  again; until now nothing could be saved from that tab any more. If the title had changed too, it is saved. The
  callout goes when a save goes through. **Reload saved version** asks nothing more: its label says what it does.
- **Archived meanwhile.** The shipped callout, with new words. No save can go through from this tab, so there is no
  button, and the place reads _Not saved_.
- When a callout opens outside the window, it is scrolled into view.

### Leaving with unsaved changes (panel 8)

Asked when a link inside Motir, or the browser's Back, would leave the page while Save or _Not saved_ shows, or while
a save is running. `Modal` lg, `alertdialog`.

| Answer                   | Control                                          | What happens                                          |
| ------------------------ | ------------------------------------------------ | ----------------------------------------------------- |
| **Keep editing**         | `Button` secondary, holds the focus              | The question closes. Esc, × and the scrim do this too |
| **Leave without saving** | `Button` secondary, ink `--el-danger-on-surface` | Goes where the writer was going; the changes are lost |
| **Save and leave**       | `Button` primary                                 | Saves, then goes                                      |

- **While it saves,** the third answer shows _Saving…_ and the other ways out wait.
- **When that save fails,** nobody has left. The question stays with a callout, and all three answers work again.
- **When that save is refused,** the question closes and the page shows the callout of panel 6 or 7.
- **On a page archived meanwhile** there is nothing to save to, so it asks _Leave without saving?_ with two answers.
- **Not asked** for a link that opens in a new tab, for a change of address that stays on the page (a version, a
  thread), or after Delete… removed the page.
- **Closing or reloading the tab** brings up the browser's own question, whose words Motir cannot choose. It now
  covers a changed title too.
- On a narrow screen the answers are stacked, Save and leave first (panel 12).

### What waits until the changes are saved (panels 9–11)

| Action                     | How it is held                                          | Its reason                                                    |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------------------------- |
| **Restore this version**   | disabled, as shipped                                    | the shipped line under the version's head, with new words     |
| **Comment** on a passage   | the same button, `aria-disabled`, ink `--el-text-faint` | a note on hover, keyboard focus or a tap, and on its shortcut |
| **Archive…** in the ⋯ menu | `aria-disabled`, label `--el-text-faint`                | a second line in the entry                                    |

- **Comment.** Other people don't have the new text yet, so a comment could point at words they cannot find. The note
  is the passage tooltip, under the button, and it moves sideways to stay inside the window. It does not show by
  itself, because a writer often selects text only to format it. A comment already being written can be finished. A
  reader without edit rights has nothing to save, so their Comment is never held.
- **Archive…** is held although the card did not name it: archiving closes the text for writing, so unsaved words
  would be lost without a question. **Move to…** keeps the editor and stays available. **Delete…** removes the page
  and has its own confirm.
- Each is available again as soon as the toolbar says Saved.

### Colour and shape, per element

| Element               | Source                                         | Colour                                                                       | Shape                                                            |
| --------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Saved                 | the shipped chip                               | `--el-text-secondary`                                                        | `--radius-badge`, `--spacing-chip-x`, `--spacing-chip-y`         |
| Not saved             | the shipped chip                               | `--el-danger-on-surface`                                                     | as above                                                         |
| Save, Saving…         | `Button` primary `sm`                          | the Button's own                                                             | `--radius-btn`, `--height-btn-sm`, which the place reserves      |
| The failed line (new) | a line in the toolbar's block, `CloudOff` 16px | `--el-warning-surface`, `--el-warning-text`, rule `--el-border`              | `--spacing-control-x-12`, `--spacing-control-y-8`                |
| Refusal callouts      | shipped                                        | `--el-danger-surface`, border `--el-danger`, text `--el-danger-surface-text` | `--radius-card`, `--spacing-card-padding`                        |
| Leave question        | `Modal` lg                                     | `--el-page-bg`, `--el-border`, scrim `--el-overlay-scrim`                    | `--radius-modal`, `--shadow-modal`, `--spacing-card-padding`     |
| Its callout           | `DeletePageDialog`'s                           | as the refusal callouts, glyph `--el-danger-on-surface`                      | `--radius-card`                                                  |
| Held Comment          | `.motir-passage-action`                        | `--el-text-faint` (disabled), `--el-page-bg`, `--el-button-border`           | `--radius-btn`, `--height-btn-sm`, `--shadow-elevated`           |
| Its note              | `.motir-passage-tip`                           | `--el-tooltip-bg`, `--el-tooltip-text`                                       | `--radius-control`, `--spacing-tooltip-x`, `--spacing-tooltip-y` |
| Held Archive…         | `FolderRowMenu`, plus a second line            | label `--el-text-faint` (disabled), reason `--el-text-secondary`             | `--height-control` as the least height, `--radius-control`       |

### Copy

Every new or changed text. MOTIR-13942 adds the other locales. Panel 16 shows the same list.

| Key                                         | New or changed           | Where                                              | English                                                                                                                                                                                                                                                                                                                   | Chinese                                                                                                                                                                                                                                  |
| ------------------------------------------- | ------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common.save`                               | existing word, new place | The button, where Saved was                        | Save                                                                                                                                                                                                                                                                                                                      | 保存                                                                                                                                                                                                                                     |
| `pages.editor.status.unsaved`               | new                      | Read aloud when Save appears                       | Unsaved changes                                                                                                                                                                                                                                                                                                           | 有未保存的更改                                                                                                                                                                                                                           |
| `pages.editor.failed.both`                  | new                      | Under the toolbar, after a failed save             | Your changes weren’t saved. They’re still in this tab. Check your connection, then press Save again.                                                                                                                                                                                                                      | 你的更改未能保存，仍保留在此标签页中。请检查网络连接，然后再次点击“保存”。                                                                                                                                                               |
| `pages.editor.failed.text`                  | new                      | The same place, when only the title went through   | The title was saved, but your changes to the text weren’t. They’re still in this tab. Check your connection, then press Save again.                                                                                                                                                                                       | 标题已保存，但正文的更改未能保存，仍保留在此标签页中。请检查网络连接，然后再次点击“保存”。                                                                                                                                               |
| `pages.editor.failed.title`                 | new                      | The same place, when only the text went through    | The text was saved, but the new title wasn’t. It’s still in this tab. Check your connection, then press Save again.                                                                                                                                                                                                       | 正文已保存，但新标题未能保存，仍保留在此标签页中。请检查网络连接，然后再次点击“保存”。                                                                                                                                                   |
| `pages.editor.tooLarge.body`                | changed                  | The too-large message                              | With your changes, the text would pass the 2 MB limit of a page, so it wasn’t saved. Your changes are still in this tab. Make room, then press Save again: move long sections into a new page, or remove large tables and pasted text. Or copy out what you want to keep and reload to go back to the last saved version. | 加上你的更改后，正文会超过页面 2 MB 的上限，因此未能保存。你的更改仍保留在此标签页中。请先腾出空间，再次点击“保存”：可将较长的部分移到新页面，或删除大型表格和粘贴的文本。你也可以复制需要保留的内容，然后重新加载以回到上次保存的版本。 |
| `pages.archive.refusal.editingArchivedBody` | changed                  | The archived-while-editing message                 | Someone archived it while you were editing, so your changes weren’t saved and can’t be saved from this tab. Copy anything you want to keep, then reload.                                                                                                                                                                  | 有人在你编辑时归档了它，因此你的更改未能保存，也无法再从此标签页保存。请先复制需要保留的内容，然后重新加载。                                                                                                                             |
| `pages.history.unsavedHold`                 | changed                  | Under the head of an old version                   | Save your changes first. You can restore this version once the page says Saved.                                                                                                                                                                                                                                           | 请先保存更改。页面显示“已保存”后即可恢复此版本。                                                                                                                                                                                         |
| `pages.discussion.inline.unsavedHold`       | new                      | The note on the held Comment action                | Save your changes first. Other people don’t have the new text yet.                                                                                                                                                                                                                                                        | 请先保存更改。其他人还看不到新的内容。                                                                                                                                                                                                   |
| `pages.archive.unsavedHold`                 | new                      | Under Archive… in the ⋯ menu                       | Save your changes first                                                                                                                                                                                                                                                                                                   | 请先保存更改                                                                                                                                                                                                                             |
| `pages.leave.title`                         | new                      | The leave question                                 | Save your changes before you leave?                                                                                                                                                                                                                                                                                       | 离开前要保存更改吗？                                                                                                                                                                                                                     |
| `pages.leave.body`                          | new                      | The leave question                                 | “{title}” has changes that aren’t saved. If you leave without saving, they’re lost.                                                                                                                                                                                                                                       | “{title}”有未保存的更改。如果不保存就离开，这些更改将会丢失。                                                                                                                                                                            |
| `pages.leave.save`                          | new                      | The leave question                                 | Save and leave                                                                                                                                                                                                                                                                                                            | 保存并离开                                                                                                                                                                                                                               |
| `pages.leave.discard`                       | new                      | The leave question                                 | Leave without saving                                                                                                                                                                                                                                                                                                      | 不保存并离开                                                                                                                                                                                                                             |
| `pages.leave.stay`                          | new                      | The leave question                                 | Keep editing                                                                                                                                                                                                                                                                                                              | 继续编辑                                                                                                                                                                                                                                 |
| `pages.leave.failed`                        | new                      | In the leave question, after Save and leave failed | Your changes weren’t saved, so you’re still on the page. Check your connection, then try again.                                                                                                                                                                                                                           | 你的更改未能保存，因此你仍在此页面上。请检查网络连接，然后重试。                                                                                                                                                                         |
| `pages.leave.archivedTitle`                 | new                      | The leave question on a page archived meanwhile    | Leave without saving?                                                                                                                                                                                                                                                                                                     | 不保存就离开？                                                                                                                                                                                                                           |
| `pages.leave.archivedBody`                  | new                      | The leave question on a page archived meanwhile    | Someone archived “{title}” while you were editing, so your changes can’t be saved. If you leave, they’re lost.                                                                                                                                                                                                            | 有人在你编辑时归档了“{title}”，因此你的更改无法保存。如果离开，这些更改将会丢失。                                                                                                                                                        |

Kept: `pages.editor.status.saved`, `.saving`, `.tooLarge` (_Not saved_), and every title and button of the two
callouts. **Removed**, because they promise a save that no longer happens by itself: `pages.editor.status.offline`,
`pages.editor.status.offlineDetail`, and `pages.page.renameFailed`, which the failed line replaces.

### What MOTIR-13942 has to know

- **Making room only works with a fresh diff.** The editor's document keeps what was deleted, so the change as
  recorded stays over the limit after a large paste is removed. Measured here: 3 MB typed, 2.9 MB of it deleted, is
  still a 3.0 MB change. The same change read from a fresh copy of the document is 0.1 MB and merges correctly. Without that,
  _Make room, then press Save again_ would be untrue.
- The browser's own question on closing the tab watches only the text today. It has to watch the title too.
- The title saves itself today (a pause, or leaving the field). Both go.
- The editor package declares the words it is given (`packages/pages/src/editor/messages.ts`) and has to lose the two
  offline ones and gain the new ones with the app's catalogue.

### Not drawn here

- Drafts, or unsaved text that outlives the tab.
- How History groups versions.
- Long titles on a narrow screen (MOTIR-13940). Panel 12 draws the title as it ships.
- Several people editing one page at once.
