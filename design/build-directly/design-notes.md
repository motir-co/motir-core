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

| Element                             | What it is                                                                                                                                                                                               | Panels                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| **App's own surface**               | The settings room: a serif `h1` holding the app's name, the **App surface header** card, then, in a build-directly project only, the three places. Labelled region _App details_ around the header card. | 3 to 12, 15 to 20        |
| **App surface header**              | The card under the name: the Credit block and, where the app has one, the Expiry block                                                                                                                   | 3 to 9, 12, 15 to 20     |
| **Credit block**                    | Label, `spent / cap credits · percent`, the meter, the source line, and the near-budget and exhausted lines                                                                                              | 3 to 9, 12, 15 to 20     |
| **Expiry block**                    | Drawn only for an app that has one: the expiry line, a line on what happens at the end and the keep-it action                                                                                            | 4, 5, 7, 12, 15, 19      |
| **Structure-panel place**           | The first place (main column, first). Empty and labelled, on a build-directly project only                                                                                                               | 3 to 8, 11, 12, 15 to 20 |
| **Switch-to-plan place**            | The second place (side column, first). Empty and labelled, on a build-directly project only                                                                                                              | 3 to 8, 11, 12, 15 to 20 |
| **Access place**                    | The third place (side column, second). Empty and labelled, on a build-directly project only                                                                                                              | 3 to 8, 11, 12, 15 to 20 |
| **App surface loading skeleton**    | Skeleton name and credit block, three skeleton places, and a status line                                                                                                                                 | 8, 18                    |
| **App surface read error**          | The shipped `ErrorState` with its reason and **Try again** in the surface body, name kept                                                                                                                | 9, 18                    |
| **App surface not-found state**     | The shipped settings not-found `EmptyState` with **Back to project settings**                                                                                                                            | 10, 18                   |
| **App settings rail entry**         | The **App** row of the project settings rail in a build-directly project, beside **Project type**                                                                                                        | 2, 16                    |
| **App nav row**                     | Unchanged: the build-directly navigation's primary row (**Build**), which still opens the built app's page                                                                                               | 2, 16                    |
| **Built app's page**                | The page frame (a breadcrumb line) and the app frame, nothing else                                                                                                                                       | 1, 12 to 14, 17, 20      |
| **App frame**                       | The browser-style card with the app's address, **Reload** and **Open in a new tab**, holding the running app                                                                                             | 12 to 14, 17, 20         |
| **App frame opening state**         | The frame saying it is opening the app, with the app's blocks as placeholders                                                                                                                            | 14, 17                   |
| **App frame app-unreachable state** | The shipped `ErrorState` with **Try again** in the frame; nothing above the frame                                                                                                                        | 14, 17                   |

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

| Element                      | Populated                                           | Starting                      | Near budget                   | Budget exhausted                | Loading                  | Read error                | Not found | Narrow                         | Chinese                |
| ---------------------------- | --------------------------------------------------- | ----------------------------- | ----------------------------- | ------------------------------- | ------------------------ | ------------------------- | --------- | ------------------------------ | ---------------------- |
| App's own surface            | Panels 3, 4, 5                                      | Panel 6                       | Panel 7                       | Panel 7                         | Panel 8                  | Panel 9                   | Not drawn | Panel 12                       | Panels 15 to 20        |
| App surface header           | Drawn                                               | Drawn, credit and status line | Drawn                         | Drawn                           | Skeleton                 | Name kept, card not drawn | Not drawn | Drawn, one column              | Drawn                  |
| Credit block                 | Meter in `--el-accent`                              | Drawn                         | Warning fill, Near limit pill | Danger fill, Limit reached pill | Skeleton                 | Not drawn                 | Not drawn | Unchanged                      | Drawn                  |
| Expiry block                 | Only on an app built by an anonymous or free person | Not drawn                     | Only where the app has one    | Only where the app has one      | Not drawn                | Not drawn                 | Not drawn | Stacked under the credit block | Drawn where it applies |
| Structure-panel place        | Empty, labelled                                     | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, first                 | Empty, labelled        |
| Switch-to-plan place         | Empty, labelled                                     | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, second                | Empty, labelled        |
| Access place                 | Empty, labelled                                     | Empty, labelled               | Empty, labelled               | Empty, labelled                 | Skeleton                 | Not drawn                 | Not drawn | Stacked, third                 | Empty, labelled        |
| App surface loading skeleton | Not drawn                                           | Not drawn                     | Not drawn                     | Not drawn                       | Drawn with a status line | Not drawn                 | Not drawn | Drawn                          | Drawn                  |
| App surface read error       | Not drawn                                           | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Drawn with Try again      | Not drawn | Not drawn                      | Drawn                  |
| App surface not-found state  | Not drawn                                           | Not drawn                     | Not drawn                     | Not drawn                       | Not drawn                | Not drawn                 | Drawn     | Not drawn                      | Drawn                  |
| App settings rail entry      | Active                                              | Active                        | Active                        | Active                          | Active                   | Active                    | Not drawn | Behind the menu                | 应用                   |
| Built app's page (app frame) | Panel 13                                            | Panel 14, opening             | Panel 13                      | Panel 13                        | Panel 14, opening        | Panel 14, unreachable     | Not drawn | Panel 12                       | Panel 17               |

