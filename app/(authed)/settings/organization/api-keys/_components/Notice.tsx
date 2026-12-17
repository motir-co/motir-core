import type { ReactNode } from 'react';

// The tinted notice the API keys page draws (design/api-keys P6, P8, P10, P11): a
// pastel tint BACKGROUND with `--el-text-strong` ink, per the colour rule — the hue
// never sits on the text. `role` is `alert` for a refusal and `status` otherwise.

const TINT = {
  peach: 'bg-(--el-tint-peach)',
  rose: 'bg-(--el-tint-rose)',
  sky: 'bg-(--el-tint-sky)',
  mint: 'bg-(--el-tint-mint)',
  yellow: 'bg-(--el-tint-yellow)',
} as const;

export function Notice({
  tone,
  icon,
  role,
  children,
  testId,
}: {
  tone: keyof typeof TINT;
  icon?: ReactNode;
  role?: 'status' | 'alert';
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role={role}
      data-testid={testId}
      className={`flex items-start gap-2 rounded-(--radius-card) border border-(--el-border-soft) ${TINT[tone]} px-(--spacing-control-x-12) py-(--spacing-control-y-8) font-sans text-sm text-(--el-text-strong)`}
    >
      {icon ? (
        <span className="mt-0.5 shrink-0" aria-hidden>
          {icon}
        </span>
      ) : null}
      <div className="min-w-0">{children}</div>
    </div>
  );
}
