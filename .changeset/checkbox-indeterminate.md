---
'@motir/design-system': minor
---

`Checkbox` gains `indeterminate` for a box that summarises a set of which only some are held: it is drawn with the accent fill and a minus, answers `aria-checked="mixed"`, and takes its accessible state clause from a new optional `stateLabels.mixed` (default "Partly held"). A press still calls `onChange(true)` (MOTIR-13025).
