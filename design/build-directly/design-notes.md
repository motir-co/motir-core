# Build directly — design notes

Design reference for the `build-directly` UI area: what a person sees from the moment they choose **Build directly** (with **Internal tool** or **MVP** picked) after typing an idea, until they hold a running app or a stopped build.

Asset: [`build-directly-progress-and-app-page.mock.html`](./build-directly-progress-and-app-page.mock.html). It is rendered from the real shipped parts (`Button`, `Pill`, `ErrorState`, `SectionLabel`) with `renderMock`, on the default style, palette and type axes. Panels are numbered 0 to 20 in the mock and cited below as **Panel N**.

## 0. The answer in one line

**Revision 3 (after review).** The progress page now uses the whole screen with no narrow centred column, and the live preview is the main part: it takes the width and height, with the stages, activity, time and credit moved into a slim rail beside it. The app page does the same: the band spans the page and the app frame fills everything under it. Panels 1 to 20 are redrawn at full width; section 4 and the app page section describe the layout.

**Revision 2 (after review).** The first version was drawn without looking at how comparable builders show a build. This revision starts from that (section 14) and changes the design in five ways: a **live preview** now sits beside the progress, an **activity** list says in plain words what is being written, each finished stage shows **what it cost**, there is a **Stop build** control and a **check-in at 80% of the budget** (Keep building or Finish up), and the no-credit state covers a member who cannot top up and a free allowance that resets. Panels 19 and 20 are new; panels 1 to 10 were redrawn.

Three surfaces, one flow. A **progress page** that reads as alive without a spinner (stage list, elapsed time against a stated target, a running credit figure), an **app page** whose header band carries an unremovable use-case label, the credit cost against its budget, and an expiry only where the rule allows, and **four stopped states** that each say why, what to do next, and what was already made.

The old name for a direct build appears nowhere on any surface, in English or Chinese. The two use cases are named **Internal tool** and **MVP**.

## 1. The two use cases and the one rule that shapes the page

| Use case                           | Kept?                      | Who can open it by default  | Expires?                |
| ---------------------------------- | -------------------------- | --------------------------- | ----------------------- |
| **Internal tool**                  | Yes, and it keeps changing | Members of the project only | **Never**               |
| **MVP, anonymous** (not signed in) | No                         | Anyone with the address     | **Yes, after 24 hours** |
| **MVP, free**                      | No                         | Anyone with the address     | **Yes, after 7 days**   |
| **MVP, paid**                      | Yes                        | Anyone with the address     | **Never**               |

The expiry rule is drawn exactly once, in the band: an expiry line exists **only** on an anonymous or free MVP (Panel 14). An internal tool and a paid MVP show no expiry line, no countdown and no keep-it action (Panels 13, 14, 18). The tombstone is therefore drawn for an MVP only (Panel 11). The durations and the credit figures drawn (10 minutes, 3 minutes, 600 credits, 80%) are the figures the mock needs in order to show the states; they are read from configuration by the surface that builds this, and the design fixes where they appear, not their values.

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
| 4   | Expired address → tombstone           | The expired MVP's address shows the tombstone, never the app. Its overview row becomes the expired entry (Panels 11, 17)                                                             | **Expired** pill; primary action **Start again from an idea**                                                                                                             |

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

