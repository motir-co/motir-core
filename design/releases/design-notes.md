# Releases

## The Releases page — `releases.mock.html`

**Design system: Motir Design.** Read: `package.json`, which depends on `@motir/design-system`, and `app/globals.css`, which imports `@motir/design-system/theme.css`. Both hold. Installed version 0.25.0, which exports the mock renderer. The mock is rendered at the product's own axes: style `warm-editorial`, palette `motir`, type `motir`.

**What it is.** A page of the project, **Releases**, reached from its own row in the project's left nav. A project administrator of a **live** project creates, edits and deletes the project's releases there, and everyone who can read the project sees them. A new surface: no existing mock draws it.

**It is not a setting.** A release is part of the project's work, like its roadmap and its plans. Project settings has no Releases row.

**A release is a version, a date and a description of the features in it.** It belongs to the project, and it can hold work items: § _Putting cards into a release_ below says how they get there.

| a release has no | because                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| train            | The project has releases. There is no second thing that owns them.                                     |
| repository       | Repositories are linked to the project, and a release is the project's, so there is nothing to choose. |
| cadence          | A person creates each release on the date they mean, and says in the description what it holds.        |
| timezone         | The date is a calendar day with no time, so it reads the same everywhere.                              |
| version scheme   | The version is typed. Without a cadence nothing has to work out the next one.                          |

**Composed, and nothing redrawn.** The mock is rendered from shipped components, so it carries their markup and the design system's own theme.

| part of the mock                                  | shipped part                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| left nav, active row                              | `SidebarNav`; the shell is drawn in `design/shell/`                   |
| page header, with its action at the trailing edge | the Pages index header, drawn in `design/pages/pages--tree.mock.html` |
| arriving frame                                    | `PageSkeleton`                                                        |
| empty page, not found                             | `EmptyState`                                                          |
| failed read                                       | `ErrorState`                                                          |
| no access                                         | `NoAccessState`                                                       |
| form and delete confirmation                      | `Modal`, `Input`, `DatePicker`, `Textarea`                            |
| Released                                          | `Pill`                                                                |
| every control                                     | `Button`                                                              |

The one new piece is the release list. It sits on the card surface and uses the card's own tokens.

### Where it sits

| question        | decision                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| address         | `/releases`                                                                                                                                                               |
| row label       | **Releases**                                                                                                                                                              |
| position        | In the left nav's main group, directly **after Roadmap** and before Plans. The roadmap is what the project is building towards, and a release is when a part of it ships. |
| glyph           | lucide `PackageCheck`, in the nav row and the empty page. Nothing else uses it. `Rocket` already belongs to the hosting pages.                                            |
| command palette | **Go to Releases**, on the same condition as the nav row                                                                                                                  |
| width           | **The whole page**, with the shell's own padding, as on the other project pages                                                                                           |
| Phase setting   | Its refusal to send a project with a release back to Developing links here                                                                                                |

**How the width is used.** The version keeps 11rem, the date 9rem and the controls 11rem. The description takes everything left, because it is the one part that grows. Without controls the description takes their room as well.

**No row on a developing project.** The nav drops the row, the palette drops its entry, and the address answers the product's not-found page to everyone. When an administrator makes the project live, the row appears at once.

### Who sees what

| key                  | what it does                                                                       |
| -------------------- | ---------------------------------------------------------------------------------- |
| `project:browse`     | Opens the page and shows the releases.                                             |
| `project:administer` | Draws the create, edit and delete controls. The write itself asserts the same key. |

A reader who may not change a release sees no control and no disabled one, as on the Pages index. The phase is answered before either key.

### The panels

| panel         | state                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **P0**        | The access path: the **Releases** row in the left nav, for an administrator with the controls and for a member without them      |
| **P1**        | Arriving: the real header over a frame of the list. No route-level loading file, because the page decides a not-found            |
| **P2**        | The releases: one with a feature on each line, one written as a paragraph, one with no description yet and one that has gone out |
| **P3**        | A live project with no release, for an administrator and for a member                                                            |
| **P4**        | The create form, blank and filled in                                                                                             |
| **P5**        | The edit form, prefilled                                                                                                         |
| **P6**        | The form's required fields                                                                                                       |
| **P7a · P7b** | Saving, and a save that failed                                                                                                   |
| **P8**        | Refused: the version is taken, and the release went out while the form was open                                                  |
| **P9**        | The delete confirmation, the delete in flight, a delete that failed, and a delete refused because the release has gone out       |
| **P10**       | A member's page                                                                                                                  |
| **P11**       | The releases couldn't be read                                                                                                    |
| **P12**       | A reader who can't browse the project                                                                                            |
| **P13**       | A project that is not live: the left nav without the row, and the shipped not-found page                                         |
| **P14**       | Dark, every state                                                                                                                |
| **P15**       | 400px, every state: the left nav is behind the menu button, a release stacks its parts, the column heads go and nothing clips    |

