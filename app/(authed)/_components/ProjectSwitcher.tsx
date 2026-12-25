'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Check, ChevronDown, Plus, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { Popover } from '@/components/ui/Popover';
import { CreateProjectNotAllowed } from '@/components/projects/CreateProjectNotAllowed';
import { cn } from '@/lib/utils/cn';
import { afterContextSwitchTarget } from '@/lib/navigation/afterContextSwitch';
import type { ProjectDTO } from '@/lib/dto/projects';
import type { CreateProjectOffer } from '@/lib/projects/createProjectOffer';
import {
  readCreateProjectChoiceAction,
  setActiveProjectAction,
  startNewAiProjectAction,
} from '../_project-actions';
import { CreateProjectModal } from './CreateProjectModal';
import { CreateProjectQuestion } from './CreateProjectQuestion';
import { ProjectMark } from './ProjectMark';

export interface ProjectSwitcherProps {
  /** Non-archived projects in the workspace (the switch targets). */
  projects: ProjectDTO[];
  activeProjectId: string | null;
  /**
   * The resolved active project, used as a fallback to render the trigger
   * name + `archivedAt` flag when the active project is archived and thus
   * NOT present in `projects` (PRODECT_FINDINGS #29.2). Omit it for the
   * normal case — the active project is then found in `projects`.
   */
  activeProject?: ProjectDTO | null;
  /**
   * Whether the AI planning backend is configured (server-resolved via
   * `isMotirAiConfigured()` in the authed layout — the same cloud/self-host
   * gate the "Plan with AI" launcher uses). Gates the "Plan a new project
   * with AI" door: with no AI backend the door would dead-end, so we hide it
   * and show only the manual "Create project" row.
   */
  aiConfigured?: boolean;
  /**
   * Whether the "start a project" doors render (MOTIR-13490). Both of them create
   * a project, so for a person who may not they are absent, with who can said in
   * their place. Null when the answer could not be read: the Create project row
   * stands and its question shows the error, and the AI door, which would create a
   * project at once, does not.
   */
  canCreateProject?: CreateProjectOffer;
  /** The active workspace's name, for the empty list's sentence (MOTIR-6548). */
  workspaceName?: string;
}

