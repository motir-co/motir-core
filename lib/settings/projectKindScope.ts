import type { ProjectKind } from '@/lib/dto/projects';

// THE PROJECT-KIND SCOPE RULE (Story MOTIR-13098 · MOTIR-13166).
//
// The settings registry (`projectSettingsNav.ts`) and the navigation-access map
// (`projectNavAccess.ts`) are the two registries the sidebar rail, the ⌘K palette,
// the Settings door and the project settings destination guard share. Both now
// answer by the active project's KIND, and both answer through THIS one rule, so
// the four surfaces cannot disagree about whether an entry is offered in a kind.
//
// ⚠️ THE DEFAULT FAILS CLOSED, toward today's product: an entry that declares no
// scope is offered in a `regular` project ONLY. Every shipped destination therefore
// answers exactly as it did before kinds existed, and a room added later must opt
// into the `build_directly` kind explicitly — an omission hides a room from a
// build-directly project rather than leaking a project-management row into one.

/** The scope an entry that declares none is offered in: the regular kind alone. */
export const DEFAULT_PROJECT_KIND_SCOPE: readonly ProjectKind[] = ['regular'];

/** Whether `projectKind` is in `scope` (absent scope reads {@link DEFAULT_PROJECT_KIND_SCOPE}). */
export function isProjectKindInScope(
  scope: readonly ProjectKind[] | undefined,
  projectKind: ProjectKind,
): boolean {
  return (scope ?? DEFAULT_PROJECT_KIND_SCOPE).includes(projectKind);
}