| State                                            | Heading                                                                            | Why (plain words)                                                                                                                                                          | Next action                                                                                                                                                                              | Made so far                                                                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **No credit** (refused before or during the run) | Your organisation has no credit left, or, when not signed in, **Sign in to build** | The build stopped before a named stage because there is no credit to run it; a visitor who is not signed in has used the allowance for visitors, which resets at 00:00 UTC | **Top up credit** (a person who can), **Ask an owner to top up** (a member who cannot; it messages an owner and names the build), **Sign in** (not signed in), plus **Back to the idea** | The stages done so far and credit spent; "Nothing yet. The build was refused before it started" when refused up front |
| **Budget exhausted mid-run**                     | The budget for this build is used up                                               | It stopped at a stage boundary, before the named stage, at the cap                                                                                                         | **Raise the budget and continue**, **Open what was made**                                                                                                                                | The partial result and the cost so far                                                                                |
| **Generation failed**                            | Writing the screens did not finish (names the failing stage)                       | The generator could not finish that stage                                                                                                                                  | **Try this stage again**, **Back to the idea**; the credit cost of the failed attempt is stated                                                                                          | Stages kept; a retry starts at the failed stage                                                                       |
| **Expired** (anonymous or free MVP only)         | This MVP has expired                                                               | The time the MVP is kept for is up, with the exact duration                                                                                                                | **Start again from an idea**; **Sign in to keep the next one** (anonymous) or **Choose a plan** (free)                                                                                   | Address, stages generated, credits spent                                                                              |

The expired tombstone is a card on its own page, never the app. An internal tool and a paid MVP have no expired state.

## 6. The app page (Panels 13 to 16, 18)

A header band above the app, spanning the full page width with no centred column (revision 3). The band has three rows. Under it the app frame, a browser-style card with Reload and Open in a new tab, fills the rest of the window in width and height.

**Row 1.** The **use-case label** (the shipped `Pill`; persistent and unremovable: it has no close control and no menu), a link-styled disclosure **What “Internal tool” means** / **What “MVP” means** that opens one line below the row, the app name, the address as a code chip, and at the trailing edge the **reserved places**.

**Row 2 (disclosure, when open).** Internal tool: _Kept by your team and changed by asking. Only members of this project can open it unless you open it up. It never expires._ MVP: _A first version to show or test an idea. Tests are not generated and the pipeline is off. It can become a planned project._

**Row 3.** On the left **Credit cost**: label, `spent / cap credits · percent`, a meter, and a source line saying where the cap comes from (_Cap set by your Pro plan, per build_ / _Cap set by the free allowance, per build_ / _Cap set by the allowance for visitors who are not signed in_). On the right, **only on an anonymous or free MVP**: **Expires in 23 h 41 min** with the keep-it action (**Sign in to keep it** / **Choose a plan to keep it**) and a line on what happens at the end.

**The reserved places.** The band does not need redrawing when they are filled, because their positions are fixed here. Each is drawn only as an empty, labelled, dashed slot:

| Slot                    | Position                                     | Shown on           |
| ----------------------- | -------------------------------------------- | ------------------ |
| **Switch-to-plan slot** | place A, first at the trailing edge of row 1 | MVP only           |
| **Change-request slot** | place A (the same position)                  | Internal tool only |
| **Access slot**         | place B, immediately after place A           | Both               |

Nothing of what happens inside a slot is drawn: no menu, no states.

**State by state**

| State                | What changes                                                                                                                                                                                     | Panel |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| Internal tool        | Label, credit, change-request slot, access slot; no expiry                                                                                                                                       | 13    |
| MVP anonymous / free | As above, plus the expiry block and keep-it action; switch-to-plan slot                                                                                                                          | 14    |
| MVP paid             | No expiry block                                                                                                                                                                                  | 14    |
| Near budget          | At **80%** of the cap the meter takes the warning fill, shows a **Near limit** pill and a line says new changes may stop at the cap                                                              | 15    |
| Budget exhausted     | The meter takes the danger fill, shows a **Limit reached** pill, and a line says the app keeps running but will not change or generate more and, on a free allowance, when it resets (00:00 UTC) | 15    |
| Loading              | The name and the credit block are skeletons, the frame says _Opening …_                                                                                                                          | 16    |
| App unreachable      | The band stays; only the frame shows `ErrorState` _We can’t reach this app right now_ with a retry, and says code and credit are unchanged                                                       | 16    |

## 7. Surface by state