export function ProjectSwitcher({
  projects,
  activeProjectId,
  activeProject,
  aiConfigured = false,
  canCreateProject = true,
  workspaceName = '',
}: ProjectSwitcherProps) {
  const t = useTranslations('shell');
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  // The create-project question (MOTIR-8360): the Create project row asks it first
  // when Motir's AI is configured; the shipped modal stays the path without AI.
  const [questionOpen, setQuestionOpen] = useState(false);
  const [reopen, setReopen] = useState<{
    idea: string;
    refusal: { code: string; message: string } | null;
  } | null>(null);
  const [isPending, startTransition] = useTransition();

  // Prefer the in-list project; fall back to the passed activeProject so an
  // archived active (excluded from `projects`) still renders its name + pill.
  const active = projects.find((p) => p.id === activeProjectId) ?? activeProject ?? null;
  const isArchived = Boolean(active?.archivedAt);

  function handleSwitch(projectId: string) {
    if (projectId === activeProjectId) {
      setOpen(false);
      return;
    }
    startTransition(async () => {
      await setActiveProjectAction(projectId);
      setOpen(false);
      // Land on the signed-in landing after a project switch so a stale,
      // old-project-scoped URL / client island doesn't linger (MOTIR-1312 /
      // MOTIR-1559); refresh in place only when already there. The action
      // revalidates the layout (it's a DB write, not a cookie), so the pushed
      // route re-renders with the new active project — same two-liner as the
      // workspace/org switchers. The destination is the helper's (MOTIR-5132).
      const target = afterContextSwitchTarget(pathname);
      if (target) router.push(target);
      else router.refresh();
    });
  }

  function openCreate() {
    setOpen(false);
    if (aiConfigured) {
      setReopen(null);
      setQuestionOpen(true);
    } else {
      setCreateOpen(true);
    }
  }

  // Skip (MOTIR-13110): close the question and open the shipped create-project modal,
  // exactly as the row opened it before the question existed. Nothing is recorded.
  function skipQuestion() {
    setQuestionOpen(false);
    setCreateOpen(true);
  }

  // A refused build returns the person here with `?createProjectChoice=<id>`: reopen the
  // question with their idea and the refusal, then drop the parameter — for a person who
  // may no longer create a project the parameter alone goes. The shell can mount
  // the switcher more than once; the read answers null for a record that is not the
  // caller's, and each id is handled once per instance.
  const handledChoice = useRef<string | null>(null);
  useEffect(() => {
    // Read from the address bar rather than `useSearchParams`, which would force every
    // route that renders the shell's switcher into a Suspense boundary.
    const params = new URLSearchParams(window.location.search);
    const createProjectChoice = params.get('createProjectChoice');
    if (!createProjectChoice || handledChoice.current === createProjectChoice) return;
    handledChoice.current = createProjectChoice;
    const dropParameter = () => {
      params.delete('createProjectChoice');
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    };
    if (canCreateProject === false) return dropParameter();
    void readCreateProjectChoiceAction(createProjectChoice).then((read) => {
      if (!read) return;
      setReopen({ idea: read.ideaText, refusal: read.refusal });
      setQuestionOpen(true);
      dropParameter();
    });
  }, [router, pathname, canCreateProject]);

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <Button
            variant="ghost"
            size="md"
            aria-label={t('projectSwitcher.switch')}
            // A TIER of the top bar's context path, not the ~216px rail slot it
            // used to fill (MOTIR-2556 · design/shell § *The ladder*). It is the
            // row's ELASTIC element — every other control in the left cluster is
            // fixed-width — so it shrinks instead of taking width: `min-w-0`
            // lets a flex child go below its content width, and without it the
            // label is OVERRUN by the next control rather than ellipsizing.
            // Open-state affordance mirrors WorkspaceSwitcher: primary
            // border + surface fill while the popover is open.
            className={cn(
              'min-w-0 shrink [&>span]:min-w-0',
              open && 'bg-(--el-surface) border border-(--el-accent)',
              !active && 'text-(--el-text-secondary)',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {/* The bar's tier: the logo, or nothing. No slot is reserved —
                  a single tier has no column to align to, so the gap closes. */}
              {active ? <ProjectMark image={active.image} size={22} /> : null}
              {/* font-serif: the project name is an IDENTITY label — the last
                  tier of the context path — so it wears the headline
                  (`--font-serif`) role, the one role the `data-type` axis
                  re-points, making that axis visibly re-type the chrome and not
                  just content (matches the StyleVignette nav brand and the org
                  and workspace tiers beside it). Nav ITEM labels stay sans.
                  `max-w-[22ch]` rather than `flex-1`: a tier sizes to its name
                  and truncates, where the rail slot stretched to fill. */}
              <span
                className={cn(
                  'min-w-0 max-w-[22ch] truncate text-left font-serif',
                  // No project (MOTIR-6548 · S1): an italic crumb in the
                  // secondary ink the trigger already takes when inactive.
                  !active && 'italic',
                )}
              >
                {active?.name ?? t('projectSwitcher.none')}
              </span>
              {isArchived ? (
                // "Archived" is a muted inactive state, not an info severity —
                // the dedicated `archived` tone (MOTIR-1276 · 1266.5), so a
                // palette can tune the inactive badge apart from neutral chips
                // (AA-safe; #35).
                <Pill tone="archived" className="shrink-0">
                  {t('projectSwitcher.archived')}
                </Pill>
              ) : null}
              <ChevronDown className="text-(--el-text-muted) h-4 w-4 shrink-0" aria-hidden />
            </span>
          </Button>
        </Popover.Trigger>
        <Popover.Content align="start" width={320} className="py-1">
          <div className="px-3 pb-1 pt-2">
            <span className="text-(--el-text-muted) font-mono text-xs uppercase tracking-wider">
              {t('projectSwitcher.heading')}
            </span>
          </div>
          {projects.length === 0 ? (
            // No project to switch to (MOTIR-6548 · S2): one sentence where the
            // rows would be, inside the same labelled list, so a screen reader
            // hears the list and why it is empty rather than nothing.
            <ul role="list" aria-label={t('projectSwitcher.heading')} className="px-1">
              <li className="px-2 py-2 font-sans text-sm text-(--el-text-secondary)">
                {t('noProject.switcherEmpty', { workspace: workspaceName })}
              </li>
            </ul>
          ) : (
            <ul role="list" className="px-1">
              {projects.map((p) => {
                const isActive = p.id === activeProjectId;
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => handleSwitch(p.id)}
                      disabled={isPending}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-(--radius-control) px-(--spacing-control-x-8) py-(--spacing-control-y-8) text-left',
                        'hover:bg-(--el-surface) focus-visible:bg-(--el-surface) focus-visible:outline-none',
                        'disabled:pointer-events-none disabled:opacity-50',
                        isActive && 'bg-(--el-surface)',
                      )}
                    >
                      {/* A LIST row holds the slot open so every NAME keeps one
                        left edge — nothing is drawn in it (MOTIR-2675). */}
                      <ProjectMark image={p.image} size={24} reserveSlot />
                      <span
                        className={cn(
                          'flex-1 truncate font-sans text-sm text-(--el-text)',
                          isActive && 'font-semibold',
                        )}
                      >
                        {p.name}
                      </span>
                      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                        {isActive ? (
                          <Check className="h-4 w-4" style={{ color: 'var(--el-accent)' }} />
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="my-1 h-px bg-(--el-border)" />
          {canCreateProject === false ? (
            <div className="px-3 py-2">
              <CreateProjectNotAllowed message={t('project.whoCanCreate')} />
            </div>
          ) : (
            <>
              {/* Two peer "start a project" doors (MOTIR-1485 / 1486): the accent
              AI door LEADS (Motir is chat-first, Principle #1). It mints a fresh
              DRAFT project and hands off to the shipped /onboarding fork
              (MOTIR-1462) scoped to that new project — it does NOT plan into the
              currently-active project; the kept "Create project" row opens the
              shipped modal, unchanged. The AI door only shows when the AI
              backend is configured (same gate as the "Plan with AI" launcher);
              otherwise just the manual door renders. */}
              <div className="flex flex-col px-1 pb-1">
                {aiConfigured && canCreateProject ? (
                  <form action={startNewAiProjectAction}>
                    <button
                      type="submit"
                      className="hover:bg-(--el-surface) focus-visible:bg-(--el-surface) flex w-full items-center gap-2 rounded-(--radius-control) px-(--spacing-control-x-8) py-(--spacing-control-y-8) text-left font-sans text-sm font-medium text-(--el-accent-on-surface) focus-visible:outline-none"
                    >
                      <Sparkles className="text-(--el-accent-on-surface) h-4 w-4" aria-hidden />
                      {t('project.planWithAi')}
                    </button>
                  </form>
                ) : null}
                <button
                  type="button"
                  onClick={openCreate}
                  className="hover:bg-(--el-surface) focus-visible:bg-(--el-surface) flex w-full items-center gap-2 rounded-(--radius-control) px-(--spacing-control-x-8) py-(--spacing-control-y-8) text-left font-sans text-sm text-(--el-text) focus-visible:outline-none"
                >
                  <Plus className="text-(--el-text-muted) h-4 w-4" aria-hidden />
                  {t('project.create')}
                </button>
              </div>
            </>
          )}
        </Popover.Content>
      </Popover>

      {canCreateProject === false ? null : (
        <>
          <CreateProjectQuestion
            open={questionOpen}
            onOpenChange={setQuestionOpen}
            canCreateProject={canCreateProject}
            initialIdea={reopen?.idea ?? ''}
            refusal={reopen?.refusal ?? null}
            onSkip={skipQuestion}
          />
          <CreateProjectModal open={createOpen} onOpenChange={setCreateOpen} />
        </>
      )}
    </>
  );
}