### 16.7 Copy (en and zh)

The strings that carry meaning. Everything else follows the same pattern. The words and states of the band are those of § 10, moved with it.

| Element                          | en                                                                                                                                                                 | zh                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Starting line                    | The app is still being set up.                                                                                                                                     | 应用仍在设置中。                                                                                     |
| Region name                      | App details                                                                                                                                                        | 应用详情                                                                                             |
| Credit label · value             | Credit cost · {spent} / {cap} credits                                                                                                                              | 额度消耗 · {spent} / {cap} 额度                                                                      |
| Credit source, Pro               | Cap set by your Pro plan, per build.                                                                                                                               | 上限由你的 Pro 套餐设定，按每次构建计。                                                              |
| Credit source, free              | Cap set by the free allowance, per build.                                                                                                                          | 上限由免费额度设定，按每次构建计。                                                                   |
| Credit source, anonymous         | Cap set by the allowance for visitors who are not signed in.                                                                                                       | 上限由未登录访客的额度设定。                                                                         |
| Near limit · line                | Near limit · 80% of the budget is used. New changes may stop at the cap.                                                                                           | 接近上限 · 预算已用掉 80%。新的修改可能会在达到上限时停止。                                          |
| Limit reached · line (allowance) | Limit reached · The budget is used up. The app keeps running. It will not change or generate more until the budget is raised or the allowance resets at 00:00 UTC. | 已达上限 · 预算已用完。应用仍会继续运行，但在预算提高或额度于 00:00 UTC 重置之前，不会再修改或生成。 |
| Limit reached · line (plan)      | The budget is used up. The app keeps running. It will not change or generate more until the budget is raised.                                                      | 预算已用完。应用仍会继续运行，但在预算提高之前，不会再修改或生成。                                   |
| Expiry, anonymous                | Expires in 23 h 41 min · Sign in to keep it. It is deleted when the time is up. · Sign in to keep it                                                               | 将在 23 小时 41 分钟后过期 · 登录以保留。时间到后将被删除。 · 登录以保留                             |
| Expiry, free                     | Expires in 6 days 4 h · Choose a plan to keep it. It is taken down when the time is up. · Choose a plan to keep it                                                 | 将在 6 天 4 小时后过期 · 选择套餐以保留。时间到后将被下线。 · 选择套餐以保留                         |
| Place names                      | Structure-panel place · Switch-to-plan place · Access place                                                                                                        | 结构面板位 · 切换到计划位 · 访问设置位                                                               |
| Place positions                  | main column, spanning both rows · side column, first · side column, second                                                                                         | 主栏，跨两行 · 侧栏，第一个 · 侧栏，第二个                                                           |
| Loading status                   | Loading the app…                                                                                                                                                   | 正在加载应用…                                                                                        |
| Read error · body · retry        | We couldn’t load this app · Nothing was changed. Try again in a moment. · Try again                                                                                | 无法加载这个应用 · 没有任何改动。请稍后再试。 · 重试                                                 |
| Not found · body · back          | Page not found · This settings page is not available for this project. · Back to project settings                                                                  | 找不到页面 · 此项目没有这个设置页。 · 返回项目设置                                                   |
| Back link                        | Apps                                                                                                                                                               | 应用                                                                                                 |
| Open app control · name          | Open app · Open app for {name}                                                                                                                                     | 打开应用 · 打开{name}应用                                                                            |
| App settings rail entry          | App (group General, after Project type)                                                                                                                            | 应用（常规组，位于项目类型之后）                                                                     |
| Built app's page breadcrumb      | Project · Build                                                                                                                                                    | 项目 · 构建                                                                                          |
| App frame controls               | Reload · Open in a new tab                                                                                                                                         | 重新加载 · 在新标签页打开                                                                            |
| App frame region name            | The app, in its own frame                                                                                                                                          | 应用，位于它自己的框架中                                                                             |
| App frame placeholder            | The app runs here, in its own frame, at the full width and height of the page. Its screens are not drawn in this design.                                           | 应用在这里的独立框架中运行，占满页面的宽度和高度。本设计不绘制应用自己的界面。                       |
| App frame opening                | Opening {address}…                                                                                                                                                 | 正在打开 {address}…                                                                                  |
| App frame unreachable            | We can’t reach this app right now · The app did not answer at {address}. Its code and your credit are unchanged. Try again in a moment. · Try again                | 暂时无法访问这个应用 · 应用在 {address} 没有响应。它的代码和你的额度都没有变化。请稍后再试。 · 重试  |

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