| Surface        | Empty                                                                                                                  | Loading                                                                     | Error                                                                     | Other states drawn                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Progress page  | Queued: all stages waiting, preview waiting, credit 0 (Panel 1)                                                        | Skeleton title and five rows (Panel 12)                                     | `ErrorState`, can’t read progress (Panel 12)                              | Running, stalled, reduced motion, completed, failed, no credit, budget exhausted (Panels 2–10) |
| App page       | The frame before the app has drawn anything: the placeholder in the frame (Panel 13)                                   | Skeleton band and _Opening …_ frame (Panel 16)                              | App unreachable, band kept (Panel 16)                                     | Internal tool, MVP × 3, near budget, budget exhausted (Panels 13–15)                           |
| Overview entry | _Nothing built directly yet. Describe an idea to build an internal tool or an MVP._ (Panel 17)                         | Skeleton row (Panel 17)                                                     | _Couldn’t load the builds in this project._ with **Try again** (Panel 17) | Built, building, stopped, expired (Panel 17)                                                   |
| Tombstone      | Not applicable as an empty state: it is the empty state of an expired address; drawn for anonymous and free (Panel 11) | The progress skeleton is reused while the address is resolved (Panel 12)    | The same _can’t read_ `ErrorState` is reused (Panel 12)                   | Anonymous and free variants (Panel 11)                                                         |
| Reserved slots | Every slot is empty by design (Panel 18)                                                                               | Not applicable: a slot has no content of its own here, so it has no loading | Not applicable: a slot has no content of its own here, so it has no error | Per-use-case presence (Panel 18)                                                               |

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

| Key                    | en                                                                                                                         | zh                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| useCase.internal       | Internal tool                                                                                                              | 内部工具                                                                                   |
| useCase.mvp            | MVP                                                                                                                        | MVP                                                                                        |
| useCase.internal.means | Kept by your team and changed by asking. Only members of this project can open it unless you open it up. It never expires. | 由你的团队长期使用，通过提出需求来修改。除非你开放，否则只有本项目成员能打开。它永不过期。 |
| useCase.mvp.means      | A first version to show or test an idea. Tests are not generated and the pipeline is off. It can become a planned project. | 用来展示或验证想法的第一个版本。不生成测试，流水线关闭。可以转为有计划的项目。             |
| stopped.noCredit.title | Your organisation has no credit left                                                                                       | 你的组织已没有额度                                                                         |
| stopped.signIn.title   | Sign in to build                                                                                                           | 登录后再构建                                                                               |
| stopped.budget.title   | The budget for this build is used up                                                                                       | 本次构建的预算已用完                                                                       |
| stopped.failed.title   | Writing the screens did not finish                                                                                         | 屏幕页面没有写完                                                                           |
| stopped.expired.title  | This MVP has expired                                                                                                       | 这个 MVP 已过期                                                                            |
| credit.label           | Credit cost                                                                                                                | 额度消耗                                                                                   |
| credit.value           | {spent} / {cap} credits                                                                                                    | {spent} / {cap} 额度                                                                       |
| expiry.label           | Expires in {time}                                                                                                          | 将在 {time} 后过期                                                                         |
| expiry.keep.anonymous  | Sign in to keep it                                                                                                         | 登录以保留                                                                                 |
| expiry.keep.free       | Choose a plan to keep it                                                                                                   | 选择套餐以保留                                                                             |
| progress.title.running | Building your {useCase}                                                                                                    | 正在构建你的{useCase}                                                                      |
| progress.stage.1       | New repository created in Motir and added to the project                                                                   | 已在 Motir 创建新仓库并加入项目                                                            |
| progress.stage.2       | Starter copied                                                                                                             | 已复制起始模板                                                                             |
| progress.stage.3       | Pipeline left off                                                                                                          | 流水线保持关闭                                                                             |
| progress.stage.4       | Entities and schema                                                                                                        | 实体和数据结构                                                                             |
| progress.stage.5       | Screens                                                                                                                    | 屏幕页面                                                                                   |
| progress.stage.6       | Domain logic and AI-backed actions                                                                                         | 业务逻辑和 AI 操作                                                                         |
| progress.stage.7       | Deploy to motir.site                                                                                                       | 部署到 motir.site                                                                          |
| progress.existingRepo  | A new repository, {new}, is created next to {existing}. {existing} is not touched.                                         | 在 {existing} 旁边新建仓库 {new}，{existing} 不会被改动。                                  |
| progress.leave         | You can leave this page. The build keeps going, and you will find it in the project’s repositories list.                   | 你可以离开此页，构建会继续，之后可在项目的仓库列表中找到。                                 |
| cta.confirm            | Build it directly                                                                                                          | 直接构建                                                                                   |
| cta.open.internal      | Open internal tool                                                                                                         | 打开内部工具                                                                               |
| cta.open.mvp           | Open MVP                                                                                                                   | 打开 MVP                                                                                   |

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
| No page describes an expiring anonymous app, a stall state or a tombstone                                                                                                               | all                                                                                                                                                               | These states are Motir's own and follow the product rules, not a reference                                                                                                                        |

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

