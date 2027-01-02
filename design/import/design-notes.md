# Import wizard — design notes

**Surface:** the issue-import wizard — connect a source → map fields/values → dry-run
preview → import + progress.
**Card:** MOTIR-937 (7.16.1 Design). **Story:** MOTIR-816 (Issue importer — Jira / Linear /
GitHub / Plane / CSV → Motir work items). **Renders in:** MOTIR-942 (7.16.6, the import wizard UI).
**ADR:** `docs/decisions/issue-importer.md` (accepted 2026-07-05).
**Asset:** `import-wizard.mock.html` (source of truth) + `import-wizard.png` (full-page export) +
this file.

The wizard is a guided, GATED flow: four steps — **Connect · Map · Preview · Import** — where the
**Import step stays locked until the dry-run Preview is reviewed**. Nothing is written to the PM
core until the user confirms the preview.

---

## Grounded in the ADR (`docs/decisions/issue-importer.md`) — the flow is not invented

This is a `type: design` card that DRAWS a flow, so per the design-content dependency rule it is
grounded in the **accepted ADR `docs/decisions/issue-importer.md`** (7.16.2 / MOTIR-938, accepted
2026-07-05), which locks the durable shape the code cards build. Everything drawn here traces to a
decision the ADR records:

| ADR decision                                                                                                                                                                                                             | Where it shows in this design                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| FIVE sources behind one connector interface — Jira / Linear / GitHub Issues / **Plane** / CSV; a further source is a new connector, not a wizard change (Plane connector = MOTIR-1639)                                   | Panel 1 source picker (**5 cards**, Plane added) + the "one shape whichever you pick" copy                                    |
| Live source = OAuth/token (Plane: `X-API-Key` PAT + base URL, Cloud or self-hosted) + paginated fetch; CSV = uploaded-file parse, no credentials                                                                         | Panel 1 branch A (site/base URL + token + source project + scope) / branch B (dropzone + id-column)                           |
| **Whole-history scope** — import ALL states, open AND closed/done (closed work is project context); the default is the whole history, narrowing is an explicit opt-out; a done issue → a done-category `workflow_status` | Panel 1 "Import scope = All issues (open **and** closed/done)" control + the "342 found — 261 open, 81 closed" reachable note |
| Field map: type→kind, status→workflow_status, priority, users-by-email, labels (+ comments/attachments/links/history)                                                                                                    | Panel 2 mapping table rows                                                                                                    |
| Unmatched value = a user CHOICE, never a silent drop (status → pick/default, user → leave unassigned / invite; **priority → `medium`**, the column default — the ADR's rung-2 fix of the card's "none")                  | Panel 2 "unmatched" / "no match" rows with a required select; the "2 values still need a decision" callout                    |
| Idempotent re-run via an `(source, external_id) → work_item_id` map; re-run = UPSERT, no duplicate CREATE; one-shot migration (not a live/two-way sync); re-sync source-owned fields, keep Motir-local edits             | Panel 5A re-run preview (0 create · 339 update) + "already imported… your Motir-local edits are kept" copy                    |
| Dry-run shares the SAME engine as the real run (preview = run minus writes)                                                                                                                                              | Panel 3 copy "computed with the exact engine the real import uses"                                                            |
| Every persist goes through `workItemsService` (one write authority)                                                                                                                                                      | Panel 4 footer "Writing through the normal work-item engine"                                                                  |

A step the ADR does not name is NOT drawn. (If a code card later needs UI the ADR didn't cover, that
is a new `design/` subtask, not an improvisation here.)

---

## A standalone surface, built first — then composed into the existing-project onboarding (MOTIR-815 blocked_by MOTIR-816)