### How it behaves

- **The next release comes first.** Releases that have not gone out are listed by date, soonest first. Below them are the ones that have gone out, latest first, with the **Released** pill.
- **A release that has gone out keeps its version, date and description.** Its row has no Edit and no Delete. Nothing on this page marks a release as gone out.
- **The description is shown whole**, with the line breaks it was typed with, so one feature on each line reads as a list. It is plain text.
- **The description can be left empty.** The row says _No description yet._ A date can be set before the features are settled, and the description added with Edit.
- **Create a release sits in the page header**, at its trailing edge, whether or not there is a release yet.
- **The form is a dialog over the page.** Create and edit are one form, so the page keeps one address. The create form also has an optional part that adds cards (§ _Putting cards into a release_).
- **Required fields.** The submit is unavailable until the version and the date are there. A field shows its message once the person has been to it and left it empty, never on a blank form.
- **While a save runs** the fields and both buttons are unavailable and the dialog does not close. When it succeeds the list is read again, and then the dialog closes.
- **A failure keeps everything and offers Try again.**
- **A refusal keeps everything and offers no Try again.** The same attempt is refused again. In the form the submit stays, because changing a field can change the answer. In the delete dialog nothing can be changed, so only **Cancel** is left.
- **A version is used once in a project.** The server decides, and P8 is its answer.
- **Deleting asks first**, and says that it can't be undone.
- **A failed read shows no release.** The error card replaces the list, so nothing old is read as current.

### Accessibility

- _Saving…_ is a status. A failed save, a failed delete and every refusal are alerts.
- The dialogs take their labelled title, focus trap and Escape from the shipped modal. Closing one returns focus to the control that opened it, or to the page when that control has gone.
- The releases are a list, and each version is a heading, so a screen reader can move from one release to the next. The column heads are for the eye only.
- **Released** is a word, never a colour alone. Each row's controls are a group named after its version.

### Copy (en)

The page's build adds these keys with their ten other languages. A dotted name is a nested key, and a value in braces is filled in.

| key                               | string                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| shell.nav.releases                | Releases                                                                               |
| shell.commandPalette.goToReleases | Go to Releases                                                                         |
| releases.title                    | Releases                                                                               |
| releases.pageDescription          | What this project ships next: each release's version, its date and the features in it. |
| releases.create                   | Create a release                                                                       |
| releases.version                  | Version                                                                                |
| releases.releaseDate              | Release date                                                                           |
| releases.description              | Description                                                                            |
| releases.noDescription            | No description yet.                                                                    |
| releases.released                 | Released                                                                               |
| releases.edit                     | Edit                                                                                   |
| releases.empty.title              | No releases yet                                                                        |
| releases.empty.body               | A release says what ships, and when.                                                   |
| releases.readError.title          | Couldn't load releases                                                                 |
| releases.readError.body           | The project's releases couldn't be read. Nothing was changed.                          |
| releases.readError.retry          | Try again                                                                              |
| releases.form.titleEdit           | Edit {version}                                                                         |
| releases.form.descriptionNote     | Say which features are in this release.                                                |
| releases.form.create              | Create release                                                                         |
| releases.form.save                | Save                                                                                   |
| releases.form.cancel              | Cancel                                                                                 |
| releases.form.saving              | Saving…                                                                                |
| releases.form.saveFailed          | Couldn't save the release. Nothing was changed.                                        |
| releases.form.retry               | Try again                                                                              |
| releases.form.requiredVersion     | Give this release a version.                                                           |
| releases.form.requiredDate        | Choose the release date.                                                               |
| releases.delete.action            | Delete                                                                                 |
| releases.delete.title             | Delete {version}?                                                                      |
| releases.delete.body              | The release and its description are removed from this project. This can't be undone.   |
| releases.delete.confirm           | Delete release                                                                         |
| releases.delete.failed            | Couldn't delete the release. Nothing was changed.                                      |
| releases.refused.versionTaken     | This project already has a release {version}. Use another version.                     |
| releases.refused.released         | This release has already gone out, so it can't be changed or deleted.                  |

**The Phase room's words.** The page's build changes these shipped strings in the same change, so the product names one thing.

