import { Lock } from 'lucide-react';

/**
 * The one line that stands where a control would create a project, for a person who may not
 * create one (Story MOTIR-13272 · MOTIR-13490, design/build-directly § 20). The control is
 * withheld, never disabled, and this says who can instead.
 *
 * Presentational, taking the translated sentence as `NoAccessState` does, so server and
 * client surfaces render the same one. Phrasing elements only: it also stands inside a
 * paragraph.
 */
export function CreateProjectNotAllowed({ message }: { message: string }) {
  return (
    <span className="flex items-start gap-2 text-left text-sm text-(--el-text-secondary)">
      <Lock aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 break-words">{message}</span>
    </span>
  );
}
