'use client';

import { type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { Card } from '@/components/ui/Card';
import { Tooltip } from '@/components/ui/Tooltip';

// The detail rail's field-card grammar (Story 2.4), extracted from
// CoreFieldsPanel so the custom-field cards (Subtask 5.3.7) compose the SAME
// chrome — uppercase label + corner chevron + value line — per
// design/work-items/custom-fields.mock.html ("FieldCard verbatim, no new card
// chrome").

export function Avatar({ name }: { name: string }) {
  return (
    <span
      className="bg-(--el-text) text-(--el-text-inverted) inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
      aria-hidden
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

// A field card: caption + value (display mode) with a corner chevron that
// toggles into the control (edit mode). The chevron is a real button with an
// accessible name; the caption is a plain <div> (the control carries its own
// accessible name). `editable={false}` drops the chevron (read-only fields).
//
// `readOnlyReason` is the PERMISSION-GATED state (MOTIR-6173, the permission-gated
// UI rule's part 2 — `design/projects/design-notes.md`, treatment-table row 6): a
// field the actor could edit if they held the key. The chevron stays, DISABLED,
// and says why in a Tooltip and in its accessible name — it never toggles, so no
// editor (and no auto-opening picker, the MOTIR-4822 path) is ever mounted for an
// actor whose write the server would refuse. `editable={false}` stays for fields
// NOBODY edits here (reporter, created), which carry no reason because there is
// no right to lack.
export function FieldCard({
  label,
  mark,
  editable = true,
  readOnlyReason,
  editing,
  onToggle,
  children,
}: {
  label: string;
  /** Beside the label: what just happened to the field (MOTIR-13915). */
  mark?: ReactNode;
  editable?: boolean;
  readOnlyReason?: string;
  editing?: boolean;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const t = useTranslations('issueViews');
  const tc = useTranslations('common');
  return (
    <Card className="px-3.5 py-2.5 shadow-(--shadow-card)">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 font-sans text-[11px] font-semibold tracking-wide text-(--el-text-secondary) uppercase">
          {label}
          {mark}
        </div>
        {editable && readOnlyReason ? (
          <Tooltip content={readOnlyReason}>
            <button
              type="button"
              aria-disabled="true"
              aria-label={`${label} — ${readOnlyReason}`}
              data-read-only-field=""
              onClick={(e) => e.preventDefault()}
              className="-mt-0.5 cursor-not-allowed rounded-(--radius-control) p-(--spacing-control-x-2) text-(--el-text-faint) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
            >
              <ChevronDown className="h-4 w-4" aria-hidden />
            </button>
          </Tooltip>
        ) : editable ? (
          <button
            type="button"
            // Don't steal focus on click: otherwise clicking the chevron to
            // collapse a focused free-text field (due/estimate) blurs it first,
            // which closes edit mode, and the click then re-opens it — the field
            // never collapses. Keyboard users still reach it via Tab.
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggle}
            aria-expanded={editing}
            aria-label={`${editing ? tc('close') : t('edit')} ${label}`}
            className="-mt-0.5 rounded-(--radius-control) p-(--spacing-control-x-2) text-(--el-text-secondary) hover:text-(--el-text) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none"
          >
            <ChevronDown
              className={cn('h-4 w-4 transition-transform', editing && 'rotate-180')}
              aria-hidden
            />
          </button>
        ) : null}
      </div>
      <div className="text-(--el-text) mt-1.5 font-sans text-sm">{children}</div>
    </Card>
  );
}
