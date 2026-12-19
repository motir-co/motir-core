# API keys page — design notes

Design reference for the **API keys** page in organization settings: an
organization with billing rights buys US-dollar API balance with Motir's fee
shown, mints, lists and revokes self-serve API keys, sees its balance,
purchases and spend per key and per model, and a suspended organization's keys
are cut off. The asset is **`api-keys.mock.html`** (a new surface, Panels
P1–P19). It is built from the shipped components (`Sidebar`, `Button`, `Card`,
`Pill`, `Input`, `FormField`, `EmptyState`, `ErrorState`) rendered by
`renderMock`, so the page composes the same primitives with no mock-to-code gap.

**Design system.** motir-core is on Motir Design, `@motir/design-system`
0.24.1, with the axes `data-style="warm-editorial"`, `data-palette="motir"`
and `data-type="motir"`. Colour is `--el-*` only and shape is the
element-semantic shape tokens only. Body ink is `--el-text`; captions and
helper text use `--el-text-secondary` (never `--el-text-muted` or
`--el-text-faint` on a surface); danger text uses `--el-danger-on-surface`.

| Surface                                                                    | Asset                        | Notes                                                                                                  |
| -------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Access path** — the organization settings rail, Billing group            | `api-keys.mock.html` P1      | An **API keys** row directly after **Billing & plans**, shown only to a member with the billing right. |
| **Page** — populated, loading, forbidden, signed-out, off-cloud, suspended | `api-keys.mock.html` P2–P7   | One column at the 64rem cap.                                                                           |
| **Balance · buy · purchases**                                              | `api-keys.mock.html` P8–P11  | US-dollar balance, the fee preview, the refusals, the purchases list.                                  |
| **Keys** — mint form, one-time secret, key list, revoke                    | `api-keys.mock.html` P12–P15 | The Allowed models section of the mint form is amended in `api-keys--allowed-models.mock.html`.        |
| **Usage**                                                                  | `api-keys.mock.html` P16     | Per key and per model over a custom date range.                                                        |
| **Terms elements**                                                         | `api-keys.mock.html` P17     | Links row and the mint-form notice.                                                                    |
| **Suspend-result line** (admin tenant page)                                | `api-keys.mock.html` P18     | Also indexed in `design/platform-admin/design-notes.md`.                                               |
| **Narrow and dark**                                                        | `api-keys.mock.html` P19     | 390px and the dark palette.                                                                            |

## Page shape

The route sits in the organization settings pane, in the Billing group, beside
Billing & plans. The pane header is an eyebrow ("Organization · Billing"), the
serif page title **API keys** and the line "Buy API balance, create keys for
your own code, and see what each key and model spends." The body is one column
at the 64rem cap, in this order: balance card, buy form, purchases list, a
**Keys** section (mint form then key list), the usage view, the links row.

- **Signed out** — redirected to sign-in, no panel drawn (P5).
- **Off-cloud** — the route is a 404 exactly as Billing & plans is (P7).
- **No billing right** — the rail row is absent, never disabled; the direct
  address renders the forbidden state and nothing on it is usable (P4).
- **Suspended** — a plain notice only: "This organization is suspended. API
  balance can't be bought and keys can't be created or used until it's
  reinstated." No buy action and no mint action are reachable and no figure is
  drawn as $0.00 (P6).
- **Loading** — the frame with per-region skeletons (`--el-muted`); no region
  shows a figure or an empty list before its read answers (P3).

## Element inventory

**Nav entry** — a `Sidebar` row, key icon, label "API keys", after "Billing &
plans". Current page: the shipped selected-row treatment and `aria-current`.

