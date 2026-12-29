# Build directly — design notes

Design reference for the `build-directly` UI area: what a person sees from the moment they choose **Build directly** (with **Internal tool** or **MVP** picked) after typing an idea, until they hold a running app or a stopped build.

Asset: [`build-directly-progress-and-app-page.mock.html`](./build-directly-progress-and-app-page.mock.html). It is rendered from the real shipped parts (`Button`, `Pill`, `ErrorState`, `SectionLabel`) with `renderMock`, on the default style, palette and type axes. Panels are numbered 0 to 20 in the mock and cited below as **Panel N**. Later sections name their own mock and number its panels from 1.

## 0. The answer in one line

**Revision 3 (after review).** The progress page now uses the whole screen with no narrow centred column, and the live preview is the main part: it takes the width and height, with the stages, activity, time and credit moved into a slim rail beside it. The app page does the same: the band spans the page and the app frame fills everything under it. Panels 1 to 20 are redrawn at full width; section 4 and the app page section describe the layout.

**Revision 2 (after review).** The first version was drawn without looking at how comparable builders show a build. This revision starts from that (section 14) and changes the design in five ways: a **live preview** now sits beside the progress, an **activity** list says in plain words what is being written, each finished stage shows **what it cost**, there is a **Stop build** control and a **check-in at 80% of the budget** (Keep building or Finish up), and the no-credit state covers a member who cannot top up and a free allowance that resets. Panels 19 and 20 are new; panels 1 to 10 were redrawn.

Three surfaces, one flow. A **progress page** that reads as alive without a spinner (stage list, elapsed time against a stated target, a running credit figure), an **app page** whose header band carries an unremovable use-case label, the credit cost against its budget, and an expiry only where the rule allows, and **four stopped states** that each say why, what to do next, and what was already made.

The old name for a direct build appears nowhere on any surface, in English or Chinese. The two use cases are named **Internal tool** and **MVP**.

## 1. The two use cases and the one rule that shapes the page

| Use case                             | Kept?                      | Who can open it by default  | Expires? (follows who built it, § 18)         |
| ------------------------------------ | -------------------------- | --------------------------- | --------------------------------------------- |
| **Internal tool**                    | Yes, and it keeps changing | Members of the project only | **Only when built on a free account**         |
| **MVP, free account**                | For a limited time         | Anyone with the address     | **Yes, after the time the limits table sets** |
| **MVP, paid plan or project member** | Yes                        | Anyone with the address     | **Never**                                     |

The expiry rule is drawn exactly once: an expiry line exists **only** on an app built on a free account, whatever its use case (§ 18). An app built on a paid plan or by a project member shows no expiry line, no countdown and no keep-it action. Every builder has an account. Panels 11, 13 and 14 of the first mock were drawn for the earlier rule and are amended by § 18. The durations and the credit figures drawn (10 minutes, 3 minutes, 600 credits, 80%) are the figures the mock needs in order to show the states; they are read from configuration by the surface that builds this, and the design fixes where they appear, not their values.

## 2. Drawn against SHIPPED reality