| key                            | new string                                                                                                                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| settings.phase.hint.developing | Shipping is continuous: every merged pull request is the product's next state, and there are no releases and no feature flags to plan.                                                               |
| settings.phase.hint.live       | The project ships in releases: release dates and feature flags apply, and the planner plans for releases. Marking a project live creates no release and changes how a pull request merges in no way. |
| settings.phase.refused.reason  | This project has a release, and a project can only go back to Developing while it has none.                                                                                                          |
| settings.phase.refused.link    | Open releases                                                                                                                                                                                        |

Shipped strings the mock also shows, which this page adds no key for: the left nav's other rows, the not-found page and the no-access state, the arriving frame's _Loading page_, the modal's _Close_, the date picker's _Select a date_ and _Clear date_, and the button's _Loading_.

### Tokens

| element                            | colour                                                                   | shape                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| list                               | `--el-card`, `--el-border`, row divider `--el-border-soft`               | `--radius-card`, `--shadow-card`                                         |
| column heads                       | `--el-text-secondary` on `--el-surface-soft`                             | `--spacing-card-padding`, `--spacing-card-padding-8`                     |
| row                                | none                                                                     | `--spacing-card-padding`, `--spacing-card-padding-16`                    |
| version, description               | `--el-text`                                                              | none                                                                     |
| date, _No description yet._        | `--el-text-secondary`                                                    | none                                                                     |
| Released                           | `--el-tint-mint` with `--el-text-strong`                                 | the `Pill`'s own                                                         |
| failure                            | glyph `--el-danger-on-surface`, message `--el-text`                      | none                                                                     |
| refusal panel                      | `--el-tint-peach`, `--el-border-soft`; glyph and text `--el-text-strong` | `--radius-card`, `--spacing-card-padding-12`, `--spacing-card-padding-8` |
| delete confirm                     | the `Button`'s danger variant                                            | the `Button`'s own                                                       |
| empty page, failed read, no access | the shipped components' own                                              | the shipped components' own                                              |

A refusal is an answer, not a failure, so it takes peach and no danger ink.

### What it leaves

Every refusal belongs to the releases service, and how it reaches the page belongs to the releases API. This design draws no page for one release, offers no control that marks a release as gone out, and decides nothing about what happens on a release's date.

## Putting cards into a release — `releases--add-cards.mock.html`

**Amends** § _The Releases page_ above and `design/releases/releases.mock.html`, whose create form gains a part. It also amends, by path: § _Sprint_ and the quick view rail in `design/work-items/design-notes.md` (`design/work-items/sprint-field.mock.html`, `design/work-items/quick-view.mock.html`), § _The flat List view_ there, and § _Multi-select + bulk bar_ in `design/backlog/design-notes.md` (`design/backlog/backlog.mock.html`, panel 4). None of those mocks is edited.

**Design system: Motir Design**, at the product's own axes: style `warm-editorial`, palette `motir`, type `motir`. The mock is rendered from the shipped components, with the new ones composed from the design system's parts.

**What it is.** Every control a person uses to put cards into a release, move them to another one or clear their release. There are four places: one card, a selection on the items list, a selection on the backlog, and the form that creates a release. They share one picker, one review with its warning, and one set of refusals. None of it appears on a developing project.

### The eight elements

| element                          | where it sits                                                                                                                                                                                                                                     | who gets it                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **the Release field**            | On the card's page, in the field column: directly after **Sprint** and before Story points. In the quick view rail: the same place. An epic has no Sprint, so its Release follows Due date. **Every kind of card has the field, epics included.** | Everyone who can read the card reads it. The control is for a person who may edit it. |
| **the release picker**           | Opened by the Release field, and by **Set release** in both bars                                                                                                                                                                                  | Whoever has the control that opens it                                                 |
| **the add-work part**            | In the create form, after Description and above the form's notices                                                                                                                                                                                | A project admin who may also edit cards. Never in the edit form.                      |
| **the items list's selection**   | A tick box at the leading edge of every row, and the bar above the table                                                                                                                                                                          | A person who may edit cards, on a live project                                        |
| **the backlog's Release action** | In the backlog's bar, after the moves and before the gap that pushes **Clear** to the end                                                                                                                                                         | A person who may edit cards, also one who may not manage sprints                      |
| **the review**                   | A dialog over whatever opened it                                                                                                                                                                                                                  | Whoever makes the change                                                              |
| **the warning**                  | Inside the review, above every group                                                                                                                                                                                                              | The same person                                                                       |
| **the refusals**                 | In the review; on the field when no review was shown; on the chosen card or under the part's label in the create form                                                                                                                             | The same person                                                                       |

### The panels

Panels 1 to 14 are in light at desktop width. **Panel 15 draws every one of them again in dark, and panel 16 at phone width (390px).**