**Balance card** (`Card`, serif title "API balance", right-aligned caption "US
dollars · separate from Motir AI credits"). States: loading skeleton; a dollar
value in the large serif figure with "Available to your API keys. Calls draw it
down as they run."; zero or never bought, the figure `$0.00` with a
`--el-tint-yellow` notice "No API balance yet. Your keys can't make calls until
you buy some." plus a **Buy API balance** link and, when the org holds Motir AI
credits, "Your Motir AI credits (N left) are a different balance and don't pay
for API keys."; unavailable, an `ErrorState` "Your API balance is temporarily
unavailable — We couldn't read it just now. Nothing has changed. Try again in
a moment." — never `$0.00`.

**Buy form** (`Card`, serif title "Buy API balance"). One `FormField`, "Amount
(US dollars)", helper "Minimum $5.00. Motir adds a fee, shown below before you
pay.", with a `$` add-on input. Once an amount is valid a live fee preview
(`dl`, `aria-live="polite"`) shows **API balance you receive**, **Motir fee** and
**Total you pay**. Drawn: $10.00 → fee $0.80, total $10.80; $100.00 → fee $5.50,
total $105.50 (the fee is 5.5% with an $0.80 floor). The primary button is
**Continue to checkout** with the note "You pay on Stripe's secure page."; it is
disabled while idle, below the minimum or closing, and reads "Opening
checkout…" while submitting. Refusals: below the minimum, "The smallest
purchase is $5.00." (names $5.00, no Checkout opens); above the maximum, "That
is more than one payment can be. Enter a smaller amount."; closing, "This
organization is closing, so API balance can't be bought."; unavailable, "Buying
API balance isn't available right now. Nothing was charged. Try again in a
moment." Field errors sit under the input in `--el-danger-on-surface`; the
others are `--el-tint-rose`notices with`role="alert"`.

**Purchases list** (`Card`, "Purchases"). Columns Date, Amount, Fee, Total,
Status, Paid. Status `Pill`s: **Pending** (drawn from the `open` purchase
status), **Paid**, **Expired**; the paid date or an em dash. **Load more** pages
the list. States: loading rows; empty, "No purchases yet — When you buy API
balance it appears here with its fee and status." with a Buy API balance
button; error, "Your purchases couldn't be loaded — This is a problem reading
them, not an empty list. Try again." with a retry.

**Mint form** (`Card`, "Create a key"). Fields: Name (1 to 30 characters,
helper "Shown in your key list."), Expires (optional date, "Leave empty for no
expiry."), Spending limit (optional dollars, `$` add-on, "US dollars. The key
stops at this much."), and **Allowed models** (models grouped by provider, every provider selected when the form opens; see the amendment below, which replaced the flat checklist of P12). Primary button **Create key**. States: models loading, models unavailable,
validation per field, submitting, and "This organization already has 10 active
keys, which is the most it can hold. Revoke one to create another." with the
button disabled.

**Secret reveal** (a shipped `Modal`, drawn with the modal's own classes because
the dialog portals; title "Copy your new key"). A `--el-tint-peach` alert, "This
is the only time the key is shown. Copy it now and keep it somewhere safe. It
can't be shown again, and closing this window does not save it.", the full key
in monospace with a **Copy key** button (it reads "Copied" and a live line says
"Key copied to your clipboard."), and an **I've saved it** button. **The secret
is never shown again**: once closed or after a reload there is no panel, and the
list shows only the prefix.

**Key list** (`Card`, "Your keys"). Columns Name (with the key prefix beneath in
monospace), Status, Created, Last used ("Never" when unused), Expires ("No
expiry"), Models ("All models" or "N models"), Quota used / granted over the
whole life of the key ("$12.40 of $50.00", or "$0.00 · no limit"), Spend last
30 days, and an actions cell. Status is text as well as colour: **Active**,
**Revoked**, **Expired**. Only an active row offers **Revoke**. States: loading,
empty ("No keys yet — Create a key above to call models with your API balance."), spend unavailable (the quota and spend
cells show an em dash and a notice says "Spend figures aren't available right
now … Your keys still work."), error with Try again, not available.

**Revoke confirmation** (a shipped `Modal`, drawn with its own classes). Title
"Revoke “ci-bot”?", body "Calls that use this key stop working right away.
Revoking can't be undone. You can create a new key at any time." Buttons
**Cancel** and **Revoke key** (danger variant, the only place
`--el-danger-text` appears, on `bg-(--el-danger)`). Pending reads "Revoking…";
failure shows a `--el-tint-rose` alert "The key wasn't revoked. Nothing
changed. Try again." After success the row reads **Revoked** and offers no
action. **Revoking an already-revoked key succeeds and changes nothing.**

**Usage view** (`Card`, "Usage"). A custom date range: Start date and End date
inputs and **Apply**, prefilled with the last 30 days, the same window as the
key list. Whole UTC days, both included. The window cap is 366 days; the end is
not after today; the start is not after the end; each breach is an inline
refusal under the fields. Two tables: **Spend per key** (key, requests, spend;
a key no longer listed reads as a revoked key) and **Spend per model** (model,
requests, spend), each with a total row. States: loading, empty ("No usage in this range — Calls made with your keys in these dates will appear here."), error with Try again.

**Links row** — the terms and pricing links, each present only when its URL is
configured.

**Mint-form terms notice** — "By creating a key you agree to the Motir model API
terms." with the link; absent when the terms URL is not configured.

## States and what each is drawn from

| State                            | Drawn from                                                              |
| -------------------------------- | ----------------------------------------------------------------------- |
| Balance value, zero, unavailable | The balance read: a figure, a zero figure, or a failed read             |
| Purchase row status              | The purchase's status: `open` → Pending, paid → Paid, expired → Expired |
| Fee preview                      | The fee rule computed from the typed amount, no read                    |
| Buy refusals                     | The refusal the purchase start returns                                  |
| Key row status, Revoked          | The key's own status, with the expiry date compared to today            |
| Quota used / spend               | The spend read; an unreadable spend is unavailable, never `$0.00`       |
| Models list in the mint form     | The self-serve models read                                              |
| Suspended notice                 | The organization's suspension                                           |
| Usage tables                     | The usage read for the chosen range                                     |

## Accessibility contract

The page is one `main` landmark with an `h1`; each card is a labelled region.
Status is never colour alone. Every input has a visible label and its helper and
error text linked by `aria-describedby`; refusals are `role="alert"`. The secret
panel is `role="status"`. The tables have captions, `th scope="col"`, and the
action cell has an `sr-only` heading. The Revoke button's accessible name
includes the key name. Dialogs trap focus and return it to the row.
Skeletons are `aria-hidden` with a labelled live region.

## AMENDMENT — Suspend-result line (admin tenant page)

Amends the **Org suspend** control in `design/platform-admin/design-notes.md`
(the Ops toolkit amendment, `console--ops-toolkit.mock.html`). After a platform
admin suspends an organization, the tenant page shows one result line under the
"Suspended <date> · reason" row, drawn in `api-keys.mock.html` P18:

- **Revoked** (`role="status"`): "N self-serve API keys were revoked." Zero
  reads "0 self-serve API keys were revoked. The organization had none active."
- **Revoke failed** (`role="alert"`, `--el-tint-rose`, warning icon): "Suspended,
  but the organization's self-serve API keys could not be revoked. They may still
  work." with a secondary **Retry revoking keys** button.
- **Retrying**: the button is loading and reads "Retrying…"; the line reads
  "Revoking the organization's self-serve API keys…".
- **Retried**: "Retried: N self-serve API keys were revoked."
- **Failed again**: "Still couldn't revoke the organization's self-serve API
  keys. They may still work." with Retry still offered.

## Narrow and dark (P19)

At 390px the rail collapses to the shipped mobile pane; tables scroll inside
their card and the key name and status stay in the first two columns. The dark
board wraps the populated page in `data-theme="dark"` with the same axes; every
ink used here clears AA on every dark surface.

## AMENDMENT — Allowed models grouped by provider (MOTIR-13024)

Amends the **Mint form** entry (Element inventory) and panels **P12** and **P19** of
`api-keys.mock.html`. The delta is drawn in
**`api-keys--allowed-models.mock.html`**, panels P12a–P12g and P19b, which hold only
the changed section; the other three fields, the key list and the secret window are
as in the older mock. Where P12 or P19 draw the flat checklist or its sentence "Leave
all unchecked to allow every self-serve model", this amendment replaces them. Nothing
else in the form changes. The mock is rendered by `renderMock` from the shipped
`Card`, `Input`, `Button`, `Checkbox` and the page's own `Notice`, composed as the
shipped `MintKeyForm` composes them, on the same axes as the rest of this area
(`warm-editorial`, `motir`, `motir`; `@motir/design-system` 0.24.1). Model ids,
providers and prices in the mock are illustrative.

### The section

A `fieldset` with the legend **Allowed models** (no longer "(optional)": the section
always holds a selection), an intro line, one bordered list of **provider rows**, and
a summary line.

- **Intro** (`--el-text-secondary`, text-xs): "Every provider starts selected, so a
  new key can call every model. Clear a provider, or open it and clear single models,
  to give the key a fixed list instead."
- **Provider row** (`--spacing-control-x-8` / `--spacing-control-y-8`, rows divided
  by `--el-border-soft`; the list uses `--radius-card`): a **collapse button**, a
  **select checkbox** carrying the provider name, and on the right a **count**.
- **Count** (`--el-text-secondary`, text-xs): "All 3 selected", "2 of 3 selected" or
  "None selected". It is text, so a collapsed row reads the same without colour.
- **Expanded body**: the provider's models in a two-column grid (one column on a
  narrow screen). Each is the shipped checkbox row of the old form: `Checkbox`, the
  model id in monospace and the price line ("$3.00 in · $15.00 out per 1M tokens").
  Cards use `--radius-control` and `--el-border-soft`.
- **Summary line** (`role="status"`, text-xs). All selected: "**All 7 models
  selected.** This key can use every model, including models added later." Fewer:
  "**5 of 7 models selected.** This key can use only these models. Models added later
  are not included, even from a provider you selected in full." These two sentences
  replace "Leave all unchecked to allow every self-serve model".

**Initial state.** Every provider and model is selected, and **every provider starts
collapsed**: the form stays short, the default is readable from the rows ("All 3
selected"), and prices are one click away. A provider the person opens stays open
until they close it; selecting or clearing never opens or closes a provider.

**Meaning of the selection.** All models selected is an unrestricted key and
includes models added later, as a key with no list does today. Any smaller selection
is a fixed list of model ids. The summary states which one the person is making.

### Provider box: three states, never colour alone

| State         | Box                    | Count           | Accessible state                                |
| ------------- | ---------------------- | --------------- | ----------------------------------------------- |
| All selected  | accent fill, tick      | All N selected  | `aria-checked="true"`, "all N models allowed"   |
| Some selected | accent fill, **minus** | K of N selected | `aria-checked="mixed"`, "K of N models allowed" |
| None selected | empty box              | None selected   | `aria-checked="false"`, "no models allowed"     |

The three differ by glyph (tick, minus, empty) and by the count text as well as by
fill. Selecting a provider whose box is unchecked or mixed selects all of its
models; selecting one that is fully checked clears all of them. A model checkbox
changes only its own model, and the provider box then recomputes.

The shipped `Checkbox` has only checked and unchecked. The mixed box is drawn with
the same markup and classes and a minus glyph: a **proposed addition to
`@motir/design-system`** (`Checkbox` gains `indeterminate`, `aria-checked="mixed"`).
The provider row itself is a **product-local component**.

### Keyboard and screen reader

The collapse control and the select control are two buttons in one row.

- **Collapse button** — the chevron (`ChevronRight` collapsed, `ChevronDown` open),
  `aria-expanded`, `aria-controls` the model group. Accessible name: "Anthropic
  models". Enter or Space toggles. It never changes the selection. When a provider
  closes while focus is inside it, focus moves to that provider's collapse button.
- **Select checkbox** — the shipped `role="checkbox"` button with the provider
  name visible beside it. Space or Enter toggles it. Name and state read together,
  e.g. "Anthropic, 2 of 3 models allowed, mixed". Clicking the visible name toggles
  it too, as it is inside the button.
- **Model checkboxes** — named by model id with state words "Allowed" / "Not
  allowed". A collapsed provider's models are `hidden`, so they are not tab stops.
- **Tab order**: collapse button, provider checkbox, then (if open) its models, then
  the next provider. No roving or arrow keys; the controls are plain buttons.
- The model group is `role="group"`, named "Anthropic models". The summary is
  `role="status"`, so a change to the selection is announced politely ("5 of 7 models
  selected. …"); the per-row count updates with it.
- The section is not a tree and a provider is not a tab: nothing here needs a custom
  widget role.

### States

| Panel | State                                                                                          |
| ----- | ---------------------------------------------------------------------------------------------- |
| P12a  | Default: every provider and model selected, providers collapsed                                |
| P12b  | A provider expanded, models with ids and prices                                                |
| P12c  | A provider with some of its models selected, collapsed and expanded, with the "5 of 7" summary |
| P12d  | A provider cleared ("None selected"), collapsed and expanded                                   |
| P12e  | Nothing selected: refusal                                                                      |
| P12f  | The model list is unavailable                                                                  |
| P12g  | Disabled while the key is being created                                                        |
| P19b  | Narrow (390px) and dark                                                                        |

**Nothing selected (P12e).** Pressing **Create key** with no model selected creates
no key and sends nothing. The list is outlined in `--el-danger` (a border is a
graphic, 3:1), and under it, in `--el-danger-on-surface` with a warning glyph and
`role="alert"`: "Select at least one model. A key needs at least one model it can
call, so no key was created." The fieldset is `aria-describedby` the message and the
summary line is replaced by it. The other fields keep what was typed, nothing is
reset, and the button stays enabled. Selecting any model clears the message.
Because everything starts selected, an empty selection can no longer mean "all
models" and is refused.

**Unavailable (P12f).** The existing yellow `Notice` (`role="status"`) is kept, with
its sentence now ending "…it will be able to use every model, including models added
later." No provider is drawn; a key can still be created.

**Disabled (P12g).** While creating, the fieldset is disabled: collapse buttons and
every box are inert and dimmed (`disabled:opacity-50`), the selection and open
providers stay as they were, and the button reads "Creating…".

**Narrow and dark (P19b).** At 390px the model grid is one column and the count stays
on the provider row. Dark wraps the card in `data-theme="dark"` with the same axes;
only `--el-text`, `--el-text-secondary`, `--el-danger-on-surface` and
`--el-accent` inks are used, which clear AA on the dark surfaces.

### Data the form needs

Grouping needs each model's provider. `MintModelOption` (`id`, `price`) gains the
provider's id and display name, and the page sorts the providers alphabetically and
each provider's models in their existing order. A provider with no self-serve model
is not drawn.

### Tokens

Colour is `--el-*` only (`--el-accent`, `--el-accent-text`, `--el-border-soft`,
`--el-border-strong` via `Checkbox`, `--el-danger`, `--el-danger-on-surface`,
`--el-text`, `--el-text-secondary`, `--el-muted` for the chevron hover,
`--el-tint-yellow` via `Notice`). Shape is `--radius-card`, `--radius-control`,
`--spacing-control-x-8/-x-12`, `--spacing-control-y-4/-y-8` and `--spacing-icon-btn`.
