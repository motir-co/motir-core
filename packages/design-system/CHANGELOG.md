# @motir/design-system

## 0.25.0

### Minor Changes

- c84c0c5: `Checkbox` gains `indeterminate` for a box that summarises a set of which only some are held: it is drawn with the accent fill and a minus, answers `aria-checked="mixed"`, and takes its accessible state clause from a new optional `stateLabels.mixed` (default "Partly held"). A press still calls `onChange(true)` (MOTIR-13025).

## 0.24.1

### Patch Changes

- 3288579: Wave and Topography no longer throw under the Bento style when drawn into a box smaller than their tile gutters, such as a picker's chip swatch. The shared rounded-rectangle path leaves an empty path for a tile with no size and never passes `arcTo` a negative radius, which a browser throws on (MOTIR-11672).

## 0.24.0

### Minor Changes

- 304f43b: The four cellular-automaton backgrounds are drawn: `cyclic` (Cyclic CA), `brian` (Brian's Brain), `daynight` (Day & Night) and `rule110` (Rule 110). Each runs on a seeded grid painted through one off-screen image scaled without smoothing, opens already formed (the reduced-motion still frame), keeps moving without dying out, draws the same under every style and recolours with the palette and mode (MOTIR-11616).
- 304f43b: Backgrounds join the design system. A background registry lists the seven backgrounds a page area can draw (`wave`, `topography`, `aurora`, `cyclic`, `brian`, `daynight`, `rule110`), each saying whether it follows the active style, with `resolveBackground` / `resolveBackgroundChoice` falling back to the style's default (the Wave) for an unknown or missing id and keeping `none`. `<Background id focusId />` draws one inside its parent's box: a decorative canvas whose inks are the live `--el-*` tokens, re-read when `data-theme`, `data-palette` or `data-style` change, capped at ~30 fps, paused off screen and in a hidden tab, one still frame under reduced motion, and a feathered clear area behind the focus element. Aurora is the first background drawn (MOTIR-11604).
- 304f43b: `<Background still />` and `startBackground({ still: true })` draw one still frame and never animate, whatever the motion preference, for a picker's swatch; the frame still follows resizes and theme changes. The canvas now carries `data-background-focus`, naming the element it gathers around or clears behind (MOTIR-11618, MOTIR-11608).
- 304f43b: The Wave and Topography backgrounds are drawn, each redrawn for every registered style from one per-style table that falls back to the base style's entry. Warm Editorial's Wave is motir.co's hero wave line for line (the 47 lines gathered around the focus element, their drift, glow, touches and squares), so swapping a hand-written hero wave for `<Background id="wave">` changes nothing on screen. Topography draws contour lines over a slowly shifting height map. Every style's `docs/styles/<id>.md` gains a section for each (MOTIR-11606, MOTIR-11617).

### Patch Changes

- 304f43b: `AxisField` draws its help text and note in `--el-text-secondary`, which clears AA on every surface (it was `--el-text-muted`, 4.12–4.34:1 on `--el-surface`), and `StyleVignette`'s modal scrim derives from `--el-overlay-scrim` instead of a raw `bg-black/10` (MOTIR-11621, MOTIR-11622).

## 0.23.0

### Minor Changes

- f8e1675: Relicense the package to MIT: this version and every later one are MIT-licensed, and a `LICENSE` file now ships in the tarball. Versions published earlier (0.22.4 and before) remain GPL-3.0-only (MOTIR-11318).

## 0.22.4

### Patch Changes

- 40c775a: Under the Glassmorphism style the modal panel's frosting (`backdrop-filter`, fill, sheen and inset rim) now paints on a `[data-surface='modal']::before` layer behind the panel's content instead of on the panel itself. A `backdrop-filter` makes its element the containing block of `position: fixed` descendants, so on the panel it kept a `Combobox` menu inside a dialog cut to the panel's height in that style. The glass look is unchanged (MOTIR-11105).

## 0.22.3

### Patch Changes

- 6d45776: `Modal` centres its panel with `inset-0 m-auto h-fit` instead of a translate, so the panel is no longer the containing block of `position: fixed` descendants. A `Combobox` menu inside `Modal.Body` now reaches past the panel's bottom edge, bounded only by the viewport, instead of being cut to the dialog's height. A `Combobox` list also grows to 20rem (was 16rem) when it has the room (MOTIR-11096).

## 0.22.2

### Patch Changes

- 15c171e: README: the Usage block adds the `@source '../node_modules/@motir/design-system/dist';` line and says why. Without it Tailwind never generates the utilities used only inside the package's compiled components (MOTIR-10835).

## 0.22.1

### Patch Changes

- 030761d: An unregistered `data-palette` id, or a root with no `data-palette`, now renders the default `motir` palette (`DEFAULT_PALETTE_ID`) instead of the `amethyst` stylesheet base, so the palette axis falls back to its default id like the style and type axes do. Every registered palette renders exactly as before. The `motir` block carries two extra fallback selectors that name every registered id; a new palette must add its id to them (MOTIR-10834).

## 0.22.0

### Minor Changes

- d246115: Add the Contrast palette (`data-palette="contrast"`): one Radix Gray ramp with body text at 7:1 (AAA) under every style in light and dark, control edges at 3:1, a Plum primary and step-3 tints.
- d246115: Add the Lagoon palette (`data-palette="lagoon"`): a deep lagoon-cyan primary over shallow-water cyan surfaces and Slate ink, with a coral highlight, every value a Radix Colors step and every text role AA in light and dark under every style.
- d246115: Add the Midnight palette (`data-palette="midnight"`): dark-first — authored in Radix Slate and Sky dark with each light value derived as the same step of the light scale — a starlight-sky primary over a night-slate ground, AA in light and dark under every style.
- d246115: Add the Olive palette (`data-palette="olive"`): a moss primary over warm olive greys with a terracotta highlight, every value a Radix Colors step and every text role AA in light and dark under every style.

## 0.21.4

### Patch Changes

- fe354d8: Memphis: lower the canvas pattern to 11% accent dots, 9% highlight dots and a 5% link hatch, so text on a dot that lands on a hatch line clears AA in every palette (MOTIR-10745).

## 0.21.3

### Patch Changes

- c301602: `theme.css`: Cybercore / Y2K's canvas grid lines drop from 6% to 5% `currentColor`, on the page and on the style-gallery vignette (MOTIR-10746). Where a horizontal and a vertical line cross, the page takes both tints, and at 6% that crossing took `--el-accent-on-surface` to 4.46:1 in sienna light. At 5% the worst crossing in any palette and mode is 4.63:1.
- 6f1a304: Glassmorphism: the canvas wash drops from 42% to 12% and the AI hero pill fill rises from 86% to 94% accent, so text on the canvas and the pill label clear WCAG AA (4.5:1) in every palette and mode (MOTIR-10707).

## 0.21.2

### Minor Changes

- 42424ef: Add the Dense / Pro style (`data-style="dense-pro"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the High-Contrast / Accessible style (`data-style="high-contrast-accessible"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Tonal / Elevated style (`data-style="tonal-elevated"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Claymorphism style (`data-style="claymorphism"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Bento style (`data-style="bento"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Editorial Print / Newspaper style (`data-style="editorial-print"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Art Deco style (`data-style="art-deco"`) to the style registry and `theme.css` (MOTIR-10549).
- 42424ef: Add the Memphis style (`data-style="memphis"`) to the style registry and `theme.css` (MOTIR-10549).

### Patch Changes

- 67859cd: `theme.css`: Cybercore / Y2K's plan-with-AI pill and orb clear WCAG AA in every palette and mode (MOTIR-10710). The pill's fill takes 6% / 5% black with the base 14% highlight share (was 12% / 22% black with 30% highlight), because black lowers the contrast of the palettes whose label ink is dark: sienna light was 3.18:1 and candy light 3.49:1, and every pair is now at least 4.5:1. The orb's highlight wash drops from 22% to 15%, which takes the cobalt dark glyph from 2.96:1 back over the 3:1 non-text floor.

## 0.21.1

### Patch Changes

- d7716c1: `theme.css` declares `--spacing-shadow-elevated-drop` in every style (MOTIR-10677), each beside its own `--shadow-elevated`. Before, only the `@theme` default, Warm Editorial and Neo-Brutalism declared it, so a `[data-style]` scope nested inside a Neo-Brutalism one inherited its 6px drop instead of 0px. No value changes for an un-nested style.

## 0.21.0

### Minor Changes

- 4114081: `theme.css` adds `--spacing-shadow-elevated-drop` (MOTIR-10631): how far the solid edge of `--shadow-elevated` falls below the box that casts it. It is `0px` in every style whose elevated shadow is blurred, and `6px` in Neo-Brutalism, whose elevated shadow is a hard 6px offset block. A control hung over other content lifts itself by it, so its shadow clears what it floats above as its box does. No existing token changes.
- 69dec83: Add the `marker` type pairing (`data-type="marker"`), a marker / script face, Hand-Drawn's default (MOTIR-10548).
- 69dec83: Add the `rounded` type pairing (`data-type="rounded"`), a rounded sans (MOTIR-10548).
- 69dec83: Add the `slab` type pairing (`data-type="slab"`), a slab serif (MOTIR-10548).
- 69dec83: Add the `humanist` type pairing (`data-type="humanist"`), a humanist sans (MOTIR-10548).
- c04656c: Export `DatePicker` from the package root, with an injected locale and date formatter (MOTIR-10551).

## 0.20.0

### Minor Changes

- 516722c: `Modal` takes `describedBy`, `onOpenAutoFocus` and `onCloseAutoFocus` (MOTIR-10544). `describedBy` adds element ids to the dialog's `aria-describedby` after its `description`'s own id, so a dialog whose meaning lives in its body as well as its one-line description (an alert that lists its reasons) has the body read with its title. The two focus props pass through to Radix: a dialog opened without a `Modal.Trigger` can land focus on its safe action when it opens and return focus to the control that opened it when it closes. A `Modal` given none of them renders exactly as before.

## 0.19.0

### Minor Changes

- 98cb0b6: `renderMock`'s board is full width by default. 0.18 added `boardWidth` but kept `'narrow'` (a 64rem column) as the default, so a mock whose page has a narrower own column (a 46rem settings page) or a fixed one (an 80rem console) was still drawn centred in the middle of the screen. The default is now `'full'`: the page's own column sits inside a viewport-wide board as the page ships it. `'narrow'` keeps the old 64rem column for a mock that asks for it, and a value that is not one class now falls back to `'full'`.

## 0.18.0

### Minor Changes

- bc5db95: `renderMock` takes a `boardWidth` (MOTIR-9758). The board was a hard-coded 64rem column, so a mock of a page that ships wider (motir-core's Billing & plans, every motir.co page at `max-w-[1400px]`) was drawn squeezed into the middle, and authors widened it by string-replacing the class in the rendered HTML. `'narrow'`, the default, keeps the 64rem column byte for byte; `'full'` draws the board at the viewport's width; any other string is one max-width class such as `'max-w-[1400px]'`, compiled like the rest of the markup. A value that is not one class falls back to `'narrow'` and is named in a comment at the top of the document, as an unknown axis is. The `BoardWidth` type is exported from `@motir/design-system/mock`.

## 0.17.1

### Patch Changes

- 4bc5737: `repository.url` (and `@motir/cli`'s `bugs.url`) now name `motir-co/motir-core`, the repository's home since the org move. npm refuses a provenance-signed publish whose `repository.url` names a different repository than the one in the provenance, so every CI publish since the move failed with E422 (MOTIR-9320). No code changes.

## 0.17.0

### Minor Changes

- 8c7aacf: New role tokens for the Motir mark at work (MOTIR-9212 · MOTIR-9213). `--el-mark-wave-1..3` are the three hues the mark cycles through while it flows on the ink circle (`--el-accent`): each wave hue (`--el-showcase-wave-1..3`) mixed toward the ink on the circle (`--el-accent-text`), 35% hue in the base and 60% in the Motir palette, light and dark. The raw wave hues fall to 1.00:1 on the circle in the palettes whose accent is a wave hue; these keep 3:1 (WCAG 1.4.11) for each role, every blend between two neighbours and every point of the ramp toward the ink, in every palette and theme. No existing token moves.

## 0.16.0

### Minor Changes

- 853486a: A `zh-Hant` font set for Traditional Chinese (MOTIR-9239). The registry gains `zh-tw`, served by Noto Sans TC, Noto Serif TC and LXGW WenKai TC, and `resolveFontSet` now tries the full language tag before its primary subtag, so `zh-TW` resolves to the Traditional set instead of falling back to the Simplified one. `theme.css` adds `[lang]:lang(zh-TW)` blocks that select the Traditional faces. No existing set or token changes.

## 0.15.1

### Patch Changes

- 61d4aed: `renderMock` no longer copies style rules its markup cannot match into a mock (MOTIR-8565). Tailwind compiles a utility only for a class the markup carries, but it copies every plain rule of `theme.css` through whole, so since 0.14.0 every mock carried the four StyleVignette canvas rules (`.style-vignette[data-style='…'] > .sv-canvas`) whether or not it rendered a vignette, and motir-core's design guard failed it for declaring rules no element carries. A rule is now dropped when every selector in it needs a class the markup lacks. A class inside `:not()`, `:is()` or `:where()` does not count as needed, `@layer utilities` is left alone, and a mock that renders the component keeps its rules.

## 0.15.0

### Minor Changes

- a26f8f7: An overlay no longer follows full screen into itself (MOTIR-8560). `Modal`, `Popover`, `Tooltip`, and the `Combobox` and `MultiSelectPicker` menus still portal into `document.fullscreenElement` while there is one, except when that element is inside the overlay: a `<video>` in a dialog going full screen used to pull the dialog into the video, which unmounted the video, dropped the browser out of full screen and reset playback. The overlay now stays where it was until full screen ends. The package exports `usePortalContainer(ref)`, the hook behind this; `useFullscreenElement()` is unchanged.

## 0.14.0

### Minor Changes

- 3a60a61: New role tokens for a warm primary button (MOTIR-8251 · MOTIR-8254). `--el-cta-warm` is the palette's decorative highlight used as a button fill, and `--el-cta-warm-text` its label: the body ink in light and the page ink in dark, because white on the motir orange measures 3.8:1 light and 3.3:1 dark while the dark labels measure 4.65:1 and 5.9:1. A consumer applies them as a treatment of `Button`'s primary variant (`bg-(--el-cta-warm) text-(--el-cta-warm-text)`). No existing token moves.

## 0.13.0

### Minor Changes

- 72e67d2: New role tokens for motir.co's live link ("Motir builds itself" in the header), whose square and words walk the palette's wave hues. `--el-live-mark-1..3` paint the square: the primary, teal and warm accent, as the hero's wave lines use them. `--el-live-text-1..3` paint the words: each hue mixed 60/40 with the primary ink, which clears AA (4.5:1) on the page and the surface in every palette and theme, where the raw teal and warm hues fall to 2.4:1 in light palettes. No existing token moves.

## 0.12.0

### Minor Changes

- Per-language font sets (MOTIR-7733). The package now exports a locale → font-set registry: `FONT_SET_REGISTRY` (the `latin`, `zh-Hans`, `ja` and `ko` sets, each with its members and default per sans / serif / mono role), `LOCALE_FONT_SET`, `FONT_SET_LOCALES`, and the resolvers `resolveFontSet`, `resolveFontSetMember` and `fontSetMemberVar`. `theme.css` composes each role token from three parts: the Type pairing's named faces (`--font-<role>-pairing`), the language's script face (`--font-script-<role>`, set by `[lang]:lang()` blocks for zh, ja and ko and reset for the Latin locales) and the pairing's generic tail (`--font-<role>-tail`). A non-default member is applied by name with `data-font-set-<role>="<member id>"`. The package loads no face: a consumer declares each member with `next/font` and sets the `--font-set-*` variable `fontSetMemberVar` names. Without those variables every stack falls back to the pairing's own faces, so a consumer that loads nothing renders as before.

## 0.11.0

### Minor Changes

- 9597082: `Combobox` gains four optional props for the signed-out language control (MOTIR-7758). An option's `lang` is rendered as the `lang` attribute on its row, and on the trigger's label while it is selected, so a list that names each language in its own script is announced in that language. `triggerIcon` draws a decorative leading glyph on the trigger only, never in the rows. `busy` marks the trigger `aria-busy` and puts a spinner in the chevron's slot without disabling it. `align="end"` lines the menu's right edge up with the trigger's, so a menu opened from a right-hand corner grows leftwards instead of running past the viewport. Existing callers are unchanged.

## 0.10.1

### Patch Changes

- ab67f23: `TokensSpecimen` no longer re-themes the page it is dropped into (MOTIR-7725). It used to wrap itself in `ThemeProvider`, whose effects write `data-theme`, `data-style`, `data-palette` and `data-type` onto `<html>` from the visitor's stored choice or the app defaults, and rewrite `data-theme` whenever the OS colour scheme changes. Nothing inside the specimen reads the theme context, so the provider is gone: the specimen now renders under whatever appearance its host applied. A consumer that relied on the specimen to set up appearance wraps it in its own `ThemeProvider`.

## 0.10.0

### Minor Changes

- c406df6: Overlays now open inside an element in native full screen (MOTIR-7658). `Modal`, `Popover`, `Tooltip`, and the `Combobox` and `MultiSelectPicker` menus portal into `document.fullscreenElement` while there is one, and into `document.body` otherwise, as before. The browser paints nothing outside a full-screen element, so before this a dialog opened there was invisible while it still held focus and scroll lock. `Modal` takes a new optional `container` prop to choose the element itself (`null` forces `document.body`), and the package exports `useFullscreenElement()`, the hook behind the default.

## 0.9.0

### Minor Changes

- d758ffa: New `--el-showcase-*` element tokens for motir.co's illustrations — the flat picture fields on the "Vibe the project" landing and "How Motir works". They are named for what they paint (`field`, `ground`, `highlight`, `decision`, `record`, `wash`, `wash-warm`, `paper`, …), each field with a `*-text` token that reads on it, and every one maps to a palette colour, so a palette re-skins them. The ground stays dark in dark mode; the Motir palette makes the highlight its Sunglow yellow, and every other palette uses its own accent.

  Also `--el-logo-mark` / `--el-logo-tile` for the wave mark on its rounded tile: the mark is the palette's identity hue (its primary fill; the cool-blue primary in Motir, whose fill is the ink CTA), the tile a pale wash of it — or a dark tile for the palettes whose hue is bright (Amber, Sienna, Citrine, Candy).

  And `--el-product-*`, one mark colour per product in motir.co's Products menu (`ai-planner`, `project-management`, `project-manager`, `ai-debugging`, `mcp`, `cli`, `claude-code-connector`, `claude-code-plugin`, `agent-fleet`, `agent-hosting`, `sandbox`), each a palette hue or a mix of two.

## 0.8.2

### Patch Changes

- 6f2f433: The `motir` palette gains a few warm touches (MOTIR-7582): the decorative accent is a warm orange, the Design type takes Citrine's gold, the peach and yellow washes warm, and two new roles, `--el-progress-fill` and `--el-editor-focus`, keep the change out of every other palette.

## 0.8.1

### Patch Changes

- adf0237: `Combobox` closes on Escape while focus is still on its trigger. The open menu takes focus from a `setTimeout(0)`, and Escape was handled only by the menu, so an Escape pressed before that timer fired was ignored: the menu stayed open, and the next click on the trigger toggled it shut. The trigger now closes an open menu on Escape and keeps focus where it is (MOTIR-7345).

## 0.8.0

### Minor Changes

- 261f7d9: Add `renderMock` on the new `@motir/design-system/mock` subpath: it renders the package's own parts into one self-contained `.mock.html` under a given style, palette and type, with Tailwind compiled over the markup and `theme.css` inlined.

## 0.7.0

### Minor Changes

- 31a6057: `ErrorState` gains an optional `retryPending` (and `retryPendingLabel`): while true, its retry button takes `Button`'s `loading` state — Spinner, `disabled`, `aria-busy` — and shows the pending label. Additive; every existing call site renders unchanged.

## 0.6.0

### Minor Changes

- 0edb859: `Combobox` options gain an optional `description`: a one-line explanation drawn
  UNDER the option's label in the menu row, and never in the trigger, which keeps
  showing the label alone. The workspace role picker uses it to say what each role
  does without squeezing that sentence into a narrow trigger, which is what the
  inline `secondary` text would have done. The accessible name stays `label`, and
  every current caller is unchanged: an option without a `description` renders
  exactly as before (MOTIR-6465).

## 0.5.1

### Patch Changes

- b216d98: In the 3D / Immersive style, a Tailwind `ring-*` now shows on every surface the style gives depth to. The style's `box-shadow` rules are unlayered, so they used to replace the ring (itself a `box-shadow` in `@layer utilities`) instead of stacking with it. That erased the ring on card-radius panels, modals, tilted tiles, `shadow-(--shadow-elevated)` overlays, raised and flat controls, and recessed text fields: canvas search matches, selections and every control's `focus-visible:ring` went blank. Each rule now composes `--tw-inset-ring-shadow`, `--tw-ring-offset-shadow` and `--tw-ring-shadow` before its depth. The resting depth is unchanged (MOTIR-6440).

## 0.5.0

### Minor Changes

- 01294f1: `Textarea` gains OPT-IN auto-grow. Pass `autoGrow` and `rows` becomes the
  MINIMUM height: the field grows with its content, line by line, up to `maxRows`,
  then stops and scrolls inside itself. A chat composer passes `rows={1}`. The
  height follows the value whoever changes it — typing, a paste, a controlled value
  set by the parent — and the field's own width, since wrapping changes with width;
  the measurement runs at layout-effect timing, so a field mounted with a
  pre-filled value paints at its final height instead of flashing one line. Line
  height, padding and border are read from the computed style rather than assumed,
  so the clamp stays exact under every palette, type scale and density. With
  `autoGrow` the manual resize handle is dropped (`resize-none`), because a
  hand-dragged height is overwritten by the next keystroke's measurement.

  Every current caller is unchanged: without `autoGrow` the field renders exactly
  as before, fixed at `rows` with `resize-y`. The forwarded ref still reaches the
  `<textarea>`, and a caller's own `onInput` is called through rather than replaced
  (MOTIR-6237).

## 0.4.3

### Patch Changes

- db891d3: An OFF `Switch`'s outer edge now clears WCAG 1.4.11's 3:1 against the page in every palette and theme. The OFF track was bordered in `--el-border-strong`, 1.52–2.41:1 on `--el-page-bg` in all twenty palette × theme pairs; the border now takes a new `--el-switch-off-border` (`--color-muted-foreground`, the OFF knob's own ink), lowest 4.54:1. `--el-border-strong`, and the input and secondary-button borders that share it, keep their mappings; the OFF fill and the OFF knob pairing are unchanged (MOTIR-5725).

## 0.4.2

### Patch Changes

- 0be8c0e: An ON `Switch`'s outer edge now clears WCAG 1.4.11's 3:1 against the page in every palette and theme. The ON track was bordered in its own fill, which fell to 1.80 / 1.47 / 1.57:1 on `--el-page-bg` in amber, citrine and candy light; the border now takes a new `--el-switch-on-border` (`--color-primary`, the palette's primary ink), lowest 4.67:1 across all twenty palette × theme pairs. The fill and the ON knob pairing are unchanged (MOTIR-5715).

## 0.4.1

### Patch Changes

- b466c07: `Switch` knobs now clear WCAG 1.4.11's 3:1 against their own track in every palette and theme. The OFF knob takes a new `--el-switch-knob-off` (`--color-muted-foreground`) instead of sharing the surface-coloured knob that was 1.01:1 / 1.00:1 on `--el-muted`; the ON knob `--el-switch-knob` now writes the primary fill's own ink (`--color-primary-foreground`), which lifts amber, citrine, candy and sienna light and garnet dark over the bar (MOTIR-5711).

## 0.4.0

### Minor Changes

- 686a872: `Combobox` gains `footer?: ReactNode`: a non-interactive note pinned below the listbox inside the open menu, outside the option indices, so keyboard navigation is unaffected. Built for the Monitoring room's minimum-level control, which says at the action that causes it that lowering also re-checks earlier issues (MOTIR-5582).

## 0.3.0

### Minor Changes

- 570ecd1: `ComboboxOption` gains `disabled?: boolean`: the option stays in the list, focusable and announced as unavailable (`aria-disabled`), reads in `--el-text-secondary`, and a click or Enter on it commits nothing. Built for the status picker's held moves (MOTIR-5528).

## 0.2.0

### Minor Changes

- 1491e94: The renamed workbench landing surface with its five tab slots and every state, the
  hero AI control taking each style's material, and the 3D / Immersive shell chrome
  reaching every signed-in surface rather than only its own canvas. The collapsed
  rail derives from `--height-control`, the avatar ramp is re-warranted on its real
  consumer, and the inert `tailwindcss-animate` classes are deleted at all four sites.