| panel  | state                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1**  | The Release field on the card's page: among the other fields of a task and of an epic; then no release, an open release, one that has gone out, one whose date has passed, the picker open, being saved, saved, not saved, refused, read only with and without a release, a done card that can only be cleared, a done card with no control |
| **2**  | The same in the quick view, for a task and for an epic                                                                                                                                                                                                                                                                                      |
| **3**  | The release picker: several releases with the current one marked, enough for a search, one release left out, the current release not among the choices, no open release for an admin and for anyone else, each with and without something to clear, `being read`, `could not be read`                                                       |
| **4**  | The add-work part: untouched, open with nothing typed, searching, results of every kind with one chosen and one done, no match, a failed search, a few chosen, many chosen, a past date before and after cards are chosen and with no open release, and the two forms that do not have the part                                             |
| **5**  | The create form after Create: saving, a failed save, the version taken, and a save refused because of one card, done or gone                                                                                                                                                                                                                |
| **6**  | The items list's selection: none, one, several with a row under the pointer and one with the focus, a count that includes cards on another page, and the picker open from the bar; the tree view with a folder, and a ticked parent whose children are not ticked                                                                           |
| **7**  | The backlog's bar for cards in the backlog, in a sprint and in both, the picker open from it, and the Release action alone over rows with no drag handle and no menu                                                                                                                                                                        |
| **8**  | What the review lists: each group on its own, every group at once, clearing a selection, and clearing a parent with a done child                                                                                                                                                                                                            |
| **9**  | The review `being read`, `could not be read`, with a long list, and with nothing to change. One card is the first drawing of panel 8                                                                                                                                                                                                        |
| **10** | The warning: one card, several with children and the parents that follow, and asked again with the new card marked                                                                                                                                                                                                                          |
| **11** | The review while it saves, and when the save failed                                                                                                                                                                                                                                                                                         |
| **12** | The refusals: a done card, a release that is no longer open with and without a next one, a selection in which every card is done, and a refusal that comes at the save                                                                                                                                                                      |
| **13** | The message after a saved selection: nothing skipped, some skipped, more than five skipped, and cleared                                                                                                                                                                                                                                     |
| **14** | The review over the create form, also when that save failed, and over the quick view                                                                                                                                                                                                                                                        |

### What is reused, and what is new

| element                      | shipped parts it uses                                                                          | what is new                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| the Release field            | `FieldCard` on the page, `EditableRailField` in the quick view, `Pill`                         | The value: glyph, version, date                                                 |
| the release picker           | `Combobox`, with its own search, loading, empty and footer slots                               | Nothing. It is the Sprint picker's control with other rows                      |
| the add-work part            | `Combobox` with a server search, as the link form uses it; `IssueTypeIcon`, `Pill`             | **The list of chosen cards.** The shipped search holds one choice               |
| the items list's selection   | `Checkbox`; the bar is the backlog's `SelectionBar`, same markup and tokens                    | The tick track in `IssueListTable`, `IssueTreeTable` and `IssueTreeStaticTable` |
| the backlog's Release action | `SelectionBar`, `BacklogRow`                                                                   | The third control in the bar                                                    |
| the review and the warning   | `Modal` size `lg` with its scrolling body and pinned footer, `Button`, `IssueTypeIcon`, `Pill` | The groups and the warning panel                                                |
| the refusals                 | The Releases page's refusal panel and failure line                                             | Nothing                                                                         |
| the message after a save     | `Toast`, success                                                                               | Nothing                                                                         |

The release glyph is lucide `PackageCheck`, the one the Releases page already has.

### How each behaves

**The Release field**

- It shows the version and the date. A release that has gone out adds **Released**. One whose day is over and that has not gone out adds **Date passed**. With none, it reads _No release_ in italics, as the empty fields beside it do.
- **Read only means the value and no control**, as Reporter reads, and not the disabled chevron that other fields keep.
- A done card with a release keeps the chevron, and its picker offers only _No release_. A done card without one has no chevron.
- **The new value is shown when the save has answered, not before.** While it is asked and saved, the old value stays with the quick view's thin running bar under it. Then the check appears. One save can also change the status, the children and the approval, so there is nothing to take back on a refusal.
- A change that needs no review is saved as soon as it is picked. The review opens when the change reaches another card, skips a done child, moves a card to To Do, or keeps a card at Planning or To plan.
- When no review was shown, a failure or a refusal is drawn under the value, inside the field. A failure has **Try again**, which sends the same choice.

**The release picker**

