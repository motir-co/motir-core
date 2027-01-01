# Releases

## The Releases page — `releases.mock.html`

**Design system: Motir Design.** Read: `package.json`, which depends on `@motir/design-system`, and `app/globals.css`, which imports `@motir/design-system/theme.css`. Both hold. Installed version 0.25.0, which exports the mock renderer. The mock is rendered at the product's own axes: style `warm-editorial`, palette `motir`, type `motir`.

**What it is.** A page of the project, **Releases**, reached from its own row in the project's left nav. A project administrator of a **live** project creates, edits and deletes the project's releases there, and everyone who can read the project sees them. A new surface: no existing mock draws it.

**It is not a setting.** A release is part of the project's work, like its roadmap and its plans. Project settings has no Releases row.

**A release is three things: a version, a date and a description of the features in it.** It belongs to the project.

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
- **The form is a dialog over the page.** Create and edit are one form, so the page keeps one address.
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

**The Phase room speaks of trains today.** The page's build changes these shipped strings in the same change, so the product names one thing.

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

Every refusal belongs to the releases service, and how it reaches the page belongs to the releases API. This design draws no page for one release, offers no control that marks a release as gone out, puts no work item in a release, and decides nothing about what happens on a release's date.