## 16. A directly built app's structure panel and the switch to a plan

Asset: [`build-directly-structure-panel-and-switch-to-plan.mock.html`](./build-directly-structure-panel-and-switch-to-plan.mock.html), a new full mock (13 panels in English, and Chinese renderings of panels 2 and 6 and two Chinese boards, cited below as **Panel N**), rendered with `renderMock` from the shipped parts (`Button`, `Card`, `Pill`, `EmptyState`, `ErrorState`, `Input`, `Segmented`, `Spinner`) and the shipped plan-card chip, on the default axes (`warm-editorial` · `motir` · `motir`, light). It fills the **switch-to-plan slot** that § 6 placed at the trailing edge of row 1 of the app page and does not redraw the page, its band, its credit line or its stopped states. It supersedes the earlier version of this section, which was keyed on a use case and routed through a repositories list; nothing here is keyed on a use case, and no path crosses a repositories list.

**Design system.** `package.json` depends on `@motir/design-system` and `app/globals.css` imports its `theme.css`: Motir Design. Every colour is an `--el-*` token and every shape a shape token; no raw value is drawn.

### 16.1 Where each behaviour comes from

| Behaviour drawn                                                                                                                          | Requirement line                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The panel and the control are drawn for every directly built app, whoever chose Build it directly; no use-case question and no exclusion | Epic: Build it directly creates a build-directly project and lands the person on the built app's page, with no internal-tool or first-version question on the choice screen |
| The control moves the app onto the plan path and, in a build-directly project, first shows the conversion notice                         | Epic: an app built to show or test an idea can be switched to the plan path; the conversion decision: changing to a regular project shows what changes first                |
| The app is reached from Motir itself, by the Apps room or by the project's own navigation, never through a repositories list             | Epic: the app is reached without crossing a repositories list                                                                                                               |
| The anonymous disabled reason; the expired exclusion                                                                                     | Epic: expiry applies only to apps built by anonymous or free people                                                                                                         |
| No drawn string uses the retired early-build name                                                                                        | Epic: the name is retired                                                                                                                                                   |

### 16.2 Elements (each named once)