- _No release_ comes first and clears. Then the open releases, soonest first, with the version at the start of the row and the date at its end. The current one has the check.
- The search appears at eight releases.
- It can leave out one release, and it can leave out the way to clear.
- When the current release is not open, the closed control shows its version and a line under the list says why it is not listed.
- With no open release, a line says so. An admin gets the link to the Releases page. Anyone else is told who can create one. _No release_ stays when there is something to clear.
- `being read` shows one line in the open list. `could not be read` says so under what can still be chosen, with **Try again**.
- In the bars the same control reads **Set release** with the glyph, and marks no row, because the selected cards can differ.

**The add-work part**

- It is a group with a label, the word **Optional**, and one line that says children come along. Nothing in it is required.
- The search matches a key or the words of a title. A done card is listed with the reason and can't be picked. A chosen one is marked **Chosen** and can't be picked again. Picking a card adds it to the list and closes the search.
- The chosen cards are a list with a count and a control that takes each one out. The form scrolls, and its buttons stay.
- With a past date the refusal is said at once, under the label, and the search is unavailable. Cards already chosen stay, and then **Create release** is unavailable until the date is later or the cards are out. Without cards, a past date saves as it always did.
- A save refused because of one card marks that card in the list and says what to do. Everything typed and chosen stays. The mark goes when the card is taken out.
- **Create release** opens the review when cards were chosen, and saves at once when none were.

**The items list's selection**

- **The box has a track of its own in front of the tree and the title**, so its place does not move with a row's indent. The whole cell takes the click, above the link that covers the row. A click that just misses the box still ticks, and everything to the right of the cell opens the card as before.
- A ticked row has a filled box **and** the selection tint. The row under the pointer and the focused row look as they do today.
- There is no box in the header, and none on a folder. A ticked parent ticks nothing below it.
- The bar appears above the table with the first tick and goes with the last. It holds the count, **Set release** and **Clear**, and nothing else. The count includes ticked cards on other pages.

**The backlog's Release action**

- The two moves, and when each is offered, are unchanged. **Set release** is offered wherever the selected cards are.
- For a person who may not manage sprints, the bar holds the count, **Set release** and **Clear**. The rows have the box, and no drag handle, no menu and no grab cursor.

**The review**

- The title says what is about to happen: **Add to {version}**, **Clear the release**, or **Create {version} with these cards**. Under it: _Nothing is saved until you confirm._
- Each list is a group: a heading with its number, then its cards by glyph, key and title. An empty group is not drawn. The order is the warning, added or cleared, leaving another release, keeping their status, skipped, and staying as they are.
- A card that leaves a release or keeps its status is also among the added ones. The groups are views of one change, so their numbers are not meant to add up.
- Children are indented under the picked parent that brings them. Where that parent is not in the group, a line names it: _Comes with ACME-12_.
- Titles wrap and are never cut. The body scrolls, and **Cancel** and the confirm stay below it.
- With nothing to change, it says so and offers only **Close**.
- While it saves, both buttons are unavailable and the dialog does not close. A failed save keeps the whole review and offers **Try again**, which takes the confirm's place. A refusal replaces the groups and offers **Close**.

**The warning**

- It is the first thing in the review. It counts and names every card that goes back to To Do, then every parent that follows. It says that the cards have to be run again, that their linked pull requests stay open and linked, and that an approval waiting on them is withdrawn.
- The confirm says what it does: **Move 2 to To Do and add**. It is the primary button and not a danger one, since no work is deleted. **Cancel** is beside it.
- When another card would now move too, the warning comes back with a sentence on top, and the new card is marked **New**.

**The refusals** follow the Releases page: an answer says why and offers no **Try again**; a failure offers it. Each one names the card or the release it is about.

**After a saved selection** a message says how many cards were changed, children included. It names up to five skipped cards by key and counts the rest. The selection is then empty.

### Accessibility

- _Saving…_ and the reading line are statuses. A failure, a refusal and the warning are alerts.
- **The review** is a dialog with its title and the line under it as its description. Each group is a region named by its heading, and its cards are lists, children nested. Tab reaches the scrolling body, **Cancel** and the confirm, and Escape cancels. Closing returns the focus to what opened it: the field's chevron, the bar's control or the create button. After a saved selection the bar is gone, and the focus goes to the table.
- **Over another dialog**, its backdrop covers that dialog too, as the quick view over the planning surface does, and Escape closes the review alone.
- **The picker** is the shipped combobox: arrow keys, Home, End, Enter and Escape. Its **Try again** and its link are reached with Tab from the list.
- **The tick box** is a checkbox named by the card's key and title, with _Selected_ or _Not selected_. In the list view it is a tab stop before the card's link. In the tree view it is not: Space ticks the focused row, the row carries `aria-selected`, and the arrow keys work as they do today.
- **The bar** is a region named by the count, as on the backlog.
- **The add-work part** is a group named by its label and described by its line. The count of chosen cards is announced politely. Each remove control is named after its card.
- Nothing is told by colour alone: a ticked row has the box, a released card the word, a new card the word, and a refused card its sentence.