Asset: [`build-directly-change-and-access.mock.html`](./build-directly-change-and-access.mock.html), a new mock (34 panels: 1 to 28 in English, 29 to 34 in Chinese; cited below as **Panel N**), rendered with `renderMock` from the shipped parts (`Button`, `Pill`, `Spinner`, `ErrorState`) on the default axes (`warm-editorial` · `motir` · `motir`, light). It adds a tab to the build page's side rail and fills a place of the app's own surface of § 16; it is not a delta of nothing and redraws none of the design system's primitives.

**The change in one line.** Asking Motir for a change is drawn on the **build page**, as a tab of its side rail beside the running app and the build progress, on the same screen. Choosing who can open the app is drawn in the **Access place** of the app's own surface in project settings. Neither is drawn on the built app's page. Asking for a change is a **conversation**: Motir can ask questions back before anything is written.

**Placement.** The build page is the page of the first build's progress (§ 4) and of the running app after it. Its side rail now has two tabs, **Progress** (the stage list and activity of § 4, unchanged) and **Changes** (the **Change conversation**); the running app takes the rest of the width (Panels 1, 9 and 28). There is no Change-conversation place on the app's own surface, and no part of the conversation is drawn in project settings. The app's own surface keeps the places of § 16.3: the Structure-panel place and the Switch-to-plan place stay empty and are not redrawn, and the **Access place** (side column, second row) is filled by the Access setting (Panel 1). Below the wide layout the side rail drops under the running app and the places stack: structure, switch, access (Panel 27). The app's surface header (App label, Credit block, Expiry block) belongs to § 16 and is not redrawn.

### 17.1 What it composes, and what it reuses

| Part                                                                                            | Composed from                                                                                                                                                                                                                                                                                                                                                                 | Not redrawn                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Conversation grammar (log, turns, composer, starter chips, thinking turn, confirm before write) | The shipped planning chat: `design/ai-chat/design-notes.md` § _Changing a plan is a CONVERSATION_, the mocks `design/ai-chat/plan-change-conversation.mock.html`, `design/ai-chat/ask-answers.mock.html` and `design/ai-chat/grill-before-planning.mock.html`, and the components `components/planning/ConversationGrill.tsx` and `components/planning/ConversationNotes.tsx` | No second conversation is drawn: the turns, the questions-back thread and the confirm-before-write posture follow those            |
| Change run status                                                                               | The progress grammar, stage list, failure wording and no-credit wording of § 4 and § 5                                                                                                                                                                                                                                                                                        | No new progress view. It starts at the stage list's stage 4, because stages 1 to 3 belong to the first build and are not run again |
| Make-public confirmation                                                                        | The shipped modal pattern (the alert dialog card of Panel 20 of the progress design)                                                                                                                                                                                                                                                                                          | No new dialog primitive                                                                                                            |

### 17.2 Elements (each named once)

