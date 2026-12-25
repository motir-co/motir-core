# The page-rooted strict-locator class — convert the incident SURFACES, permit the rest under a shrinking allow-list

**Status:** accepted · **Date:** 2026-09-11 · **Card:** MOTIR-5057 (epic MOTIR-2200)

The duplicate-locator class has taken `main` red six times, twice at `highest`
priority with production deploys held behind it. MOTIR-5035 stopped counting it
from memory and shipped a predicate; this decides what happens to what that
predicate returns. The decision was taken by the planner on 2026-09-10 on the
re-measured evidence below — **this record transcribes it, it does not re-open
it.**

> **On the file name.** `docs/decisions/` is slug-named, not numbered, so this
> takes the next free SLUG. Checked against `origin/main` and against the 120
> most recently updated `refs/remotes/origin/*` branches
> (`git ls-tree <branch> docs/decisions/`) — no `locator` / `page-rooted` /
> `strict-mode` slug exists on any of them. `ls docs/decisions/` was read first:
> no existing ADR covers this class, so this opens a new one rather than
> amending one. The closest neighbour is
> [`ratchet-constant-staleness.md`](./ratchet-constant-staleness.md), which
> decides how a ratchet CONSTANT behaves; this decides what the ratchet is
> ratcheting.

> **Every number in this record carries the command that produced it and the ref
> it was taken at.** A count is dated evidence and a predicate re-evaluates
> itself — that is the whole reason MOTIR-5035 shipped a script instead of a
> figure, and a decision record that quotes the figure without the command
> reintroduces exactly what the script was built to remove. The trailing
> [Numbers](#numbers--every-figure-with-its-command-and-its-ref) section is the
> index.

---

## Context

### The defect

React keeps the PREVIOUS subtree mounted while the new one streams, and
Playwright resolves locators BEFORE it filters on visibility. So a locator rooted
at `page` can match a node the author never knew was there. Three shapes, all
observed in this suite (`scripts/enumerate-page-locators.mjs`, header):

1. the transient VISIBLE double subtree — MOTIR-3692
2. the OUTGOING subtree on a navigation — MOTIR-3737, MOTIR-5035
3. React's hidden `S:0` SSR staging block — MOTIR-3929

`getByRole` is immune to all three, because the accessibility tree excludes the
hidden copy. `tests/e2e/_helpers/settle.ts` already says so at its
`expectSettledVisible` export: _"`getByRole` does not need it — the accessibility
tree excludes the hidden copy — and neither does a locator already scoped inside
a portalled dialog."_

The cost is not a red assertion. A failure in the merge queue **EJECTS** the pull
request with nothing red on it to explain why, and both `highest` incidents below
held production deploys for hours.

### The six incidents, read from the fix DIFFS

Read by opening each fix commit, not by reading each card's title — the title is
what got this wrong the first time (see [Provenance](#provenance--what-this-record-replaces)).

| incident   | fix commit               | date       | the locator that THREW                             | arm        | priority    |
| ---------- | ------------------------ | ---------- | -------------------------------------------------- | ---------- | ----------- |
| MOTIR-2033 | `f9e7c1ced` (#1850)      | 2026-08-05 | `getByText('<org name>')`                          | text       | medium      |
| MOTIR-3692 | `3dd63c87e` (#2358)      | 2026-08-27 | **`getByTestId('ai-planning-settings')`**          | **testid** | **highest** |
| MOTIR-3725 | `e18a50a3b` (#2389)      | 2026-08-28 | `getByLabel('Organization name')`                  | label      | medium      |
| MOTIR-3737 | `4b67a68c1` (#2405)      | 2026-08-28 | `getByLabel(…)` + `getByPlaceholder(…)`            | label      | medium      |
| MOTIR-3929 | `cf3226dfa` (#2458)      | 2026-08-29 | **`getByTestId('ai-planning-save')`**              | **testid** | **highest** |
| MOTIR-4822 | `300d0ab43` (#2691)      | 2026-09-07 | `getByText('Nothing has run yet')`                 | text       | high        |
| MOTIR-5386 | this record's ADDENDUM 3 | 2026-09-13 | `getByText('Nothing is waiting on your approval')` | text       | high        |

**2 testid / 2 label / 2 text** across the six this record was decided on; the seventh (MOTIR-5386, [ADDENDUM 3](#addendum-3-2026-09-14--the-workbench-approvals-tab-threw-and-a-permitted-surface-became-an-incident-surface)) is a third `text`, on a PERMITTED surface. Both `highest` incidents — the two that took
`main` red and held production deploys — were `getByTestId`.

### The predicate of record

`scripts/enumerate-page-locators.mjs` (MOTIR-5035, `e4b8e9484`, #2778). It rules
the four non-role `page.getBy*` methods — `getByTestId`, `getByText`,
`getByLabel`, `getByPlaceholder` — and exempts `.first()` / `.nth()` / `.last()`,
which resolve to one element and so cannot throw. `.filter()` is deliberately NOT
exempt: it narrows without guaranteeing one element.

> **Since [ADDENDUM 4](#addendum-4-2026-12-24--pagelocator-joined-as-the-fifth-arm-and-its-standing-sites-were-seeded-once)
> the predicate rules a fifth call, `page.locator(…)`.** Every figure measured
> before 2026-12-24 covers the four arms named here.

It has two entry points and ONE predicate. `--ref` reads a commit through
`git ls-tree` + `git show`, so a count cannot pick up uncommitted edits from
whichever worktree it ran in; `--worktree` reads the checked-out tree and exists
for MOTIR-5037's guard, which must rule on the merge commit CI built — a ref
nobody can name in advance. `tests/helpers/pageLocatorInventory.json` is its
dated OUTPUT, not a second predicate.

---

## The population, re-measured

```
$ node scripts/enumerate-page-locators.mjs --ref origin/main
```

at `origin/main` = `65116fb197a86f64ccdf8e593f577c7b912fa2c1` (2026-09-11):

|           | rows | ruled    | exempt |
| --------- | ---- | -------- | ------ |
| **total** | 1289 | **1157** | 132    |

| method             | total | ruled |
| ------------------ | ----- | ----- |
| `getByTestId`      | 614   | 606   |
| `getByText`        | 610   | 489   |
| `getByLabel`       | 7     | 4     |
| `getByPlaceholder` | 58    | 58    |

277 files scanned, 150 carrying at least one ruled row.

**MOTIR-5057's own body says `~1201`, and that figure is superseded here.** It
was measured at `e4b8e9484`, BEFORE the card's own three conversion blockers
merged. Re-measuring at the ref the record actually ships against is not
diligence, it is the difference between a number that describes the tree and one
that describes no tree at all.

The ref trace, each row taken with the same command at that commit:

| ref         | what merged there                       | suite ruled | ruled on the 29 surfaces |
| ----------- | --------------------------------------- | ----------- | ------------------------ |
| `e4b8e9484` | MOTIR-5035 — the predicate              | 1400        | 199                      |
| `78579f21d` | MOTIR-5056 — the `getByLabel` arm       | 1314        | 191                      |
| `934b690be` | MOTIR-5115 — org / workspace settings   | 1295        | 158                      |
| `7c3ae250b` | MOTIR-5114 — AI-planning settings       | 1238        | 101                      |
| `3c16a6aaf` | MOTIR-5116 — cloud plan / roadmap / run | 1151        | 14                       |
| `65116fb19` | **`origin/main` today**                 | **1157**    | **14**                   |

The intervals between those merges contain sibling commits, so the SUITE column
is the state observed at each commit rather than a per-card delta.

**The 29-surface column IS card-attributable, and that is measured rather than
assumed.** Three non-conversion commits also touched files in that set in the
window — `b265d0423` (MOTIR-4775), `1b8f67e1f` (MOTIR-5132) and `10989eff9` —
and none of them adds or removes a single page-rooted locator line there:

```sh
for c in b265d0423 1b8f67e1f 10989eff9; do
  git show $c --unified=0 -- <the 29 files> \
    | grep -cE '^[+-].*page\.getBy(TestId|Text|Label|Placeholder)\('
done
# → 0, 0, 0
```

---

## Decision

**CONVERT the page-rooted sites on the 29 incident-adjacent surfaces. PERMIT the
remaining 1157 under MOTIR-5037's allow-list, which may only SHRINK.**

### The converted set, named

The conversion is complete. Four cards took it, and the set of files they touched
IS the definition of "converted" — there is no second list to keep in sync:

| card       | surface                                                                                             | files | sites taken on the 29 |
| ---------- | --------------------------------------------------------------------------------------------------- | ----- | --------------------- |
| MOTIR-5056 | the `getByLabel` arm, suite-wide                                                                    | 37    | 8 (of 11)             |
| MOTIR-5115 | org / workspace settings — MOTIR-3725's and MOTIR-3737's own files                                  | 10    | 33                    |
| MOTIR-5114 | AI-planning settings — the surface that took production down twice                                  | 7     | 57                    |
| MOTIR-5116 | cloud plan / roadmap / run — the largest incident-adjacent arm                                      | 12    | 87                    |
| MOTIR-5386 | the workbench approvals tab — incident 7, `tests/e2e/acceptance-approvals-tab.spec.ts` (ADDENDUM 3) | 1     | 6 (not on the 29)     |

The three surface cards touch **29 files**, exactly — that is where the number in
this record's title comes from, and it is a measurement rather than a target:

```
$ for c in 7c3ae250b 934b690be 3c16a6aaf; do
    git show --pretty="" --name-only $c; done | grep '^tests/e2e/' | sort -u | wc -l
29
```

**185 of the 199 ruled sites on those surfaces are gone; 14 remain and are
PERMITTED.** They are dealt with in the next section — they are not a shortfall.

### The permitted set, and what PERMITTED means

The other **1157** ruled sites stay as they are. Specifically:

- **MOTIR-5037's allow-list is the record of them.** It seeds from
  `tests/helpers/pageLocatorInventory.json` and asserts tight in BOTH directions,
  so a row that stops describing the tree turns the suite red.
- **It may only shrink.** Whoever next edits a spec converts the page-rooted
  sites in it and DELETES their rows. **No new row may be added.** A row leaving
  the list is the only legal movement.
- **This is a decision, not a residue.** The permitted set is the complement of a
  written-down converted set: 29 named files, four named cards, a predicate
  anyone can re-run. A future reader who runs the script, sees 1157 and opens a
  new finding is re-litigating a settled question — **do not.** What is open is
  MOTIR-5037's guard, not this disposition.

### Why the SURFACE and not the ARM

The defect needs a page that DOUBLE-MOUNTS. That is a property of the ROUTE, not
of the locator method — `getByTestId`, `getByText`, `getByLabel` and
`getByPlaceholder` are all equally page-rooted and all equally strict, and the
incident table proves the arms empirically indistinguishable: 2 / 2 / 2.

So slicing by arm buys nothing and costs everything. A sweep sized by the
population would have touched 150 files, most of them specs whose pages do not
double-mount; slicing by surface touches 29 and still contains every incident
file that had anything left to convert. `project-square-flow.spec.ts` — MOTIR-2033's
own file — is the sixth incident file and carries **zero** ruled rows at
`e4b8e9484` already, MOTIR-2033 having cleared it.

**And an arm-shaped remedy would have permanently permitted `getByTestId`** — 606
ruled sites, the largest arm, and the arm behind both production outages. That is
the concrete thing the corrected evidence changed.

---

## The third category the two-way split does not name

The decision reads _convert or permit_, and the tree turns out to hold a third
thing worth writing down, because it is 22% of the permitted set and it is not a
latent defect.

**A `toHaveCount(0)` assertion resolves the WHOLE match set, so it cannot throw
strict mode.** A page-rooted locator in an absence assertion is therefore outside
the defect class by construction — and converting it would make the test prove
strictly LESS, because the claim being made is that the string is absent from the
DOCUMENT, which a role filter or a subtree scope narrows.

That is why 14 ruled sites survive on the 29 converted surfaces. Each is a
DECLARED exclusion carrying its reason in the file, e.g.
`tests/e2e/org-admin.spec.ts`:

```ts
// ⚠️ NOT converted and NOT scoped (MOTIR-5115) — `toHaveCount` resolves the WHOLE
// match set, so it cannot throw strict mode and neither of these is in the defect
// class; and each asserts the string is absent from the DOCUMENT, which a role or
// a subtree scope would narrow. Both keep their inventory rows.
await expect(page.getByText('Coming soon')).toHaveCount(0);
```

Across the whole ruled population the class is **250 of 1157 (21.6%)**, in 82
files:

```sh
node scripts/enumerate-page-locators.mjs --ref origin/main > /tmp/inv.json
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const inv = JSON.parse(readFileSync("/tmp/inv.json", "utf8"));
const cache = new Map();
const src = (f) => {
  if (!cache.has(f))
    cache.set(f, execFileSync("git", ["show", `${inv.ref}:${f}`],
      { encoding: "utf8", maxBuffer: 64e6 }).split("\n"));
  return cache.get(f);
};
const ruled = inv.rows.filter((r) => !r.exempt);
const absence = ruled.filter((r) =>
  /toHaveCount\(\s*0\s*\)/.test(src(r.file).slice(r.line - 1, r.line + 2).join(" ")));
console.log(ruled.length, absence.length, new Set(absence.map((r) => r.file)).size);
'
# → 1157 250 82
```

**That command is a three-line window, not the scanner's own predicate**, so the
250 is an approximation. It over-counts where an unrelated `toHaveCount(0)` sits
within two lines of a ruled site and under-counts where the assertion is wrapped
further away — quoted here as a magnitude, not as a boundary. The rows are IN the
population and IN the allow-list either way: the exemption the scanner grants is
`.first()` / `.nth()` / `.last()` and nothing else, deliberately, so that the
inventory and MOTIR-5037's guard cannot disagree about what the population is.

> **⚠️ THE PARAGRAPH DIRECTLY ABOVE IS SUPERSEDED — see
> [ADDENDUM 2](#addendum-2-2026-09-11--the-count-arm-joined-the-exemption-and-the-reason-given-here-did-not-survive-the-mechanism).**
> Its FINDING stands and is the reason this section exists; its DISPOSITION —
> that the rows stay ruled, and why — does not. The count arm is exempt in the
> predicate as of MOTIR-5186, and the figure is **169**, not 250, measured with
> the scanner rather than with a line window. Left in place unedited, per this
> record's own rule that a dated measurement is not rewritten.

**What follows from it:** 1157 permitted rows is not 1157 latent merge-queue
ejections. Roughly a fifth of the list is structurally safe, and whoever shortens
the list should convert the assertions that can actually throw first.

---

## Consequences

### The ordering constraint is real, and it is why this is four cards and not a sentence

MOTIR-5037 asserts its allow-list tight in BOTH directions. A row that no longer
describes the tree fails the suite — so **every conversion had to land BEFORE the
guard**, or correct work would have turned the suite red. All four have
(`78579f21d`, `934b690be`, `7c3ae250b`, `3c16a6aaf`); the guard is still open.

### The ratchet is the mechanism, and the window since the conversions proves it

Between `3c16a6aaf` (the last conversion) and `origin/main`, exactly one commit
touched `tests/e2e` — `65116fb19` (MOTIR-5118, #2814, merged 2026-09-11) — and it
added **six new ruled sites**, all in a new spec file:

```
+ tests/e2e/approval-gate-repaint.spec.ts:97   getByText('Awaiting you', { exact: true })
+ tests/e2e/approval-gate-repaint.spec.ts:116  getByText('Approving this will:')
+ tests/e2e/approval-gate-repaint.spec.ts:122  getByText('Approved', { exact: true })
+ tests/e2e/approval-gate-repaint.spec.ts:136  getByText('Files kept')
+ tests/e2e/approval-gate-repaint.spec.ts:149  getByText('Changes requested', { exact: true })
+ tests/e2e/approval-gate-repaint.spec.ts:158  getByText('Files kept')
```

Nothing was wrong with that pull request; nothing has ever stopped a sixth site
being written, which is why there have been six incidents. **The permitted set is
only credible as a shrinking list if something enforces the shrinking** — that is
MOTIR-5037's whole job, and without it this decision degrades into permanent
permission within days.

It also means the committed inventory is dated the moment it lands: it was
generated at base `0cdd700d` and reports 1151 ruled, against 1157 today. That is
the file behaving as documented — _"DATED EVIDENCE, not a contract … Re-run it
rather than hand-editing a row"_ — and the guard's seeding step, not a defect.

### ADDENDUM (2026-09-11) — the seed was re-measured once, and the window proved itself again

Every figure above is measured at `65116fb19` and stays that way; this section is
appended rather than woven in, because a dated record that gets rewritten is no
longer evidence. **The allow-list MOTIR-5037 actually ships carries 1189 ids, not
1157**, and this is why.

The section above predicted a seventh site within days. It took **seven minutes**.
MOTIR-5037 was queued at 19:47:23Z; `da24c99fc` (#2811) had merged at 19:46:57Z and
`c7c8f22a9` (#2809) just before it, between them adding two specs the seed had
never seen:

| spec                                           | card       | ruled sites |
| ---------------------------------------------- | ---------- | ----------- |
| `tests/e2e/acceptance-approved-status.spec.ts` | MOTIR-4905 | 24          |
| `tests/e2e/acceptance-approvals-tab.spec.ts`   | MOTIR-4879 | 8           |

Nothing was wrong with either pull request, and the guard was green on its own
branch both times it was queued. The merge queue builds the branch MERGED INTO
`main`, so the composed tree — the only tree carrying all three — first existed
inside the queue, and the guard failed there twice (bases `6df778b41`, then
`da24c99fc`), 32 rows unlisted each time.

**The seed was re-measured to `da24c99fc` and the 32 banked.** That is not a row
being added to a live ratchet — it is the baseline being finished. Those 32 sites
were on `main` BEFORE this guard existed, so they are standing debt by the same
definition as the other 1157; seeded without them, the guard would have been red on
`main` the day it shipped, which is the outcome its own header set out to avoid.
**The ratchet binds from the moment MOTIR-5037 merges.** After that the table below
is the rule, without exception.

This is the second recorded instance of the class in
[`ratchet-constant-staleness.md`](./ratchet-constant-staleness.md), and it behaved
exactly as that ADR's accepted option 3 says it does: the guard was not misfiring,
the population really had moved, and the fix was a human re-measurement at
`origin/main`.

⚠️ **That ADR's rejected option (2) says "there is no merge queue in this repo
today." There is one now** — it is what caught this, and it is where both failures
were observed. By that ADR's own terms ("if a merge queue ever lands, this decision
is superseded"), its preamble convention is due a re-read. Not taken here: it
reaches every ratchet under `tests/rls/` and is not this card's to decide.

### ADDENDUM 2 (2026-09-11) — the count arm joined the exemption, and the reason given here did not survive the mechanism

Appended, not woven in, for the same reason as ADDENDUM 1: every figure above
stays measured where it was taken. **MOTIR-5186 reverses this record's
disposition of the count arm.** It is recorded here because the paragraph it
reverses is one a reader would otherwise follow.

**What this record got right, and it is the whole finding:** a `toHaveCount`
assertion resolves the WHOLE match set, so it cannot throw strict mode, and a
page-rooted locator in an absence assertion is outside the defect class by
construction. Converting one makes the test prove strictly LESS. None of that
changed — it is quoted unaltered in the scanner's `COUNT_MATCHER` comment.

**What it got wrong is the step from that finding to leaving the rows ruled.**
The stated ground was that a wider exemption would let "the inventory and
MOTIR-5037's guard disagree about what the population is." They cannot. They
share ONE predicate, by construction and on purpose: `tests/e2e-page-rooted-locators.test.ts`
runs `scripts/enumerate-page-locators.mjs --worktree` as a subprocess rather than
re-implementing it, and both files' headers say so in as many words — the
`--worktree` entry point exists FOR the guard. A change to the exemption moves
both in the same commit. The property this record was protecting is real and is
protected by the shared script, never by the contents of the exemption list.

**And the disposition had a cost this record could not have seen**, because the
guard did not exist yet when it was written: it made a new absence assertion
**unwritable**. The table below told an author to leave such an assertion
page-rooted; the guard's FORWARD assertion refused it as a new page-rooted site;
and the allow-list may only shrink, so there was no row to add. Three correct
rules, no legal path between them. That is what the predicate change removes.

**The measurement, with the scanner's own predicate rather than a line window:**

```sh
node scripts/enumerate-page-locators.mjs --ref origin/main
```

at `origin/main` = `faeb26e618ef7a30aab807526639e6a2ab2f0912`:

|                    | before | after    | delta    |
| ------------------ | ------ | -------- | -------- |
| rows               | 1321   | 1321     | 0        |
| **ruled**          | 1189   | **1020** | **−169** |
| exempt             | 132    | 301      | +169     |
| `getByText`        | 496    | 394      | −102     |
| `getByTestId`      | 631    | 569      | −62      |
| `getByLabel`       | 4      | 0        | −4       |
| `getByPlaceholder` | 58     | 57       | −1       |

**169 of 1189 (14.2%), across 78 files** — not the 250 estimated above. The
three-line window over-counted, exactly as this record warned it might; the tail
parse is per-row and has no window at all. `totals.rows` is unchanged because an
exempt row is enumerated rather than dropped, which is the property that lets the
two numbers be compared at all.

**The allow-list shrank by exactly those rows and by nothing else** — 1189 →
1020, `comm -23` = 169, `comm -13` = 0, both under `LC_ALL=C`. That is a shrink
BY A PREDICATE CHANGE, not the regeneration its own note forbids: nothing was
converted, nothing was silenced, and no site that can still throw left the list.
The guard's _"no exempt row was banked"_ assertion in fact REQUIRES the removal —
an exempt row left in the list fails it.

**The limit, stated rather than discovered later:** the check reads the parsed
TAIL, so a locator bound to a `const` and counted several lines below is still
ruled. That is the safe direction — over-reporting costs a reader, under-reporting
costs a merge-queue slot — and it is the same limit `usageOf` already records.

### ADDENDUM 3 (2026-09-14) — the workbench approvals tab threw, and a permitted surface became an incident surface

Appended, like the two above, rather than woven in. **The disposition is not
re-opened by this**: the PERMITTED set was defined as the surfaces that had never
thrown, and `tests/e2e/acceptance-approvals-tab.spec.ts` now has. That is new
evidence about one file, not a re-litigation of the 1157.

**Two merge-queue ejections in one day, with app code unchanged and `main` green
on either side of both** (Acceptance runs `34751068933` and `34767444605`):

| when (2026-09-13) | queue entry        | run / job                      | failing line                                  | locator                                            |
| ----------------- | ------------------ | ------------------------------ | --------------------------------------------- | -------------------------------------------------- |
| 10:16             | #2838 (MOTIR-5295) | `34751432408` / `103708974792` | `:245`, after the `zh` `NEXT_LOCALE` re-visit | `getByText('没有等待你审批的工作')`                |
| 16:05             | #2851 (MOTIR-5359) | `34767524499` / `103751564771` | `:231`, the first `goto` after `signIn`       | `getByText('Nothing is waiting on your approval')` |

Both report `strict mode violation … resolved to 2 elements`. **The mechanism is
read from Playwright's own failure text, not deduced** — the 16:05 run printed:

```
1) <h2 class="font-serif text-xl text-(--el-text)">Nothing is waiting on your approval</h2> aka getByRole('heading', { name: 'Nothing is waiting on your' })
2) <h2 class="font-serif text-xl text-(--el-text)">Nothing is waiting on your approval</h2> aka getByText('Nothing is waiting on your').nth(1)
```

Copy 1 carries a role alias; copy 2 carries none, so **copy 2 is not in the
accessibility tree** — a hidden copy. `app/(authed)/workbench/page.tsx` wraps
`<ApprovalsTab>` in an in-page `<Suspense>`, so it is either React's streamed
staging block or the outgoing subtree; which one does not change the remedy,
because `getByRole` excludes both.

**Converted, all six rows** (1019 → 1013 on the allow-list, nothing added):

- the empty-state `<h2>` → `getByRole('heading', { name })`, in `en` and `zh`;
- its body `<p>` and the confirm band's `Approving this will:` `<p>` →
  `getByRole('paragraph').filter({ hasText })` — the `paragraph` role carries no
  accessible name, and the filter narrows a locator already rooted in the
  accessibility tree;
- the `approval-row-*` test id → scoped to the live
  `getByRole('table', { name: 'To approve' })` rather than converted to the `row`
  role, which would also count the header row and each open disclosure.

The two `toHaveCount` sites in the file (`approval-frame-*`, and the English
literal's absence on the `zh` page) stay page-rooted: they are exempt by the
predicate (ADDENDUM 2) and were never on the list.

### ADDENDUM 4 (2026-12-24) — `page.locator(…)` joined as the fifth arm, and its standing sites were seeded once

Appended, like the three above. **MOTIR-13432 widens the predicate; the
disposition stays**: the sites already in the tree are permitted, and the list may
only shrink.

**What happened.** `tests/e2e/regression-review-to-run-chip.spec.ts` failed the
Acceptance lane in strict mode (run `51653798040`, job `159674375953`) on

```ts
page.locator('[data-review-to-run]').filter({ hasText });
```

The trace held one row under `main#main` and one under `div[hidden]#S:0`
(MOTIR-13430, #4628). This is the third shape in [Context](#context), and the
guard was green on it, because the scanner looked for the four `getBy*` calls and
nothing else. A CSS selector reads the DOM, not the accessibility tree, so it
matches the hidden copy exactly as a test id does. Leaving it out also made
`page.locator('[data-testid="x"]')` a way to write a refused locator unrefused.

**What cannot double is exempt, not dropped.** A document has one `<html>` and one
`<body>`, and React streams its copies inside the body. So `page.locator('html')`
and `page.locator('body')`, with or without attributes, classes or an id on that
element, are marked `exempt: "document root"`. The exemption ends where the chain
leaves the root: `page.locator('body').getByText(X)` and `page.locator('body > div')`
are ruled. The existing exemptions apply to this arm unchanged.

**The seed.** Measured with `node scripts/enumerate-page-locators.mjs --worktree`
on `main` at `1f33e2e57` with #4628 applied, which converts the site above:

| arm            | total | ruled   | document root | `toHaveCount` | `.first()` |
| -------------- | ----- | ------- | ------------- | ------------- | ---------- |
| `page.locator` | 398   | **219** | 85            | 66            | 28         |

Without #4628, `--ref origin/main` at `1f33e2e57` gives 399 and 220: the one site
it converts. That run is the regenerated `tests/helpers/pageLocatorInventory.json`.

The allow-list goes from 867 to 1086 ids: those 219, in 116 files, and nothing
else. The four older arms neither gained nor lost a row.

**Why this is not the row the table below forbids.** That rule stops a NEW site
from being banked. These 219 were on `main` before the predicate could see them,
so they are the baseline of this arm, by the same reasoning as the re-measured
seed in [ADDENDUM 1](#addendum-2026-09-11--the-seed-was-re-measured-once-and-the-window-proved-itself-again).
The seed is taken once. From the merge of MOTIR-13432 the arm is bound like the
others.

**219 is not 219 defects.** Some selectors address an element that is mounted once
by construction, and some sites read the whole match set (`.count()`, `.all()`),
which cannot throw. The scanner does not tell those apart for any arm, and
over-reporting stays the safe direction.

### ADDENDUM 5 (2026-12-24) — the scanner reads a chain across its line breaks, and the sites that surfaced were seeded once

Appended, like the four above. **MOTIR-13459 fixes how the predicate reads a file;
what it rules and the disposition stay.**

**What happened.** The scanner went line by line and looked for the literal text
`page.<method>(`. Prettier breaks a chain that is too long right after its receiver:

```ts
const row = page
  .locator('[data-review-to-run]')
  .filter({ hasText: 'a long title that makes the formatter wrap the whole chain' });
```

No line holds `page.locator(`, so the site was in no list and a new one passed. This
was true of every arm since MOTIR-5035, and of the alert arm. It also cut the other
way: a chain was read only to the end of its line, so a `toHaveCount` the formatter
had moved to the next line did not exempt its site.

**What it reads now.** The whole source: the call across a break or a comment after
`page`, and the chain to its end. A row's id no longer carries layout, so re-wrapping
a line leaves it unchanged. A resolver exempts a site wherever it stands in the chain:
`page.locator(X).filter(Y).first()` picks one element as `page.locator(X).first()`
does, and those are the chains the formatter wraps most.

**The seed.** Measured with `node scripts/enumerate-page-locators.mjs --ref origin/main`
at `c12726a00`, which is the regenerated `tests/helpers/pageLocatorInventory.json`:

| arm                | surfaced | ruled  | `.first()` | `toHaveCount` |
| ------------------ | -------- | ------ | ---------- | ------------- |
| `getByTestId`      | 21       | 20     | 0          | 1             |
| `getByText`        | 5        | 4      | 1          | 0             |
| `getByLabel`       | 0        | 0      | 0          | 0             |
| `getByPlaceholder` | 0        | 0      | 0          | 0             |
| `page.locator`     | 59       | 53     | 6          | 0             |
| **total**          | **85**   | **77** | 7          | 1             |

The allow-list goes from 1086 to 1149 ids. **77 came in**: they were on `main` before
the scanner could see them, so they are standing debt by the reasoning of ADDENDUM 1
and ADDENDUM 4. **14 left** because their chain, read to its end, cannot throw: 7 reach
`.first()` through other builders and 7 end in `toHaveCount`. **3 were re-spelled**,
for the same three sites, because their ids held a trailing comma or a bracket's
padding. The alert arm gained 3 rows, all narrowed by `.filter()`, so its count stays
zero.

The seed is taken once. From the merge of MOTIR-13459 a wrapped site is bound like
any other.

### What a future reader should do, by case

| you are…                                        | do this                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| editing a spec that has rows on the allow-list  | convert its page-rooted sites to `getByRole(<role>, { name })`, or scope them to a live subtree, and DELETE those rows                                                                                                                                                                                                |
| writing a NEW spec                              | never write a page-rooted `getByTestId` / `getByText` / `getByLabel` / `getByPlaceholder` / `locator` assertion; the guard will refuse a new row                                                                                                                                                                      |
| holding an ABSENCE assertion (`toHaveCount(0)`) | leave it page-rooted — and the guard now agrees: the scanner marks it `exempt` and it is not on the allow-list at all (ADDENDUM 2). A comment beside it is still welcome and no longer load-bearing. If the guard DOES fire on one, the tail parse missed your shape; widen `chainExemption`, do not convert the site |
| looking at 1157 and reaching for a sweep        | read this record; the disposition is taken                                                                                                                                                                                                                                                                            |
| about to add a row to the allow-list            | you cannot. The list only shrinks — the re-measurement taken before the guard landed (ADDENDUM 1), the seed of the `page.locator` arm (ADDENDUM 4) and the seed of the wrapped chains (ADDENDUM 5) are all closed                                                                                                     |

### No code changes with this decision

This card records; MOTIR-5114 / MOTIR-5115 / MOTIR-5116 built, MOTIR-5056 took
the `getByLabel` arm, and MOTIR-5037 builds the guard. The diff is this file.

---

## Provenance — what this record replaces

MOTIR-5057 was authored as a `decision` card with `executor: human`, offering a
person three options. That was wrong on two counts, and both are recorded in
MOTIR-5109 (the planner-bug home):

1. **The question is a HOW** — slicing and sequencing — which the decision-authority
   ladder assigns to the planner, not to the user.
2. **The evidence its options were argued from was false.** The card asserted
   _"zero were `getByTestId`"_; the record says two, and they are the only two
   rated `highest`. The original table was built from the incident cards' TITLES:
   MOTIR-3692's names _"double-subtree strict-mode class"_ and MOTIR-3929's names
   _"React's hidden `S:0` streaming block"_ — both name the duplication SHAPE,
   neither names the method, so both were binned away from `getByTestId`.

Two arithmetic corrections came with it: the population was **1400** ruled and not
1407 (the 1407 was a `git grep` at `849f43f7e`, a commit predating MOTIR-5035's
own merge), and the post-`getByLabel` remainder was **1310** and not 1252 — the
1252 silently dropped the 63-site `getByPlaceholder` arm, which nothing in the
plan was converting.

**The general shape, worth keeping:** a menu carries the planner's authority while
contributing none of its judgement, and a choice made from a false table is
indistinguishable afterwards from a choice made from a true one. The incident
arms were read from six commit DIFFS because six card titles had already produced
a confident wrong answer.

---

## Numbers — every figure with its command and its ref

| figure                                                                                                      | command                                                                                                                                                                      | ref                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1289 rows / **1157 ruled** / 132 exempt; 277 files scanned, 150 with ruled rows; per-arm 606 / 489 / 4 / 58 | `node scripts/enumerate-page-locators.mjs --ref origin/main`                                                                                                                 | `65116fb19`                                                                  |
| the ref trace (1400 / 1314 / 1295 / 1238 / 1151 / 1157)                                                     | the same, with `--ref <each commit>`                                                                                                                                         | `e4b8e9484`, `78579f21d`, `934b690be`, `7c3ae250b`, `3c16a6aaf`, `65116fb19` |
| **29** converted surfaces                                                                                   | `for c in 7c3ae250b 934b690be 3c16a6aaf; do git show --pretty="" --name-only $c; done \| grep '^tests/e2e/' \| sort -u \| wc -l`                                             | those three commits                                                          |
| 199 → 14 ruled rows on those 29 surfaces (**185 converted**)                                                | the enumeration above, rows filtered to that file set                                                                                                                        | `e4b8e9484` → `65116fb19`                                                    |
| per-card 8 / 33 / 57 / 87                                                                                   | the same, differenced across consecutive conversion merges                                                                                                                   | `78579f21d`, `934b690be`, `7c3ae250b`, `3c16a6aaf`                           |
| those deltas are card-attributable (0 / 0 / 0 from the three sibling commits)                               | the `git show … \| grep -cE '^[+-].*page\.getBy…'` loop under [the ref trace](#the-population-re-measured)                                                                   | `b265d0423`, `1b8f67e1f`, `10989eff9`                                        |
| **250 of 1157 (21.6%)** in 82 files are `toHaveCount(0)`                                                    | the three-line-window script in [the third category](#the-third-category-the-two-way-split-does-not-name); an approximation, stated as one — **superseded by the row below** | `65116fb19`                                                                  |
| **169 of 1189 (14.2%)** in 78 files end in a `toHaveCount` assertion, and are now `exempt` (ADDENDUM 2)     | `node scripts/enumerate-page-locators.mjs --ref origin/main`, the scanner's own tail parse rather than a line window                                                         | `faeb26e61`                                                                  |
| the allow-list shrank 1189 → 1020, removing those 169 and nothing else                                      | `comm -23` = 169 / `comm -13` = 0 over the id sets, both sides `LC_ALL=C sort`                                                                                               | `faeb26e61`                                                                  |
| 6 ruled rows added since the last conversion                                                                | row-id set difference between the two enumerations                                                                                                                           | `3c16a6aaf` → `65116fb19`                                                    |
| 398 `page.locator` rows / **219 ruled** in 116 files; the allow-list 867 → 1086 (ADDENDUM 4)                | `node scripts/enumerate-page-locators.mjs --worktree`                                                                                                                        | `1f33e2e57` with #4628 applied                                               |
| 1754 rows / **1149 ruled** / 605 exempt, 88 of them wrapped; the allow-list 1086 → 1149 (ADDENDUM 5)        | `node scripts/enumerate-page-locators.mjs --ref origin/main`                                                                                                                 | `c12726a00`                                                                  |
| the six incident arms                                                                                       | `git show <fix sha>` for each of the six                                                                                                                                     | `f9e7c1ced`, `3dd63c87e`, `e18a50a3b`, `4b67a68c1`, `cf3226dfa`, `300d0ab43` |

---

## References

- `scripts/enumerate-page-locators.mjs` — the predicate of record (MOTIR-5035)
- `tests/helpers/pageLocatorInventory.json` — its dated output; MOTIR-5037's guard
  seeds the allow-list from `rows`
- `tests/e2e/_helpers/settle.ts` — `expectSettledVisible`, and where the
  `getByRole` immunity is already written down
- [`ratchet-constant-staleness.md`](./ratchet-constant-staleness.md) — how a
  ratchet CONSTANT behaves when siblings merge under it
- Cards: MOTIR-5035 (enumerate) · MOTIR-5056 (`getByLabel` arm) · MOTIR-5114 /
  MOTIR-5115 / MOTIR-5116 (the three surfaces) · MOTIR-5037 (the guard) ·
  MOTIR-5109 (the planning bug) · MOTIR-5057 (this record) · MOTIR-13432 (the
  `page.locator` arm, ADDENDUM 4) · MOTIR-13459 (wrapped chains, ADDENDUM 5)
- Incidents: MOTIR-2033 · MOTIR-3692 · MOTIR-3725 · MOTIR-3737 · MOTIR-3929 ·
  MOTIR-4822 · MOTIR-5386 (ADDENDUM 3) · MOTIR-13430 (ADDENDUM 4)
