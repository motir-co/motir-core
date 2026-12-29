import { defineConfig } from 'vitest/config';

// The `@motir/cli` package suite + its COVERAGE GATE (Subtask 7.9.5 · MOTIR-883;
// `motir batch` brought under it by 7.9.5b · MOTIR-1829).
//
// These tests run with no Postgres and no Next app, so they stay in the package
// rather than joining the root vitest lane (which globs only `tests/**`). CI runs
// them as their own job — the same shape `@motir/design-system` uses — while the
// story-closing suite that spawns the BUILT binary against the real `/api/mcp`
// route lives in the root lane at `tests/cli/`.
//
// ── The gate ────────────────────────────────────────────────────────────────
// Per-FILE thresholds, keyed by glob, exactly like the root config: a blended
// average would let a weak module hide behind a strong one. Every file the CLI's
// behaviour depends on is held at ≥90% branches / functions / lines, with two
// documented carve-outs and three ungated files (below).
export default defineConfig({
  test: {
    // `sandbox/hosted/` is the hosted-agent image (MOTIR-687): its smoke test
    // drives the entrypoint as a process here, and the image-level half runs
    // only in `hosted-agent-image.yml`, which names a built image.
    include: ['test/**/*.test.ts', 'sandbox/hosted/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      // Measure the WHOLE source tree — an ungated file still appears in the
      // report, so a regression in one is visible even where it is not fatal.
      include: ['src/**/*.ts'],
      // …EXCEPT the generated v1 client (Subtask 11.5.2). It is machine-written
      // from the server's own schemas and kept correct by the freshness guard +
      // the round-trip assertions in `test/api-validators.test.ts`, not by line
      // coverage over generated branches nobody wrote.
      exclude: ['src/api/**'],
      reporter: ['text', 'text-summary'],
      thresholds: {
        // The client core, the command modules, and the pure decision layers.
        'src/agentProfiles.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentRun.ts': { branches: 90, functions: 90, lines: 90 },
        // The CI watch (MOTIR-3685) and the shared dispatch leg (MOTIR-3695) —
        // both are DECISION layers a lane delegates to, which is exactly what
        // this file's header means by "a weak module hiding behind a strong
        // one": the branch that decides whether a run gave up is not allowed to
        // be the untested one.
        'src/ciWatch.ts': { branches: 90, functions: 90, lines: 90 },
        // What a repair is told to keep (MOTIR-13640).
        'src/cardPromises.ts': { branches: 90, functions: 90, lines: 90 },
        'src/dispatchLeg.ts': { branches: 90, functions: 90, lines: 90 },
        'src/autoLoop.ts': { branches: 90, functions: 90, lines: 90 },
        // Story MOTIR-4906 · Subtask MOTIR-5337 (the story gate) — the scoped run's
        // HOW TO TEST close-out step. MEASURED FIRST, then pinned: 100 / 96.15 / 100
        // / 100 (stmts / branches / funcs / lines) over its own suite plus the
        // gate's CLI seam (`test/howToTestStoryGate.test.ts`).
        'src/closeOutHowToTest.ts': { branches: 90, functions: 90, lines: 90 },
        'src/batchPlan.ts': { branches: 90, functions: 90, lines: 90 },
        'src/browser.ts': { branches: 90, functions: 90, lines: 90 },
        'src/deviceAuth.ts': { branches: 90, functions: 90, lines: 90 },
        'src/dispatch.ts': { branches: 90, functions: 90, lines: 90 },
        'src/doctor.ts': { branches: 90, functions: 90, lines: 90 },
        'src/errors.ts': { branches: 90, functions: 90, lines: 90 },
        'src/git.ts': { branches: 90, functions: 90, lines: 90 },
        'src/output.ts': { branches: 90, functions: 90, lines: 90 },
        'src/plan.ts': { branches: 90, functions: 90, lines: 90 },
        'src/projectLink.ts': { branches: 90, functions: 90, lines: 90 },
        'src/render.ts': { branches: 90, functions: 90, lines: 90 },
        // Story MOTIR-3584 · Subtask MOTIR-3590 — the ONE place the CLI clones a
        // repository. MEASURED FIRST, then pinned: 100 / 100 / 100 / 100 on this
        // branch. It entered the gate at 84.31% branches, and the shortfall was
        // instructive rather than a gap in the tests: three of the uncovered arms
        // were `entry.path ?? ''` fallbacks for a case the planner cannot produce.
        // They were REMOVED — the plan entry is a discriminated union now, so a
        // `clone` and a `present` entry carry a non-null path in the TYPE — rather
        // than covered or ignored. An unreachable fallback is a branch no test can
        // cover and no reader can classify.
        'src/repoClone.ts': { branches: 90, functions: 90, lines: 90 },
        // MOTIR-4973 — the staleness check. NAMED here on the way in, because
        // this config's own header says a module it does not name is not held,
        // and an ungated file at 100% is indistinguishable from a gated one
        // until the day it regresses. It is a DECISION layer whose every failure
        // mode is "say nothing", so the arms that must stay covered are the
        // silent ones: a registry that is down, slow or unparseable, and a
        // global prefix that cannot be written.
        'src/staleness.ts': { branches: 90, functions: 90, lines: 90 },
        'src/serverResolve.ts': { branches: 90, functions: 90, lines: 90 },
        'src/session.ts': { branches: 90, functions: 90, lines: 90 },
        'src/transport.ts': { branches: 90, functions: 90, lines: 90 },
        'src/sessionExcludes.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/auth.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/auto.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/batch.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/dispatch.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/doctor.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/link.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/login.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/plan.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/read.ts': { branches: 90, functions: 90, lines: 90 },
        'src/config/linkConfig.ts': { branches: 90, functions: 90, lines: 90 },
        'src/config/userConfig.ts': { branches: 90, functions: 90, lines: 90 },
        // The `/api/v1` adapter boundary (Subtask 11.5.4) — wire shapes in, the
        // CLI's view models out. Fully gated: it is pure mapping, so every
        // branch in it is a real shape decision and none is unreachable.
        'src/adapters/reads.ts': { branches: 90, functions: 90, lines: 90 },
        // ⚠️ ADDED BY THE STORY GATE (11.5.7). Both shipped mid-story with no
        // threshold entry, and both were at 100% — which is exactly why it went
        // unnoticed: an ungated file at 100% is indistinguishable from a gated
        // one until the day it regresses, and then it is indistinguishable from
        // a file nobody ever gated. A module the config does not NAME is not
        // held; that is how a floor stops being one.
        'src/adapters/filterParam.ts': { branches: 90, functions: 90, lines: 90 },
        'src/version.ts': { branches: 90, functions: 90, lines: 90 },
        // ⚠️ ADDED BY THE STORY GATE (MOTIR-3001 · MOTIR-3200), for the reason
        // stated directly above: a module the config does not NAME is not held,
        // and an ungated file at 100% is indistinguishable from a gated one
        // until the day it regresses. All three shipped mid-story.
        'src/scopedRun.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/scope.ts': { branches: 90, functions: 90, lines: 90 },
        // Fully gated, including branches — the carve-out `client.ts` and
        // `help.ts` take was drafted for this file and then not needed. The
        // COOPERATIVE interrupt is driven in `test/scopeDrain.test.ts` (the
        // flag, the card in flight finishing, the `interrupted` stop reason),
        // which leaves only the second-Ctrl-C `process.exit(130)` uncovered —
        // one line, and the file clears 90% branches without it.
        'src/commands/scopeDrain.ts': { branches: 90, functions: 90, lines: 90 },
        // Story MOTIR-6526 · MOTIR-6537 — `motir continue` and the interrupt that
        // closes a run `interrupted`. Measured first: continue.ts 100 / 93.5 br,
        // interrupt.ts 100.
        'src/commands/continue.ts': { branches: 90, functions: 90, lines: 90 },
        'src/interrupt.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-8981 · MOTIR-9057 (the story gate) — the same agent stays on its
        // pull request. Each changed CLI file is NAMED here: a module this list does not
        // name is not held, and an ungated file at 100% is indistinguishable from a gated
        // one until the day it regresses. `src/ciWatch.ts`, `src/dispatchLeg.ts`,
        // `src/autoLoop.ts`, `src/batchPlan.ts`, `src/commands/{auto,batch,dispatch,
        // agentTerminal}.ts`, `src/adapters/reads.ts` and `src/agentTerminal/{control,
        // server}.ts` are already above; `src/program.ts` is ungated for the reason below.
        // `fix.ts` is a large older command, held whole-file: the story's own lines are
        // `fixHosted`'s own-agent arms, driven by `test/fixHosted.test.ts`.
        'src/agentResume.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/fix.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commandCatalog.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-6861 · MOTIR-6938 — the in-agent terminal server. MEASURED
        // FIRST over `test/agentTerminal/` (fake PTY), lines / branches / funcs:
        // relayToken 100/100/100, protocol 100/100/100, signIn 100/95.45/100,
        // websocket 100/94.62/94.44, outputRing 100/100/100,
        // commands/agentTerminal 100/90/100. Named on
        // the way in, for the reason stated above: this is the code that decides
        // who gets a shell.
        'src/agentTerminal/relayToken.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/protocol.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/signIn.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/websocket.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/agentTerminal.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/outputRing.ts': { branches: 90, functions: 90, lines: 90 },
        // MOTIR-7025 (the run launcher, `agent-instance-run.md` §1) raised it to
        // 98.74 lines / 93.45 br / 93.75 funcs with the run session's tests, so
        // it now carries the branch bar too; its remaining arms are the
        // refusal of an upgrade racing `close()` and the defensive fallbacks on
        // a bound address. With the chat's `/v1/chat` handler merged in (MOTIR-6863)
        // it measures 98.84 lines / 93.58 br / 94.28 funcs.
        'src/agentTerminal/server.ts': { branches: 90, functions: 90, lines: 90 },
        // MOTIR-7025 — the LOCAL control socket the run launcher speaks to.
        // Measured first: 100 lines / 94.28 br / 96.29 funcs.
        'src/agentTerminal/control.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-6863 · MOTIR-7018 (the story gate) — the in-agent CHAT:
        // the wire protocol, the adapter contract, the turn runner and the five
        // adapters. Each shipped mid-story with no threshold entry, which is the
        // failure this file's header names twice. MEASURED FIRST over
        // `test/agentTerminal/`, then pinned, lines / branches / funcs:
        // protocol 100/100/100, adapter 100/100/100, turns 98.94/92.27/96.23,
        // claude 99.36/97.63/100, codex 99.55/100/97.44, goose 100/99.57/100,
        // kimi 100/100/100, opencode 98.45/97.78/100. The adapters entered at
        // 74.8–83.2% branches: their fixtures are the streams each CLI really
        // writes, and what no fixture carries — a block missing its id, a store
        // line that is not JSON, a helper that exits non-zero — is driven by
        // `test/agentTerminal/chatAdapterEdges.test.ts`. Fully gated, branches
        // included: this is the code that decides what reaches the transcript,
        // and that no prompt reaches a subscription sign-in.
        'src/agentTerminal/chat/protocol.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapter.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/turns.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapters/claude.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapters/codex.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapters/goose.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapters/kimi.ts': { branches: 90, functions: 90, lines: 90 },
        'src/agentTerminal/chat/adapters/opencode.ts': { branches: 90, functions: 90, lines: 90 },
        // UNGATED: src/agentTerminal/pty.ts — the node-pty adapter. Its loader's
        // absent / unloadable arms are covered in `units.test.ts`; the adapter
        // body runs only against a real node-pty, which `realPty.test.ts` drives
        // where one is built (the agent image, or MOTIR_TERMINAL_MODULE_DIR) and
        // skips everywhere else, CI included.

        // These two gate on FUNCTIONS + LINES only (both are at 100% / ~98%):
        // each carries DEFENSIVE branches that are unreachable under shipped
        // invariants, so a 90% BRANCH bar would fail on un-coverable code — the
        // same carve-out the root `vitest.config.ts` makes for `whoami` and
        // friends.
        //   • client: the OPTIONAL-PARAMETER spreads — `...(args.cursor ? {…} :
        //     {})` and its dozen siblings, one per optional query field an
        //     operation declares. Each is a two-armed branch that the shipped
        //     commands only ever drive from ONE side (nothing passes `--order`
        //     to the activity read, nothing omits `implementationHarness` on a
        //     close-out), so covering the other arms would mean writing tests
        //     for argument combinations no command can produce. (This carve-out
        //     used to name the SDK's error shapes; those went with the MCP
        //     transport in 11.5.6 and the reason is now purely the spreads.)
        //   • help: the `context.command !== program` guard in the after-help
        //     hook — commander fires that hook for the ROOT command only, so the
        //     guard states an invariant rather than handling a reachable case.
        'src/client.ts': { functions: 90, lines: 90 },
        'src/help.ts': { functions: 90, lines: 90 },

        // Story MOTIR-8361 · MOTIR-13148 — the starter-extension library: the
        // reader of a copy's EXTENSION_POINTS.md and the refusal decision the
        // generator's writes pass through. Named on the way in, for the reason
        // stated above: this is the code that decides what may reach a commit.
        'src/generation/starterExtensions/errors.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/starterExtensions/extensionPoints.ts': {
          branches: 90,
          functions: 90,
          lines: 90,
        },
        'src/generation/starterExtensions/glob.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/starterExtensions/pathGuard.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-8361 · MOTIR-13151 — the stated entry point of a generation
        // run's rules: the derived-use-case decision, the pack loader and the
        // typed errors. A wrong or defaulted branch here silently plans a build
        // under the wrong rules, so each file is named.
        'src/generation/errors.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/loadGenerationRules.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/rulePackLoader.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-8361 · MOTIR-13152 — the generator's design step: the strict
        // parser of the model's reply, the one gateway call and the step that
        // composes them. The parser decides what the writer is allowed to trust.
        'src/generation/domainPlan.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/domainDesignErrors.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/gatewayModel.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/domainDesign.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/write/errors.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/write/domainPlanFiles.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/write/generateDomainCode.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/write/commitToDefaultBranch.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/write/writeDomainCode.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/generatorInputs.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/generatorReporter.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/generatorCredential.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/runGeneratorJob.ts': { branches: 90, functions: 90, lines: 90 },
        // MOTIR-13749 — the one boundary both runtimes obey, and the saved work a
        // resumed run trusts in place of the model calls already paid for.
        'src/generation/stageGate.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/runSnapshot.ts': { branches: 90, functions: 90, lines: 90 },
        'src/commands/generate.ts': { branches: 90, functions: 90, lines: 90 },

        // Story MOTIR-9816 · MOTIR-13581 — a change to a directly built app, in the
        // container: the manifest and plan readers that decide every id, the schema
        // diff, the two model calls, the write step and the runtime. Named on the way
        // in: this is the code that decides what a change may do to an app's data.
        'src/generation/change/changeManifest.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/changePlan.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/changePlanFiles.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/changeSchema.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/designChange.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/generateChangeCode.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/change/writeChangeCode.ts': { branches: 90, functions: 90, lines: 90 },
        'src/generation/runChangeJob.ts': { branches: 90, functions: 90, lines: 90 },

        // UNGATED, deliberately — each is proven end-to-end instead, by the
        // story suite that runs the real binary (`tests/cli/cli-story.test.ts`):
        //   • src/index.ts   — the bin entrypoint: `process.exit` + the
        //     CliError-vs-crash split. Asserted there as "an unknown command
        //     exits 1 with one line and no stack".
        //   • src/program.ts — the commander wiring. Its `.action()` wrappers
        //     only run when a real argv is parsed; the story suite parses every
        //     one of them through the built binary, and `help.test.ts` covers the
        //     command tree's shape.
        //   • src/prompts.ts — a readline against a real TTY, with no seam and no
        //     TTY under a runner. Its CONSUMERS' interactive branches are covered
        //     with the reader stubbed (`commands.interactive.test.ts`), and the
        //     non-interactive refusals are covered for real.
      },
    },
  },
});