| Element                       | What it is                                                                                                          | Panels            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **Change conversation**       | The thread, the composer and the history, in the **Changes** tab of the build page's side rail; a labelled live log | 1 to 21, 27 to 33 |
| **Change composer**           | A labelled multiline field with Send; Send is off when empty and until the reply settles                            | 2 to 7, 15, 18    |
| **Starter prompts**           | Up to three outcome-phrased chips that fill the composer                                                            | 2                 |
| **Clarifying question**       | A Motir turn of plain-language questions; nothing is written; the composer stays enabled                            | 5, 6, 27, 29      |
| **Suggested answer**          | A real button under a question that answers it in one press                                                         | 5, 6, 27, 29      |
| **Change summary**            | A Motir turn that states the change in a sentence or two, with the Confirm-and-write control                        | 7, 8 to 13, 30    |
| **Confirm-and-write control** | The primary button that starts the run; the composer stays open                                                     | 7, 30             |
| **Change run status**         | The stage list of the run after the confirm, with its pill and banner                                               | 8 to 13, 31       |
| **Change history**            | One row per request: who, what, when, outcome, credit cost; Show more                                               | 18, 21, 33        |
| **Change-scope refusal**      | A Motir turn that says plainly what lies outside a direct change and offers the way on                              | 16, 17, 32        |
| **Read-only notice**          | The note beside a disabled composer saying who can ask for changes                                                  | 18, 32            |
| **Access setting**            | The two-option control (Members only, Public)                                                                       | 22 to 26, 34      |
| **Access badge**              | The pill that reads the stored value as text                                                                        | 22 to 26, 34      |
| **Make-public confirmation**  | The alert dialog that opens on choosing Public                                                                      | 26, 27, 34        |

### 17.3 Surface by state

| State                                                             | Where                                                               | Panel      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- | ---------- |
| Conversation · empty                                              | opening line, composer, Starter prompts                             | 2          |
| Conversation · drafting                                           | composer holds text; Send on                                        | 3          |
| Conversation · Motir thinking                                     | thinking line with spinner, partial text, Send off                  | 4          |
| Conversation · Clarifying question                                | questions back, Suggested answers, composer enabled, "waiting" line | 5          |
| Conversation · multi-turn                                         | answers refine the same change; a later question builds on them     | 6          |
| Conversation · Change summary                                     | summary and Confirm-and-write; composer still open                  | 7          |
| Run · queued, running, stalled                                    | Change run status                                                   | 8, 9, 10   |
| Run · redeployed, failed, stopped for no credit                   | Change run status                                                   | 11, 12, 13 |
| Refused · no credit, budget used up                               | no-credit wording; thread kept; Access setting usable               | 14         |
| Refused · a change is already running                             | the running change shown; Watch it and Open app                     | 15         |
| Change-scope refusal · build-directly project, regular project    | way on differs                                                      | 16, 17     |
| Read-only                                                         | composer disabled, Read-only notice, history readable               | 18         |
| Loading, read error                                               | skeleton and status line; ErrorState with Try again                 | 19, 20     |
| Change history · empty, populated, long with Show more, last page | Show more absent when empty and on the last page                    | 21         |
| Access · Members only, Public                                     | badge and selected option                                           | 22         |
| Access · saving, saved, save failed                               | pending, saved line, error with Retry; badge keeps the stored value | 23         |
| Access · read-only                                                | options disabled, who can change it                                 | 24         |
| Access · loading, read error                                      | badge "Checking"; error with Try again, no guessed value            | 25         |
| Make-public confirmation · open, confirming, cancelled            | names the address; Cancel leaves the setting                        | 26         |
| Both project kinds                                                | same two surfaces; only the scope refusal's way on differs          | 16, 17, 28 |
| Narrow viewport                                                   | places stacked; question open; confirmation open                    | 27         |
| Chinese                                                           | every state above                                                   | 29 to 34   |

Every state of the brief has a panel; no cell is blank.

### 17.4 The one difference between the project kinds

Both surfaces answer the same in a build-directly project and in a regular project. The **Change-scope refusal** differs in one thing, where it sends the person: in a build-directly project to the **Switch-to-plan place** on the app's own surface (Panel 16), whose control and switch are drawn and built elsewhere; in a regular project to the project's ordinary planning entry, opened with the change text filled in (Panel 17). In a regular project the copy does not say the app came from an idea or was built directly.

### 17.5 Copy (en and zh)