### Phone width

The bar wraps, with **Clear** on its last line when there is no room. The boxes stay in front of both lists, which clip their later columns as they do today. The review and the form keep their buttons in reach, and a pair of buttons that does not fit wraps. The picker is as wide as its control, and never wider than 18rem.

### Tokens

| element                   | colour                                                                                                  | shape                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| field value               | version `--el-text`; glyph, date and _No release_ `--el-text-secondary`                                 | the field's own                                                                   |
| Released · Date passed    | `--el-tint-mint` with `--el-text-strong` · the neutral `Pill`                                           | the `Pill`'s own                                                                  |
| running bar · saved check | `--el-accent` on `--el-border-soft` · `--el-success`                                                    | round                                                                             |
| picker                    | the `Combobox`'s own; its link `--el-link`                                                              | the `Combobox`'s own                                                              |
| Set release in a bar      | `--el-text` on `--el-page-bg`                                                                           | the `Combobox`'s own                                                              |
| bar                       | `--el-accent`, `--el-accent-text`, pressed `--el-accent-pressed`                                        | `--radius-card`, `--spacing-card-padding`, `--spacing-control-y`, `--shadow-card` |
| tick box                  | the `Checkbox`'s own                                                                                    | the `Checkbox`'s own; a 1rem track                                                |
| ticked row                | `--el-selection-bg`                                                                                     | the row's own                                                                     |
| focused row               | `--focus-ring-color`                                                                                    | the row's own                                                                     |
| review group              | rule `--el-border-soft`; heading and title `--el-text`; key, note and _from_ `--el-text-secondary`      | the `Modal`'s own                                                                 |
| warning                   | `--el-tint-yellow`, `--el-border-soft`; glyph and every word `--el-text-strong`                         | `--radius-card`, `--spacing-card-padding-12`                                      |
| refusal                   | `--el-tint-peach`, `--el-border-soft`; glyph and text `--el-text-strong`                                | `--radius-card`, `--spacing-card-padding-12`, `--spacing-card-padding-8`          |
| failure                   | glyph `--el-danger-on-surface`, message `--el-text`                                                     | none                                                                              |
| chosen cards              | border `--el-border`, rules `--el-border-soft`; a refused one `--el-tint-peach` with `--el-text-strong` | `--radius-card`, `--spacing-control-x`, `--spacing-control-y`                     |
| remove control            | `--el-text-secondary`, hover `--el-text`                                                                | `--radius-control`, `--spacing-icon-btn`                                          |

### Copy (en)

These keys are new. A dotted name is a nested key, and a value in braces is filled in.