| Element                           | What it is                                                                                                                                                                         | Panels     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **Structure-panel entry control** | Secondary small `Button` **What was built** with a list-tree glyph and the count of entities and screens, first in the switch-to-plan slot; `aria-pressed` while the panel is open | 1, 1b, 2   |
| **Structure panel**               | A side drawer (`Card`, 480 px; a full-width sheet on a phone) holding a header, the switch-to-plan control, and the grouped rows                                                   | 2 to 10    |
| **Entity row**                    | One `<li>`: `Database` glyph, name, field count; trailing the **link chip** or the not-planned-yet state                                                                           | 2 to 5, 9  |
| **Screen row**                    | One `<li>`: `AppWindow` glyph, name, route in mono; trailing the same                                                                                                              | 2 to 5, 9  |
| **Link chip**                     | The shipped plan-card chip (`WorkItemRefChip`, `design/work-items/internal-links.mock.html`): type glyph, mono key, title, status dot; opens the card                              | 2, 3, 4, 9 |
| **Linked marker**                 | `Pill severity="success"` with a check glyph, under the chip                                                                                                                       | 2, 3, 9    |
| **Not-planned-yet state**         | Text, no link, no marker                                                                                                                                                           | 3          |
| **Stale-link marker**             | `Pill severity="warning"` with an alert glyph, and the chip's border turns dashed                                                                                                  | 4, 9       |
| **Structure-panel empty state**   | `EmptyState`                                                                                                                                                                       | 5          |
| **Structure-panel loading state** | Skeleton rows, `role="status"`, `aria-busy`                                                                                                                                        | 5          |
| **Structure-panel read error**    | `ErrorState` with **Try again**; never drawn as the empty state                                                                                                                    | 5          |
| **Many-rows state**               | Fixed header, control and filter; a scrolling list; groups that collapse and report how many rows need attention                                                                   | 9          |
| **Switch-to-plan control**        | A primary `Button` **Make a plan**, mirrored at the top of the panel and in the band's slot                                                                                        | 2, 6, 7, 8 |
| **Switch explanation**            | Click-open disclosure (**What changes**, `aria-expanded`); never on hover                                                                                                          | 6, 7, 10   |
| **Plan-in-progress state**        | Loading button **Starting the plan…** and a line saying the person can leave                                                                                                       | 6, 7       |
| **Open-plan state**               | **Open plan** (secondary, arrow-out glyph) and a **Plan ready** pill; every row now links                                                                                          | 2, 6       |
| **Switch error state**            | Danger-bordered notice with **Try again**, which leads to one plan, never a second                                                                                                 | 6          |
| **Disabled reason**               | Text beside a disabled control, with a lock glyph                                                                                                                                  | 6, 8       |

The **switch-to-plan slot** is claimed by the name § 6 gave it. Its two controls are the entry control and the switch-to-plan control.

### 16.3 Entry path (Panels 1 and 1b)

