import { cn } from '../../utils/cn';

/**
 * Checkbox — a tick box for composing a SET (`role="checkbox"`).
 *
 * The design system's one new primitive for Story MOTIR-2257 (subtask
 * MOTIR-2465), named by `design/projects/design-notes.md` § *Primitives
 * composed* — the row **`Permission checkbox` — NEW**.
 *
 * ⚠️ NOT A `Switch`, AND THE DISTINCTION IS THE REASON THIS EXISTS. A switch
 * says *this setting is on now*; a checkbox says *this is part of the set I am
 * composing*. Twenty-eight switches on the role editor would read as
 * twenty-eight independent settings rather than one role being composed, which
 * is precisely the wrong mental model for the feature. The alternative the
 * product had been living with — a bare browser tick box, unstyled, in exactly
 * one place — would have been the first surface in Motir that visibly is not
 * part of the design system.
 *
 * ⚠️ TWO STATES, NOT THREE (Yue, 2026-08-09). An earlier revision carried a
 * `provenance` discriminator so a permission that came WITH the author's chosen
 * base could render a grey fill, distinct from the accent fill of one they added
 * on top. That distinction died with the stored `based_on` column: the editor
 * still lets an author START FROM a built-in, but nothing records it, so on a
 * re-edit there is no base to have come from and the two fills could not be told
 * apart honestly. A permission is held or it is not — and the accessible name
 * says which, so the state never rests on colour alone.
 *
 * A THIRD DRAWN STATE, FOR A BOX THAT SUMMARISES A SET (MOTIR-13025). A box that
 * stands for a GROUP of boxes — a provider over its models — is neither held nor
 * not held when only some of them are. `indeterminate` draws it with the accent
 * fill and a minus (so it differs from both other states by glyph, not by colour
 * alone) and answers `aria-checked="mixed"`. It is still a two-way control: a press
 * calls `onChange(true)` — a mixed group is completed, never cleared — and the
 * caller owns what that means. The accessible name's state clause is the caller's
 * `stateLabels.mixed` (default "Partly held").
 *
 * Controlled, like `Switch`. `disabled` renders a non-interactive box rather
 * than hiding the row — the story's server-refused, non-`enforced` keys must
 * stay legible (and disabled text is the one place `--el-text-faint` is
 * legitimate, since 1.4.3 exempts it).
 *
 * @example
 * <Checkbox checked={held} onChange={setHeld} label="Add comments" />
 *
 * @example
 * // A box whose meaning is not set-membership passes its own state clause.
 * <Checkbox
 *   checked={done}
 *   onChange={setDone}
 *   label="Open the DNS panel"
 *   stateLabels={{ checked: 'Done', unchecked: 'Not done' }}
 * />
 */
export interface CheckboxProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  /**
   * The control's own name — what it is a box FOR. Rendered as the accessible
   * name together with the held/not-held clause; pass `labelVisible` to draw it
   * beside the box as well.
   */
  label: string;
  disabled?: boolean;
  /** Render `label` as visible text beside the box, not only as the a11y name. */
  labelVisible?: boolean;
  id?: string;
  className?: string;
  /** `-1` takes the box out of the tab order, for a composite widget that ticks it itself. */
  tabIndex?: number;
  /**
   * The state clause the accessible name carries, when *held / not held* is the
   * wrong vocabulary for what this box composes.
   *
   * ⚠️ THE DEFAULT IS SET-MEMBERSHIP, AND THAT IS NOT UNIVERSAL. This primitive
   * was built for the role editor, where a box genuinely means *this permission
   * is part of the set I am composing* — so `checkboxStateLabel` says **Held /
   * Not held**, and for that surface it is exactly right. A box that means
   * *this step is finished* (`Done / Not done`) or *this option is on* reads
   * wrongly under a screen reader with that clause, and the wording is the only
   * thing carrying the state: the fill is colour, which 1.4.1 does not let us
   * lean on.
   *
   * Optional and defaulted, so every existing call site keeps the wording it
   * has and only a caller with different semantics has to think about it.
   */
  stateLabels?: { checked: string; unchecked: string; mixed?: string };
  /**
   * The box summarises a set of which only some are held. Overrides `checked` for
   * the drawn state, the accessible state (`aria-checked="mixed"`) and the clause.
   */
  indeterminate?: boolean;
}

/** The state clause the accessible name carries — never a colour, always words. */
export function checkboxStateLabel(checked: boolean, indeterminate = false): string {
  if (indeterminate) return 'Partly held';
  return checked ? 'Held' : 'Not held';
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  labelVisible,
  id,
  className,
  tabIndex,
  stateLabels,
  indeterminate = false,
}: CheckboxProps) {
  const stateClause = stateClauseOf(checked, indeterminate, stateLabels);
  return (
    <button
      type="button"
      role="checkbox"
      id={id}
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-disabled={disabled || undefined}
      aria-label={`${label}, ${stateClause}`}
      disabled={disabled}
      tabIndex={tabIndex}
      onClick={() => !disabled && onChange(!checked)}
      className={cn(
        'inline-flex items-center gap-2 focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          'inline-flex size-4 shrink-0 items-center justify-center rounded-(--radius-control) border transition-colors',
          checked || indeterminate
            ? 'border-(--el-accent) bg-(--el-accent) text-(--el-accent-text)'
            : 'border-(--el-border-strong) bg-transparent text-transparent',
        )}
      >
        {/* The tick, or the minus of a partly held group. `currentColor` inherits the
            ink the fill above picked. */}
        <svg
          viewBox="0 0 24 24"
          className="size-3"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={indeterminate ? 'M5 12h14' : 'M20 6 9 17l-5-5'} />
        </svg>
      </span>
      {labelVisible ? <span className="font-sans text-sm text-(--el-text)">{label}</span> : null}
    </button>
  );
}

function stateClauseOf(
  checked: boolean,
  indeterminate: boolean,
  stateLabels: CheckboxProps['stateLabels'],
): string {
  if (!stateLabels) return checkboxStateLabel(checked, indeterminate);
  if (indeterminate) return stateLabels.mixed ?? checkboxStateLabel(checked, true);
  return checked ? stateLabels.checked : stateLabels.unchecked;
}