| Element                             | en                                                                                                                                                                   | zh                                                                                                                  |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Tab names · place name              | Progress · Changes · Access place                                                                                                                                    | 进度 · 修改 · 访问设置位                                                                                            |
| Conversation title                  | Change this app                                                                                                                                                      | 修改这个应用                                                                                                        |
| Opening line                        | Tell me what you want to change in the app. I will ask if I need to know more, and I write nothing until you confirm.                                                | 告诉我你想修改应用的什么。需要时我会追问，在你确认之前我不会写入任何内容。                                          |
| Composer label · placeholder · Send | Describe the change · Describe the change in your own words · Send                                                                                                   | 描述这次修改 · 用你自己的话描述这次修改 · 发送                                                                      |
| Thinking                            | Motir is reading your change…                                                                                                                                        | Motir 正在理解你的修改…                                                                                             |
| Waiting line                        | Waiting for your answer. Nothing has been written.                                                                                                                   | 等待你的回答，目前没有写入任何内容。                                                                                |
| Summary heading · hint · control    | Here is the change I will write · Nothing is written until you confirm. You can keep talking to change it. · Confirm and write                                       | 这是我将写入的修改 · 在你确认之前不会写入任何内容。你可以继续说话来调整。 · 确认并写入                              |
| Run title · stages note             | Change run · Stages 1 to 3 belong to the first build and are not run again.                                                                                          | 修改进度 · 第 1 至 3 阶段属于首次构建，不会再次运行。                                                               |
| Run pills                           | Queued · Writing the change · Taking longer than usual · Change is live · Change failed · Stopped: no credit                                                         | 排队中 · 正在写入修改 · 耗时比平时长 · 修改已上线 · 修改失败 · 已停止：没有额度                                     |
| Redeployed · Open                   | The change is live at expense-approvals.motir.site. You can ask for the next change below. · Open app                                                                | 修改已在 expense-approvals.motir.site 上线。你可以在下面提出下一个修改。 · 打开应用                                 |
| Failed                              | Writing the batch approval rule did not finish · The app stays on its previous version. This attempt cost 38 credits. · Retry this stage                             | 批量批准规则没有写完 · 应用保持在之前的版本。这次尝试消耗了 38 额度。 · 重试这一阶段                                |
| No credit                           | Your organisation has no credit left · Nothing failed. Asking for changes needs credit, and none is left. You can still read this thread and use the Access setting. | 你的组织已没有额度 · 没有出错。提出修改需要额度，而额度已用完。你仍然可以阅读这段对话，也可以使用访问设置。         |
| Already running                     | A change is already running · One change runs at a time. … Your message was not sent. · Watch it                                                                     | 已有一个修改正在运行 · 同一时间只运行一个修改。… 你的消息没有发送。 · 查看进度                                      |
| Scope refusal                       | This needs more than a direct change · … Nothing was written.                                                                                                        | 这需要的不止一次直接修改 · … 没有写入任何内容。                                                                     |
| Read-only                           | You can read this conversation and its history. Only members who can edit this project can ask for changes. Ask a project owner for access.                          | 你可以阅读这段对话和历史。只有能编辑本项目的成员才能提出修改。请向项目所有者申请权限。                              |
| Loading · error                     | Loading the conversation… · We couldn’t load this conversation · Nothing was changed. Try again in a moment.                                                         | 正在加载对话… · 无法加载这段对话 · 没有任何改动。请稍后再试。                                                       |
| History                             | Change history · No changes asked for yet. Past requests appear here. · Show more                                                                                    | 修改历史 · 还没有提出过修改。过去的请求会显示在这里。 · 显示更多                                                    |
| Access title · badge                | Who can open this app · Members only / Public                                                                                                                        | 谁可以打开这个应用 · 仅成员 / 公开                                                                                  |
| Access notes                        | Signed-in members of this project can open the app, through the member gate. · Anyone with the link can open the app. No sign-in is asked.                           | 本项目已登录的成员可以通过成员入口打开应用。 · 任何拿到链接的人都可以打开应用，无需登录。                           |
| Saving · saved · failed             | Saving… · Saved. The change applies from the next visit. · Could not save. The setting is still Members only.                                                        | 正在保存… · 已保存。从下一次访问起生效。 · 无法保存。设置仍然是仅成员。                                             |
| Access read-only                    | Only project administrators can change this. Ask a project administrator.                                                                                            | 只有项目管理员可以修改这项设置。请联系项目管理员。                                                                  |
| Make-public confirmation            | Make this app public? · Anyone with the link can open the app at expense-approvals.motir.site, without signing in. · Keep Members only · Make public                 | 要公开这个应用吗？ · 任何拿到链接的人都可以在 expense-approvals.motir.site 打开应用，无需登录。 · 保持仅成员 · 公开 |