Regular project: **Apps room** (the **App row**'s **Open app page control**, named from the hosted-apps design) → the app's page → the **structure-panel entry control** in the switch-to-plan slot → the **structure panel**, with the **switch-to-plan control** at its top. Build-directly project: the **App nav row** (named from the build-directly project design) → the same page → the same two steps. The panel has no page of its own: the page's own address plus a panel parameter reopens it, and closing the drawer removes the parameter. No path crosses a repositories list or a repository page. Who can open the panel and use the switch is Panel 1c.

### 16.4 Surface by state

| Surface                | Populated     | No card yet              | Stale         | Empty              | Loading            | Read error                         | Many rows     |
| ---------------------- | ------------- | ------------------------ | ------------- | ------------------ | ------------------ | ---------------------------------- | ------------- |
| Entry control          | Panel 2       | Panel 3                  | Panel 4       | Panel 5            | Panel 5            | Panel 5                            | Panel 9       |
| Structure panel header | Panel 2       | Panel 3                  | Panel 4       | Panel 5 (no count) | Panel 5 (Reading…) | Panel 5 (no count)                 | Panel 9       |
| Switch-to-plan control | Open plan (2) | Default or Open plan (3) | Open plan (4) | Default (5)        | Default (5)        | Not drawn: the error stands in (5) | Open plan (9) |
| Entity and screen rows | Panel 2       | Panel 3                  | Panel 4       | Not drawn          | Skeleton (5)       | Not drawn                          | Panel 9       |
| Link chip              | Solid (2)     | Not drawn                | Dashed (4)    | Not drawn          | Not drawn          | Not drawn                          | Panel 9       |
| Not-planned-yet state  | Not drawn     | Panel 3                  | Not drawn     | Not drawn          | Not drawn          | Not drawn                          | Panel 9       |
| Stale-link marker      | Not drawn     | Not drawn                | Panel 4       | Not drawn          | Not drawn          | Not drawn                          | Panel 9       |

| Switch state      | Default                                                             | In progress                        | Done      | Failed    | Disabled: no credit   | Disabled: anonymous   | Disabled: member      |
| ----------------- | ------------------------------------------------------------------- | ---------------------------------- | --------- | --------- | --------------------- | --------------------- | --------------------- |
| Control           | Make a plan                                                         | Starting the plan… (not clickable) | Open plan | Try again | Disabled              | Disabled              | Disabled              |
| Explanation       | Click-open (6, 7, 10)                                               | Not drawn                          | Not drawn | Not drawn | Opens on What changes | Opens on What changes | Opens on What changes |
| Conversion notice | Opens first in a build-directly project; never in a regular one (7) | Behind the notice's Confirm (7)    | Not drawn | Not drawn | Not drawn             | Not drawn             | Not drawn             |
| Panel             | 6, 7                                                                | 6, 7                               | 2, 6      | 6         | 6                     | 6                     | 8                     |

Expired: an exclusion (Panel 13). An app built by an anonymous or free person expires; once it is gone the panel is not reachable and the app's page shows the expired state the expiry design owns. An app built by a paying person or a member has no expired state.

### 16.5 The conversion step (Panel 7)

In a build-directly project, pressing **Make a plan** opens the conversion notice of § 15 (named, not redrawn) with one more line at the end of its consequence list. **Confirm** leads to the plan-in-progress state; **Cancel** closes the notice and the control is back in its default state, nothing changed. In a regular project no notice opens. A member who may not make a plan sees the disabled reason (Panel 8), which in a build-directly project also says that making the plan changes the project to a regular one.

### 16.6 Copy (en and zh)

| Element                                     | en                                                                                                                                                                                           | zh                                                                                                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Entry control                               | What was built                                                                                                                                                                               | 已构建的内容                                                                                                                 |
| Slot label                                  | Switch-to-plan slot                                                                                                                                                                          | 切换到计划位                                                                                                                 |
| Groups                                      | Entities · Screens                                                                                                                                                                           | 实体 · 界面                                                                                                                  |
| Field count                                 | {n} fields                                                                                                                                                                                   | {n} 个字段                                                                                                                   |
| Linked marker · stale-link marker           | Linked · Card changed                                                                                                                                                                        | 已关联 · 卡片已变更                                                                                                          |
| Not-planned-yet state                       | Not planned yet                                                                                                                                                                              | 尚未规划                                                                                                                     |
| Switch-to-plan control                      | Make a plan                                                                                                                                                                                  | 制定计划                                                                                                                     |
| Explanation trigger · title                 | What changes · What changes when you make a plan                                                                                                                                             | 有哪些变化 · 制定计划后有哪些变化                                                                                            |
| Explanation 1                               | It is the same app on the same starter. Nothing is copied or moved.                                                                                                                          | 仍是同一个应用，基于同一个起始模板，不会复制或迁移任何内容。                                                                 |
| Explanation 2                               | Motir drafts a plan on the real planning path: you review it and approve it, as for any project.                                                                                             | Motir 通过真实的规划流程起草计划：你像对待其他项目一样审阅并批准。                                                           |
| Explanation 3                               | The setup task in the foundation epic turns the pipeline on, so tests and checks start running on the code.                                                                                  | 基础史诗里的设置任务会开启流水线，测试和检查随即开始运行。                                                                   |
| Explanation 4                               | Your app keeps running while the plan is made. Each entity and screen then links to its plan card.                                                                                           | 制定计划期间你的应用照常运行。随后每个实体和界面都会关联到各自的计划卡片。                                                   |
| Explanation 5 (build-directly project only) | This project becomes a regular project. You see what changes before you confirm.                                                                                                             | 这个项目会变成常规项目。确认之前你会看到会发生的变化。                                                                       |
| In progress · line                          | Starting the plan… · Reading the entities and screens into plan cards. You can leave this page; the plan keeps going.                                                                        | 正在启动计划… · 正在把实体和界面整理成计划卡片。你可以离开此页面，计划会继续进行。                                           |
| Done · pill                                 | Open plan · Plan ready                                                                                                                                                                       | 打开计划 · 计划已就绪                                                                                                        |
| Failed                                      | The plan could not be started. Nothing was changed and no credit was used. Try again: it makes one plan for this app, never a second.                                                        | 无法启动计划。没有任何改动，也没有使用额度。请重试：每个应用只会生成一份计划，不会重复生成。                                 |
| Disabled: no credit                         | No credit left. Making a plan uses credit, and there is none left. Top up to continue; your app keeps running. · Top up credit                                                               | 额度已用完。制定计划需要使用额度，而额度已用完。请充值后继续；你的应用照常运行。 · 充值额度                                  |
| Disabled: anonymous                         | Sign in to make a plan. A plan needs an account. Signed in, this app is kept for you, no longer expires, and no longer carries the lower limits of a visitor who is not signed in. · Sign in | 登录后才能制定计划。制定计划需要账号。登录后，这个应用会为你保留，不再过期，也不再受未登录访客较低的限额约束。 · 登录        |
| Disabled: member                            | Only owners and admins can make a plan. You can read what was built and open any plan card you can see. Ask an owner or admin of this project to make the plan.                              | 只有所有者和管理员可以制定计划。你可以查看已构建的内容并打开任何你有权查看的计划卡片。请让此项目的所有者或管理员来制定计划。 |
| Notice's added line                         | A plan is then made for this app on the real planning path.                                                                                                                                  | 随后会在真实的规划流程上为这个应用制定计划。                                                                                 |
| Empty                                       | Nothing built yet · Entities and screens appear here as the generator writes them.                                                                                                           | 还没有构建内容 · 生成器写出实体和界面后，它们会出现在这里。                                                                  |
| Read error                                  | Couldn’t read what was built · The list of entities and screens, or their plan cards, could not be read. Nothing was changed. · Try again                                                    | 无法读取已构建的内容 · 无法读取实体和界面列表，或它们的计划卡片。没有任何改动。 · 重试                                       |
| Loading                                     | Reading what was built                                                                                                                                                                       | 正在读取已构建的内容                                                                                                         |
| Entry-path labels                           | Apps room · App row · Open app page · Build                                                                                                                                                  | 应用 · 应用行 · 打开应用页 · 构建                                                                                            |

No string uses the retired early-build name or names a repository, in either language.

### 16.7 Accessibility contract

The structure list is a semantic list, one item per entity or screen, under a labelled group. Each link chip's accessible name includes the entity or screen name. The switch explanation is a disclosure with `aria-expanded`, opened by click and closed by Escape or a second click. The disabled reason is stated in text beside the control, never only by the disabled look. Loading is announced as a status and the read error as an alert. Focus is visible on every control, the scrolling list is reachable by keyboard, and motion respects `prefers-reduced-motion`. Captions use `--el-text-secondary`; `--el-text-muted`, `--el-text-faint` and `--el-danger-text` are not used.

### 16.8 Decisions made where the card left the shape open

- The panel is a side drawer, the conversion notice is named and one line is added to it, and the panel's address is the page's own address plus a parameter; none of these needs a route this design names.
- Only owners and admins may use the switch, because it spends credit and, in a build-directly project, changes the project's type.
- The failed-generation case is the app page's failed state and is not drawn; the panel's empty state covers generation still running.
- The band's other elements are drawn as dashed outlines labelled with the design that owns them, as in § 6.