The import is a **standalone, independently-accessible surface**: its **primary home is Settings ›
Project › Import** — its own access, exactly as **GitHub integration (MOTIR-810)** and the **audit
engine (MOTIR-814)** have their own GitHub-nav access. Those two are Part 1 of the existing-project
onboarding ("link the repos") and **block MOTIR-815**; the importer is **Part 2 ("import the work
items", optional)** and is the SAME shape. So the dependency runs onboarding → importer, not the
reverse:

> **MOTIR-815 (existing-project onboarding) `blocked_by` MOTIR-816 (issue importer)** — the same
> shape as `815 blocked_by 810` and `815 blocked_by 814`.

**Build order.** Implement these screens FIRST as their own surface; THEN the existing-project
onboarding (MOTIR-815 / Workflow B) COMPOSES them as its optional step 2. Concretely:

- **Primary home — Settings › Project › Import** (Panel A · Door 2): the standalone entry, with its
  own wizard chrome (the four steps drawn here). This is what MOTIR-942 builds.
- **Composed into onboarding as step 2** — the existing-project onboarding wizard (MOTIR-930 design /
  MOTIR-934 UI) embeds this surface as its optional "import the work items" step, feeding the reusable
  onboarding canvas (MOTIR-1009: "load and display the existing work-item tree … use it to
  seed/generate the plan"). **That embedding is owned by the onboarding side (MOTIR-930/934), NOT by
  making this surface subordinate** — so this design stays standalone and MOTIR-942 carries no
  `blocked_by` on the onboarding.
- **The onboarding entrance** (Panel A · Door 1, MOTIR-1459/1461) is a SECOND entry, not the home.

`relates_to` MOTIR-815 / MOTIR-930 records the composition relationship (informational). Recorded as
planning bug MOTIR-1640. (This corrects an earlier mis-wiring that had the direction reversed —
`816 blocked_by 815` / `942 blocked_by 934` — and framed the import as mounting inside the onboarding
shell; the import is the build-first building block the onboarding consumes.)

---

## Verified mirrors (cited per the mirror rule)

- **Plane — Jira import wizard.** connect → map statuses → map priorities → a **Summary** step that
  REVIEWS the mappings with **"Confirm to start the migration"** (and **Back** to adjust), then a
  progress phase. This is the Confirm gate, made visible as our Preview step. `docs.plane.so/importers/jira`
  _(Note: Plane is BOTH this verified mirror AND, per the ADR, now an import **source** — its
  connector is MOTIR-1639; REST work-items API, `X-API-Key` PAT + base URL, Cloud or self-hosted.)_
- **Linear — multi-source importer.** Jira / GitHub / Asana / CSV normalised into ONE model,
  mapping title / description / labels / priority / assignee / state / comments — the precedent for
  "one shape whichever source." `github.com/linear/linear/tree/master/packages/import`
- **Atlassian — CSV importer external-issue-id skip.** "already exists as PROJ-1, not importing" —
  the idempotency our dry-run surfaces as UPDATE-not-duplicate on a re-run.
  `jira.atlassian.com/browse/JRASERVER-64477`

---

## Access path — DRAWN as **Panel A** (the door, not just the room)

The two entrances that OPEN the wizard are **drawn as real affordances in Panel A** (not merely
named in prose — the reader sees the door they click):

1. **Door 1 — /onboarding entrance.** The secondary **"I have an existing project — import it"** row
   (mirrors `design/onboarding-entrance/onboarding-entrance.mock.html`, panel 1), shown inside a
   compact onboarding card below the idea box + "OR" divider. Its **Import →** affordance
   (`--el-accent` border + halo, `--el-tint-sky` icon) opens the wizard at step 1 (Connect). Copy:
   "Bring over existing work items from Jira, Linear, GitHub, Plane or a CSV."
2. **Door 2 — Settings › Project › Import.** An in-app settings shell (left nav with the **Import**
   item active in `--el-page-bg` + `--el-accent` icon) and a content pane: heading **"Import work
   items"**, body "Bring an existing backlog from Jira, Linear, GitHub Issues, Plane or a CSV into this
   project. You'll review a preview before anything is written.", and a primary **"Start an import"**
   button that opens the wizard at step 1, scoped to this project. The wizard chrome then reads
   "Import work items · into <project>".

The wizard itself is rendered as a centred panel over a dimmed app shell — the routed-Modal pattern
(`components/ui/Modal.tsx`), like the onboarding flow.

---

## Primitives composed (no hand-rolling) — the checklist

Every surface is a NEW ARRANGEMENT of shipped primitives; the mock invents no new design-system
entry.

- **Card** (`components/ui/Card.tsx`) — the wizard panel, the source cards, the mapping table
  container, the summary tiles, the per-issue list container, the progress card.
- **Button** (`components/ui/Button.tsx`) — primary (Next / Confirm & import / View backlog / Retry),
  ghost (Back / Cancel), outline (Edit connection / Download report / Stop), danger-tinted is
  available for a destructive action (finding #35 shape: hue in the tint bg + strong text).
- **Pill** (`components/ui/Pill.tsx`) — the CREATE / UPDATE / SKIP / Failed action chips, the
  unmatched / no-match / status→default warning chips, the label chips, the "Authorized" chip.
- **IssueTypeIcon** (`components/issues/IssueTypeIcon.tsx`) — the kind hue on the mapping targets and
  the per-issue rows (`--el-type-{epic,story,task,bug,subtask}`), never grey.
- **FormField + Input** (`components/ui/FormField.tsx`, `Input.tsx`) — the site URL, token, id-column,
  and every labelled control (label + control + hint).
- **Combobox / select trigger** (`components/ui/Combobox.tsx`) — the source-project picker and every
  mapping-target select (status / priority / user / id-column).
- **Segmented** is available for the source-branch toggle where the UI needs it
  (`components/ui/Segmented.tsx`); here the two branches are shown side by side for the mock.
- **Spinner** (`components/ui/Spinner.tsx`) — the in-flight import indicator.
- **EmptyState** (`components/ui/EmptyState.tsx`) — the done/complete state, the "no issues found"
  state, the connect-failed state (icon + heading + body + actions).
- **ErrorState / callout** (`components/ui/ErrorState.tsx`) — the CSV-parse-error, the connect-failed
  and partial-failure notices, the info/gate/warn callouts.
- **Toast** (`components/ui/Toast.tsx`) — for the post-import "Imported N issues" confirmation on the
  destination `/items` surface (referenced, not drawn as a panel).
- **Progress bar** — a thin composed bar (`--el-muted` track, `--el-accent` fill, `--el-success` on
  complete); if reused elsewhere it becomes a `components/ui/Progress` primitive (per-component growth,
  not a wizard-local hack).

Shape: every surface's radius / padding / height uses the element-semantic shape tokens
(`--radius-card` / `-input` / `-badge` / `-control`, `--spacing-*`, `--height-*`, `--shadow-*`) — no
raw `rounded-*` / `p-*` / `h-*`. Colour: only `--el-*` (incl. `--el-tint-*` and `--el-type-*`); the
token block is copied 1:1 from `app/globals.css` (Tier-0 → Tier-3 wiring), no invented hue.

---

## Panels + copy + per-element `--el-*` role

### Panel 0 — wizard chrome + step rail

- **Step rail** — four steps with connectors. States and their colour roles:
  - **done** — `--el-success` filled dot + check glyph, `--el-text-strong` label, connector line
    `--el-success`.
  - **current** — `--el-accent` filled dot with a `color-mix(--el-accent 18%)` focus halo,
    `--el-text` label.
  - **locked** — dashed `--el-border-strong` dot (a lock glyph on the Import step), `--el-text-faint`
    label. The **Import** step is drawn locked with sub-label "locked until preview".
- **Gate callout** (`--el-tint-lavender` bg, `--el-accent` icon): "**The Import step stays locked
  until the dry-run Preview is reviewed.** Every import is previewed before it writes — you always
  see exactly what will be created, updated, or skipped, then click Confirm. Back is available at
  every step to revise a mapping."
- **Footer** — ghost **Back** (left), a `--el-text-muted` "Step N of 4" note, primary **Next**
  (right).

### Panel 1 — Connect the source (step 1)

- Heading **"Where are your issues coming from?"**; body names the one-shape normalisation.
- **Source cards** — Jira / Linear / GitHub Issues / **Plane** / CSV (5 cards), each a glyph in a
  distinct `--el-tint-*` slot (sky / lavender / mint / **rose** / peach — tint slots kept mutually
  distinct, never invented hues), name, and a one-line meta ("Cloud · REST API", "API key", "OAuth ·
  owner/repo", **"API key · Cloud / self-host"**, "Upload · no credentials"). Selected card:
  `--el-accent` border + halo + a check badge (`--el-accent` fill, `--el-accent-text` glyph).
- **Branch A (live source):** site/base URL (mono input) with hint "Plane and self-hosted sources
  take a base URL (Cloud or your own host)", API token (masked, an "Authorized" `--el-tint-mint`
  pill + `--el-success` dot), hint "Stored encrypted, used only for this import." + "How to create a
  token ↗" link (`--el-link`), source-project combobox, and an **Import scope** select defaulting to
  **"All issues — open and closed / done"** (the whole-history scope; hint frames narrowing as an
  explicit opt-out).
- **Branch B (CSV):** dropzone (dashed `--el-border-strong`, `--el-surface-soft`) "Drop a .csv file,
  or click to browse" / "One row per issue · UTF-8 · up to 10 MB"; uploaded file-row with a
  `--el-success` file icon; **"Which column is the issue ID?"** combobox with hint "Used to skip
  re-imports and update instead of duplicating on a re-run." (the idempotency seam, surfaced at
  connect time for CSV).
- **Confirmation callout** (`--el-tint-sky` info): "**Source reachable — 342 issues found** in PAY
  (all states — 261 open, 81 closed / done). Motir will page through them; nothing is fetched all at
  once." (pagination + the whole-history scope made visible — closed work is imported, not filtered).

### Panel 2 — Field mapping (step 2)

- Heading **"Map source fields to Motir"**; body: "Motir proposed a mapping from what it found.
  Review each row — edit any control, and resolve the unmatched values … before continuing.
  Unmatched values are never dropped silently."
- **Mapping table** — one row per source field: source name + sample values (mono, `--el-text-muted`)
  → an arrow → the Motir-side control(s):
  - **Issue type → kind** — value lines with the **IssueTypeIcon** hue (Story `--el-type-story`,
    Subtask `--el-type-subtask`); an `auto` tag (`--el-text-tertiary`, mono).
  - **Status → workflow_status** — a matched line + an **unmatched** line: source value carries an
    `unmatched` warn pill (`--el-tint-peach`), the target select is warn-styled (`--el-tint-peach`
    bg, `--el-warning` border) reading "Choose a status…" — a required decision, never a drop.
  - **Priority** — mapped to Motir's scale; an `edited` tag (`--el-accent`) marks a user override
    vs the `auto` proposal.
  - **Assignee & reporter** — matched-by-email line (a member Avatar + name in an `--el-tint-mint`
    pill, `matched` tag) + a **no-match** line ("rob@acme.com" + `no match` warn pill) whose select
    offers **"Leave unassigned"** (the invite/leave choice; never silent).
  - **Labels** — source label chips → "Create as Motir labels" (`auto`).
- **Unresolved callout** (`--el-tint-peach` warn): "**2 values still need a decision** — 1 unmatched
  status, 1 unmatched user. Resolve them to continue; comments, attachments and issue links carry
  over automatically where the source provides them."
- **Footer** — the primary **Next: Preview** is **disabled** (`--el-muted` fill, `--el-text-faint`)
  with a "2 unresolved" note, until every unmatched value is resolved.

### Panel 3 — Dry-run PREVIEW (step 3 · ★ the gate)

- Chrome sub-title "**· dry run — nothing written yet**". Heading **"Review what will be imported"**;
  body: "This is a dry run computed with the exact engine the real import uses — the preview is the
  run minus the writes."
- **Summary tiles** — three tiles with their tone:
  - **To create** — `--el-tint-mint` bg, `--el-success` dot: "318 · new work items".
  - **To update** — `--el-tint-sky` bg, `--el-info` dot: "21 · already imported before".
  - **To skip** — `--el-surface` bg, `--el-text-faint` dot: "3 · unchanged / no id".
    Numbers in `--el-text-strong`, serif.
- **Warnings callout** (`--el-tint-peach` warn): "**7 warnings** — 4 issues have a status you left at
  the default, 3 reference a user who will be left unassigned. They will still import. Review
  warnings" (link `--el-link`).
- **Per-issue plan** — a real-scale table (source id · title+IssueTypeIcon · mapping · action pill)
  with a **paginated footer**: "Showing 1–25 of 342" + a pager (page 1 active in `--el-accent`).
  This is deliberately NOT an all-rows dump — the list is windowed/paginated (the no-shortcuts +
  virtualization rule). Rows show CREATE / UPDATE / SKIP pills and a `status → default` warn pill on
  a defaulted issue.
- **Gate callout** (`--el-tint-lavender`, `--el-accent` shield-check): "**Nothing has been written to
  Motir yet.** The import runs only when you click Confirm — until then this project is untouched,
  and you can go Back to change any mapping."
- **Footer** — ghost **Back to mapping** + primary **"Confirm & import 339 issues"** (create+update
  count; skips excluded).

### Panel 4 — Import RUN + progress (step 4)

- **In-flight** — chrome "Importing… · do not close this tab". Progress card: a **Spinner** + "Importing
  issues from Jira PAY…", a `198 / 339` count, a **progress bar** (`--el-accent` fill on `--el-muted`
  track). A **`role="status" aria-live="polite"`** counts row — "**184** created · **14** updated ·
  **0** failed · ~40s remaining" — so the advancing counts are announced. A **live log** streams the
  most recent per-issue results (Created `--el-success` / Updated `--el-info` verbs + mono source id).
  Footer: outline "Stop after current batch" + a "Writing through the normal work-item engine — safe
  to leave running" note.
- **Complete** — chrome "Import complete". An **EmptyState.ok** (`--el-tint-mint` circle,
  `--el-success` check): "**Imported 339 issues into Payments Platform**" / "325 created, 14 updated,
  3 skipped. Comments, labels and issue links came across; 3 users had no Motir match and were left
  unassigned." Actions: primary **"View imported backlog →"** (to `/items`) + outline "Download
  report (CSV)".

### Panel 5 — re-run / empty / error states

- **A · Idempotent re-run** (the ★ idempotency, visible) — the same import run again: summary tiles
  read **0 to create** (dimmed) · **339 to update** · **0 to skip**. Info callout (`--el-tint-sky`,
  refresh icon): "**Every issue is already imported — they'll be updated, not duplicated.** Motir
  matches each source ID to the work item it created last time and re-syncs source-owned fields; your
  Motir-local edits are kept." Rows show the external id → the existing `MOTIR-2231` target + an
  UPDATE pill (no duplicate CREATE).
- **B · Connect failed** — an EmptyState with a `--el-tint-rose` / `--el-danger` icon: "Couldn't reach
  Jira" / "The token was rejected (401). Check the site URL and that the token has read access to PAY,
  then try again." Actions: outline "Edit connection" + primary "Retry".
- **C · CSV parse error** — a danger callout (`--el-tint-rose`): "**Couldn't read acme-backlog.csv** —
  row 47 has 11 columns but the header has 14. Fix the row or re-export, then upload again." + a warn
  callout for a missing id-column selection; action "Choose another file".
- **D · Partial failure** — a warn callout: "**Imported 336 of 339 — 3 issues failed.** The rest came
  through. Failed issues weren't partially written; re-run to retry only the 3." + a table of failed
  rows (Failed `--el-danger` pill) with reasons ("Parent PAY-9999 not found", "Title exceeds 512
  chars"). Actions: outline "Download error report" + primary "Retry 3 failed".
- **E · Nothing to import** — an EmptyState: "No issues found" / "The selected Jira project has no
  issues matching the import scope. Pick a different project or adjust the filter." + "Change source".

---

## Notes on token / a11y discipline

- **AA contrast** — every coloured chip/tile puts the hue in the tint BACKGROUND with
  `--el-text-strong` text (finding #35); the page/panel surfaces stay untinted (`--el-page-bg` /
  `--el-surface`).
- **Not grey + primary** — issue-type hues (`--el-type-*`), the create/update tints
  (`--el-tint-mint` / `--el-tint-sky`), warn/danger tints (`--el-tint-peach` / `--el-tint-rose`), and
  the lavender gate tint carry meaning across the wizard (finding #54).
- **Dark parity** — the token block flips under `[data-theme='dark']`; toggle in the mock to confirm.
- **aria-live** — the import progress counts sit in a `role="status" aria-live="polite"` region so
  screen readers hear the advancing totals; the streaming log is `aria-hidden` (decorative echo of the
  same counts).

## 2026-10-12 — the vibe layout on the importer: the wizard's bar, a hero, no outer card (MOTIR-8251)

**Amends:** MOTIR-937's importer (§ _Panels + copy + per-element `--el-*` role_ — the chrome, the
project picker and every step — and § _Access path_). **Delta mock:**
[`import-wizard--vibe-layout.mock.html`](./import-wizard--vibe-layout.mock.html).
`import-wizard.mock.html` is a record and is **not edited**. Story MOTIR-8238; sibling sections:
[`design/onboarding-migrate/design-notes.md` § 2026-10-12](../onboarding-migrate/design-notes.md)
(whose bar this one composes) and [`design/ai-chat/design-notes.md` § 2026-10-12](../ai-chat/design-notes.md).

**Composes, never re-draws:** MOTIR-8250's Pattern panel —
`design/onboarding-entrance/onboarding-entrance--vibe-layout.mock.html` **Panel 6** (A the lockup ·
B the hero · C one section band) — and the migrate wizard's bar from the sibling section above.

**Design system — files read:** root `package.json` (`"@motir/design-system": "workspace:*"`),
`app/globals.css` (lines 13 and 25), `packages/design-system/package.json` (**`0.13.0`**, exports
`./mock`), `app/layout.tsx`. No `DESIGN.md`. **Verdict: ON MOTIR DESIGN — branch (a)**, built with
`renderMock` from the package's `Button`, `Card`, `Pill`, `Input`, `FormField`, `Combobox`,
`Spinner`, `EmptyState` and `buttonVariants`, plus `@motir/brand`'s `BrandMark` and
`WAVE_BAND_PATH`; axes `warm-editorial` · `motir` · `motir`, light and dark per frame, focus ring on
`--el-accent-on-surface`. Nothing is proposed for the package.

**Shipped reality read** at the branch head: `app/(onboarding)/onboarding/import/page.tsx` (the
`max-w-[41.25rem]` picker `Card`, its `EmptyState`, no bar, no user; the Connect step's Cancel → `ONBOARDING_ENTRY_PATH`),
`ImportWizard.tsx`, `StepRail.tsx`, `ConnectStep.tsx`, `MapStep.tsx`, `PreviewStep.tsx`, `RunStep.tsx`
and `messages/en.json`. Every string is read by key. motir.co read at `motir-marketing` `origin/main`
**`06c0411`** (see the sibling section).

### Panels (light AND dark)

| #   | Panel                                                                                             | frame   |
| --- | ------------------------------------------------------------------------------------------------- | ------- |
| 0   | Access paths — the wizard's Import step door ("Open the importer", focused) and the OAuth returns | 620 × 2 |
| 1   | Project picker with projects — the **full** hero; the list is the section band's action slot      | 1280    |
| 2   | Project picker, empty — the shipped `EmptyState` in the same slot                                 | 1280    |
| 3   | Connect, no source picked — the **compact** hero from here on                                     | 1280    |
| 4   | Connect, Jira connected (the OAuth success return)                                                | 1280    |
| 5   | Connect, the OAuth-returned failure (rose alert)                                                  | 1280    |
| 6   | Map, two unresolved statuses (Next blocked)                                                       | 1280    |
| 7   | Preview — dry run shown, Import unlocked                                                          | 1280    |
| 8   | Import running                                                                                    | 1280    |
| 9   | Import finished                                                                                   | 1280    |
| 10  | A typed error — the run failed (`IMPORT_SOURCE_NOT_CONNECTED`)                                    | 1280    |
| 11  | Narrow — picker and Connect                                                                       | 390 × 2 |

### What changes, and what does not

- **A bar, where there was none.** The importer composes the migrate wizard's bar: the lockup (22 px,
  not a link), `· {import.chrome.title}`, then Save & exit, the language control (MOTIR-8286) and the
  decorative user initial. There is no planAi link. Save & exit goes to `/onboarding`, the same place the
  Connect step's own Cancel link goes; that Cancel stays where it is (`ConnectStep.tsx` line 300), so the
  bar adds an exit on every step and removes none.
- **A hero.** The full hero on the arrival screen (the project picker, nothing chosen yet); the
  compact hero on every step after it, exactly as the wizard.
- **No outer centred `Card`.** The `max-w-[41.25rem]` card around the picker and around the wizard
  is TAKEN. The picker becomes one section band (Pattern C): the question at the H2 scale (56 px, 34
  narrow) on the left, the body and the project list on the right, each row a link to
  `?projectId=…`. The wizard becomes a work band: the chrome title at the step-heading scale (serif
  34), the dry-run note on Preview, the `StepRail`, and the step.
- **Behaviour is unchanged on every step**: the same query-string states, the same OAuth returns, the
  same Map gating, the same dry-run-before-write, the same run terminal states and Retry.
- Measured from the frame top at 1280: picker band 382, controls end 683; Connect last control 720;
  Map 1212; Preview 1048; Run 750. The heading and the first control start above a 768 px fold.

### Per-element `--el-*` and shape role

The bar, hero, waves, band, eyebrow, step heading, focus ring and hover override are exactly the
sibling section's table. In addition:

| element                        | colour                                                              | shape / size                                |
| ------------------------------ | ------------------------------------------------------------------- | ------------------------------------------- |
| picker H2 · body               | `--el-text` · `--el-text-secondary`                                 | serif 56 (34 narrow) · 18 `max-w-[44ch]`    |
| picker row                     | `--el-card` ground, `--el-border`, `--el-text` name                 | `--radius-control`, `--spacing-control-x/y` |
| step rail (`StepRail`)         | unchanged roles; captions `--el-text-secondary`                     | unchanged                                   |
| Map warning pill · status line | `Pill` `severity: warning` · `--el-tint-peach` + `--el-text-strong` | `--radius-badge`                            |
| OAuth failure / run failed     | `--el-tint-rose`, glyph `--el-danger-on-surface`                    | `--radius-card`                             |
| run finished                   | `--el-tint-mint`, `--el-text-strong`                                | `--radius-card`                             |

### Slot → key

| slot                                      | key                                                                |
| ----------------------------------------- | ------------------------------------------------------------------ |
| hero H1 · lede                            | `import.hero.headline` · `import.hero.lede`                        |
| bar flow name                             | `import.chrome.title`                                              |
| Save & exit                               | `onboardingMigrate.common.saveExit` (see F1)                       |
| language control                          | `auth.language.{label,switching,failed,retry}` + `localeLabel`     |
| picker H2 · body · label · empty          | `import.projectPicker.{heading,body,label,empty}`                  |
| work-band heading                         | `import.chrome.titleInto` (see F2)                                 |
| dry-run note                              | `import.chrome.dryRun`                                             |
| steps, connect, map, preview, run, errors | `import.{steps,connect,map,preview,run,errors}.*` (unchanged keys) |
| access door                               | `onboardingMigrate.import.eyebrow` + the wizard's `import.cta`     |

Fixtures (project names, Jira/Linear values, row data, counts) are not product copy.

### Findings

- **F1 — the importer has no Save & exit key of its own** and no user to draw an initial for:
  `page.tsx` does not read the session today. The mock borrows `onboardingMigrate.common.saveExit`
  (same English, same destination). MOTIR-8254 must either add `import.chrome.saveExit` or import the
  wizard's key on purpose, and must read the session in `page.tsx` for the initial.
- **F2 — the card names the heading "Import into {project}"**; the only key is
  `import.chrome.titleInto` = "Import work items · into {project}", and that is what is drawn. No key
  was invented.
- **F3 — MOTIR-8286's premise** assumes the importer renders `OnboardingTopBar`; it renders no bar.
  This design gives it the wizard's bar, with the language control in it.
- **F4 — the shipped captions use `--el-text-muted`**, as the wizard's do; on the hero's
  `--el-surface` they fail (4.17:1). The mock draws them in `--el-text-secondary`.

### Chinese-length risks (for MOTIR-8249 / MOTIR-8258)

The full hero's 96 px H1; `import.chrome.titleInto` at 34 px with a long project name (it wraps —
`text-balance` is on); the picker question at 56 px; the flow name in the narrow bar (truncates).

### Narrow (390)

The wizard's narrow bar, one row shorter (no planAi): lockup … language · initial; then the flow name
… Save & exit. Source cards run two to a row; the picker band stacks the H2 above the list.

### GIVES / TAKES

- **TAKES** the outer centred `Card` from the picker and the wizard.
- **GIVES** the importer a brand bar (lockup, flow name, Save & exit, language, initial) and a hero.
- **GIVES MOTIR-8254** the build, F1 and F4; **MOTIR-8286** the language control in this bar;
  **MOTIR-8256** the pairs to gate (the sibling section's, plus the picker row on `--el-page-bg`);
  **MOTIR-8249 / MOTIR-8258** the CJK risks; **MOTIR-8257** the E2E context — routes, query states and
  keys are unchanged; the bar adds a second link to `/onboarding` named "Save & exit", so a spec that
  finds a link to `/onboarding` by href alone now matches two.
- **Premises taken from** MOTIR-937, MOTIR-8248 and MOTIR-8250.

### Revision 4 (2026-10-12) — the warm pass

The vibe-layout board in this area takes the warm pass described in `design/onboarding-migrate/design-notes.md` § _Revision 4_: the hero glow and warm waves, the orange step dot, and orange (`--el-highlight`) for the current step, the picked row and the "you are here" marker, with `--el-tint-yellow` behind progress. Every label stays on the ink tokens; the orange is used for fills, rings, borders and glyphs only.

### Revision 5 (2026-10-12) — warm on the button only

The warm pass narrows to the primary button and small marks (the step dot, spinners, progress fills); every surface returns to the cool shipped look. See `design/onboarding-migrate/design-notes.md` § _Revision 5_ for the two new roles (`--el-cta-warm`, `--el-cta-warm-text`) and their measured contrast.

### Revision 6 (2026-10-12) — the importer runs inside the migrate wizard

The migrate wizard no longer links to `/onboarding/import`. Its Import step renders this board's step rail and steps (Panels 3–10) inside the wizard page, with Skip import in the Cancel slot and Continue in place of View imported backlog; the vendor OAuth callbacks return to the wizard's Import step. See `design/onboarding-migrate/design-notes.md` § _Revision 6_ (Panels 4a–4f). The standalone route drawn here stays for the person who reaches it directly; Panel 0 now says so and no longer draws the wizard's Open the importer link, which retires.

## 2027-01-02 — Preview: issues that could not be read (MOTIR-13865)

Amends **Panel 3** above and panel 7 of `design/import/import-wizard--vibe-layout.mock.html`. Drawn in
`design/import/import-wizard--unread-issues.mock.html`, rendered from the shipped `PreviewStep` and
`RunStep`.

The run has always failed an issue its source could not give. The preview now names it first, with the
table Panel 5D already draws for failed rows.

- **Where** — between the warnings callout and the plan table. Nothing is drawn when everything was read.
- **Notice** — `--el-tint-rose`, `--radius-card`, text `--el-text-strong`. Title
  `import.preview.unreadTitle`, "2 issues could not be read"; body `import.preview.unreadHint`, "They will
  not be imported. Fix them in the source, then go back and run the preview again."
- **Table** — Source ID (`import.preview.colId`, mono, `--el-text-secondary`) and Reason
  (`import.preview.colReason`, `--el-text`). An issue with no id reads `import.preview.unreadNoId`,
  "No ID". Cells use `--spacing-control-x-12` / `--spacing-control-y-8`. Paged by 25 like the plan, with
  its own pager.
- **Counts** — the tiles and Confirm count only the plan, never an unread issue.
- **An issue that arrived incomplete is not unread.** A CSV row with no title, or an issue whose comments
  were unavailable, stays in the plan with the reason as a warning pill, because it will import.
- **Nothing could be read** — the notice and its table replace "No issues found", no plan table is drawn,
  and Confirm is disabled.
- **Re-run** — "Every issue is already imported" is not shown while an issue is unread.
- **The finished run names issues that arrived incomplete** (amends **Panel 4**; panel C of the mock) —
  under the counts, on the complete and the partial-failure state. Same notice and table, on
  `--el-tint-peach` because these issues were imported. Title `import.run.incompleteTitle`, "2 issues
  arrived incomplete"; body `import.run.incompleteHint`, "The source could not give everything. Compare
  these issues with the source and add what is missing in Motir." One row an issue; several reasons are
  joined with "; ". An issue that failed is not listed here.

## 2027-01-02 — Finished run: importing again adds missing comments (MOTIR-13886)

Amends the **MOTIR-13865** section above and panel C of
`design/import/import-wizard--unread-issues.mock.html`. Only the sentence under the notice's title
changes; the layout, colours and table do not, so there is no new mock.

A later import now adds the comments the source could not give the first time, so telling the person to
copy them by hand would leave them twice. `import.run.incompleteHint` reads "The source could not give
everything. Importing again adds comments that were unavailable. Add anything else that is missing in
Motir."

## 2027-01-02 — Import run: stopped, and followed from a page opened later (MOTIR-13898)

Amends **Panel 4** above and Panel 4 of `design/import/import-wizard.mock.html`. Drawn in
`design/import/import-wizard--stopped-run.mock.html`, rendered from the shipped `RunStep`.

The import runs in the background. The screen only reads it, so closing the tab does not end it, and
Panel 4's "do not close this tab" no longer holds. Only Stop ends an import early.

- **Stopping** — the import finishes the issue in hand first. The running screen stays, and the button
  reads `import.run.stopping`, "Stopping…", disabled.
- **Stopped** — the same terminal layout as a complete or a failed import. It is neither, so it takes its
  own tint: `--el-tint-sky` with a stop glyph in `--el-text-strong`. Title `import.run.stoppedTitle`,
  "Import stopped". Body `import.run.stoppedBody`, "Motir got through 198 of 339 issues. What it
  imported stays in Payments, and importing the rest creates no duplicates." The counts line and the list
  of issues that arrived incomplete follow, as on a complete import.
- **Actions** — secondary `import.run.importRest`, "Import the rest", runs the import again and passes over
  what is there. Primary is View imported backlog, or Continue inside the migrate wizard.
- **Progress** — the count and the bar are the issues the import has dealt with, unchanged ones included,
  out of all the issues the preview planned. So importing the rest starts from where the first run ended.
- **Opened again while an import runs** — `/onboarding/import` opens on the running import. That page does
  not hold the connection details, so on a stopped, failed or partly failed import its action is
  `import.run.newImport`, "Start a new import", which goes back to Connect. Inside the migrate wizard the
  status line of `design/onboarding-migrate/design-notes.md` § Revision A already says it, and stays.