| key                                  | string                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cardRelease.field                    | `Release`                                                                                                                                                                                                                                                                                                                                     |
| cardRelease.none                     | `No release`                                                                                                                                                                                                                                                                                                                                  |
| cardRelease.dayOver                  | `Date passed`                                                                                                                                                                                                                                                                                                                                 |
| cardRelease.action                   | `Set release`                                                                                                                                                                                                                                                                                                                                 |
| cardRelease.picker.search            | `Search by version`                                                                                                                                                                                                                                                                                                                           |
| cardRelease.picker.noMatch           | `No open release matches.`                                                                                                                                                                                                                                                                                                                    |
| cardRelease.picker.reading           | `Reading the releases…`                                                                                                                                                                                                                                                                                                                       |
| cardRelease.picker.readFailed        | `Couldn’t read the releases.`                                                                                                                                                                                                                                                                                                                 |
| cardRelease.picker.noneOpenAdmin     | `No release is open. You can create one on the <link>Releases page</link>.`                                                                                                                                                                                                                                                                   |
| cardRelease.picker.noneOpen          | `No release is open. A project admin can create one.`                                                                                                                                                                                                                                                                                         |
| cardRelease.picker.currentClosed     | `{version} is no longer open. You can choose another release, or clear it.`                                                                                                                                                                                                                                                                   |
| cardRelease.picker.doneCard          | `This card is done, so its release can only be cleared.`                                                                                                                                                                                                                                                                                      |
| cardRelease.saveFailed               | `Couldn’t save the release of this card. Nothing was changed.`                                                                                                                                                                                                                                                                                |
| cardRelease.review.titleAdd          | `Add to {version}`                                                                                                                                                                                                                                                                                                                            |
| cardRelease.review.titleClear        | `Clear the release`                                                                                                                                                                                                                                                                                                                           |
| cardRelease.review.titleCreate       | `Create {version} with these cards`                                                                                                                                                                                                                                                                                                           |
| cardRelease.review.lead              | `Nothing is saved until you confirm.`                                                                                                                                                                                                                                                                                                         |
| cardRelease.review.reading           | `Reading what will happen to these cards…`                                                                                                                                                                                                                                                                                                    |
| cardRelease.review.readFailed        | `Couldn’t read what will happen to these cards. Nothing was changed.`                                                                                                                                                                                                                                                                         |
| cardRelease.review.nothingToAdd      | `{count, plural, one {There is nothing to change. This card is already in {version}.} other {There is nothing to change. All # cards are already in {version}.}}`                                                                                                                                                                             |
| cardRelease.review.nothingToClear    | `{count, plural, one {There is nothing to change. This card has no release.} other {There is nothing to change. None of these # cards has a release.}}`                                                                                                                                                                                       |
| cardRelease.review.nothingLeft       | `There is nothing to change. The other cards are done and are skipped.`                                                                                                                                                                                                                                                                       |
| cardRelease.review.added             | `{count, plural, one {# card is added} other {# cards are added}}`                                                                                                                                                                                                                                                                            |
| cardRelease.review.leaving           | `{count, plural, one {# card leaves another release} other {# cards leave another release}}`                                                                                                                                                                                                                                                  |
| cardRelease.review.from              | `from {version}`                                                                                                                                                                                                                                                                                                                              |
| cardRelease.review.keepsStatus       | `{count, plural, one {# card keeps its status} other {# cards keep their status}}`                                                                                                                                                                                                                                                            |
| cardRelease.review.keepsStatusNote   | `Cards at Planning or To plan stay there.`                                                                                                                                                                                                                                                                                                    |
| cardRelease.review.skipped           | `{count, plural, one {# card is skipped because it is done} other {# cards are skipped because they are done}}`                                                                                                                                                                                                                               |
| cardRelease.review.skippedClear      | `{count, plural, one {# done card is skipped and stays in its release} other {# done cards are skipped and stay in their release}}`                                                                                                                                                                                                           |
| cardRelease.review.unchanged         | `{count, plural, one {# card is already in {version} and stays as it is} other {# cards are already in {version} and stay as they are}}`                                                                                                                                                                                                      |
| cardRelease.review.unchangedClear    | `{count, plural, one {# card has no release and stays as it is} other {# cards have no release and stay as they are}}`                                                                                                                                                                                                                        |
| cardRelease.review.cleared           | `{count, plural, one {# card has its release cleared} other {# cards have their release cleared}}`                                                                                                                                                                                                                                            |
| cardRelease.review.comesWith         | `Comes with {key}`                                                                                                                                                                                                                                                                                                                            |
| cardRelease.review.confirmAdd        | `{count, plural, one {Add # card} other {Add # cards}}`                                                                                                                                                                                                                                                                                       |
| cardRelease.review.confirmClear      | `{count, plural, one {Clear # card} other {Clear # cards}}`                                                                                                                                                                                                                                                                                   |
| cardRelease.review.confirmMoveAdd    | `Move {count} to To Do and add`                                                                                                                                                                                                                                                                                                               |
| cardRelease.review.confirmMoveCreate | `Move {count} to To Do and create`                                                                                                                                                                                                                                                                                                            |
| cardRelease.review.saveFailed        | `Couldn’t save this change. No card was changed.`                                                                                                                                                                                                                                                                                             |
| cardRelease.warning.title            | `{count, plural, one {# card goes back to To Do} other {# cards go back to To Do}}`                                                                                                                                                                                                                                                           |
| cardRelease.warning.again            | `{count, plural, one {Nothing was saved yet. Another card would now go back to To Do too.} other {Nothing was saved yet. # more cards would now go back to To Do too.}}`                                                                                                                                                                      |
| cardRelease.warning.new              | `New`                                                                                                                                                                                                                                                                                                                                         |
| cardRelease.warning.body             | `{count, plural, one {Work on this card has started, and it has to be run again. Its linked pull requests stay open and linked. An approval waiting on it is withdrawn.} other {Work on these cards has started, and they have to be run again. Their linked pull requests stay open and linked. An approval waiting on them is withdrawn.}}` |
| cardRelease.warning.parents          | `{count, plural, one {# parent follows its children to To Do} other {# parents follow their children to To Do}}`                                                                                                                                                                                                                              |
| cardRelease.refused.cardDone         | `{key} is done, so it can’t be added to a release.`                                                                                                                                                                                                                                                                                           |
| cardRelease.refused.allDone          | `{count, plural, one {The selected card is done, so it can’t be added to a release.} other {All # selected cards are done, so none of them can be added to a release.}}`                                                                                                                                                                      |
| cardRelease.refused.notOpenNext      | `{version} is no longer open, so it takes no cards. The next open release is {next}, on {date}.`                                                                                                                                                                                                                                              |
| cardRelease.refused.notOpen          | `{version} is no longer open, so it takes no cards. No other release is open.`                                                                                                                                                                                                                                                                |
| cardRelease.refused.gone             | `This release was deleted. No card was changed.`                                                                                                                                                                                                                                                                                              |
| cardRelease.refused.other            | `This change was refused. No card was changed.`                                                                                                                                                                                                                                                                                               |
| cardRelease.saved.added              | `{count, plural, one {# card added to {version}} other {# cards added to {version}}}`                                                                                                                                                                                                                                                         |
| cardRelease.saved.cleared            | `{count, plural, one {Release cleared on # card} other {Release cleared on # cards}}`                                                                                                                                                                                                                                                         |
| cardRelease.saved.skipped            | `{more, plural, =0 {Skipped because done: {keys}.} other {Skipped because done: {keys} and # more.}}`                                                                                                                                                                                                                                         |
| issues.list.select.column            | `Select`                                                                                                                                                                                                                                                                                                                                      |
| issues.list.select.selected          | `Selected`                                                                                                                                                                                                                                                                                                                                    |
| issues.list.select.notSelected       | `Not selected`                                                                                                                                                                                                                                                                                                                                |
| releases.form.work.label             | `Cards in this release`                                                                                                                                                                                                                                                                                                                       |
| releases.form.work.optional          | `Optional`                                                                                                                                                                                                                                                                                                                                    |
| releases.form.work.note              | `The children of a card come with it. You see what happens to each card before anything is saved.`                                                                                                                                                                                                                                            |
| releases.form.work.search            | `Find a card by key or title`                                                                                                                                                                                                                                                                                                                 |
| releases.form.work.start             | `Type a key, or words from a title.`                                                                                                                                                                                                                                                                                                          |
| releases.form.work.searching         | `Searching…`                                                                                                                                                                                                                                                                                                                                  |
| releases.form.work.noMatch           | `No card matches “{query}”.`                                                                                                                                                                                                                                                                                                                  |
| releases.form.work.searchFailed      | `Couldn’t search the cards.`                                                                                                                                                                                                                                                                                                                  |
| releases.form.work.done              | `Done, so it can’t be added`                                                                                                                                                                                                                                                                                                                  |
| releases.form.work.chosen            | `Chosen`                                                                                                                                                                                                                                                                                                                                      |
| releases.form.work.chosenCount       | `{count, plural, one {# card chosen} other {# cards chosen}}`                                                                                                                                                                                                                                                                                 |
| releases.form.work.remove            | `Take {key} out`                                                                                                                                                                                                                                                                                                                              |
| releases.form.work.pastNext          | `A release with a past date takes no cards. The next open release is {next}, on {date}.`                                                                                                                                                                                                                                                      |
| releases.form.work.pastNone          | `A release with a past date takes no cards, and no other release is open.`                                                                                                                                                                                                                                                                    |
| releases.form.work.pastFix           | `To save, choose a later date or take the cards out.`                                                                                                                                                                                                                                                                                         |
| releases.form.work.refusedDone       | `This card is done, so it can’t be added. Take it out to create the release.`                                                                                                                                                                                                                                                                 |
| releases.form.work.refusedGone       | `This card no longer exists. Take it out to create the release.`                                                                                                                                                                                                                                                                              |
| releases.form.work.refusedOther      | `This card can’t be added. Take it out to create the release.`                                                                                                                                                                                                                                                                                |

**Filled in:** `version`, `next` and `key` as they are stored, `date` in the reader's own format, `keys` as a list of up to five keys, and `query` as typed.

**Reused, with no second key:** releases.released (_Released_), releases.form.create, releases.form.cancel, releases.form.saving, releases.form.saveFailed (a failed create), releases.form.retry (_Try again_, everywhere here), releases.refused.versionTaken, common.close, issueViews.quickViewFieldSaving, issueViews.quickViewFieldSaved, issueViews.quickViewEditField, issueViews.quickViewCloseField, backlog.selectedCount, backlog.selectionBarLabel, backlog.clearSelection, backlog.moveToSprint and backlog.moveToBacklog.

### What it leaves

Which cards are added, skipped, moved or refused is settled before this design and only drawn here. It does not draw the page of one release, the delete question for a release with cards, the line that says a finished card is in a release that has not gone out, or a Release column and filter on the items list.