No drawn string, in English or Chinese, names the place the code is kept or the word for an early build.

### 17.6 The access setting reads and writes through what ships

The setting is the application's access column with its two closed values, `members_only` and `public` (`lib/publicAddresses/applicationAccess.ts`, read fail-closed), read and written by `lib/services/hostedApplicationAccessService.ts` through the shipped route `app/api/projects/[key]/repositories/[rowId]/production/access/route.ts` and its parser `lib/hosting/applicationAccessRequest.ts`. Reading needs `project:browse`; writing needs `project:administer`, and the write is refused on the server by permission, never by role name. This design draws the owner-side surface and **decides no default, no value and no gate**: the default by the app's derived use case and the member gate's wiring are left to the work that builds the setting.

### 17.7 Token roles

Every colour is an `--el-*` token and every shape an element-semantic shape token. Conversation: Motir turn `--el-card` with `--el-border`, your turn `--el-surface`, avatar fill `--el-accent` with `--el-accent-text`; captions and sub-labels `--el-text-secondary` (never muted or faint on a surface). Run banners: stalled `--el-tint-yellow`, failed `--el-tint-rose`, stopped and refused for credit `--el-tint-peach`, already running `--el-tint-sky`, scope refusal `--el-tint-lavender`, all with `--el-text-strong`. Stage markers: done `--el-tint-mint`, failed `--el-tint-rose`, stopped `--el-tint-peach`, active ring `--el-accent`. Side rail and Access place: `--el-card`, `--el-border`, `--shadow-card`, `--radius-card`; the selected tab `--el-surface` with `--el-text` and the focus ring. Access badge: `Pill` `severity="info"` for Members only and `severity="warning"` for Public. Dialog: `--radius-modal`, `--shadow-modal`.

### 17.8 Accessibility contract

- The thread is a labelled `role="log"` with `aria-live="polite"` and `aria-busy` while Motir replies; a failure is `role="alert"`; the thinking line is `role="status"`.
- The Change composer is a labelled multiline field; Send is disabled when it is empty and until the reply settles.
- Starter prompts and Suggested answers are real buttons in a labelled group.
- Stage markers carry state by shape and text, never colour alone; the active stage has `aria-current="step"`.
- The Access setting is a `radiogroup`; the Access badge reads as text and never colour alone.
- The Make-public confirmation is an `alertdialog` that traps focus; Escape cancels.
- The side rail's tabs are a `tablist` and the selected tab has `aria-selected`.
- Focus is visible (the shipped focus ring). Nothing animates under `prefers-reduced-motion`; the spinner is the static ring.

### 17.9 What this section supersedes

Dated 2026-12-21.

| Published statement                                                                                                            | Where                                                            | Replaced by                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Change request panel and the Access setting drawn in the built app's page's reserved slots, with a one-shot change request | An earlier version of this design card's own body, and § 6 slots | The **Change conversation** on the build page and the **Access setting** on the app's own surface (this section); a change is a conversation, not a one-shot request                     |
| "The conversation for changing the app lives on the build page, not on this surface, and is not drawn here"                    | § 16, opening paragraph and § 16.3                               | Confirmed and given its design here: the conversation is the **Changes** tab of the build page's side rail. No Change-conversation place is drawn; the three places of § 16.3 stay three |
| The Access place as an empty region                                                                                            | § 16.3                                                           | The Access place is filled by the Access setting, its badge and the Make-public confirmation                                                                                             |

Nothing else of the published designs is redrawn or changed.

### 17.10 What a comparable product does, and what this design takes and leaves

Read December 2026. Lovable's published [Chat mode and follow-up questions](https://lovable.dev/blog/chat-mode-and-questions) and [Plan mode](https://docs.lovable.dev/features/plan-mode) documentation record that the builder asks clarifying questions when it needs to understand goals and constraints before it acts, and shows a plan to inspect and edit before applying it. **Takes it:** ask clarifying questions before writing, and restate the intended change for the person to confirm before anything is applied. **Leaves it:** a plan or work-item canvas, a diff of nodes and an editable plan, because a direct change has no plan and the hosted run writes the change. No signed-in screen was reached; the documentation agrees with the requirement and changed nothing in what is drawn.