- **The page frame** is the shipped authed content region: a breadcrumb line, a serif `h1`, then cards on `--el-card`. Nothing about the shell is redrawn.
- **The overview entry** composes the shipped repository list row (`FolderGit2`-style row inside a `SectionLabel` card, as in the project's Repositories room), with the build as its own row beside the existing repository row (Panel 17). It does not add a new section to the shipped room.
- **Pills** are the shipped `Pill`: `severity="info"` for **Internal tool**, `tone="private"` for **MVP**, `status="in-progress"` for **Building**, `severity="warning"` for stopped and slow states, `severity="success"` for ready and live, `severity="danger"` for failed, `tone="archived"` for expired.
- **Errors** use the shipped `ErrorState` (read failed, app unreachable). **Callouts** reuse the tinted-card recipe of the shipped approval and warning callouts.
- **No hosting, gateway or member-gate screens are drawn.** The address the app opens at, the credit refusal and the members-only gate are other surfaces' facts; this design only shows their results.

## 3. Placement and the access path

| #   | Door                                  | Where it sits                                                                                                                                                                        | Label                                                                                                                                                                     |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Choice screen confirm → progress      | The confirm control at the foot of the choice screen, right-aligned beside the line "Takes about 10 minutes. Creates a new repository in Motir. Spends up to 600 credits." (Panel 0) | **Build it directly** (primary `Button`, trailing arrow)                                                                                                                  |
| 2   | Progress → app page                   | Below the stage list on the completed state (Panel 6)                                                                                                                                | **Open internal tool** or **Open MVP** (primary `Button`, trailing arrow), with the address as a caption beside it                                                        |
| 3   | Overview entry → progress or app page | A row in the project's repositories list, after the existing repository rows (Panel 17)                                                                                              | Trailing ghost `Button`: **Watch progress** while building, **Open internal tool** / **Open MVP** when live, **See why** when stopped, **See what happened** when expired |
| 4   | Expired address → expired app page    | The address of an expired app shows the expired app page (§ 18), never the app. Its overview row becomes the expired entry (Panel 17)                                                | **Expired** pill; primary action **Start again from an idea**                                                                                                             |

The choice screen itself is drawn by its own design; Panel 0 draws only the confirm control and the transition.

## 4. The progress page (Panels 1 to 7, 12)

**Layout (revision 3: the page fills the screen and the preview is the main part).** There is no centred column and no maximum width. The page spans the full width and height of the window. A full-width header holds the breadcrumb, the `h1`, the idea in quotes, and at the trailing edge Stop build, the use-case pill and the state pill. Under it two regions: the **preview**, which takes all the width left over and grows to the bottom of the window (never under 32rem tall), and a fixed **status rail** 24rem wide on `lg` and up, holding Time, Credit cost, the Stages with Activity, and the line saying the person may leave. Any banner (stalled, stopped, check-in) sits above the preview, inside the main region. Below `lg` the rail drops under the preview.

**The seven stages, in order, always all drawn:**

1. New repository created in Motir and added to the project
2. Starter copied
3. Pipeline left off
4. Entities and schema
5. Screens
6. Domain logic and AI-backed actions
7. Deploy to motir.site

Each stage has a marker and a one-line detail. Markers carry state by **shape and text, never colour alone**: done (check in a mint disc), active (ring with a filled centre), waiting (empty ring), failed (cross in a rose disc), stopped (pause glyph in a peach disc). The active stage has `aria-current="step"`.

**When the project already holds a repository the organisation brought**, stage 1's detail says plainly: _A new repository, acme/expense-approvals, is created next to acme/acme-web. acme/acme-web is not touched._ (Panel 2). With no repository in the project, it names only the new repository (Panel 3).

**Alive without a spinner.** Four signals, none of them a spinner: the **preview** taking shape, the elapsed time in a large mono figure that ticks, the **Activity** list whose first line starts _Now:_ and names what is being written ("Writing the Approvals screen"), and the line _Updated 4 seconds ago. Refreshes every 5 seconds_. The credit figure moves with the build, and each finished stage shows what it cost (`41 credits`), so the total is never a surprise.

**The preview** (Panel 19) is the main part of the page: a browser-style card with the app address, filling the main region. Before the screens start (stage 5) it says _The preview appears once the screens start (stage 5)._ While assembling it shows the app in a wireframe with the screen being written drawn dashed, an _Updating_ pill and the line _Live preview. It updates as each screen is written._ When complete it shows the finished app with a _Current_ pill. After a stop it keeps the last preview with a _Last seen_ pill and the line _The last preview before the build stopped. Not the finished app._ It is only ever a picture of the app, never a control.

**Stop build** is a secondary `Button` at the head of the page while the build is queued, running or stalled. It asks once (Panel 20): _The build stops at the end of the stage it is on. The stages already finished and what they cost are kept. You can pick it up again from the repositories list._

**Check-in at 80%** (Panel 20). When the meter reaches 80% the page pauses at the next stage boundary and shows a callout: _The build is at 80% of its budget._ with **Keep building** (primary) and **Finish up** (secondary, skips the remaining stages and deploys what exists now). The meter shows a _Near limit_ pill from this point.

**State by state**

| State                   | What changes                                                                                                                                                                                                                       | Panel |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Queued                  | Every marker waiting, elapsed starts, credit 0, title _Getting your internal tool ready to build_                                                                                                                                  | 1     |
| Running                 | Done markers up to the active stage with their credit cost; the active stage shows live detail; the preview assembles; Activity lists what is being written                                                                        | 2, 3  |
| Stalled                 | After **3 minutes** with no stage change: state pill _Taking longer than usual_, the time bar turns to the warning fill, and a callout says what is being worked on and that credit is still being counted. It does not say failed | 4     |
| Reduced motion          | The ring does not pulse, figures update in place, and the refresh line says motion is off                                                                                                                                          | 5     |
| Completed               | All markers done, pill _Ready_, one primary action to open the app                                                                                                                                                                 | 6     |
| Leaving and coming back | The list row shows _Building · stage 4 of 7_; returning shows a calm note saying where it is now                                                                                                                                   | 7     |
| Loading                 | A skeleton of the title and five stage rows                                                                                                                                                                                        | 12    |
| Error                   | `ErrorState`: _We can’t read this build’s progress_ with a retry. It states that credit is unchanged by the error                                                                                                                  | 12    |

## 5. The stopped states (Panels 8 to 11)

Each stopped state says **why** in plain words, offers the **next action**, and shows **what was already generated and spent**. A stopped page stops refreshing and says so, and its preview keeps the last good state.

| State                                                     | Heading                                                      | Why (plain words)                                                                               | Next action                                                                                                                                                 | Made so far                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **No credit** (refused before or during the run)          | Your organisation has no credit left                         | The build stopped before a named stage because there is no credit to run it                     | **Top up credit** (a person who can), **Ask an owner to top up** (a member who cannot; it messages an owner and names the build), plus **Back to the idea** | The stages done so far and credit spent; "Nothing yet. The build was refused before it started" when refused up front |
| **Budget exhausted mid-run**                              | The budget for this build is used up                         | It stopped at a stage boundary, before the named stage, at the cap                              | **Raise the budget and continue**, **Open what was made**                                                                                                   | The partial result and the cost so far                                                                                |
| **Generation failed**                                     | Writing the screens did not finish (names the failing stage) | The generator could not finish that stage                                                       | **Try this stage again**, **Back to the idea**; the credit cost of the failed attempt is stated                                                             | Stages kept; a retry starts at the failed stage                                                                       |
| **Expired** (built on a free account, any use case; § 18) | This app has expired                                         | The app was built on a free account and the time it was kept for is up, with the exact duration | **Start again from an idea**; **Choose a plan**                                                                                                             | Not shown: the page is public (§ 18)                                                                                  |

The expired page is its own page at the app’s address, never the app, in the edge page grammar (§ 18). An app built on a paid plan or by a project member, whatever its use case, has no expired state.

## 6. The app page (Panels 13 to 16, 18)

A header band above the app, spanning the full page width with no centred column (revision 3). The band has three rows. Under it the app frame, a browser-style card with Reload and Open in a new tab, fills the rest of the window in width and height.

**Row 1.** The **use-case label** (the shipped `Pill`; persistent and unremovable: it has no close control and no menu), a link-styled disclosure **What “Internal tool” means** / **What “MVP” means** that opens one line below the row, the app name, the address as a code chip, and at the trailing edge the **reserved places**.

**Row 2 (disclosure, when open).** Internal tool: _Kept by your team and changed by asking. Only members of this project can open it unless you open it up. Built on a paid plan or by a project member, it never expires. Built on a free account, it is kept for {duration}._ MVP: _A first version to show or test an idea. Tests are not generated and the pipeline is off. It can become a planned project._

**Row 3.** On the left **Credit cost**: label, `spent / cap credits · percent`, a meter, and a source line saying where the cap comes from (_Cap set by your Pro plan, per build_ / _Cap set by the free allowance, per build_). On the right, **only on an app built on a free account**: **Expires in 23 h 41 min** with the keep-it action (**Choose a plan to keep it**) and a line on what happens at the end.

**The reserved places.** The band does not need redrawing when they are filled, because their positions are fixed here. Each is drawn only as an empty, labelled, dashed slot:

| Slot                    | Position                                     | Shown on           |
| ----------------------- | -------------------------------------------- | ------------------ |
| **Switch-to-plan slot** | place A, first at the trailing edge of row 1 | MVP only           |
| **Change-request slot** | place A (the same position)                  | Internal tool only |
| **Access slot**         | place B, immediately after place A           | Both               |

Nothing of what happens inside a slot is drawn: no menu, no states.

**State by state**

| State             | What changes                                                                                                                                                                                     | Panel |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| Internal tool     | Label, credit, change-request slot, access slot; the expiry block only when it was built on a free account (§ 18)                                                                                | 13    |
| MVP, free account | As above, plus the expiry block and keep-it action; switch-to-plan slot                                                                                                                          | 14    |
| MVP paid          | No expiry block                                                                                                                                                                                  | 14    |
| Near budget       | At **80%** of the cap the meter takes the warning fill, shows a **Near limit** pill and a line says new changes may stop at the cap                                                              | 15    |
| Budget exhausted  | The meter takes the danger fill, shows a **Limit reached** pill, and a line says the app keeps running but will not change or generate more and, on a free allowance, when it resets (00:00 UTC) | 15    |
| Loading           | The name and the credit block are skeletons, the frame says _Opening …_                                                                                                                          | 16    |
| App unreachable   | The band stays; only the frame shows `ErrorState` _We can’t reach this app right now_ with a retry, and says code and credit are unchanged                                                       | 16    |

## 7. Surface by state

| Surface        | Empty                                                                                                                          | Loading                                                                     | Error                                                                     | Other states drawn                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Progress page  | Queued: all stages waiting, preview waiting, credit 0 (Panel 1)                                                                | Skeleton title and five rows (Panel 12)                                     | `ErrorState`, can’t read progress (Panel 12)                              | Running, stalled, reduced motion, completed, failed, no credit, budget exhausted (Panels 2–10) |
| App page       | The frame before the app has drawn anything: the placeholder in the frame (Panel 13)                                           | Skeleton band and _Opening …_ frame (Panel 16)                              | App unreachable, band kept (Panel 16)                                     | Internal tool, MVP × 3, near budget, budget exhausted (Panels 13–15)                           |
| Overview entry | _Nothing built directly yet. Describe an idea to build an internal tool or an MVP._ (Panel 17)                                 | Skeleton row (Panel 17)                                                     | _Couldn’t load the builds in this project._ with **Try again** (Panel 17) | Built, building, stopped, expired (Panel 17)                                                   |
| Tombstone      | Not applicable as an empty state: it is the empty state of an expired address; drawn for an app built on a free account (§ 18) | The progress skeleton is reused while the address is resolved (Panel 12)    | The same _can’t read_ `ErrorState` is reused (Panel 12)                   | One variant, any use case (§ 18)                                                               |
| Reserved slots | Every slot is empty by design (Panel 18)                                                                                       | Not applicable: a slot has no content of its own here, so it has no loading | Not applicable: a slot has no content of its own here, so it has no error | Per-use-case presence (Panel 18)                                                               |

## 8. Primitives

`Button` (primary, secondary, ghost, danger; sizes `sm` and `md`; leading and trailing icons), `Pill` (`severity`, `status`, `tone`), `ErrorState`, `SectionLabel`, and the shipped card surface (`data-surface="card"`). Local compositions: stage list, meter, callout, band, slot, tombstone, repository row. Icons are `lucide-react`.

## 9. Token roles

Colour is `--el-*` only. Shape is the element-semantic shape tokens only.

| Element                        | Role                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Page ink, headings             | `--el-text`; captions and secondary copy `--el-text-secondary` (never muted or faint on a surface)                                                                                   |
| Cards                          | fill `--el-card`, border `--el-border`, shadow `--shadow-card`, radius `--radius-card`, padding `--spacing-card-padding`                                                             |
| Stage marker, done             | fill `--el-tint-mint`, ink `--el-text-strong`                                                                                                                                        |
| Stage marker, active           | ring `--el-accent`, centre `--el-accent`                                                                                                                                             |
| Stage marker, waiting          | ring `--el-border-strong`                                                                                                                                                            |
| Stage marker, failed / stopped | fill `--el-tint-rose` / `--el-tint-peach`, ink `--el-text-strong`                                                                                                                    |
| Stage connector                | `--el-border`                                                                                                                                                                        |
| Meters                         | track `--el-muted`; fill `--el-accent`, near budget `--el-warning`, exhausted `--el-danger`; radius `--radius-badge`                                                                 |
| Warning / info callout         | fill `--el-tint-peach` / `--el-tint-sky`, ink `--el-text-strong`, border `--el-border-soft`                                                                                          |
| Danger callout                 | fill `--el-danger-surface`, ink `--el-danger-surface-text`                                                                                                                           |
| Danger line on a surface       | `--el-danger-on-surface`                                                                                                                                                             |
| Address chip                   | fill `--el-code-bg`, ink `--el-code-text`, radius `--radius-control`                                                                                                                 |
| Disclosure link                | `--el-link`, pressed `--el-link-pressed`, height `--height-control-28`                                                                                                               |
| Disclosure body                | fill `--el-surface-soft`, ink `--el-text`                                                                                                                                            |
| Reserved slot                  | dashed border `--el-border-strong`, height `--height-control-32`, padding `--spacing-control-x-8`, radius `--radius-control`, ink `--el-text-secondary` with the name in `--el-text` |
| App frame placeholder          | fill `--el-surface`, blocks `--el-muted`                                                                                                                                             |
| List row                       | radius `--radius-control`, padding `--spacing-control-x` and `--spacing-control-y`                                                                                                   |

Added in revision 2:

| Element                               | Role                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preview pane                          | card `--el-card`; inset `--el-surface` with `--el-border-soft`; blocks `--el-muted`; the screen being written a dashed `--el-border-strong` outline; radius `--radius-control`; padding `--spacing-card-padding-12` |
| Stage credit figure, activity credits | `--el-text-secondary`, mono                                                                                                                                                                                         |
| Near limit / Limit reached pill       | `Pill` `severity="warning"` / `severity="danger"`                                                                                                                                                                   |
| Stop dialog                           | card surface, `Button` danger for **Stop build** (the one place its ink sits on a danger fill)                                                                                                                      |

## 10. Copy (en and zh)

The strings that carry meaning, in both languages. Everything else follows the same pattern.

| Key                    | en                                                                                                                                                                                                                          | zh                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| useCase.internal       | Internal tool                                                                                                                                                                                                               | 内部工具                                                                                                                                                            |
| useCase.mvp            | MVP                                                                                                                                                                                                                         | MVP                                                                                                                                                                 |
| useCase.internal.means | Kept by your team and changed by asking. Only members of this project can open it unless you open it up. Built on a paid plan or by a project member, it never expires. Built on a free account, it is kept for {duration}. | 由你的团队长期使用，通过提出需求来修改。除非你开放，否则只有本项目成员能打开。使用付费套餐或由项目成员构建时，它永不过期；使用免费账户构建时，它会保留 {duration}。 |
| useCase.mvp.means      | A first version to show or test an idea. Tests are not generated and the pipeline is off. It can become a planned project.                                                                                                  | 用来展示或验证想法的第一个版本。不生成测试，流水线关闭。可以转为有计划的项目。                                                                                      |
| stopped.noCredit.title | Your organisation has no credit left                                                                                                                                                                                        | 你的组织已没有额度                                                                                                                                                  |
| stopped.budget.title   | The budget for this build is used up                                                                                                                                                                                        | 本次构建的预算已用完                                                                                                                                                |
| stopped.failed.title   | Writing the screens did not finish                                                                                                                                                                                          | 屏幕页面没有写完                                                                                                                                                    |
| stopped.expired.title  | This app has expired                                                                                                                                                                                                        | 这个应用已过期                                                                                                                                                      |
| credit.label           | Credit cost                                                                                                                                                                                                                 | 额度消耗                                                                                                                                                            |
| credit.value           | {spent} / {cap} credits                                                                                                                                                                                                     | {spent} / {cap} 额度                                                                                                                                                |
| expiry.label           | Expires in {time}                                                                                                                                                                                                           | 将在 {time} 后过期                                                                                                                                                  |
| expiry.keep.free       | Choose a plan to keep it                                                                                                                                                                                                    | 选择套餐以保留                                                                                                                                                      |
| progress.title.running | Building your {useCase}                                                                                                                                                                                                     | 正在构建你的{useCase}                                                                                                                                               |
| progress.stage.1       | New repository created in Motir and added to the project                                                                                                                                                                    | 已在 Motir 创建新仓库并加入项目                                                                                                                                     |
| progress.stage.2       | Starter copied                                                                                                                                                                                                              | 已复制起始模板                                                                                                                                                      |
| progress.stage.3       | Pipeline left off                                                                                                                                                                                                           | 流水线保持关闭                                                                                                                                                      |
| progress.stage.4       | Entities and schema                                                                                                                                                                                                         | 实体和数据结构                                                                                                                                                      |
| progress.stage.5       | Screens                                                                                                                                                                                                                     | 屏幕页面                                                                                                                                                            |
| progress.stage.6       | Domain logic and AI-backed actions                                                                                                                                                                                          | 业务逻辑和 AI 操作                                                                                                                                                  |
| progress.stage.7       | Deploy to motir.site                                                                                                                                                                                                        | 部署到 motir.site                                                                                                                                                   |
| progress.existingRepo  | A new repository, {new}, is created next to {existing}. {existing} is not touched.                                                                                                                                          | 在 {existing} 旁边新建仓库 {new}，{existing} 不会被改动。                                                                                                           |
| progress.leave         | You can leave this page. The build keeps going, and you will find it in the project’s repositories list.                                                                                                                    | 你可以离开此页，构建会继续，之后可在项目的仓库列表中找到。                                                                                                          |
| cta.confirm            | Build it directly                                                                                                                                                                                                           | 直接构建                                                                                                                                                            |
| cta.open.internal      | Open internal tool                                                                                                                                                                                                          | 打开内部工具                                                                                                                                                        |
| cta.open.mvp           | Open MVP                                                                                                                                                                                                                    | 打开 MVP                                                                                                                                                            |

Added in revision 2:

| Key                | en                                                                                                                                                              | zh                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| cta.stop           | Stop build                                                                                                                                                      | 停止构建                                                                         |
| stop.confirm       | The build stops at the end of the stage it is on. The stages already finished and what they cost are kept. You can pick it up again from the repositories list. | 构建会在当前阶段结束后停止。已完成的阶段及其消耗会保留。之后可在仓库列表中继续。 |
| checkin.title      | The build is at 80% of its budget                                                                                                                               | 构建已用掉 80% 的预算                                                            |
| checkin.keep       | Keep building                                                                                                                                                   | 继续构建                                                                         |
| checkin.finish     | Finish up                                                                                                                                                       | 收尾                                                                             |
| stopped.member.cta | Ask an owner to top up                                                                                                                                          | 请所有者充值                                                                     |
| meter.near         | Near limit                                                                                                                                                      | 接近上限                                                                         |
| meter.out          | Limit reached                                                                                                                                                   | 已达上限                                                                         |
| preview.label      | Preview                                                                                                                                                         | 预览                                                                             |
| preview.waiting    | The preview appears once the screens start (stage 5).                                                                                                           | 屏幕页面开始生成后（第 5 阶段）会显示预览。                                      |

## 11. Accessibility

- The use-case label is text in a pill, not colour: it reads _Internal tool_ or _MVP_ to a screen reader. The disclosure button has `aria-expanded`.
- Every meter is `role="progressbar"` with `aria-valuemin`, `aria-valuemax`, `aria-valuenow` and a label that says the figures; the figures are also printed.
- Stage markers are `role="img"` with a label (_Done_, _In progress_, _Waiting_, _Failed_, _Stopped_). The list is an ordered list named _Build stages_; the active stage has `aria-current="step"`.
- State changes are announced politely (`role="status"`); a failure uses `role="alert"`. The progress page does not move focus when it polls.
- Under `prefers-reduced-motion` nothing pulses, spins or counts up; the refresh line says so.
- Every interactive control meets the shipped control heights; the reserved slots are not focusable until a design fills them.
- Ink on every surface is `--el-text`, `--el-text-secondary` or `--el-text-strong`; danger text on a surface is `--el-danger-on-surface`.

## 12. Page state after a mutation

Retry, top up, raise the budget, keep-it and start-again all change the build or its credit. After each, the page refetches the build and its credit and re-renders in the state the server answers; it does not assume success. A retry returns to the running state with the stage that failed active. Leaving the page never ends the build.

## 13. Out of scope here

The choice screen itself; the entity and screen list of an MVP and the control that switches it to a plan (the switch-to-plan slot is placed, its states are not drawn); the change-request entry's states and the access setting's states (their slots are placed, their contents are not drawn); the generated app's own screens; the credit refusal's mechanics, the budget's limits and the member gate's own screens; hosting internals and addresses.

## 14. What comparable builders do, and what this design takes and leaves

Read before the revision (Base44, Lovable, Bolt, Replit; public documentation, December 2026). The documentation says little about generation screens, so this is only what the pages state.

| Finding                                                                                                                                                                                 | Source                                                                                                                                                            | What this design does with it                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The build is watched as the app taking shape in a preview next to a chat: _Watch your app appear in the preview window as Base44 works_; _you can watch it take shape as Lovable works_ | [Base44 quick start](https://docs.base44.com/Getting-Started/Quick-start-guide), [Lovable getting started](https://docs.lovable.dev/introduction/getting-started) | **Takes it.** A live preview sits at the top of the progress page (Panel 19). Motir keeps its stage list because the build has named stages, but the preview is what makes the page read as alive |
| Credit cost is visible per message: a _Credits used_ entry under each reply                                                                                                             | [Lovable credits and usage](https://docs.lovable.dev/introduction/credits-and-usage), [Base44 credits](https://docs.base44.com/Account-and-billing/Credits)       | **Takes it.** Each finished stage and each activity line shows its credit cost                                                                                                                    |
| A credit check-in pauses a build with **Continue** / **Finish up** at a set level                                                                                                       | Lovable credits and usage                                                                                                                                         | **Takes it.** The 80% check-in with **Keep building** / **Finish up** (Panel 20)                                                                                                                  |
| Stopping is possible mid-run, and a stop before any change is not charged                                                                                                               | the two pages above                                                                                                                                               | **Takes the control, not the billing claim.** **Stop build** is drawn; what a stop costs is for the credit rules to say, so the dialog states only that finished stages and their cost are kept   |
| Usage labels _Near limit_ and _Limit reached_; a member who cannot spend is shown a request path (Lovable: _Send a ping_ to owners)                                                     | [Base44 credits](https://docs.base44.com/Account-and-billing/Credits), [Lovable out of credits](https://docs.lovable.dev/introduction/out-of-credits)             | **Takes it.** _Near limit_ / _Limit reached_ pills on the meter; **Ask an owner to top up** for a member (Panel 8)                                                                                |
| Free allowances reset at a fixed time (Lovable 00:00 UTC, Base44 midnight in the workspace time zone)                                                                                   | the pages above                                                                                                                                                   | **Takes it for allowances only.** The free and not-signed-in states say when the allowance resets; a build's own budget does not reset                                                            |
| A plan or approval step before building (Lovable Plan mode: Approve, Skip, Comment; Replit: Accept tasks, Revise plan)                                                                  | [Lovable plan mode](https://docs.lovable.dev/features/plan-mode), [Replit Agent](https://docs.replit.com/replitai/agent)                                          | **Leaves it.** Build directly is the no-plan path by definition; the plan path is the choice screen's other branch                                                                                |
| A publish control at the top of the editor, with visibility and address in a panel                                                                                                      | Base44 and Lovable pages above                                                                                                                                    | **Leaves it to the access slot.** The access setting's contents are drawn elsewhere; its place B in the band is fixed here                                                                        |
| Free apps carry a vendor badge ("Edit with Base44")                                                                                                                                     | Base44 credits                                                                                                                                                    | **Leaves it.** No badge is added to a generated app                                                                                                                                               |
| No page describes an expiring app, a stall state or a tombstone                                                                                                                         | all                                                                                                                                                               | These states are Motir's own and follow the product rules, not a reference                                                                                                                        |

Not found in any page read: a stage checklist, a live log, an elapsed-time target. The stage list, activity list and time bar are therefore the part of the page that does not come from a comparable builder. Bolt's pages read did not cover generation or limits.

## 15. A build-directly project's own navigation and settings, and the conversion notice

Design card MOTIR-13096. Asset: [`build-directly-project-and-conversion.mock.html`](./build-directly-project-and-conversion.mock.html), a new full mock (23 panels, cited below as **Panel N**), rendered with `renderMock` from the shipped parts (`Sidebar`, `Button`, `Card`, the `Modal` body and footer, `SettingsSidebarHeader`) on the default axes (`warm-editorial` · `motir` · `motir`, light). It does not redraw the progress page or the app page of §§ 4 to 6; it is a new surface beside them, not a delta of nothing.

**Design system.** `package.json` depends on `@motir/design-system` and `app/globals.css` imports its `theme.css`: Motir Design. Every colour is an `--el-*` token and every shape a shape token; no raw value is drawn.

### 15.1 Where each behaviour comes from

| Behaviour drawn                                                                                  | Requirement line                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Navigation without project-management, planning or Code items                                    | Epic MOTIR-8357 and the build-directly project story: the navigation has no project-management or planning menu items                |
| Settings hold only the settings for building directly; no repository list, no repository card    | The same story: project settings hold only build-directly settings                                                                   |
| The one Motir repository is never presented                                                      | The same story: its one Motir repository is never shown to the person                                                                |
| The notice with confirm, cancel and error with retry; one-way; the app, code and repository stay | The conversion story and the decision record: changing to a regular project shows what changes first, cancelling leaves it as it was |

### 15.2 Elements (each named once)

| Element                                | What it is                                                                                                                                                                                                              | Panels            |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **Build-directly navigation**          | The shipped signed-in rail (`Sidebar`) with the build-directly row set: one primary row and one bottom row                                                                                                              | 1 to 3, 15        |
| **App nav row**                        | The primary section's only row; lucide `Hammer` (used by no other primary row); label **Build**; leads to the build page: the live progress page while the app is built, then the app page, both as drawn in §§ 4 and 6 | 1 to 3, 15        |
| **Settings nav row**                   | The shipped bottom-section row (`Settings`), last in the rail; deep-links into project settings; absent inside the settings area                                                                                        | 1 to 3, 15        |
| **Build-directly settings rail entry** | The registry-driven settings rail's only row, in the **General** group alone, active; lucide `Layers` (used by no other settings row); label **Project type**                                                           | 4, 5, 16          |
| **Build-directly settings room**       | The shipped room grammar: `max-w-[46rem]` column, serif `h1` and one-line lede                                                                                                                                          | 6, 17             |
| **Conversion card**                    | The room's only `Card`: serif heading, the one-way line, the control                                                                                                                                                    | 6, 17             |
| **Change-to-regular control**          | A secondary `Button` in the card; opens the notice                                                                                                                                                                      | 6, 17             |
| **Conversion notice**                  | The shipped modal (`data-surface="modal"`, `Modal.Body`, `Modal.Footer`), centred over the room it opened from                                                                                                          | 7 to 12, 18 to 23 |
| **Notice title**                       | Serif title of the modal, announced as its dialog name                                                                                                                                                                  | 7, 18             |
| **Consequence list**                   | Five bullets (see 15.4)                                                                                                                                                                                                 | 7 to 9, 12        |
| **Cancel control**                     | Ghost `Button`, footer; disabled while pending                                                                                                                                                                          | 7 to 9            |
| **Confirm control**                    | Primary `Button` **Change to a regular project**; `loading` while pending                                                                                                                                               | 7, 8              |
| **Try again control**                  | Secondary `Button` in the error footer, replacing Confirm                                                                                                                                                               | 9                 |
| **Conversion done line**               | Serif line with a success glyph that replaces the body                                                                                                                                                                  | 10                |
| **Go to project settings control**     | The one primary `Button` of the done state; closes the notice into the regular project's settings                                                                                                                       | 10                |

### 15.3 Build-directly navigation, and what is absent

The primary section holds the **App nav row** alone; the bottom section holds the shipped **Settings nav row**. The following fifteen shipped rows are ABSENT, named here and not drawn (Panel 13 lists them with their routes): **Workbench, Work Items (Issues), Pages, Ready, Runs, My agents, Boards, Roadmap, Plans, Backlog, Dashboard, Triage, Reports, Approval records, Code (labelled Codebase on the rail)**. Absent means filtered out, following the rail's own rule that nothing marks a gap: no gap, no disabled row, no empty heading and no separator is left where a row was. (The Resume-onboarding row is a state, not a project-management row, and is not drawn.) The Code room, its repository list and its repository card are never drawn anywhere for a build-directly project: its one Motir repository is never presented to the person.

Collapsed (Panel 2): the same single primary row as a glyph with its label announced (`aria-label`, and the shipped tooltip), the Settings row packed out, the footer toggle as shipped. Narrow viewport (Panel 3): the shipped drawer chrome (header strip with the project name and close, the same rows). Inside the settings area (Panels 4, 5): the shipped area swap: `SettingsSidebarHeader` (back link, project identity, **Project settings** eyebrow) over the registry-driven rail; no Settings row, and no empty group heading, because the one group holds its one row.

### 15.4 The settings room and the notice

A build-directly project's settings hold **only** the Project type room. The regular project settings rooms (every General, Access, Work and Automation row of `lib/settings/projectSettingsNav.ts`) and the hosted-apps room a regular project carries are **not shown** in a build-directly project. The regular project's navigation and settings are a reference panel (Panel 14), named and not redrawn.

The notice's **Consequence list**, in order: the regular navigation that appears; the regular project settings that appear; what the build-directly setup (its navigation and its settings) gives up; that the change cannot be undone; that the app, its code and its repository stay as they are. The notice composes the shipped modal; focus lands in the notice, the title is the dialog name, Escape equals Cancel, and the scrim click is Cancel. While pending the notice cannot be dismissed (no close button, Cancel disabled, Escape and scrim inert). On error the project stays a build-directly project and Cancel is available again. Done replaces the body; its one control closes the notice into the regular project's settings, where the build-directly navigation and room no longer exist.

### 15.5 Surface by state

| Surface                      | Default                           | Pending                              | Error with retry            | Done                                             | Cancelled / closed           | Narrow viewport                        |
| ---------------------------- | --------------------------------- | ------------------------------------ | --------------------------- | ------------------------------------------------ | ---------------------------- | -------------------------------------- |
| Build-directly navigation    | Panel 1 (expanded), 2 (collapsed) | Unchanged under the notice (Panel 8) | Unchanged (Panel 9)         | Gone: the regular navigation ships (Panel 14)    | Unchanged (Panel 11)         | Drawer, Panel 3                        |
| Settings rail                | Panel 4, 5                        | Unchanged (Panel 8)                  | Unchanged (Panel 9)         | Gone: the regular settings rail ships (Panel 14) | Unchanged (Panel 11)         | Panel 12 (rail hidden behind the menu) |
| Build-directly settings room | Panel 6                           | Behind the notice (Panel 8)          | Behind the notice (Panel 9) | Gone (Panel 14)                                  | Exactly as it was (Panel 11) | Panel 12                               |
| Conversion notice            | Panel 7                           | Panel 8                              | Panel 9                     | Panel 10                                         | Closed (Panel 11)            | Panel 12                               |

### 15.6 Copy (en and zh)

| Element                    | en                                                                                                                              | zh                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| App nav row                | Build                                                                                                                           | 构建                                                                               |
| Settings nav row           | Settings                                                                                                                        | 设置                                                                               |
| Group · rail entry         | General · Project type                                                                                                          | 常规 · 项目类型                                                                    |
| Room title                 | Project type                                                                                                                    | 项目类型                                                                           |
| Room lede                  | This project is built and changed from your idea. Here you can change it to a regular project.                                  | 这个项目根据你的想法构建和修改。你可以在这里把它改为常规项目。                     |
| Conversion card heading    | Change to a regular project                                                                                                     | 改为常规项目                                                                       |
| Conversion card line       | A regular project has the full project navigation and settings. The change is one-way: a regular project can’t be changed back. | 常规项目拥有完整的项目导航和设置。此更改是单向的：常规项目无法再改回直接构建项目。 |
| Change-to-regular control  | Change to a regular project                                                                                                     | 改为常规项目                                                                       |
| Notice title               | Change to a regular project?                                                                                                    | 改为常规项目？                                                                     |
| Notice lede                | Here is what changes when you confirm.                                                                                          | 确认后会发生以下变化。                                                             |
| Consequence 1              | The regular project navigation appears: work items, boards, plans, backlog, reports and the rest.                               | 将出现常规项目导航：工作项、面板、计划、待办列表、报表等。                         |
| Consequence 2              | The regular project settings appear: access, workflow, automation and the rest.                                                 | 将出现常规项目设置：访问权限、工作流、自动化等。                                   |
| Consequence 3              | The build-directly navigation and these settings go away.                                                                       | 直接构建的导航和这些设置将不再出现。                                               |
| Consequence 4              | This can’t be undone. A regular project can’t be changed back into a build-directly project.                                    | 此操作无法撤销。常规项目无法再改回直接构建项目。                                   |
| Consequence 5              | Your app, its code and its repository stay exactly as they are.                                                                 | 你的应用、它的代码和它的仓库保持原样。                                             |
| Cancel · Confirm · pending | Cancel · Change to a regular project · Changing…                                                                                | 取消 · 改为常规项目 · 正在更改…                                                    |
| Error line · Try again     | We couldn’t save the change. Nothing has changed. · Try again                                                                   | 我们未能保存此更改。没有任何内容发生变化。 · 重试                                  |
| Done line · control        | This project is now a regular project. · Go to project settings                                                                 | 这个项目现在是常规项目。 · 前往项目设置                                            |

No tag, badge, chip or label marks a recommendation anywhere, no internal tool or MVP choice is drawn, and the word “Prototype” (原型) appears in neither language.

### 15.7 Accessibility contract

The notice is a modal dialog: focus is trapped in it, the title names it, Cancel is reachable by keyboard, Escape and the close button equal Cancel (inert while pending). Pending sets `aria-busy` on Confirm and disables Cancel. The error line is `role="alert"` and its meaning is carried by the words and a glyph, not colour alone. Every rail row announces its label (a collapsed glyph keeps `aria-label`); the active row carries `aria-current="page"`. Transitions respect `prefers-reduced-motion` as the shipped modal and rail do. Inks follow the area's contrast rules: body copy on `--el-text` and `--el-text-secondary` only.

### 15.8 Decisions made where the card left the shape open

- The settings rail's one row sits in the **General** group (registry order puts it with the general settings); the group heading is kept because it is not empty.
- The glyphs are `Hammer` and `Layers`, each unused by any other row of its rail.
- The notice's scrim click is Cancel, matching the shipped modal; the done state offers a close button as well as its control.
- This section builds on the published design commit of §§ 0 to 14 (the progress and app page), which is not on `main`; this branch carries it.
- **Revision after review.** The entry and room were first labelled **Build directly**. That read as an odd menu item to a person whose project is already a build-directly project, who has no other kind to compare it with. The label is now **Project type** (项目类型): it names what the room is for, and its only content is the change to a regular project. The element is still the Build-directly settings rail entry and room; only the drawn label, the room title and the lede changed, and the consequence list no longer names the entry.
- **Second revision after review.** The App nav row was first labelled **Your app**, which promised the app itself. Its destination is the build page of §§ 4 and 6: it shows the live build progress, and the finished app opens from it. The row is now labelled **Build** (构建), and the placeholder page behind it says so. The element keeps its name, the App nav row.

## 16. The app's own surface in the project, and the built app's page reduced to the running app

Asset: [`build-directly-app-surface.mock.html`](./build-directly-app-surface.mock.html), a new mock (20 panels: 1 to 14 in English, 15 to 20 in Chinese; cited below as **Panel N**), rendered with `renderMock` from the shipped parts (`Button`, `Card`, `Pill`, `EmptyState`, `ErrorState`, `Spinner`) on the default axes (`warm-editorial` · `motir` · `motir`, light). It is a new surface beside §§ 4 to 6 and 15, not a delta of nothing, and it redraws none of the design system's primitives.

**The change in one line.** The built app's page is the running app for the person to use and carries none of the app-change controls. Every control for understanding and changing the app is reached from the project that owns it, in a build-directly project, on one **app's own surface**. A regular project can host apps too (it plans first, then Motir builds), but what its app needs beyond **Open app** is not settled, so this section draws nothing new for it. The band of § 6 (credit cost and expiry; its use-case label is dropped, because the product no longer has that concept) moves there unchanged in wording and states, and the three reserved slots of § 6 become three named places. The conversation for changing the app lives on the build page, not on this surface, and is not drawn here.

**Design system.** `package.json` depends on `@motir/design-system` and `app/globals.css` imports its `theme.css`: Motir Design. Every colour is an `--el-*` token and every shape an element-semantic shape token; no raw value is drawn. The surface decides no expiry value, no cap and no credit figure: it shows what the expiry rule and the recorded gateway debit return, in the wording and states of §§ 6 and 10. The figures in the mock (212 / 600, 300 cap, 23 h 41 min, 6 days 4 h, 80%) are the ones § 1 already uses to make the states visible.

### 16.1 Address, helper and registry place

| Decision               | Fixed here                                                                                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Address                | One route, the same in both project kinds: `/settings/project/app/{appId}`. It is a project settings room.                                                                                                                                                                          |
| The one helper         | `projectAppSurfaceHref(appId)`. Every entry (the App settings rail entry, the command palette) calls it; no entry writes the address by hand.                                                                                                                                       |
| Registry entry         | One entry in the project settings registry (`lib/settings/projectSettingsNav.ts`), id `app`, group General, icon `AppWindow`, label **App**. The registry's totality test pairs the page with exactly this entry, so the rail, the command palette and the destination guard agree. |
| Where the entry shows  | In a build-directly project the rail row shows (Panel 2) and opens the project's one app. A regular project gets no entry from this design: its Apps room row keeps **Open app** alone (Panel 1).                                                                                   |
| Direct address, no app | An address for an app this project does not own answers the shipped settings not-found state (Panel 10); the settings area layout guards the page and no surface or place is drawn.                                                                                                 |

### 16.2 Elements (each named once)

| Element                             | What it is                                                                                                                                                                                               | Panels                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| **App's own surface**               | The settings room: a serif `h1` holding the app's name, the **App surface header** card, then, in a build-directly project only, the three places. Labelled region _App details_ around the header card. | 3 to 12, 15 to 20          |
| **App surface header**              | The card under the name: the Credit block and, where the app has one, the Expiry block                                                                                                                   | 3 to 9, 12, 15 to 20       |
| **Credit block**                    | Label, `spent / cap credits · percent`, the meter, the source line, and the near-budget and exhausted lines                                                                                              | 3 to 9, 12, 15 to 20       |
| **Expiry block**                    | Drawn only for an app that has one: the expiry line, a line on what happens at the end and the keep-it action                                                                                            | 4, 5, 7, 12, 15, 19        |
| **Structure-panel place**           | The first place (main column, first). Empty and labelled, on a build-directly project only                                                                                                               | 3 to 8, 11, 12, 15 to 20   |
| **Switch-to-plan place**            | The second place (side column, first). Empty and labelled, on a build-directly project only                                                                                                              | 3 to 8, 11, 12, 15 to 20   |
| **Access place**                    | The third place (side column, second). Empty and labelled, on a build-directly project only                                                                                                              | 3 to 8, 11, 12, 15 to 20   |
| **Expired pill**                    | The word **Expired** in a quiet `Pill` beside the app's name, on a build record that carries its expired status (§ 21)                                                                                   | § 21 Panels 1, 3, 6, 8     |
| **App surface expired block**       | The card that replaces the App surface header on an expired record: heading, the moment it expired, the sentence with how long it was kept, the no-way-back line and the two actions (§ 21)              | § 21 Panels 1 to 4, 6 to 8 |
| **App surface loading skeleton**    | Skeleton name and credit block, three skeleton places, and a status line                                                                                                                                 | 8, 18                      |
| **App surface read error**          | The shipped `ErrorState` with its reason and **Try again** in the surface body, name kept                                                                                                                | 9, 18                      |
| **App surface not-found state**     | The shipped settings not-found `EmptyState` with **Back to project settings**                                                                                                                            | 10, 18                     |
| **App settings rail entry**         | The **App** row of the project settings rail in a build-directly project, beside **Project type**                                                                                                        | 2, 16                      |
| **App nav row**                     | Unchanged: the build-directly navigation's primary row (**Build**), which still opens the built app's page                                                                                               | 2, 16                      |
| **Built app's page**                | The page frame (a breadcrumb line) and the app frame, nothing else                                                                                                                                       | 1, 12 to 14, 17, 20        |
| **App frame**                       | The browser-style card with the app's address, **Reload** and **Open in a new tab**, holding the running app                                                                                             | 12 to 14, 17, 20           |
| **App frame opening state**         | The frame saying it is opening the app, with the app's blocks as placeholders                                                                                                                            | 14, 17                     |
| **App frame app-unreachable state** | The shipped `ErrorState` with **Try again** in the frame; nothing above the frame                                                                                                                        | 14, 17                     |

### 16.3 The three places: positions

**Build-directly project only.** The three places, like the surface, are drawn for a build-directly project (Panels 3 to 12). A regular project can host apps too, but what its app needs beyond **Open app** is not settled, so nothing is drawn for it here.

The surface is one column of the settings room, wide enough for a two-column grid. The places sit **under the App surface header**, in a grid with the main column twice the width of the side column, in reading order 1, 2, 3 (Panel 11); the structure place spans both rows. The conversation for changing the app is not on this surface: it lives on the build page and is drawn by its own design:

| #   | Place                     | Position                        | Drawn as                                                     |
| --- | ------------------------- | ------------------------------- | ------------------------------------------------------------ |
| 1   | **Structure-panel place** | main column, spanning both rows | Empty region, dashed `--el-border-strong`, tall (min 15 rem) |
| 2   | **Switch-to-plan place**  | side column, first row          | Empty region, dashed (min 7 rem)                             |
| 3   | **Access place**          | side column, second row         | Empty region, dashed (min 7 rem)                             |

Each place is a labelled region (`role="region"` named for the place) with nothing inside: no control, no menu, no state of its own, and not focusable. At a narrow width the places stack in the same order, 1 to 3 (Panels 11, 12). Which place holds what, and each place's own states, are drawn by the designs that claim the place by its name; nothing is drawn on the built app's page for any of them.

### 16.4 The two entries

**A regular project (Panel 1).** The Apps room's App row keeps its one control, **Open app** (formerly **Open app page**), which opens the built app's page; its accessible name carries the app's name (_Open app for Expense approvals_). No **Manage app** control or other entry is added, and nothing else of the room changes.

**A build-directly project (Panel 2).** The project settings rail holds two rows in one **General** group, in this order: **Project type**, then **App** (the App settings rail entry, lucide `AppWindow`). The App row opens the app's own surface; the **App nav row** (**Build**) is unchanged and opens the build page and then the built app's page, as § 15 fixes. The rail has no Apps row in a build-directly project, so **App** and **Apps** are never in one rail.

### 16.5 The built app's page, reduced

Panels 13 and 14. The page frame (a breadcrumb line reading **Project · Build**) and the app frame, and nothing else. Gone from § 6: the header band (no use-case label, no disclosure, no app name, no address chip), the credit block, the expiry block, the reserved slots and any place. No control or link leads to any of the three places. The app frame keeps the app's address, **Reload** and **Open in a new tab**. States: running (Panel 13), opening (_Opening expense-approvals.motir.site…_ with a status line, the band removed), and app unreachable (the shipped `ErrorState`, **Try again**, nothing above the frame; Panel 14). Narrow viewport: Panel 12.

### 16.6 Surface by state

| Element                      | Populated                              | Starting                      | Near budget                   | Budget exhausted                | Loading                  | Read error                | Not found | Narrow                          | Expired (§ 21)                                           | Chinese                |
| ---------------------------- | -------------------------------------- | ----------------------------- | ----------------------------- | ------------------------------- | ------------------------ | ------------------------- | --------- | ------------------------------- | -------------------------------------------------------- | ---------------------- |
| App's own surface            | Panels 3, 4, 5                         | Panel 6                       | Panel 7                       | Panel 7                         | Panel 8                  | Panel 9                   | Not drawn | Panel 12                        | § 21 Panels 1 to 4                                       | Panels 15 to 20        |
| App surface header           | Drawn                                  | Drawn, credit and status line | Drawn                         | Drawn                           | Skeleton                 | Name kept, card not drawn | Not drawn | Drawn, one column               | Not drawn                                                | Drawn                  |
| Credit block                 | Meter in `--el-accent`                 | Drawn                         | Warning fill, Near limit pill | Danger fill, Limit reached pill | Skeleton                 | Not drawn                 | Not drawn | Unchanged                       | Not drawn                                                | Drawn                  |
| Expiry block                 | Only on an app built on a free account | Not drawn                     | Only where the app has one    | Only where the app has one      | Not drawn                | Not drawn                 | Not drawn | Stacked under the credit block  | Not drawn                                                | Drawn where it applies |
| Structure-panel place        | Empty, labelled                        | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, first                  | Not drawn                                                | Empty, labelled        |
| Switch-to-plan place         | Empty, labelled                        | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, second                 | Not drawn                                                | Empty, labelled        |
| Access place                 | Empty, labelled                        | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, third                  | Not drawn                                                | Empty, labelled        |
| App surface loading skeleton | Not drawn                              | Not drawn                     | Not drawn                     | Not drawn                       | Drawn with a status line | Not drawn                 | Not drawn | Drawn                           | Drawn first, as for any record                           | Drawn                  |
| App surface read error       | Not drawn                              | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Drawn with Try again      | Not drawn | Not drawn                       | Drawn when the read fails                                | Drawn                  |
| App surface not-found state  | Not drawn                              | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Not drawn                 | Drawn     | Not drawn                       | Not drawn                                                | Drawn                  |
| App settings rail entry      | Active                                 | Active                        | Active                        | Active                          | Active                   | Active                    | Not drawn | Behind the menu                 | Active                                                   | 应用                   |
| Built app's page (app frame) | Panel 13                               | Panel 14, opening             | Panel 13                      | Panel 13                        | Panel 14, opening        | Panel 14, unreachable     | Not drawn | Panel 12                        | Not reached: the address answers the expired page (§ 18) | Panel 17               |
| Expired pill                 | Not drawn                              | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Not drawn                 | Not drawn | Beside the name, wraps under it | Drawn                                                    | 已过期                 |
| App surface expired block    | Not drawn                              | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Not drawn                 | Not drawn | One column, actions wrap        | Drawn                                                    | Drawn                  |

### 16.7 Copy (en and zh)

The strings that carry meaning. Everything else follows the same pattern. The words and states of the band are those of § 10, moved with it.

| Element                                                                      | en                                                                                                                                                                 | zh                                                                                                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Starting line                                                                | The app is still being set up.                                                                                                                                     | 应用仍在设置中。                                                                                     |
| Region name                                                                  | App details                                                                                                                                                        | 应用详情                                                                                             |
| Credit label · value                                                         | Credit cost · {spent} / {cap} credits                                                                                                                              | 额度消耗 · {spent} / {cap} 额度                                                                      |
| Credit source, Pro                                                           | Cap set by your Pro plan, per build.                                                                                                                               | 上限由你的 Pro 套餐设定，按每次构建计。                                                              |
| Credit source, free                                                          | Cap set by the free allowance, per build.                                                                                                                          | 上限由免费额度设定，按每次构建计。                                                                   |
| Near limit · line                                                            | Near limit · 80% of the budget is used. New changes may stop at the cap.                                                                                           | 接近上限 · 预算已用掉 80%。新的修改可能会在达到上限时停止。                                          |
| Limit reached · line (allowance)                                             | Limit reached · The budget is used up. The app keeps running. It will not change or generate more until the budget is raised or the allowance resets at 00:00 UTC. | 已达上限 · 预算已用完。应用仍会继续运行，但在预算提高或额度于 00:00 UTC 重置之前，不会再修改或生成。 |
| Limit reached · line (plan)                                                  | The budget is used up. The app keeps running. It will not change or generate more until the budget is raised.                                                      | 预算已用完。应用仍会继续运行，但在预算提高之前，不会再修改或生成。                                   |
| Expiry, free                                                                 | Expires in 6 days 4 h · Choose a plan to keep it. It is taken down when the time is up. · Choose a plan to keep it                                                 | 将在 6 天 4 小时后过期 · 选择套餐以保留。时间到后将被下线。 · 选择套餐以保留                         |
| Expired pill                                                                 | Expired                                                                                                                                                            | 已过期                                                                                               |
| Expired heading (§ 18.5 `expired.heading`)                                   | This app has expired                                                                                                                                               | 这个应用已过期                                                                                       |
| Expired moment                                                               | Expired on {date}                                                                                                                                                  | 已于 {date} 过期                                                                                     |
| Expired sentence                                                             | This app was built on a free account and was kept for {duration}. That time is up, and the app is no longer served at its address.                                 | 这个应用由免费账户构建，保留了 {duration}。保留时间已到，它的地址不再提供这个应用。                  |
| Expired duration (§ 18.5 `expired.duration.days` · `expired.duration.hours`) | 1 day / {n} days · 1 hour / {n} hours                                                                                                                              | {n} 天 · {n} 小时                                                                                    |
| Expired, no way back                                                         | An expired app cannot be brought back. Apps built on a paid plan do not expire.                                                                                    | 已过期的应用无法恢复。使用付费套餐构建的应用不会过期。                                               |
| Expired actions (§ 18.5 `expired.startAgain` · `expired.choosePlan`)         | Start again from an idea · Choose a plan                                                                                                                           | 从一个想法重新开始 · 选择套餐                                                                        |
| Place names                                                                  | Structure-panel place · Switch-to-plan place · Access place                                                                                                        | 结构面板位 · 切换到计划位 · 访问设置位                                                               |
| Place positions                                                              | main column, spanning both rows · side column, first · side column, second                                                                                         | 主栏，跨两行 · 侧栏，第一个 · 侧栏，第二个                                                           |
| Loading status                                                               | Loading the app…                                                                                                                                                   | 正在加载应用…                                                                                        |
| Read error · body · retry                                                    | We couldn’t load this app · Nothing was changed. Try again in a moment. · Try again                                                                                | 无法加载这个应用 · 没有任何改动。请稍后再试。 · 重试                                                 |
| Not found · body · back                                                      | Page not found · This settings page is not available for this project. · Back to project settings                                                                  | 找不到页面 · 此项目没有这个设置页。 · 返回项目设置                                                   |
| Back link                                                                    | Apps                                                                                                                                                               | 应用                                                                                                 |
| Open app control · name                                                      | Open app · Open app for {name}                                                                                                                                     | 打开应用 · 打开{name}应用                                                                            |
| App settings rail entry                                                      | App (group General, after Project type)                                                                                                                            | 应用（常规组，位于项目类型之后）                                                                     |
| Built app's page breadcrumb                                                  | Project · Build                                                                                                                                                    | 项目 · 构建                                                                                          |
| App frame controls                                                           | Reload · Open in a new tab                                                                                                                                         | 重新加载 · 在新标签页打开                                                                            |
| App frame region name                                                        | The app, in its own frame                                                                                                                                          | 应用，位于它自己的框架中                                                                             |
| App frame placeholder                                                        | The app runs here, in its own frame, at the full width and height of the page. Its screens are not drawn in this design.                                           | 应用在这里的独立框架中运行，占满页面的宽度和高度。本设计不绘制应用自己的界面。                       |
| App frame opening                                                            | Opening {address}…                                                                                                                                                 | 正在打开 {address}…                                                                                  |
| App frame unreachable                                                        | We can’t reach this app right now · The app did not answer at {address}. Its code and your credit are unchanged. Try again in a moment. · Try again                | 暂时无法访问这个应用 · 应用在 {address} 没有响应。它的代码和你的额度都没有变化。请稍后再试。 · 重试  |

No drawn string, in English or Chinese, names the place the code is kept or the word for an early build, and the surface names no kind of app and asks the person to choose nothing about one.

### 16.8 Token roles

| Element                    | Role                                                                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page ink, name             | `--el-text`; captions, source lines and place sub-labels `--el-text-secondary` (never muted or faint on a surface)                                                      |
| App surface header         | card fill `--el-card`, border `--el-border`, shadow `--shadow-card`, radius `--radius-card`                                                                             |
| Credit meter               | track `--el-muted`; fill `--el-accent`, near budget `--el-warning`, exhausted `--el-danger`; radius `--radius-badge`                                                    |
| Near limit / Limit reached | `Pill` `severity="warning"` / `severity="danger"`; the exhausted line in `--el-danger-on-surface`                                                                       |
| Expiry block               | glyph `--el-text-secondary`, line `--el-text`, keep-it action a secondary small `Button`                                                                                |
| The three places           | dashed border `--el-border-strong`, radius `--radius-card`, padding `--spacing-card-padding-12`, name in `--el-text`, position in `--el-text-secondary`                 |
| Skeleton blocks            | `--el-muted`, radius `--radius-control` and `--radius-badge`                                                                                                            |
| Rail row                   | radius `--radius-control`, padding `--spacing-control-x-8` and `--spacing-control-y-4`; text `--el-text-secondary`; active `--el-surface` fill, `--el-text`, focus ring |
| App frame                  | card `--el-card`, address chip `--el-code-bg` and `--el-code-text`, bar `--el-surface-soft`, body `--el-surface`, blocks `--el-card` with `--el-border-soft`            |

### 16.9 Accessibility contract

- The surface is a labelled region (_App details_); the three places are labelled regions and are not focusable until the designs that claim them fill them.
- The expiry reads as text, never colour alone.
- The expired status reads as text, never colour alone: the **Expired pill** carries the word, the block's heading says it in a sentence, and the moment is a `<time>` with its machine-readable instant (§ 21.6).
- The credit meter is a `role="progressbar"` with `aria-valuemin`, `aria-valuemax`, `aria-valuenow` and a label that states the figures; the figures are also printed. The Near limit and Limit reached pills carry words.
- Loading is announced as `role="status"` and the surface is `aria-busy`; the read error is `role="alert"`.
- The Open app control is a link with the app's name in its accessible name; focus is visible (the shipped focus ring); the rail's active row carries `aria-current="page"`.
- Nothing pulses or animates under `prefers-reduced-motion`; skeletons are static.
- Ink on every surface is `--el-text`, `--el-text-secondary` or `--el-text-strong`; danger text on a surface is `--el-danger-on-surface`.

### 16.10 What this section supersedes

Dated 2026-12-21. Nothing else of the three published designs is redrawn or changed.

| Published statement                                                                                                                | Where                                                                                                    | Replaced by                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The app page's header band and its three reserved slots (Switch-to-plan slot, Change-request slot, Access slot; places A and B)    | The build-directly design, § 6 and Panels 13 to 16 and 18, commit `66ebca8`                              | The app's own surface (this section): the band's content moves to the **App surface header**, and the three slots become three places on a build-directly project's surface (16.3); the conversation for changing the app is not one of them. The built app's page is reduced to the app frame (16.5). |
| "No App row carries the switch-to-plan control, the change request entry or the access setting. All three live on the app's page." | The hosted-apps design, Elements, commit `883c188`                                                       | In a build-directly project the three places live on the app's own surface, and the app's page carries none of them. For a regular project this design settles nothing: the App row keeps **Open app** alone.                                                                                          |
| The settings rail holding the Project type room alone, and the settings holding only the Project type room                         | The build-directly design, § 15.2 to § 15.4 and Panels 4, 5, 16, commit `f22952e`                        | Two rooms in one General group: **Project type**, then **App** (16.4). The room list of the build-directly settings is Project type and App.                                                                                                                                                           |
| The Apps room's **Open app page** control label, and the app page's use-case label with its disclosure                             | The hosted-apps design (control copy), commit `883c188`; the build-directly design § 6, commit `66ebca8` | The control reads **Open app** (打开应用). The product has no use-case concept, so the surface draws no label, disclosure or starting-without-label state.                                                                                                                                             |

### 16.11 What a comparable product does, and what this design takes and leaves

Read December 2026. Lovable's dashboard documentation, [Dashboard overview](https://docs.lovable.dev/introduction/dashboard-overview), records that a project's own menu carries a **Settings** action that opens Project settings, and that project access is managed from a **Share** control in the top bar of the project rather than inside the running app. **Takes it:** the app's management lives in a project-level settings surface, not inside the running app's page. **Leaves it:** access is not a top-bar control here; its place is on the surface beside the other app controls. The documentation says nothing about a credit meter or an expiry on that surface, so those two follow the product rules of § 1 and the earlier design of this area, not a reference.

## 17. The change conversation on the build page, and the access setting on the app's own surface

Asset: [`build-directly-change-and-access.mock.html`](./build-directly-change-and-access.mock.html), a new mock (36 panels: 1 to 18 in English, 19 to 36 the same eighteen in Chinese; cited below as **Panel N**), rendered with `renderMock` from the shipped parts (`Button`, `Card`, `Pill`, `Spinner`, `ErrorState`, `Textarea`) on the default axes (`warm-editorial` · `motir` · `motir`, light). It is a new surface beside §§ 4 to 6, 15 and 16, not a delta of nothing, and it redraws none of the design system's primitives.

**Design system.** `package.json` depends on `@motir/design-system` and `app/globals.css` imports its `theme.css`: Motir Design. Every colour is an `--el-*` token and every shape an element-semantic shape token; no raw value is drawn.

**Both surfaces belong to a build-directly project only.** A project changed into a regular project has no build page, no change conversation and no app's own surface; where a person changes who can open the app after that is not settled, and nothing is drawn for it. This design draws nothing for a regular project.

### 17.1 What it composes, and what it decides

- **The conversation grammar is the shipped planning chat's.** The Change conversation composes the plan-change conversation's rail, composer, starter chips, streaming turn and confirm-before-persist posture, the cited answer turn's form, and the grill turns' questions-back thread: [`design/ai-chat/design-notes.md`](../ai-chat/design-notes.md) § _Changing a plan is a CONVERSATION_ and the mocks [`plan-change-conversation.mock.html`](../ai-chat/plan-change-conversation.mock.html), [`ask-answers.mock.html`](../ai-chat/ask-answers.mock.html) and [`grill-before-planning.mock.html`](../ai-chat/grill-before-planning.mock.html). A single prompt cannot carry a change to a plan, and it cannot carry one to an app: so asking for a change is a conversation here too. No second conversation is drawn.
- **The Change run status reuses the done design's progress grammar** (§ 4: stage markers by shape and text, the `Now:` line, stalled after 3 minutes without a stage change, the stopped and failed wording of § 5, the no-credit wording). It shows the four stages a change can touch (Entities and schema, Screens, Domain logic and AI-backed actions, Deploy to motir.site); the first three stages of § 4 belong to the first build only. Nothing of § 4 is redrawn.
- **The Access setting reads and writes through the shipped access route and service** (the application's access column with the closed values `members_only` and `public`; read needs `project:browse`, write needs `project:administer` and is refused server-side by permission, never by role name). This design decides no default, no value and no gate: the default derived from the hosting use case and the member gate's mechanics belong to the work that builds the setting.
- **It decides** the two surfaces, their states, their en and zh copy and their placement. It decides no conversation engine, no persistence, no run mechanics, no expiry value and no credit figure.

### 17.2 Elements (each named once)

| Element                       | What it is                                                                                                                                                                                                                                                     | Panels        |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| **Build page**                | The page the **App nav row** (**Build**) opens: header band, a preview that fills the left, and a 26 rem side rail. Named, not redrawn: its progress, completed and stopped states are § 4 and § 5                                                             | 1, 2, 11      |
| **Change conversation**       | The labelled region _Change this app_, filling the side rail's height: opening header, thread (a labelled log) and composer                                                                                                                                    | 1, 3 to 9, 11 |
| **Change composer**           | A labelled multiline field and **Send**; Send is enabled only with text and until the reply settles                                                                                                                                                            | 1, 3 to 9     |
| **Starter prompts**           | Up to three outcome-phrased chips that prefill the composer                                                                                                                                                                                                    | 1, 3          |
| **Clarifying question**       | Motir's turn that asks one or more plain questions back; says it is waiting on the person; nothing has been written                                                                                                                                            | 4, 11         |
| **Suggested answer**          | A real button under a question that answers it in one press                                                                                                                                                                                                    | 4, 11         |
| **Change summary**            | Motir's turn that states the change in a few lines once the questions are answered                                                                                                                                                                             | 5             |
| **Confirm-and-write control** | The primary button in the summary turn; the only thing that starts the run; the composer stays open beside it                                                                                                                                                  | 5             |
| **Change run status**         | Motir's turn after the confirm: queued, running per stage, stalled, redeployed (with **Open app**), failed (with the failing stage, the credit spent and a retry), stopped for no credit                                                                       | 6, 7          |
| **Build history nav row**     | A second row in the primary section of the build-directly navigation, directly under the **App nav row** (**Build**): lucide `History`, label **Build history**; opens the Build history page                                                                  | 10, 13        |
| **Build history page**        | Its own page, like Build: breadcrumb, serif `h1` **Build history**, a back link to Build, and the Change history under them                                                                                                                                    | 11, 12, 13    |
| **Change history**            | The list on the Build history page, newest first: the first build, then one entry per change request with who, what, when, outcome and credit cost; empty, first build only, populated, paged with **Show more**, last page without it, loading and read error | 11, 12, 13    |
| **Change-scope refusal**      | Motir's turn when the change needs work outside what a direct change may touch; says which part in plain words and offers one way on                                                                                                                           | 8             |
| **Read-only notice**          | In place of the composer for a member who can browse but not edit; says who can ask for changes                                                                                                                                                                | 9             |
| **Access place**              | The region of the app's own surface that holds the setting, under the **App surface header**; named by § 16                                                                                                                                                    | 12 to 16      |
| **Access setting**            | A radio group with **Members only** and **Public**, a line naming the app's address, and the saving, saved, failed and read-only states                                                                                                                        | 12, 13, 16    |
| **Access badge**              | A pill in the Access place beside the heading: **Members only** or **Public**, text and glyph, never colour alone; a loading form                                                                                                                              | 12, 13        |
| **Make-public confirmation**  | A modal dialog that says anyone with the link can open the app and names its address; **Cancel** and **Make public**                                                                                                                                           | 14, 16        |

Named, not redrawn: the **App surface header**, **Credit block**, **Expiry block**, the **App settings rail entry** and the **App nav row** (§ 16), the **Project type** room, **Conversion card** and **Change-to-regular control** (§ 15), and the built app's page (§ 16.5).

### 17.3 Placement

- **The build page uses all the screen, with no boxed panels.** The page spans the full width and height of the window, as § 4 revision 3 fixes: a full-width header band (breadcrumb, `h1`, the idea, the state pill and, at the trailing edge, **Stop build** while the build is queued or running, or **Open app** once it is ready), then the preview filling the left edge to edge and a side rail 26 rem wide at `lg` and up, separated from the preview by one hairline. The preview, the build stages and the conversation are plain regions, not cards: none has its own border, radius or shadow. **Stop build** is § 4's control, drawn in every queued and running panel (Panel 2), and is absent once the build has stopped, failed or succeeded.
- **The Change conversation sits on the build page, in the side rail, beside the preview.** After the first build succeeds the page keeps § 4's completed state, with **Open app** in the header. The side rail (26 rem at `lg` and up) holds, top to bottom, a one-line build summary and the Change conversation; the preview keeps the rest of the width (Panel 1). Below `lg` the rail drops under the preview in the same order (Panel 13). **The Change history is not in the rail and not on the build page:** it has its own page. Before the first build has succeeded the page shows § 4 and § 5 as they are and **no conversation, no disabled composer and no empty place**, because there is no app to change (Panel 2).
- **The Build history page has its own nav row, beside Build.** The primary section of the build-directly navigation holds two rows: **Build** (the **App nav row**), then **Build history** (the **Build history nav row**, lucide `History`); the **Settings** row at the bottom is unchanged. Each row opens its own page and the active row carries `aria-current="page"` and the focus ring (Panel 10). Collapsed, both rows are glyphs with their labels announced, as § 15.3 fixes for Build. The page is a breadcrumb line (**Project · Build history**), the serif `h1`, one line saying what it lists, a **Back to Build** link and the list; at a narrow width it takes the shipped drawer chrome like every page and the list stays one column (Panels 11 to 13). It is a page of the project, never of the built app, and is drawn for a build-directly project only.
- **The Access place sits on the app's own surface under the App surface header.** The surface is the **App** room of the project settings: the app's name, the header (Credit block and, where the app has one, Expiry block), then the Access place, full width of the column. Nothing of the removed places is left behind: no gap, separator or heading where they were (Panel 17). At a narrow width the surface is one column and the Access place keeps its position (Panel 17, Panel 18).
- **Nothing of either surface is drawn on the built app's page**, which stays the running app alone (§ 16.5). The App surface header, the build page's progress and stopped states and both pages' addresses are other designs' and stories' and are named, not redrawn.

### 17.4 Surface by state

| Element                                              | Empty      | Drafting  | Thinking  | Question  | Summary   | Run states  | Refusals  | Read-only | Loading   | Read error | Narrow    | Chinese         |
| ---------------------------------------------------- | ---------- | --------- | --------- | --------- | --------- | ----------- | --------- | --------- | --------- | ---------- | --------- | --------------- |
| Change conversation (build page, after first build)  | Panel 1, 3 | Panel 3   | Panel 3   | Panel 4   | Panel 5   | Panels 6, 7 | Panel 8   | Panel 9   | Panel 9   | Panel 9    | Panel 13  | 19 to 27 and 31 |
| Change conversation (build page, before first build) | Not drawn  | Not drawn | Not drawn | Not drawn | Not drawn | Not drawn   | Not drawn | Not drawn | Not drawn | Not drawn  | Not drawn | Not drawn       |
| Change composer                                      | Enabled    | Send on   | Send off  | Enabled   | Open      | Enabled     | Enabled   | Disabled  | Skeleton  | Not drawn  | Same      | Drawn           |
| Starter prompts                                      | Drawn      | Not drawn | Not drawn | Not drawn | Not drawn | Not drawn   | Not drawn | Not drawn | Not drawn | Not drawn  | Same      | Drawn           |
| Clarifying question / Suggested answer               | Not drawn  | Not drawn | Not drawn | Drawn     | Answered  | Not drawn   | Not drawn | Not drawn | Not drawn | Not drawn  | Drawn     | Drawn           |
| Change summary / Confirm-and-write control           | Not drawn  | Not drawn | Not drawn | Not drawn | Drawn     | Confirmed   | Not drawn | Not drawn | Not drawn | Not drawn  | Not drawn | Drawn           |
| Change run status                                    | Not drawn  | Not drawn | Not drawn | Not drawn | Not drawn | Panels 6, 7 | Not drawn | Not drawn | Not drawn | Not drawn  | Not drawn | Drawn           |
| Change history (Build history page)                  | Panel 11   | Panel 11  | Panel 11  | Panel 11  | Panel 11  | Panel 11    | Panel 11  | Panel 11  | Panel 12  | Panel 12   | Panel 13  | Drawn           |
| Change-scope refusal                                 | Not drawn  | Not drawn | Not drawn | Not drawn | Not drawn | Not drawn   | Panel 8   | Not drawn | Not drawn | Not drawn  | Not drawn | Drawn           |
| Read-only notice                                     | Not drawn  | Not drawn | Not drawn | Not drawn | Not drawn | Not drawn   | Not drawn | Panel 9   | Not drawn | Not drawn  | Not drawn | Drawn           |

The Change run status lists queued, running, stalled, redeployed (Panel 6), failed and stopped for no credit (Panel 7). The refusals are no credit, budget used up, a change already running and the **Change-scope refusal** (Panel 8). The Change history lives on the Build history page and has six forms: nothing yet, first build only, populated (Panel 11), a long list with **Show more**, the last page without it, and loading and read error with **Try again** (Panel 12); it is not drawn on the build page.

| Element                  | Members only | Public    | Loading   | Saving   | Saved    | Save failed  | Read-only | Read error | Narrow   | Chinese  |
| ------------------------ | ------------ | --------- | --------- | -------- | -------- | ------------ | --------- | ---------- | -------- | -------- |
| Access place             | Panel 14     | Panel 14  | Panel 15  | Panel 15 | Panel 15 | Panel 15     | Panel 15  | Panel 15   | Panel 17 | 32 to 36 |
| Access setting           | Selected     | Selected  | Skeleton  | Pending  | Selected | Stored value | Disabled  | Not drawn  | Same     | Drawn    |
| Access badge             | Members only | Public    | Loading   | Stored   | Public   | Stored       | Stored    | Not drawn  | Same     | Drawn    |
| Make-public confirmation | Not drawn    | Not drawn | Not drawn | Panel 16 | Panel 16 | Not drawn    | Not drawn | Not drawn  | Panel 18 | Drawn    |

The confirmation is drawn open, confirming and cancelled (Panel 16); a cancel leaves the setting and the badge unchanged.

### 17.5 Copy (en and zh)

| Element                          | en                                                                                                                                                                                                                                                                                                                                          | zh                                                                                                                                                                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation title · help        | Change this app · Describe a change. Motir may ask a question or two before it writes anything.                                                                                                                                                                                                                                             | 修改这个应用 · 描述一个修改。Motir 在写入之前可能会先问几个问题。                                                                                                                                                                                             |
| Opening line                     | What would you like to change about the app? Describe it in your own words.                                                                                                                                                                                                                                                                 | 你想修改应用的哪一部分？用你自己的话描述即可。                                                                                                                                                                                                                |
| Composer placeholder · helper    | Describe a change, or answer Motir… · Nothing is written until you confirm.                                                                                                                                                                                                                                                                 | 描述一个修改，或回答 Motir 的提问… · 在你确认之前不会写入任何内容。                                                                                                                                                                                           |
| Send · busy helper               | Send · Send is off until Motir replies.                                                                                                                                                                                                                                                                                                     | 发送 · Motir 回复之前不能发送。                                                                                                                                                                                                                               |
| Thinking                         | Thinking about your change…                                                                                                                                                                                                                                                                                                                 | 正在考虑你的修改…                                                                                                                                                                                                                                             |
| Clarifying question lead · wait  | Before I write anything, two questions. · Waiting on your answer. Nothing has been written.                                                                                                                                                                                                                                                 | 在写入任何内容之前，我想先问两个问题。 · 正在等待你的回答。尚未写入任何内容。                                                                                                                                                                                 |
| Change summary · confirm         | Here is what I will change: … · Confirm and write · Nothing is written until you confirm. You can keep talking to change it.                                                                                                                                                                                                                | 我将做这些修改：… · 确认并写入 · 在你确认之前不会写入任何内容。你可以继续对话来调整。                                                                                                                                                                         |
| Run: queued · running · stalled  | Waiting to start your change · Writing your change · Taking longer than usual. Still writing the Approvals screen. Credit is still being counted. This has not failed.                                                                                                                                                                      | 正在等待开始你的修改 · 正在写入你的修改 · 比平时花的时间更长。仍在写“审批”屏幕。额度仍在计算。这并没有失败。                                                                                                                                                  |
| Run: redeployed                  | Your change is live · Redeployed to motir.site. 41 credits. · Open app                                                                                                                                                                                                                                                                      | 你的修改已上线 · 已重新部署到 motir.site。用了 41 额度。 · 打开应用                                                                                                                                                                                           |
| Run: failed                      | Writing the screens did not finish · The attempt used 23 credits. The app stays on its previous version. · Try this stage again                                                                                                                                                                                                             | 屏幕页面没有写完 · 这次尝试用了 23 额度。应用保持在之前的版本。 · 重试这个阶段                                                                                                                                                                                |
| Run: stopped for no credit       | Your organisation has no credit left · The run stopped before the Domain logic stage. 18 credits were spent. The app stays on its previous version. · Top up credit                                                                                                                                                                         | 你的组织已没有额度 · 运行在“业务逻辑”阶段之前停止。已用 18 额度。应用保持在之前的版本。 · 充值                                                                                                                                                                |
| Refusal: no credit · budget      | Nothing was sent and nothing failed. Changes need credit. Your conversation is kept. · The app keeps running. It will not change until the budget is raised.                                                                                                                                                                                | 没有发送任何内容，也没有失败。修改需要额度。你的对话已保留。 · 应用仍会继续运行，但在预算提高之前不会修改。                                                                                                                                                   |
| Refusal: a change is running     | A change is already being written · One change runs at a time. Your message was not sent. Watch the running change, or open the app.                                                                                                                                                                                                        | 正在写入另一个修改 · 同一时间只运行一个修改。你的消息没有发送。可以查看正在运行的修改，或打开应用。                                                                                                                                                           |
| Change-scope refusal             | This change is outside what a direct change can touch · It needs work on sign-in and billing, and a direct change cannot write those. You can change this project into a regular project in its Project type settings, then plan this change there. · Go to Project type settings                                                           | 这个修改超出了直接修改的范围 · 它涉及登录和计费，直接修改无法写入这些部分。你可以在“项目类型”设置中把这个项目改为常规项目，然后在那里规划这个修改。 · 前往“项目类型”设置                                                                                      |
| Read-only notice                 | You can read this conversation. Project members who can edit can ask for changes.                                                                                                                                                                                                                                                           | 你可以阅读这段对话。有编辑权限的项目成员可以提出修改。                                                                                                                                                                                                        |
| Loading · read error             | Loading your conversation… · We couldn’t load this conversation · Nothing was changed. Try again in a moment. · Try again                                                                                                                                                                                                                   | 正在加载你的对话… · 无法加载这段对话 · 没有任何改动。请稍后再试。 · 重试                                                                                                                                                                                      |
| Build history nav row · page     | Build history · Project · Build history · Every build and every change asked for on this app, newest first. · Back to Build · Settings (unchanged)                                                                                                                                                                                          | 构建历史 · 项目 · 构建历史 · 这个应用的每次构建和每个修改请求，最新的在最前。 · 返回构建 · 设置（不变）                                                                                                                                                       |
| Change history                   | Nothing here yet. Builds and changes appear here. · No changes asked for yet. Past requests appear here. · Show more · That is every build and change so far. · Build live · Change live · Failed · Refused · Stopped · Loading the history… · We couldn’t load the build history · Nothing was changed. Try again in a moment. · Try again | 这里还没有内容。构建和修改会显示在这里。 · 还没有提出过修改。以后的请求会显示在这里。 · 显示更多 · 到目前为止的所有构建和修改都在这里。 · 构建已上线 · 已上线 · 失败 · 已拒绝 · 已停止 · 正在加载历史… · 无法加载构建历史 · 没有任何改动。请稍后再试。 · 重试 |
| Access heading · badge           | Who can open this app · Members only · Public · Checking who can open it…                                                                                                                                                                                                                                                                   | 谁可以打开这个应用 · 仅限成员 · 公开 · 正在确认谁可以打开…                                                                                                                                                                                                    |
| Access options                   | Members only: Signed-in members of this project can open it. Everyone else is asked to sign in. · Public: Anyone with the link can open it. · The app’s address is {address}.                                                                                                                                                               | 仅限成员：本项目已登录的成员可以打开。其他人会被要求登录。 · 公开：任何拿到链接的人都可以打开。 · 应用地址是 {address}。                                                                                                                                      |
| Access place, App surface header | Plain regions under `--el-border` hairlines, no card fill, radius or shadow; the settings area fills the width its shell gives it                                                                                                                                                                                                           |
| Access states                    | Saving… · Saved. Anyone with the link can now open the app. · The change was not saved. The app is still Members only. · Retry · Only project administrators can change this. You can see the current setting. · Loading the setting… · We couldn’t read who can open this app                                                              | 正在保存… · 已保存。现在任何拿到链接的人都可以打开这个应用。 · 没有保存修改。应用仍是“仅限成员”。 · 重试 · 只有项目管理员可以更改这项设置。你可以查看当前设置。 · 正在加载设置… · 无法读取谁可以打开这个应用                                                  |
| Make-public confirmation         | Make this app public? · Anyone with the link can open the app at {address}, without signing in. You can switch back to Members only at any time. · Cancel · Make public · Making public… · Cancelled. The setting is unchanged: the app is still Members only.                                                                              | 要将这个应用设为公开吗？ · 任何拿到链接的人都可以不登录就打开 {address} 上的应用。你可以随时改回“仅限成员”。 · 取消 · 设为公开 · 正在设为公开… · 已取消。设置没有变化：应用仍是“仅限成员”。                                                                   |

The app's address in every string is its motir.site address. No drawn string, in English or Chinese, names the place the code is kept or the word for an early build, names a kind of app, or names or asks for a structure panel, a plan-card link or a switch-to-plan control.

### 17.6 Token roles

| Element                           | Role                                                                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build page, conversation, history | No cards and no boxed panels: the page fills the screen on `--el-page-bg`; regions are separated by hairlines in `--el-border`; the preview body is `--el-surface` and its blocks `--el-card`; the Build history list is full-width rows divided by `--el-border-soft` |
| Person turn · Motir turn          | `--el-surface` fill on the person's turn, `--el-card` on Motir's, both with `--el-border`, radius `--radius-card`, padding `--spacing-control-x-12` / `-y-8`                                                                                                           |
| Captions, helpers, sub-labels     | `--el-text-secondary` (never muted or faint on a surface); body `--el-text`                                                                                                                                                                                            |
| Suggested answer, Starter prompt  | `--radius-badge`, `--height-control-28`, `--spacing-chip-x-8`, border `--el-border`; focus ring `--focus-ring-color`                                                                                                                                                   |
| Composer                          | the shipped `Textarea` and a small primary `Button`; disabled Send and the disabled read-only field keep the shipped disabled treatment                                                                                                                                |
| Run stage markers                 | done `--el-tint-mint`, failed `--el-tint-rose`, stopped `--el-tint-peach` with `--el-text-strong`; active ring `--el-accent`; waiting `--el-border-strong`                                                                                                             |
| Failure and refusal text          | glyph and heading in `--el-text`; the save-failed line in `--el-danger-on-surface`                                                                                                                                                                                     |
| Access badge                      | `Pill` `severity="info"` (Members only) and `severity="warning"` (Public), each with a glyph and words; loading uses `--el-muted`                                                                                                                                      |
| Access option                     | `--radius-card`, border `--el-border`, selected border `--el-accent` on `--el-surface`; marker ring `--el-border-strong` / `--el-accent`                                                                                                                               |
| Make-public confirmation          | the shipped modal recipe: `--radius-modal`, `--shadow-modal`, `--el-page-bg`, scrim `--el-overlay-scrim`, title in the serif face                                                                                                                                      |

### 17.7 Accessibility contract

- The thread is a labelled log (`role="log"`, `aria-live="polite"`): new turns announce politely; a failed run or a refusal that stops the person announces as an alert; the thinking line is a status.
- The **Change composer** is a labelled multiline field; **Send** is disabled when the field is empty and until the reply settles. **Starter prompts** and **Suggested answer** chips are real buttons; the focus ring is visible.
- The Confirm-and-write control is the only control that starts a run; the summary turn says nothing is written until it is pressed.
- The Build history page's list is a labelled section; the nav rows are links, the active one marked `aria-current="page"`, and both keep a visible focus ring; the collapsed rows announce their labels.
- The Access setting is a labelled radio group; the **Access badge** reads as text (_Members only_ or _Public_) and never by colour alone.
- The Make-public confirmation is a modal dialog: it traps focus, **Escape** cancels, focus returns to the setting, and Cancel is the focused control when it opens.
- Loading is `role="status"` with `aria-busy`; a read error is shown with its retry and never as the empty conversation or a guessed setting.
- Nothing pulses or animates under `prefers-reduced-motion`; the thinking caret is static and skeletons are static.
- Ink on every surface is `--el-text`, `--el-text-secondary` or `--el-text-strong`; danger text on a surface is `--el-danger-on-surface`.

### 17.8 What this section supersedes

Dated 2026-12-22. Nothing else of the published designs is redrawn or changed.

| Published statement                                                                                                                                     | Where                                                                              | Replaced by                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| This card's earlier body: the Change request panel and the Access setting drawn in the built app's page's reserved slots, and a one-shot change request | The earlier body of the design card for the change conversation and access setting | The Change conversation on the build page (17.3) and the Access setting in the Access place on the app's own surface (17.3); a change is a conversation, not one request |
| The **Structure-panel place** and the **Switch-to-plan place**: their names, positions, state rows, copy rows, token row and accessibility sentence     | § 16.2, § 16.3, § 16.6, § 16.7, § 16.8, § 16.9 and Panels 3 to 8, 11, 12, 15 to 20 | Nothing: both are removed from the product. The app's own surface is the header and the **Access place** only (17.3, Panel 15)                                           |
| The build-directly navigation's primary section holding the **App nav row** alone                                                                       | § 15.3                                                                             | Two rows: **Build**, then **Build history** (17.3, Panel 10). Every other row stays absent as § 15.3 lists it                                                            |
| The **Access place** drawn as an empty, labelled, dashed region                                                                                         | § 16.2, § 16.3 and Panels 3 to 12, 15 to 20                                        | The **Access place** holding the **Access setting**, with its **Access badge** and **Make-public confirmation** (17.2)                                                   |

### 17.9 What a comparable product does, and what this design takes and leaves

Read December 2026. Lovable's published documentation, [Chat mode and follow-up questions](https://lovable.dev/blog/chat-mode-and-questions) and [Plan mode](https://docs.lovable.dev/features/plan-mode), records that the builder asks clarifying questions when it needs to understand goals and constraints before it acts, and shows a plan the person can inspect and edit before it is applied. **Takes it:** ask clarifying questions before writing, and restate the intended change for the person to confirm before anything is applied. **Leaves it:** a plan or work-item canvas and a diff of nodes; a direct change has no plan and is written by the hosted-agent run. The documentation agrees with the requirement and changed nothing here. No signed-in screen of another product was reached.

### 17.10 Decisions made where the card left the shape open

| Open point                                                        | Chosen                                                                                                                            | Why                                                                                                       |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Whether the page uses cards                                       | No: the page, preview, rail and conversation are full-bleed regions divided by hairlines (the person's request)                   | The preview and the conversation need every pixel of height and width                                     |
| Where the change history lives                                    | Its own **Build history** page with its own nav row beside Build (the person's request), listing the first build and every change | A history is a place to look things up, not part of the conversation; the rail stays for talking          |
| How the conversation shares the build page with the progress view | A side rail beside the preview, under a one-line build summary                                                                    | The preview stays the main part (§ 4) and the conversation sits where the stages were, on the same screen |
| Which stages a change run shows                                   | The four a change can touch; the first three stages of § 4 belong to the first build only                                         | A change never creates the app or copies the starter                                                      |
| Where the Access badge sits                                       | Beside the Access heading, inside the Access place                                                                                | The built app's page has no header band any more, and § 16 keeps the header to credit and expiry          |
| Radio group versus a switch for access                            | A two-option radio group with a line each                                                                                         | Each value needs its words, and a switch hides what the other side means                                  |
| The confirmation's default focus                                  | **Cancel**                                                                                                                        | Opening the app to everyone is the step that cannot be undone by the person who is not watching           |

## 18. The expired app page, for any app built on a free account

Dated 2026-12-24. Mock: [`build-directly-progress-and-app-page--expired-app.mock.html`](./build-directly-progress-and-app-page--expired-app.mock.html), Panels 1 to 7. It amends § 5 (the **Expired** row) and Panel 11 of [`build-directly-progress-and-app-page.mock.html`](./build-directly-progress-and-app-page.mock.html), and the internal-tool disclosure of § 6 and § 10. That mock stays as the record of its day.

### 18.1 The rule this section draws

**Whether an app expires follows who built it, never its use case.** Every builder has an account.

| Built by              | Internal tool                                | MVP                         |
| --------------------- | -------------------------------------------- | --------------------------- |
| A free account        | Expires after the time the limits table sets | Expires after the same time |
| A paying account      | Never expires                                | Never expires               |
| A member of a project | Never expires                                | Never expires               |

The 30 days drawn is an example. The page states the time from the app's own record: the span between the moment the build was claimed and the moment the app expired.

### 18.2 The page

It uses the edge page grammar (`design/edge-pages/design-notes.md`): the Document frame, the Token block, one `<main>`, one `<h1>`, one inline style, no script, image or webfont, and the same response headers.

| Element                      | What it is                                                                    | Panels |
| ---------------------------- | ----------------------------------------------------------------------------- | ------ |
| **Eyebrow**                  | The site owner's name, wrapped and never truncated                            | 1 to 6 |
| **Heading**                  | This app has expired                                                          | 1 to 6 |
| **Explanation**              | Why it is gone and the exact time it was kept for                             | 1 to 6 |
| **Start again from an idea** | The primary action, a filled link to Motir's onboarding entry page            | 1 to 6 |
| **Choose a plan**            | The secondary action, an underlined link to Motir's plan and billing settings | 1 to 6 |

**The two action links are this page's ONE extension to the edge page grammar.** The absent-chrome rule (no link to motir.co, no product call to action) covers the four shipped pages, which keep it unchanged. Nothing else is added: no logo, no footer, no "made with" line.

The page never says "MVP" or "internal tool", names no repository, and shows no credit figure or stage count. The address is public, and a visitor who is not the builder should learn only that the app existed and is gone. The page does not echo the address that was requested.

### 18.3 States

| State                                          | What is drawn                                                                                                        | Panels    |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------- |
| Expired, built on a free account, any use case | The page of 18.2                                                                                                     | 1, 2      |
| A long owner name                              | The eyebrow wraps                                                                                                    | 3         |
| Focus                                          | The edge page outline on each link                                                                                   | 4         |
| Dark                                           | The dark half of the Token block                                                                                     | 5         |
| Loading, empty, error                          | None: the page is one static answer. When the lookup fails, the edge's Not-found page answers, as for any other host | Not drawn |

The HTTP status is left to the work that renders the page.

### 18.4 The duration

Whole days read **{n} days**, and one day reads **1 day**. A time that is not a whole number of days is given in whole hours: **{n} hours**, **1 hour**. In zh: **{n} 天**, **{n} 小时**. The page never rounds a time up to a day it was not kept for.

### 18.5 Strings

| Key                            | en                                                                                                                                                                                                                          | zh                                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| expired.title (document title) | App expired                                                                                                                                                                                                                 | 应用已过期                                                                                                                                                          |
| expired.heading                | This app has expired                                                                                                                                                                                                        | 这个应用已过期                                                                                                                                                      |
| expired.sentence               | This app was built on a free account and was kept for {duration}. That time is up, and the app is no longer served at this address.                                                                                         | 这个应用由免费账户构建，保留了 {duration}。保留时间已到，此地址不再提供这个应用。                                                                                   |
| expired.startAgain             | Start again from an idea                                                                                                                                                                                                    | 从一个想法重新开始                                                                                                                                                  |
| expired.choosePlan             | Choose a plan                                                                                                                                                                                                               | 选择套餐                                                                                                                                                            |
| expired.duration.days          | 1 day / {n} days                                                                                                                                                                                                            | {n} 天                                                                                                                                                              |
| expired.duration.hours         | 1 hour / {n} hours                                                                                                                                                                                                          | {n} 小时                                                                                                                                                            |
| useCase.internal.means         | Kept by your team and changed by asking. Only members of this project can open it unless you open it up. Built on a paid plan or by a project member, it never expires. Built on a free account, it is kept for {duration}. | 由你的团队长期使用，通过提出需求来修改。除非你开放，否则只有本项目成员能打开。使用付费套餐或由项目成员构建时，它永不过期；使用免费账户构建时，它会保留 {duration}。 |

Whether the edge serves this page in Chinese as well as English is an open question for the person. The zh strings are ready either way.

### 18.6 Tokens and accessibility

| Element                             | Tokens                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Page, eyebrow, heading, explanation | As the edge page grammar gives them                                                     |
| Start again from an idea            | Fill `--el-accent`, ink `--el-page-bg`, 15px semibold, 12px by 18px padding, 8px radius |
| Choose a plan                       | Ink `--el-link`, 15px, underlined, 12px vertical padding                                |
| Focus, both links                   | 2px `--el-accent` outline, 2px offset                                                   |

- No token is added to the Token block. Fill and ink of the primary link swap together in dark.
- Both links are real links, 44px tall, in reading order. They open in the same tab.
- The links sit 28px under the explanation, 24px apart, and wrap with a 12px row gap.
- "Choose a plan" is underlined, so it does not depend on colour to read as a link.

### 18.7 What this section supersedes

| Published statement                                                                                        | Where                                                      | Replaced by                           |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------- |
| Expiry follows the use case; an internal tool never expires; only an MVP expires                           | § 1, § 6, § 7                                              | 18.1: it follows who built the app    |
| An app can be built without signing in, with its own time, credit source, stopped state and keep-it action | § 1, § 5, § 6, § 7, § 10, § 16.6, § 16.7; Panels 11 and 14 | Nothing: every builder has an account |
| The expired card titled for an MVP, with a use-case pill, the address, stages and credits                  | § 5, Panel 11                                              | 18.2                                  |
| The internal-tool disclosure that promises it never expires to everyone                                    | § 6, § 10, Panel 13                                        | The sentence in 18.5                  |

The text of §§ 1 to 16 is corrected where it stated the old rule. The older mocks are not redrawn.

## 19. The built app goes online by itself, and the preview shows it

Dated 2026-12-25, revised the same day after review. Mock: [`build-directly-deploy-states.mock.html`](./build-directly-deploy-states.mock.html), Panels 1 to 12 in English and 13 to 24 the same twelve in Chinese. It keeps the build page as § 4 (revision 3) and § 17.3 fixed it: a full-width header band, the **preview** filling the left, and a 26 rem side rail. It adds only what those sections did not draw: the moment the app is going online, a deploy that failed, and what a person who may not deploy or may not create a project sees. The older mocks stay as the records of their day.

### 19.1 The rule

**There is no "put it online" step.** When the app is built, Motir deploys it. When it is deployed, the preview shows the running app. Nobody presses anything, for the first build or for a later change, and no state waits for another person.

- **Deploy to motir.site is the last stage** of the stage list, after the generator's five rows. The five stage keys stay as they ship, because the deploy is not one of the job's stage events.
- **The preview is the running app itself**, at its own address: the shipped app frame's bar (address, **Reload**, **Open in a new tab**), its opening state and its cannot-be-reached state, edge to edge with no card around it.
- **Who may change a running app.** Every change that is written goes online by itself, so only a person who holds the deploy permission may ask for one. A person who does not hold it reads the change conversation with § 17's **Read-only notice** in place of the composer. The conversation is not drawn again here.
- After the first build the side rail keeps the elapsed time and the stages. § 17's one-line build summary and **Change conversation** take that place when they are built.

A build whose success is reported more than once draws one deploy row and goes online once.

### 19.2 The named elements

| Element                   | What it is                                                                                                       | Panels           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------- |
| **Deploy stage row**      | The last row of the stage list, _Deploy to motir.site_, with the shipped markers; the address under it once done | 1 to 6, 10, 11   |
| **Preview**               | The region that fills the left of the page                                                                       | 1 to 6, 10 to 12 |
| **Open-app control**      | The header's one primary link, to the built app's page; drawn whenever a version of the app is running           | 2, 3, 4, 6, 11   |
| **Deploy failure notice** | A rose card above the preview: the reason, what still runs, and one action                                       | 5 to 8, 11, 12   |
| **Deploy-retry control**  | **Try again**, in the notice, for a person who may deploy                                                        | 5, 6, 8, 11, 12  |
| **Deploy who-can line**   | A lock glyph and one sentence, in the place of the deploy-retry control                                          | 7, 11            |
| **Deploy refusal line**   | The shipped action-failed alert recipe, saying the person may not do this                                        | 8                |
| **Action-failed alert**   | The same recipe, saying the call did not go through                                                              | 8                |
| **Who-can-create line**   | A lock glyph and one sentence, in the place of a control that would create a project (§ 20)                      | 10               |

A control the person may not use is **withheld**. It is never disabled and never explained only by a tooltip.

### 19.3 State by state

| State                                   | Heading and pill                                                    | Deploy row  | Preview                                                       | Above the preview                                                      | Panel |
| --------------------------------------- | ------------------------------------------------------------------- | ----------- | ------------------------------------------------------------- | ---------------------------------------------------------------------- | ----- |
| Going online, first build               | _Putting your app online_, _In progress_                            | In progress | One line: it appears here as soon as the app is online        | Nothing                                                                | 1     |
| Online                                  | _Your app is ready_, _Ready_, open-app control                      | Done        | The running app                                               | Nothing                                                                | 2     |
| Online, the app is opening or no answer | The same                                                            | Done        | The shipped opening state, then the shipped unreachable state | Nothing                                                                | 3     |
| A later version going online            | _Putting your app online_, _In progress_, open-app control          | In progress | The running app, on its previous version                      | Nothing                                                                | 4     |
| Could not go online, first build        | _Your app could not go online_, _Failed_                            | Failed      | One line: no preview, the app is not online yet               | The reason, with the deploy-retry control or the deploy who-can line   | 5, 7  |
| Could not go online, an app is running  | The same, with the open-app control                                 | Failed      | The running app, on its previous version                      | The reason, the previous version kept, then the same choice of the two | 6, 7  |
| Retry: in flight, refused, call failed  | Unchanged                                                           | Failed      | Unchanged                                                     | The control busy; or the notice, then the matching alert               | 8     |
| Loading                                 | Skeleton lines                                                      | Skeleton    | Empty region                                                  | Nothing                                                                | 9     |
| Read error                              | The shipped read error with its retry, never an app shown as online | None        | None                                                          | None                                                                   | 9     |
| Stopped before it was built             | The shipped stopped notice carries the heading                      | Waiting     | One line: no preview, the app is not online yet               | The shipped notice, then both ways on or the who-can-create line       | 10    |

Success is drawn only by the online state. Below `lg` the rail drops under the preview, as § 4 fixes (Panel 11).

### 19.4 What the page reads

| Drawn                                                            | Read from                                                                                                      |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Going online, online, could not go online; the deploy row's mark | The deploy record's state, for the build's latest commit                                                       |
| The reason                                                       | The deploy record's stored failure code, turned into words by 19.5. The stored technical detail is never shown |
| Deploy-retry control, against the deploy who-can line            | Whether the caller holds the deploy permission. Never a role name                                              |
| The preview and its address                                      | The hosted application's recorded production address, once a version is live                                   |
| Previous version kept, against not online yet                    | Whether the project has a live hosted release now                                                              |
| Try again and Make a plan, against the who-can-create line       | Whether the caller holds the create-project permission                                                         |

No state is filled by the nearest one that can be computed. A record in no known state is a read error. An app that is online with no address recorded shows the shipped cannot-be-reached state that names no address.

### 19.5 Copy (en and zh)

Marker words, _Current stage_, _Elapsed time_, the five stage sentences, the preview bar, the preview's opening and cannot-be-reached states and the read error are the shipped strings.

| Element                            | en                                                                                  | zh                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Deploy stage label                 | Deploy to motir.site                                                                | 部署到 motir.site                                      |
| Heading, going online              | Putting your app online                                                             | 正在把你的应用上线                                     |
| Heading, online · pill             | Your app is ready · Ready                                                           | 你的应用已就绪 · 已就绪                                |
| Heading, could not go online       | Your app could not go online                                                        | 你的应用未能上线                                       |
| Preview, before the app is online  | The preview appears here as soon as your app is online. Nothing is needed from you. | 应用上线后，预览会立即显示在这里，不需要你做任何操作。 |
| Preview, the app did not go online | There is no preview, because the app is not online yet.                             | 应用尚未上线，因此没有预览。                           |
| Open-app control                   | Open app                                                                            | 打开应用                                               |
| Deploy-retry control               | Try again                                                                           | 重试                                                   |
| Failure reason                     | Reason: {reason}                                                                    | 原因：{reason}                                         |
| Failure, previous version kept     | Your running app is still serving its previous version.                             | 正在运行的应用仍在提供上一个版本。                     |
| Deploy who-can line                | Only someone who can deploy can try again. Ask a workspace manager.                 | 只有拥有部署权限的人才能重试。请联系工作区管理者。     |
| Deploy refusal line                | You may not put this app online. Ask a workspace manager.                           | 你不能把这个应用上线。请联系工作区管理者。             |
| Action-failed alert · retry        | That did not go through. Nothing changed. · Retry                                   | 操作未成功，没有任何改变。 · 重试                      |
| Who-can-create line                | Only a workspace manager can create a project. Ask a workspace manager.             | 只有工作区管理者可以创建项目。请联系工作区管理者。     |

The reasons, one per stored failure code:

| Failure code          | en                                                    | zh                                 |
| --------------------- | ----------------------------------------------------- | ---------------------------------- |
| `image_build_failed`  | The app's code could not be packaged to run.          | 应用的代码无法打包运行。           |
| `release_failed`      | The new version could not be started.                 | 新版本无法启动。                   |
| `release_in_progress` | Another version of this app was already going online. | 这个应用的另一个版本当时正在上线。 |
| `unknown`             | Something went wrong on Motir's side.                 | Motir 这边出了问题。               |

The Chinese lines use the shipped term for the workspace role, 管理者. No string names a repository, a commit or a file.

### 19.6 Behaviour

- **The page re-reads itself while a deploy is going online**, on the shipped poll cadence, and stops as soon as the deploy is online or failed. The preview then opens the app with no reload.
- **A deploy that has already moved** (someone else retried first, or the page is old) is not an error. The press re-reads the page, which shows where the deploy is now.
- **Retry** in either alert repeats the same call. A second press while one is in flight does nothing.
- Try again on a stopped build and Try again on a failed deploy never stand together: a stopped build has no deploy.

### 19.7 Tokens and accessibility

| Element                                  | Tokens                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Header band, rail, preview separators    | `--el-page-bg`, hairlines `--el-border`; no card, radius or shadow around a region                                    |
| Preview body · bar                       | `--el-surface`, line ink `--el-text-secondary` · `--el-surface-soft`, address `--el-code-bg` with `--el-code-text`    |
| Deploy failure notice                    | `Card` tint rose; ink `--el-text-strong`, the deploy who-can line included                                            |
| Stage row markers                        | The shipped markers: `--el-tint-mint`, `--el-accent`, `--el-border-strong`, `--el-tint-rose`                          |
| Who-can-create line                      | `--el-text-secondary`, text and glyph, on the page                                                                    |
| Deploy refusal line, action-failed alert | `--el-danger-surface`, `--el-danger` border, `--el-danger-on-surface` glyph, `--el-text-strong` text, `--radius-card` |

- The preview is a labelled region. Its waiting line is a `status`; the deploy failure notice and the two alerts under it are `alert` regions.
- State is carried by the pill's word and the marker's shape, never by colour alone. The glyphs are decorative and hidden from assistive technology.
- The deploy stage row carries `aria-current="step"` while going online. The heading is the page's one `h1`.
- A busy control keeps its label and is announced busy. When a press fails, focus moves to **Retry**. When a press succeeds and its control goes away, focus moves to the page's heading.
- With reduced motion the opening ring and the button's busy ring hold still. Nothing else here moves.

## 20. Creating a project: offered to a workspace manager, and who can for everyone else

Dated 2026-12-25. Mock: `design/shell/create-project-withheld.mock.html`, Panels 1 to 9 in English and 10 to 18 the same nine in Chinese. It draws the four shipped surfaces that can start a project. The same section stands in `design/shell/design-notes.md`.

**The rule.** Only a person who holds the create-project permission in the workspace may create a project: a workspace manager, and an organisation owner or admin, who count as one. Everyone else keeps everything these surfaces show except the control that would create a project. That control is **withheld**, never disabled and never explained only by a tooltip, and the **who-can-create line** stands in its place: a lock glyph and one sentence.

### 20.1 The surfaces, offered and withheld

| Surface                                             | Offered (as shipped)                                                                  | Withheld                                                                                                                                                                                           | Panels   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Project dropdown, start-a-project block             | **Plan a new project with AI** (when Motir's AI is configured) and **Create project** | Both doors gone, because the AI door creates a draft project too. The who-can-create line stands under the same separator. The list, its tick and its empty sentence are unchanged                 | 1, 2     |
| No-project screen                                   | The empty state with **Create a project**                                             | The action gone. The description keeps its sentence and the who-can-create line follows it. Icon, title and layout unchanged                                                                       | 3        |
| Choice after an idea, onboarding entrance           | The recap, **Build it directly** and **Make a plan** in the shipped recommended order | **Build it directly** gone. **Make a plan** stays, as the one primary button at full width, because it records a choice in the project the person is in and creates none. The line stands under it | 4, 5     |
| Create-project question dialog                      | The idea box, both choices and **Skip**                                               | All four gone, because every one of them ends in a new project. The title, the who-can-create line and Close stand                                                                                 | 6, 7     |
| A stopped build's **Try again** and **Make a plan** | Both, as shipped                                                                      | Both gone, the line in their place. Drawn in `design/build-directly/build-directly-deploy-states.mock.html`, Panel 10                                                                              | Not here |

The offer is the same whether or not there is an active project. It is read for the caller in the active workspace, never worked out from a role name.

### 20.2 Surface by state

| Surface                                   | Empty                                                                                  | Loading                                                                                                       | Error                                                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Project dropdown                          | The shipped empty-list sentence, offered and withheld (Panels 1, 2)                    | Not applicable: the permission arrives with the shell, before the dropdown can be opened                      | Not applicable: a failed shell read is the shell's own error page, so the dropdown is not on screen |
| No-project screen                         | It is itself the empty state (Panel 3)                                                 | Not applicable: the permission arrives with the shell that draws this screen                                  | Not applicable: a failed shell read is the shell's own error page                                   |
| Choice after an idea, onboarding entrance | Not applicable: with no idea the entrance's question stands and this step is not drawn | Not applicable: the page reads the permission before it draws the step. Saving a pick is drawn (Panels 4, 5)  | The read that decides the offer failing (Panel 5); a pick that was not saved (Panels 4, 5)          |
| Create-project question dialog            | The idea box starts empty, as shipped                                                  | Not applicable: the permission arrives with the shell that opens the dialog. Saving a pick is drawn (Panel 6) | The read that decides the offer failing (Panel 7); a pick that was not saved (Panel 6)              |

**A failed read is an error, never the who-can-create line.** The line tells a person that they may not; after a failed read nobody knows that. The error state carries a retry and no choice.

Every surface is also drawn at a narrow width (Panel 8) and with reduced motion (Panel 9).

### 20.3 What decides each variant

| Drawn                                             | Read from                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| A create control, against the who-can-create line | Whether the caller holds the create-project permission in the active workspace |
| The AI door                                       | The same permission, and whether Motir's AI is configured, as shipped          |
| The choice surfaces' error state                  | The read of that permission failing                                            |

### 20.4 Copy (en and zh)

| Element                                 | en                                                                      | zh                                                 |
| --------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------- |
| Who-can-create line, on every surface   | Only a workspace manager can create a project. Ask a workspace manager. | 只有工作区管理者可以创建项目。请联系工作区管理者。 |
| Permission read failed, title           | We couldn’t load your choices                                           | 无法加载你的选项                                   |
| Permission read failed, body (shipped)  | Nothing was changed. Try again in a moment.                             | 没有任何改动。请稍后再试。                         |
| Permission read failed, retry (shipped) | Try again                                                               | 重试                                               |

Every other string is the shipped one. The Chinese line uses the shipped term for the workspace role, 管理者. No string names a repository.

### 20.5 Tokens and accessibility

- The who-can-create line is `--el-text-secondary`, text and glyph, which holds on the page, a card and a popover. The lock is decorative and hidden from assistive technology.
- In the dropdown the line is text inside the popover, not a list option and not focusable. Keyboard order ends at the last project.
- In the no-project screen the line sits inside the description, so it is read with it.
- The dialog's withheld variant is still titled, and focus lands on Close when it opens.
- The error state is the shipped `ErrorState`, an `alert`. Its retry reads the permission again and keeps the idea the person typed.
- Shape: `--radius-control` rows, `--radius-card` cards and popover, `--radius-modal` dialog, the shipped button heights. No new token.

## 21. The app's own surface for an expired app

Dated 2026-12-26. Mock: [`build-directly-app-surface--expired.mock.html`](./build-directly-app-surface--expired.mock.html), a delta mock (8 panels: 1 to 5 in English, 6 to 8 in Chinese; cited as **Panel N**), rendered with `renderMock` on the default axes (`warm-editorial` · `motir` · `motir`, light). It amends § 16 (16.2, 16.6, 16.7 and 16.9, whose tables now carry this state) and the mock `build-directly-app-surface.mock.html`, which stays as the record of its day. It draws only what changes: one state of the app's own surface.

**Design system.** `package.json` depends on `@motir/design-system` and `app/globals.css` imports its `theme.css`: Motir Design. The panels compose the shipped `Card`, `Pill` and `buttonVariants` and the shipped heading markup of the surface. Panel 5 is the shipped `AppSurface` component itself, rendered from its source with the shipped catalogue, as the reference this state is drawn against. Every colour is an `--el-*` token and every shape an element-semantic shape token. The package lacks nothing this state needs; the **App surface expired block** is a product-local component.

### 21.1 The rule this section draws

A build record whose expired status is set (the app was taken down at its expiry, § 18.1) draws the **expired state** on the app's own surface. The room, its address, its registry entry and its door (the **App** row of the project settings rail) are unchanged. A record whose expired status is not set draws exactly what § 16 and § 17 draw (Panel 5).

### 21.2 Elements

| Element                       | What it is                                                                                                                                                                                                                                               | Panels         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| **Expired pill**              | `Pill` `tone="archived"` reading **Expired**, on the same line as the app's name (the serif `h1`), wrapping under it when the name is long                                                                                                               | 1, 3, 6, 8     |
| **App surface expired block** | One `Card` in the place of the App surface header. Top to bottom: an `h2` (**This app has expired**), the expired moment (a clock glyph and a `<time>`), the expired sentence with how long the app was kept, the no-way-back line, then the two actions | 1 to 4, 6 to 8 |
| **Start again from an idea**  | The primary action: a link styled as the primary `Button`, medium size, to Motir's onboarding entry page, the same destination as the expired page at the address (§ 18.2)                                                                               | 1 to 4, 6 to 8 |
| **Choose a plan**             | The secondary action: a link styled as the secondary `Button`, medium size, to Motir's plan and billing settings, the same destination as on the expired page at the address (§ 18.2)                                                                    | 1 to 4, 6 to 8 |

### 21.3 What the expired state does not draw, and why

| Element of § 16 and § 17     | In the expired state                             | Why                                                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App surface header           | Not drawn; the expired block stands in its place | The header describes a running app                                                                                                                                                                                                                                       |
| Credit block                 | Not drawn                                        | The app's key is revoked when it is taken down, so it can spend nothing more: a budget, a meter and a limit line would describe an app that can still stop at a cap. The state therefore needs no credit read, and a failed credit read cannot hide that the app expired |
| Expiry block                 | Not drawn                                        | It counts down to a moment that has passed, and its keep-it action cannot keep this app                                                                                                                                                                                  |
| Access place and its setting | Not drawn                                        | Nothing is served at the address, so there is no one to let in                                                                                                                                                                                                           |

Nothing is left behind where they were: no gap, separator or heading.

### 21.4 Surface by state

| State                                  | What is drawn                                                                                                               | Panels        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Expired                                | The name with the Expired pill, then the App surface expired block                                                          | 1, 6          |
| Expired, a time that is not whole days | The sentence gives whole hours (**36 hours**); one day reads **1 day** (§ 18.4's rule, unchanged)                           | 2, 7          |
| Expired, narrow viewport               | One column; the pill stays beside the name or wraps under it; the two actions wrap, primary first                           | 3, 8          |
| Keyboard focus                         | The shipped focus ring on each action, in reading order: Start again from an idea, then Choose a plan                       | 4             |
| Loading                                | The shipped App surface loading skeleton, as for any record: whether the record expired is known only when the read answers | § 16 Panel 8  |
| Read error                             | The shipped App surface read error with **Try again**, name kept                                                            | § 16 Panel 9  |
| Not found                              | The shipped not-found state: an address this project does not own                                                           | § 16 Panel 10 |
| Empty                                  | None: the state has no list and no optional part. Every expired record has its moment and its kept-for time                 | Not drawn     |
| Not expired                            | Unchanged: the surface as it ships                                                                                          | 5             |

### 21.5 Copy (en and zh)

The strings are the rows added to § 16.7. Three are § 18.5's own, reused word for word (the heading, the two actions) and the duration follows § 18.4. The sentence is § 18.5's with one change: the page at the address says _at this address_, and the surface, which is not at that address, says _at its address_.

| String                   | en                                                                                                                                 | zh                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Expired pill             | Expired                                                                                                                            | 已过期                                                                              |
| Heading                  | This app has expired                                                                                                               | 这个应用已过期                                                                      |
| Expired moment           | Expired on {date}                                                                                                                  | 已于 {date} 过期                                                                    |
| Sentence                 | This app was built on a free account and was kept for {duration}. That time is up, and the app is no longer served at its address. | 这个应用由免费账户构建，保留了 {duration}。保留时间已到，它的地址不再提供这个应用。 |
| Duration                 | 1 day / {n} days · 1 hour / {n} hours                                                                                              | {n} 天 · {n} 小时                                                                   |
| No way back              | An expired app cannot be brought back. Apps built on a paid plan do not expire.                                                    | 已过期的应用无法恢复。使用付费套餐构建的应用不会过期。                              |
| Start again from an idea | Start again from an idea                                                                                                           | 从一个想法重新开始                                                                  |
| Choose a plan            | Choose a plan                                                                                                                      | 选择套餐                                                                            |

`{date}` is the moment the app was taken down, as a date and a time in the reader's locale and time zone (drawn: _Dec 24, 2026, 9:15 AM_ · _2026年12月24日 09:15_). `{duration}` is the span between the moment the build was claimed and the moment the app expired, by § 18.4. The 30 days, the 36 hours and the date drawn are examples. No string names the place the code is kept or the word for an early build.

### 21.6 Token roles and accessibility

| Element                    | Role                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Expired pill               | `Pill` `tone="archived"`: fill `--el-archived-pill-bg`, ink `--el-archived-pill-text`, radius `--radius-badge` |
| Expired block              | the shipped `Card`: fill `--el-card`, border `--el-border`, shadow `--shadow-card`, radius `--radius-card`     |
| Heading, expired moment    | `--el-text`; the clock glyph `--el-text-secondary`, `aria-hidden`                                              |
| Sentence, no-way-back line | `--el-text-secondary` on the card                                                                              |
| Actions                    | the shipped primary and secondary `Button` variants at medium size; focus is the shipped focus ring            |

- The expired status reads as text and never as colour alone: the pill carries the word **Expired**, the heading states it, and the pill's tone is the quiet inactive one, not a severity hue.
- The expired moment is a `<time>` whose `datetime` is the instant; the printed date carries the meaning.
- The block's heading is an `h2` under the surface's one `h1`. The surface keeps its one labelled region (_App details_); the block adds none.
- Both actions are real links in reading order, primary first, each with its visible words as its name. Nothing is disabled and nothing animates.
- Ink is `--el-text` and `--el-text-secondary` only; no muted or faint ink is drawn.

### 21.7 Decisions made where the card left the shape open

| Open point                            | Chosen                                                                   | Why                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| The Credit block in this state        | Not drawn                                                                | 21.3: the key is revoked, and the state must not depend on a credit read               |
| The Access place in this state        | Not drawn                                                                | 21.3: nothing is served                                                                |
| Where the status word sits            | A pill beside the name and a heading in the block                        | The name line is where a reader looks for what the thing is; the block says it in full |
| The pill's tone                       | `archived`, the shipped inactive tone                                    | Expired is an ended state, not a warning about something the person can still act on   |
| Saying the app cannot be brought back | One line under the sentence                                              | **Choose a plan** would otherwise read as a way to restore this app, which it is not   |
| Where **Choose a plan** leads         | Motir's plan and billing settings, as on the expired page at the address | The two expired surfaces offer one way on, and that page is where a plan is chosen     |
| The file shape                        | A delta mock and this section, with § 16's tables carrying the state     | A change to a drawn surface is a new delta mock; the earlier mock is a record          |

## 22. A running change: Stop build, the person-stopped state and the 80% pause

Dated 2026-12-29. Mock: [`build-directly-change-run--stop.mock.html`](./build-directly-change-run--stop.mock.html), a delta mock (19 panels: 1 to 6 in English and 7 to 12 their Chinese twins; 13 the narrow widths and reduced motion in both; 14 to 16 the pause in English and 17 to 19 in Chinese; cited as **Panel N**), rendered with `renderMock` on the default axes (`warm-editorial` · `motir` · `motir`, light). It amends § 17 (17.2, 17.4 to 17.7, the **Change run status**) by composing § 4 (the **Stop build** control, its confirmation and the 80% check-in, that section's Panel 20) and § 5 (the stopped-state grammar). It draws only what changes on the Change run status. The first build's own Stop build control, stopped states and check-in stay as § 4 and § 5 publish them.

**Design system.** Motir Design, as § 17. The panels are rendered from the shipped stage rows, turn shell, failure alert, `Button` and `Modal` parts and the shipped message catalogues; an open dialog is drawn in place because the real one floats over the page. Every colour is an `--el-*` token, every shape an element-semantic shape token, and every icon is `lucide-react`'s own output. No primitive, token or string is added.

### 22.1 Elements (each named once)

| Element                           | What it is                                                                                                                                                                                                                   | Panels                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| **Change run stop control**       | A small secondary button, **Stop build**, at the trailing edge of the run's state line                                                                                                                                       | 1, 2, 4, 7, 8, 10, 13 |
| **Change run stop confirmation**  | The one dialog § 4 fixes: the title, the two sentences, **Cancel** (focused) and **Stop build** (danger)                                                                                                                     | 3, 4, 9, 10, 13       |
| **Change run stop failure alert** | The shipped failure alert with **Try again**, for a stop that was refused or never answered                                                                                                                                  | 4, 10                 |
| **Change run stopped state**      | The four stage rows with the stage the run stopped at marked stopped, and the note under them                                                                                                                                | 5, 6, 11, 12, 13      |
| **Change run stopped note**       | A band with five lines at most: the heading, what finished, what it cost, who stopped it, and that the app stays on its previous version. No control                                                                         | 5, 6, 11, 12, 13      |
| **Change run paused state**       | The state line saying the run waits for an answer, the four rows with no current stage, and the check-in under them                                                                                                          | 13, 14 to 19          |
| **Change run check-in**           | Panel 20's check-in inside the turn: a warning glyph, the title, the body, **Keep building** (primary) and **Finish up** (secondary); a refused or unanswered answer shows the shipped failure alert directly under the band | 13, 14 to 19          |

### 22.2 Placement

- The **Change run stop control** is on the state line's own row, inside Motir's turn in the conversation's thread (§ 17.3). The state line takes the width that is left and wraps inside its own column; the control keeps its full label. Where the two do not fit side by side the control drops under the line, at the leading edge (Panel 13). The page header is given no second Stop build: it describes the first build and shows **Open app** once that succeeded.
- The turn takes the thread's full width while it draws a run, so the control holds one position from queued to running to stalled, whatever the state line says.
- The **Change run stop confirmation** opens over the page, centred, on the shipped scrim. It is not anchored to the turn.
- The **Change run stop failure alert** is directly under the state line row and above the stage rows.
- The **Change run stopped note** and the **Change run check-in** are under the four stage rows, where § 17's failed and no-credit notes sit. The check-in's failure alert is directly under the check-in.
- Below `lg` the rail drops under the preview (§ 17.3) and the order inside the turn does not change.

### 22.3 State by state

| State                            | State line                                                           | Stage rows                                                                                                                           | Under the rows                                  | Stop control | Panels       |
| -------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ------------ | ------------ |
| No reading yet                   | The turn is not drawn                                                | Not drawn                                                                                                                            | Nothing                                         | Not drawn    | Not drawn    |
| Queued                           | _Waiting to start your change_                                       | All four waiting                                                                                                                     | Nothing                                         | **Drawn**    | 2, 8         |
| Running                          | _Writing your change_                                                | Finished stages done, the one being written current                                                                                  | Nothing                                         | **Drawn**    | 1, 7         |
| Stalled                          | _Taking longer than usual…_ with the stage                           | As running                                                                                                                           | Nothing                                         | **Drawn**    | 2, 8, 13     |
| Live                             | _Your change is live_                                                | All done                                                                                                                             | The spent credits and **Open app**              | Not drawn    | § 17 Panel 6 |
| Failed                           | For a screen reader only                                             | The failing stage marked failed                                                                                                      | The failed note with its retry                  | Not drawn    | § 17 Panel 7 |
| Stopped for no credit            | For a screen reader only                                             | The stage it stopped before marked stopped                                                                                           | The no-credit note with **Top up credit**       | Not drawn    | § 17 Panel 7 |
| Paused at 80%                    | _Paused, waiting for your answer._                                   | Finished stages done, every other waiting, none current                                                                              | The **Change run check-in**                     | Not drawn    | 14, 17       |
| Paused, an answer out            | As paused                                                            | As paused                                                                                                                            | Both controls disabled, the pressed one pending | Not drawn    | 15, 18       |
| Paused, refused or unanswered    | As paused                                                            | As paused                                                                                                                            | Both controls offered, and the failure alert    | Not drawn    | 16, 19       |
| Stopped by a person              | For a screen reader only; the note carries the visible heading       | Finished change stages done, the stage it stopped at stopped, later stages and the deploy row waiting; no line marks a current stage | The **Change run stopped note**                 | Not drawn    | 5, 6, 11, 12 |
| Unreadable                       | The read error with **Try again** takes the turn's place             | Not drawn                                                                                                                            | Nothing                                         | Not drawn    | § 17         |
| Confirmation open                | Unchanged under the dialog                                           | Unchanged                                                                                                                            | Unchanged                                       | **Drawn**    | 3, 9, 13     |
| Stop request out                 | Unchanged under the dialog; the confirm action is pending            | Unchanged                                                                                                                            | Unchanged                                       | **Drawn**    | 4, 10, 13    |
| Stop request accepted            | The dialog closes; the run keeps its state until the reading changes | Unchanged                                                                                                                            | Unchanged                                       | **Drawn**    | 1, 2         |
| Stop request refused, unanswered | The dialog closes; the failure alert is under the state line         | Unchanged                                                                                                                            | Unchanged                                       | **Drawn**    | 4, 10        |

**A reader who may not deploy the app** gets every state above with the stop control absent in every form: no disabled button, no placeholder and no line saying who can. While the run is paused they read the check-in's words and are offered neither control (Panels 1, 7, 14, 17). The stopped note is the same for everyone.

A stop takes effect at the end of the stage the run is on, so nothing says stopped, and the check-in does not leave, on the browser's word. Only the reading changes the state.

### 22.4 Copy (en and zh)

| String                                      | en                                                                                                                                                                                                 | zh                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Change run stop control                     | Stop build                                                                                                                                                                                         | 停止构建                                                                                                           |
| Confirmation title                          | Stop this build?                                                                                                                                                                                   | 要停止这次构建吗？                                                                                                 |
| Confirmation body                           | The build stops at the end of the stage it is on. The stages already finished and what they cost are kept.                                                                                         | 构建会在当前阶段结束后停止。已完成的阶段及其消耗会保留。                                                           |
| Confirm action                              | Stop build                                                                                                                                                                                         | 停止构建                                                                                                           |
| Cancel                                      | Cancel                                                                                                                                                                                             | 取消                                                                                                               |
| Stop failure alert · retry                  | The stop didn't go through. The build is still running. · Try again                                                                                                                                | 停止请求没有生效。构建仍在继续。 · 重试                                                                            |
| Stopped heading                             | This build was stopped                                                                                                                                                                             | 此构建已停止                                                                                                       |
| Finished line                               | Finished stages: {stages}.                                                                                                                                                                         | 已完成的阶段：{stages}。                                                                                           |
| Finished line, no stage finished            | No stage had finished yet.                                                                                                                                                                         | 还没有完成的阶段。                                                                                                 |
| Cost line                                   | Spent so far: {credits} credits.                                                                                                                                                                   | 目前已消耗 {credits} 额度。                                                                                        |
| Cost line, no spend recorded                | Spent so far: not recorded.                                                                                                                                                                        | 目前已消耗：未记录。                                                                                               |
| Who line                                    | Stopped by {name}.                                                                                                                                                                                 | 由 {name} 停止。                                                                                                   |
| Previous-version line (shipped)             | The app stays on its previous version.                                                                                                                                                             | 应用保持在之前的版本。                                                                                             |
| Paused state line                           | Paused, waiting for your answer.                                                                                                                                                                   | 已暂停，等待你的选择。                                                                                             |
| Check-in title                              | The build is at 80% of its budget                                                                                                                                                                  | 构建已用掉 80% 的预算                                                                                              |
| Check-in body                               | The build pauses at the end of the stage it is on and spends nothing while it waits. Keep building carries on from where it paused; Finish up skips the remaining stages and finishes what exists. | 构建会在当前阶段结束后暂停，等待期间不会消耗额度。继续构建会从暂停处接着写；收尾会跳过剩余阶段，把现有的内容完成。 |
| Check-in choices                            | Keep building · Finish up                                                                                                                                                                          | 继续构建 · 收尾                                                                                                    |
| Check-in failure alert · retry              | Your answer didn't go through. The build is still paused. · Try again                                                                                                                              | 选择没有提交成功。构建仍在暂停中。 · 重试                                                                          |
| A pending control, reduced motion (shipped) | Loading…                                                                                                                                                                                           | 加载中…                                                                                                            |

`{stages}` is the change stages that finished, by § 17's stage names, joined as a list in the reader's language. It never names the deploy row. The who line is left out when nobody is named; the finished line and the cost line always draw, in their own words when there is nothing to say. The names, the figures (41, 23 and 6 credits) and the request drawn are examples.

### 22.5 Token roles

| Element                         | Role                                                                                                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change run stop control         | The shipped secondary `Button`, small: `--height-btn-sm`, `--radius-btn`, border `--el-button-border`, ink `--el-text`, focus ring `--focus-ring-color`. No icon                                                                                     |
| Change run stop confirmation    | The shipped modal recipe at its middle size: `--radius-modal`, `--shadow-modal`, fill `--el-page-bg`, border `--el-border`, scrim `--el-overlay-scrim`; title in the serif face, body `--el-text-secondary`; **Cancel** ghost, **Stop build** danger |
| Failure alerts (stop, check-in) | The shipped failure alert: border `--el-danger`, fill `--el-danger-surface`, ink `--el-text-strong`, glyph `--el-danger-on-surface`                                                                                                                  |
| Change run stopped note         | Fill `--el-tint-peach`, ink `--el-text-strong`, `--radius-card`, `--spacing-card-padding-12`. No failure tint and no failure glyph                                                                                                                   |
| Change run check-in             | Panel 20's roles: fill `--el-tint-peach`, border `--el-border-soft`, ink and glyph `--el-text-strong`, `--radius-card`, `--spacing-card-padding-12`; a small primary and a small secondary `Button`                                                  |
| Stage rows                      | § 17.6's markers: done `--el-tint-mint`, stopped `--el-tint-peach` with the pause glyph, waiting `--el-border-strong`, the line between them `--el-border`                                                                                           |

### 22.6 Accessibility contract

- The state line labels the stage list in every state. When the run is stopped the line is there for a screen reader only and the note carries the visible heading, so one heading names the run and its stages.
- Every marker reads as its text label and by its shape, never by colour alone. The stage a stopped run ended at is the list's current step, as § 17's no-credit row is. A paused run has no current step.
- The stopped note and the check-in are status regions, announced politely: a person asked for the stop, and a pause is a question and not a failure. The failed and no-credit notes of § 17 keep their alert role.
- The confirmation is a modal dialog. It traps focus and opens with focus on **Cancel**; Escape, **Cancel** and the close control close it and send nothing; focus returns to the control that opened it. While the request is out all of them are inert.
- Each failure alert announces as an alert and moves focus to its retry.
- At a narrow width nothing is clipped: the control drops under the state line, the dialog keeps its two buttons on one row, the note's lines wrap in the band and the check-in's two controls stack at full width, **Keep building** first (Panel 13).
- Under `prefers-reduced-motion` nothing pulses, spins or counts. A pending control shows the shipped loading word in place of its spinner; at any setting it is disabled and marked busy.
- Ink is `--el-text`, `--el-text-strong`, `--el-text-secondary` or `--el-danger-on-surface`. No muted or faint ink is drawn on a surface.

### 22.7 What this section supersedes

Nothing. It adds two states, a control, a dialog and an alert to the Change run status. Every other state line, row, note and control of § 17 is unchanged, and so are § 4 and § 5.

### 22.8 Decisions made where the card left the shape open

| Open point                                        | Chosen                                                               | Why                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Where the stop control sits on a change           | On the run's state line, inside its turn, and not in the page header | The header describes the first build and shows **Open app**; the turn is the only surface that describes a change       |
| Which states offer it                             | Queued, running and stalled only; a paused run offers none           | They are the states a stop can act on. A paused run waits on the check-in, whose two answers are what it offers         |
| Which dialog                                      | § 4's confirmation, shared and unchanged                             | One set of words keeps a first build and a change from drifting apart                                                   |
| What a stopped change adds to the stopped grammar | The shipped previous-version line, last in the note                  | The failed and no-credit change states already say it                                                                   |
| Ways on from a stopped change                     | None                                                                 | **Try again** and **Make a plan** start a new project while this app keeps running, and the composer is beside the turn |
| How the stopped note announces                    | A status region                                                      | The person asked for the stop                                                                                           |
| Where the check-in sits on a paused change        | Under the four rows, with Panel 20's words and controls              | The turn is the only surface that describes a change, and its other notes sit there                                     |
| What a reader without the right to deploy sees    | No control in any form                                               | The page offers no stand-in for a control that is not theirs to press                                                   |
| Which stages the finished line names              | The change stages that finished, never the deploy row                | A stopped change asks for no deploy                                                                                     |
| The turn's width while it draws a run             | The thread's full width                                              | A turn as wide as its words would move the control each time the state line changes                                     |
| When the check-in's controls stack                | By the width of the check-in itself, not of the window               | The rail is narrow on a wide window and wide on a tablet, where it sits under the preview                               |
| How a pending control reads under reduced motion  | The shipped loading word in place of the spinner                     | The pending state has to be words when nothing may move, and no new string is needed                                    |
