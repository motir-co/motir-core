# syntax=docker/dockerfile:1
#
# motir-core — the production image (MOTIR-2387), built and pushed to ECR by
# `.github/workflows/aws-deploy.yml` and run on ECS Fargate.
#
# ── Why this shape ──────────────────────────────────────────────────────────
# `next build` with `output: 'standalone'` traces the whole app ONCE and emits a
# self-contained server with a minimal node_modules. Every route shares that one
# process, so a heavy dependency is resident once rather than copied per route —
# which is the entire reason the Vercel build exhausted its packaging disk
# (MOTIR-2371: Prisma's 4.9 MB WASM compiler x 490 bundles). The decision and its
# measurements are `docs/decisions/application-hosting.md` Q1; the spike that
# produced them is MOTIR-2383.
#
#   standalone server   124 MB  (was 381→135 MB, pruned in the builder; MOTIR-3219
#                                removed the sweep that made a prune necessary)
#   static assets         7 MB
#   against Vercel    4,240 MB  traced across 490 function bundles
#
# The builder step below is an ASSERTION now, not a prune, and it is still a
# Dockerfile step rather than `next.config.ts`'s `outputFileTracingExcludes`
# because that key is inert under Turbopack — see the comment on the RUN below,
# MOTIR-2403 for the inert key, and MOTIR-3219 for why nothing needs pruning.
#
# ── Multi-stage, and why the builder is fat ─────────────────────────────────
# The builder needs the FULL dependency set: `postinstall` runs `prisma generate`
# and builds @motir/design-system, and `next build` needs devDependencies. The
# runner takes only the standalone output plus the migration toolchain below, so
# none of the builder's tree reaches the shipped image.
#
# ── Two CPUs, ONE compile (MOTIR-11718) ─────────────────────────────────────
# aws-deploy.yml builds this file for linux/amd64 AND linux/arm64 in one push,
# under ONE tag, so the Fargate services can run on either CPU (Graviton). The
# split that makes that cheap and correct:
#
#   * `deps` and `builder` run on the BUILD machine (`--platform=$BUILDPLATFORM`)
#     whatever the target. Everything they produce — `next build`'s output, the
#     esbuild bundles, `.next/static` — is JavaScript and data, the same bytes for
#     both CPUs. So both images serve ONE set of `/_next/static` files (the deploy
#     uploads them once, from either image, to the static origin) and ONE Sentry
#     release with ONE set of source maps, and `next build` never runs under
#     emulation, where it would take many times as long.
#   * NATIVE code is built or fetched for the TARGET: the `migrate` stage installs
#     the Prisma CLI (its schema engine is a native executable) on the target
#     CPU; the builder adds every CPU's Linux prebuild to each traced native
#     addon (`argon2`), whose loader picks this CPU's at run time; and the
#     `standalone` stage swaps each per-platform package the trace took
#     (`sharp`'s `@img/sharp-linux-*`) for the target CPU's.
#   * The runner PROVES it: it runs `scripts/imageNativeCheck.mjs` on the target
#     CPU, and the build stops on any native file built for another one.
#
# The Prisma CLIENT has no native part at all: the `prisma-client` generator with
# the `pg` driver adapter runs its query compiler as WASM, so there is no query
# engine to pick per CPU (`scripts/build-worker.mjs` carries that argument).

# ── deps ────────────────────────────────────────────────────────────────────
# On the build machine: see "Two CPUs, ONE compile" above.
FROM --platform=$BUILDPLATFORM node:22-slim AS deps
WORKDIR /app
RUN corepack enable
# openssl: Prisma's client probes for it at generate time even on the WASM path.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# `pnpm-workspace.yaml`'s patchedDependencies are applied AT install, so the patch
# files must be here before it (MOTIR-5255 — the vendored react-dom ping fix;
# `tests/react-dom-ping-patch.test.ts` pins this line).
COPY patches ./patches
COPY packages/design-system/package.json packages/design-system/
COPY packages/cli/package.json packages/cli/
COPY prisma ./prisma
# Install the per-platform optional packages for BOTH Linux CPUs, not only the
# build machine's (MOTIR-11718): `sharp`, which `next/image` optimises with,
# ships its native code as `@img/sharp-linux-x64` / `-linux-arm64`, and the
# `standalone` stage below hands each image its own CPU's. Appended here, in the
# image only, so a developer's install stays one platform; the lockfile already
# lists every platform's package, so `--frozen-lockfile` is unaffected.
RUN printf '\nsupportedArchitectures:\n  os: [linux]\n  cpu: [x64, arm64]\n  libc: [glibc]\n' >> pnpm-workspace.yaml
# --ignore-scripts here: postinstall needs the full source tree (it builds the
# design-system package), which is not copied yet. It runs in the builder below.
RUN pnpm install --frozen-lockfile --ignore-scripts

# ── build ───────────────────────────────────────────────────────────────────
# On the build machine too: its output is the same for every target CPU.
FROM --platform=$BUILDPLATFORM node:22-slim AS builder
WORKDIR /app
RUN corepack enable
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/design-system/node_modules ./packages/design-system/node_modules
COPY . .
# `prisma generate` + the design-system build, the two things postinstall does.
RUN pnpm prisma generate \
 && pnpm --filter @motir/design-system build
# ⚠️ `next build`, NOT `pnpm build`. The `build` script is
# `prisma generate && node scripts/migrate-deploy.mjs && next build` — it applies
# MIGRATIONS, because on Vercel the build was the only deploy hook there was.
# Here it is not: Fly's release_command owns migrations (fly.toml), and running
# them during an image build would fail the build outright (no DATABASE_URL is
# set at build time, by design) or, worse, migrate whatever database the builder
# could reach. `prisma generate` is already done, one step up.
#
# ⚠️ DATABASE_URL IS READ AT BUILD TIME TOO — not only at runtime, which is what
# this comment used to claim and what cost the first deploy (MOTIR-2490). Next's
# page-data collection EVALUATES each route's module graph, so a route that
# imports `@/lib/auth` or a service reaches `lib/db.ts` and its module-load
# `requiredEnv('DATABASE_URL')`, which throws before any request exists.
# `app/(public)/p/[identifier]/opengraph-image.tsx` is one such route, and the
# build died on it with "Failed to collect page data".
#
# It never surfaced on Vercel because every build there ran with the project's
# real environment. This image is the first build in the repo's history that
# runs without one — and NOTHING in PR CI builds it, so the post-merge deploy is
# where a regression here shows up.
#
# The placeholders below exist ONLY to satisfy those module-load checks. Nothing
# connects to them: the routes collected here are dynamic (no
# generateStaticParams), so no query runs at build time. `runner` is a separate
# FROM, so none of this reaches the running image — the real values arrive as Fly
# secrets at runtime.
#
# They are set HERE rather than left to next.config.ts's seeding, which is
# guarded by `NODE_ENV !== 'production'` — a condition an image build does not
# reliably satisfy. Depending on that guard is what produced MOTIR-2490.
ENV DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" \
    DATABASE_URL_UNPOOLED="postgresql://build:build@127.0.0.1:5432/build" \
    GOOGLE_CLIENT_ID="build-time-placeholder-client-id" \
    GOOGLE_CLIENT_SECRET="build-time-placeholder-client-secret" \
    BETTER_AUTH_SECRET="build-time-placeholder-secret-32-bytes-minimum"
ENV NEXT_TELEMETRY_DISABLED=1

# ── the BUILD-TIME configuration seam (MOTIR-1162) ──────────────────────────
# ⚠️ THIS BLOCK EXISTS BECAUSE A `NEXT_PUBLIC_*` VALUE IS NOT A RUNTIME VALUE.
# `next build` SUBSTITUTES it into the JavaScript sent to the browser, so a Fly
# runtime secret set afterwards is invisible to it. Wiring the browser half of
# error monitoring to a Fly secret would produce something that reviews cleanly,
# tests green, and never reports a single client-side error — which is exactly
# why MOTIR-1161 handed each value over labelled with which of the two homes it
# belongs in, and why this file had ZERO `ARG`s until this card.
#
# The GENERAL shape, not a Sentry special case: any future build-time value —
# MOTIR-1163 was the next candidate before it settled on a runtime one — adds an
# `ARG`/`ENV` pair here and a `--build-arg` in `ci.yml`'s deploy step. Nothing
# else needs to change.
#
# EVERY ONE OF THESE IS OPTIONAL AND DEFAULTS TO EMPTY. A `docker build` with no
# `--build-arg` — a self-hoster's, or anyone's local one — produces an image
# with monitoring disabled, which is the self-host contract from the card. The
# empty defaults are what make that true without a second code path.
#
# ⚠️ THE AUTH TOKEN IS A SECRET AND IS DELIBERATELY *NOT* HERE. A `--build-arg`
# value is recorded in the build's own metadata; a credential goes in through
# `--mount=type=secret` on the RUN below, where it exists for one command and is
# never written to a layer. The `secrets:` input of aws-deploy.yml's image build
# is the other half.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT=""
ARG MOTIR_RELEASE=""
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""
# The static origin a tab left open across a deploy keeps loading its build's
# files from (MOTIR-11241, `lib/build/versionSkew.ts`). Empty — every build but
# the AWS release image — serves `/_next/static` from the app itself. With it,
# `MOTIR_RELEASE` above also becomes Next's `deploymentId`. The runner below
# still copies `.next/static`, so the image keeps serving its own files too.
ARG MOTIR_ASSET_PREFIX=""
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN \
    NEXT_PUBLIC_SENTRY_ENVIRONMENT=$NEXT_PUBLIC_SENTRY_ENVIRONMENT \
    MOTIR_RELEASE=$MOTIR_RELEASE \
    SENTRY_ORG=$SENTRY_ORG \
    SENTRY_PROJECT=$SENTRY_PROJECT \
    MOTIR_ASSET_PREFIX=$MOTIR_ASSET_PREFIX

# ── the SERVER-ACTION SALT (MOTIR-3948) ─────────────────────────────────────
# ⚠️ THIS ONE IS WHY AN OPEN TAB STOPS BEING ABLE TO WRITE AFTER A DEPLOY.
# Next hashes every Server Action id with the build's `encryptionKey`
# (`serverReferenceHashSalt`, `next/dist/build/webpack-config.js`), and generates
# that key RANDOMLY PER BUILD unless `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` is set
# (`next/dist/build/index.js` → `encryption-utils-server.js`). So without a pinned
# value every release re-salts every id: a browser holding the previous build's
# JavaScript posts ids this build has never heard of, the server answers 404
# `x-nextjs-action-not-found`, and every write from that tab fails until it is
# reloaded. Measured on this repo: three builds of one commit, three different
# ids for the same exported action.
#
# It is a BUILD-time value, not a runtime one — the salt is baked into the client
# bundle and into `server-reference-manifest.json` — and the RUNTIME reads it back
# out of that manifest (`encryption-utils.js`: `process.env.NEXT_SERVER_ACTIONS_
# ENCRYPTION_KEY || serverActionsManifest.encryptionKey`). So there is deliberately
# NO Fly runtime secret for it: a runtime value that disagreed with the baked one
# would break decryption of every bound argument instead of fixing anything.
#
# It goes in as a build SECRET rather than an `ARG` for the reason the block above
# states — it encrypts the arguments closed over by server actions, and a
# `--build-arg` is recorded in the build's metadata. `ci.yml`'s deploy step is the
# other half, and it REFUSES to release without it.
#
# Both secrets are mounted for THIS command only. `|| true` on each read is
# deliberate: with no secret mounted the file does not exist, the variable stays
# empty, and the build proceeds — source-map upload disabled, salt back to
# per-build random. That is the self-host path, unchanged and unbroken by either.
# Read `set -eu` as covering everything after it.
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN \
    --mount=type=secret,id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY \
    set -eu; \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/SENTRY_AUTH_TOKEN 2>/dev/null || true)"; \
    export SENTRY_AUTH_TOKEN; \
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$(cat /run/secrets/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY 2>/dev/null || true)"; \
    export NEXT_SERVER_ACTIONS_ENCRYPTION_KEY; \
    NODE_OPTIONS=--max-old-space-size=6144 pnpm exec next build

# ⚠️ THE HEAP CEILING ABOVE MUST TRACK `package.json`'s `build` SCRIPT, and the
# reason it is repeated rather than inherited is this line: the image runs
# `next build` DIRECTLY, so the ceiling set inside that script never reaches it.
#
# `next build` compiles and then runs TypeScript in a build worker, and node 22's
# default old-space (~4.1GB) does not hold both — the compile succeeds, the check
# starts, and the worker dies with SIGABRT naming nothing. It is not one bad
# type: measured on one box, `tsc --noEmit --extendedDiagnostics` reported 5.36GB
# on `main` against 5.54GB with MOTIR-1789 on top, a 3.4% delta. The tree had
# grown to the edge and a story crossed it.
#
# ⚠️ AND THIS IMAGE IS NOT BUILT ON A PULL REQUEST. `Deploy to Fly` is
# `main`-push only, so the branch that raises the ceiling everywhere else goes
# green with this path never exercised, and the OOM lands on the DEPLOY instead —
# after the pull request merged clean. That gap is why the value is duplicated
# here deliberately rather than left for whoever next reads a red deploy.

# ── the worker bundle (MOTIR-3421) ──────────────────────────────────────────
# The `worker` process group in fly.toml runs the Postgres job engine's claim
# loop. It CANNOT be run from source in this image and it cannot import the app's
# modules from the standalone tree, for the same reason `/app/migrate` exists:
# `.next/standalone/node_modules` is the minimal set Next traced for the SERVER's
# entries, and `lib/` source arriving there at all is a tracing side effect the
# assertion below explicitly refuses to depend on.
#
# So the worker is esbuilt into ONE self-contained ESM file whose only unresolved
# imports are packages the standalone tree actually carries. That set was
# MEASURED, not assumed — `.next/standalone/node_modules` holds `@aws-sdk`,
# `argon2`, `next`, `pg`, `react`, `react-dom` and a nested `.pnpm`, so `pg` and
# `argon2` (both native, both present) stay external and everything else,
# `@prisma/client` and the generated client included, is inlined. The generator
# is `prisma-client` with a driver adapter, so there is no query-engine binary
# for a bundler to break. `scripts/build-worker.mjs` carries the full argument.
#
# It runs AFTER `next build` so a build failure surfaces on the app first, and
# BEFORE the standalone assertion so the bundle is not mistaken for traced output.
RUN pnpm build:worker

# ── the terminal relay bundle (MOTIR-6940) ──────────────────────────────────
# The `motir-relay` Fly app (`fly.relay.toml`, `docs/decisions/agent-terminal.md`
# Q1) runs from THIS image, as the worker does, so it is bundled the worker's way
# for the worker's reason (`scripts/build-relay.mjs`): one ESM file, `ws` inlined,
# only `pg`/`argon2`-class natives external. Its import graph stops short of
# `lib/auth`, so the relay app boots with its four secrets and no others.
RUN pnpm build:relay

# ── the fleet-admin command bundle (MOTIR-8967) ─────────────────────────────
# `fleet-admin add-shard` / `refresh-limits` run inside a motir-core machine
# (`fly ssh console -a motir-core -C "node fleet/fleet-admin.mjs …"`), where the
# Enterprise and App secrets live. The image carries no `scripts/`, so the command
# is bundled the worker's way for the worker's reason
# (`scripts/build-fleet-admin.mjs`), with the worker's external set.
RUN pnpm build:fleet-admin

# ── the operator deploy-check bundle (MOTIR-9965) ───────────────────────────
# `node hosting/deploy-check.mjs <step> --workspace … --repository … --environment …`
# resolves a repository's stored environment, which needs the database and
# ENVIRONMENT_CONFIG_ENCRYPTION_KEY — so it runs on this machine, bundled the
# fleet-admin way (`scripts/build-deploy-check.mjs`). On AWS (MOTIR-10301) the
# `--target aws` steps run from the same file in a core worker task over ECS Exec
# (`node /app/hosting/deploy-check.mjs …`, docs/hosting/aws-deploy-check.md).
RUN pnpm build:deploy-check

# ── the rehearsal breach bundle (MOTIR-9884) ────────────────────────────────
# `node breach/breach.mjs <memory|cpu|loop>` proves each CloudWatch alarm by a
# real breach. It runs ONLY as an ECS one-off task on a rehearsal service, and
# does nothing without MOTIR_BREACH_ENABLED=true; bundled the fleet-admin way
# (`scripts/build-breach.mjs`).
RUN pnpm build:breach

# ── the data-script bundle (MOTIR-10465) ────────────────────────────────────
# `node /app/data/data-script.mjs <script> [flags]` runs the data scripts that
# change production rows (the board, CI-state and fix-reason backfills and the
# un-landed-card convergence). After the AWS cutover production's database admits
# only core's tasks, so they run in a core worker task over ECS Exec
# (docs/runbooks/production-data-scripts.md); bundled the fleet-admin way
# (`scripts/build-data-script.mjs`).
RUN pnpm build:data-script


# ── assert the standalone output stayed small — the prune's successor ────────
# ⚠️ THIS STEP USED TO PRUNE. It does not any more, because there is nothing
# left to prune (MOTIR-3219, 2026-08-20) — and the change of polarity is
# deliberate, not a deletion.
#
# The history matters, because the step's own comment predicted this moment.
# Next's tracer used to sweep the repo root into `.next/standalone`: 381 MB, of
# which `design/` was 222 MB, `tests/` 15 MB, `scripts/` 6 MB and `docs/` 5 MB.
# Nothing serving a request reads any of them (the only runtime file reads in
# app code are the three Inter faces the OG cards load — `app/_brand/fonts/*.ttf`
# then, `packages/brand/fonts/*.ttf` since MOTIR-3848 gave them one home across
# both properties — and an env-supplied test-only path in
# `lib/email.ts`), and the release lane gets `prisma/` + its two scripts by
# explicit COPY in the runner below, never from the trace. So this step deleted
# them, and it failed loudly if one was missing — *"if a Next upgrade stops
# sweeping one of these directories in, this build stops and someone edits this
# step on purpose"* (MOTIR-2403).
#
# It was never a Next upgrade. The sweep was the `instrumentation.ts` E2E
# boundary mocks: each read a fixture from a path Turbopack could not resolve
# statically, and its fallback for an unresolvable read is to trace the ENTIRE
# project. `lib/test-fixture-file.ts` marks those reads `turbopackIgnore`, and
# `instrumentation.js.nft.json` went from **4510 traced files to 168** —
# `.next/standalone` from **464 MB to 124 MB**, measured on this Dockerfile's own
# `next build`. Every directory this step used to delete is now simply never
# traced in.
#
# So the step INVERTS rather than disappears. Two properties carry over intact:
#
#   1. It still runs HERE, in the builder, NOT in the runner — the reason a
#      prune had to (a `RUN rm -rf` after the runner's `COPY` frees nothing; the
#      bytes are committed in the COPY layer and a later layer only adds a
#      whiteout) is the same reason the CHECK belongs before the copy: it is the
#      last moment at which the size of what gets copied is still a decision.
#   2. It still FAILS LOUDLY rather than becoming a silent no-op. That was the
#      whole point of the `[ ! -d ]` guard — the bug it replaced was an
#      `outputFileTracingExcludes` that Turbopack never reads, pruning nothing
#      while reading as solved. Keeping a `rm -rf` here would have re-created
#      exactly that: a step removing nothing, indistinguishable from a step
#      doing its job.
#
# `pnpm assert:nft-trace` (CI's `build` job) asserts the same fact one level up,
# against the `.nft.json` files themselves, and catches it on the PULL REQUEST.
# This one is the backstop on the path that actually ships the bytes — and it is
# the only one of the two that runs on the AWS deploy's image build, which
# happens after the merge.
RUN set -eu; \
    cd .next/standalone; \
    echo "standalone: $(du -sm . | cut -f1) MB"; \
    for d in design tests docs scripts; do \
      if [ -d "$d" ]; then \
        echo "'$d/' is in the standalone output — an entry's output file trace" >&2; \
        echo "has widened to the whole project again (the MOTIR-3219 condition)." >&2; \
        echo "Run 'pnpm assert:nft-trace' after a build: it names every entry and" >&2; \
        echo "what it dragged in. The cause is a filesystem read whose path" >&2; \
        echo "Turbopack cannot resolve — see lib/test-fixture-file.ts. Fix the" >&2; \
        echo "read; do not re-add a prune here." >&2; \
        exit 1; \
      fi; \
    done; \
    echo "no never-served directory reached the standalone output"

# ── every CPU's prebuild for the native addons the server traced ───────────
# `next build` traced each native addon into the standalone tree from the BUILD
# machine's install, and a node-gyp-build package (`argon2` is the one today)
# may arrive carrying only that machine's `prebuilds/linux-<arch>/`. Copy every
# Linux prebuild the installed package ships beside it, so the addon's own loader
# finds the target CPU's binary at run time. Only packages the trace already
# took are touched, and only `linux-*`: nothing new reaches the image but the
# other CPU's build of what is already there. The runner's native check below is
# what proves the result.
RUN find node_modules/.pnpm -type d -name prebuilds -prune | while read -r src; do \
      [ -d ".next/standalone/$(dirname "$src")" ] || continue; \
      for platform in "$src"/linux-*; do \
        [ -d "$platform" ] || continue; \
        mkdir -p ".next/standalone/$src"; \
        cp -R "$platform" ".next/standalone/$src/"; \
        echo "prebuild: .next/standalone/$src/$(basename "$platform")"; \
      done; \
    done

# ── the migration toolchain's MANIFEST ──────────────────────────────────────
# `fly.toml`'s release_command runs `prisma migrate deploy` inside THIS image,
# and the pnpm tree above cannot come with it. Two reasons, both verified rather
# than assumed (MOTIR-2387):
#
#   1. `node_modules/prisma` under pnpm is a SYMLINK into `.pnpm/<hash>/`, and
#      the CLI's dependencies are that directory's SIBLINGS, not the package's
#      children. Copying `node_modules/prisma` into the runner therefore yields
#      `Cannot find module '@prisma/engines'` on the first invocation — a deploy
#      that dies in the release step, before any machine takes traffic.
#   2. `node_modules/.bin/prisma` is a pnpm shim carrying ABSOLUTE build-host
#      paths in its NODE_PATH export, so it does not survive relocation either.
#
# So the toolchain is a FLAT, relocatable npm tree, pinned to the exact versions
# pnpm resolved (read from the installed packages, so it cannot drift from the
# lockfile behind a `^` range). The builder only WRITES its manifest: the install
# itself runs in the `migrate` stage below, on the TARGET CPU, because the CLI's
# postinstall downloads the schema engine — a native executable — for the
# machine it runs on, and this stage runs on the build machine (MOTIR-11718).
RUN PRISMA_VERSION="$(node -p "require('prisma/package.json').version")" \
 && DOTENV_VERSION="$(node -p "require('dotenv/package.json').version")" \
 && mkdir -p /migrate \
 && node -e 'require("fs").writeFileSync("/migrate/package.json", JSON.stringify({ private: true, dependencies: { prisma: process.argv[1], dotenv: process.argv[2] } }, null, 2) + "\n")' \
      "${PRISMA_VERSION}" "${DOTENV_VERSION}" \
 && cat /migrate/package.json

# ── standalone — the traced server with the TARGET CPU's platform packages ──
# On the build machine (it inherits the builder's platform), once per target: a
# file shuffle, no compile. `next build` traced the build machine's per-platform
# packages (sharp's `@img/sharp-linux-x64` pair on an amd64 runner);
# `scripts/imagePlatformPackages.mjs` swaps each for the target's twin from the
# full install, and stops the build when the install has none. The builder's own
# tree is left alone, so `next build` is not repeated.
FROM builder AS standalone
ARG TARGETARCH
RUN node scripts/imagePlatformPackages.mjs --arch "${TARGETARCH}" --store node_modules/.pnpm .next/standalone

# ── migrate — the migration toolchain, installed on the TARGET CPU ──────────
# No `--platform`: this stage is built once per target, natively or under QEMU.
# `dotenv` is in the set because `prisma.config.ts` imports it. It is not small
# (~225 MB, nearly all of it @prisma/studio-core, which the CLI bundle requires
# eagerly — pruning it breaks `migrate deploy` with `Cannot find module
# '@prisma/studio-core/data/bff'`), and it is the price of a migration lane that
# runs from the app's own image. openssl: the engine download picks its build by
# the OpenSSL it finds (`debian-openssl-3.0.x` on this base).
FROM node:22-slim AS migrate
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=builder /migrate/package.json /migrate/package.json
RUN npm install --prefix /migrate --no-audit --no-fund

# ── runner ──────────────────────────────────────────────────────────────────
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# ⚠️ HOSTNAME MUST be 0.0.0.0, and omitting it FAILS SILENTLY. Next's standalone
# server binds the CONTAINER HOSTNAME by default: the process logs "✓ Ready",
# every health signal looks correct, and nothing outside the container can reach
# it — on a first deploy it presents as a networking problem and is debugged as
# one. Verified the hard way during the spike (MOTIR-2383).
ENV HOSTNAME=0.0.0.0
ENV PORT=8080
# `pg_dump` for a grace-window application's database export (MOTIR-12134).
# From PGDG (apt.postgresql.org), not Debian's own: Debian ships one older
# major, and `pg_dump` REFUSES a server newer than itself, while the database
# port pins no Postgres version (a tenant database runs whatever its provider
# defaults to). PostgreSQL 19 is the newest major PGDG ships for bookworm, and
# pg_dump dumps every older server, so one client covers every tenant. The
# repository's signing key comes with `postgresql-common` and its setup script
# writes the source, so the build fetches no key over the network.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && apt-get install -y --no-install-recommends postgresql-client-19 \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 1001 nodejs \
 && useradd --system --uid 1001 --gid nodejs nextjs

# The standalone bundle carries its own minimal node_modules; static and public
# are NOT included by Next and must be copied alongside it.
COPY --from=standalone --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# Amazon's RDS CA bundle, for the AWS services' database connection. node-postgres
# treats `sslmode=require` as verify-full and Node does not ship the RDS roots,
# so without this every query on Fargate fails `self-signed certificate in
# certificate chain` (MOTIR-10056). motir-infra points NODE_EXTRA_CA_CERTS here.
# Vendored rather than fetched at build so the image never depends on a network
# call; refresh it from https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
# when AWS adds a CA.
COPY --chown=nextjs:nodejs certs/rds-global-bundle.pem ./certs/rds-global-bundle.pem

# ── /app/migrate — the release lane, in ONE self-contained directory ────────
# It gets its own directory rather than merging into the standalone server's
# node_modules for two independent reasons:
#
#   * The two trees share `@prisma`, `react` and `react-dom`, and a merge would
#     let the CLI's copies shadow the ones the running server was traced against.
#   * `prisma.config.ts` is a MODULE, not a data file: it imports `dotenv` and
#     `prisma/config`, which Node resolves from the config file's OWN directory.
#     Left at /app it resolves against the standalone server's minimal
#     node_modules, which has neither, and the release command dies with
#     `Cannot find module 'dotenv'` — verified (MOTIR-2387). Beside the toolchain
#     it simply works.
#
# Next's tracer happens to sweep the repo root into the standalone output today,
# so `prisma/` and `scripts/` also land at /app whether or not anything asks. The
# release lane must not inherit them from that: it is a tracing side effect a
# Next upgrade could withdraw without a word. Everything it reads is copied here
# explicitly.
COPY --from=migrate --chown=nextjs:nodejs /migrate/node_modules ./migrate/node_modules
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./migrate/prisma
COPY --from=builder --chown=nextjs:nodejs /app/prisma.config.ts ./migrate/prisma.config.ts
COPY --from=builder --chown=nextjs:nodejs /app/scripts/migrate-deploy.mjs ./migrate/migrate-deploy.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/release-migrate.mjs ./migrate/release-migrate.mjs

# ── /app/worker — the job engine's process group ────────────────────────────
# One file. Its unresolved imports (`pg`, `argon2`) resolve UPWARD into
# `/app/node_modules`, which is the standalone bundle's own tree — Node walks
# `/app/worker/node_modules` then `/app/node_modules`, so the worker needs no
# node_modules of its own. That is the whole reason the external set was pinned
# to what that tree already contains.
#
# The sourcemap is copied too: a worker stack trace with no map names a line in a
# 15 MB bundle, which is the difference between diagnosing a background-job
# failure in minutes and not diagnosing it at all.
COPY --from=builder --chown=nextjs:nodejs /app/.worker/worker.mjs ./worker/worker.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.worker/worker.mjs.map ./worker/worker.mjs.map

# ── /app/relay — the terminal relay app (MOTIR-6940) ─────────────────────────
# `fly.relay.toml` runs `node relay/relay.mjs`. Like the worker, its unresolved
# imports resolve upward into `/app/node_modules`; the map is copied for the
# same reason.
COPY --from=builder --chown=nextjs:nodejs /app/.relay/relay.mjs ./relay/relay.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.relay/relay.mjs.map ./relay/relay.mjs.map

# ── /app/fleet — the platform admin's fleet-account command (MOTIR-8967) ────
# Run by hand over `fly ssh console`, never by a process group. Its unresolved
# imports resolve upward into `/app/node_modules`, as the worker's do; the map is
# copied so an error names a source line.
COPY --from=builder --chown=nextjs:nodejs /app/.fleet-admin/fleet-admin.mjs ./fleet/fleet-admin.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.fleet-admin/fleet-admin.mjs.map ./fleet/fleet-admin.mjs.map

# ── /app/hosting — the operator deploy check (MOTIR-9965) ───────────────────
# Run by hand over `fly ssh console`, like fleet-admin; its unresolved imports
# resolve upward into `/app/node_modules`.
COPY --from=builder --chown=nextjs:nodejs /app/.deploy-check/deploy-check.mjs ./hosting/deploy-check.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.deploy-check/deploy-check.mjs.map ./hosting/deploy-check.mjs.map

# ── /app/breach — the rehearsal breach (MOTIR-9884) ─────────────────────────
# Run only as an ECS one-off task of this image on a rehearsal service, never by
# a process group; inert without MOTIR_BREACH_ENABLED=true. The map is copied so
# an error names a source line.
COPY --from=builder --chown=nextjs:nodejs /app/.breach/breach.mjs ./breach/breach.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.breach/breach.mjs.map ./breach/breach.mjs.map

# ── /app/data — the production data scripts (MOTIR-10465) ───────────────────
# Run by hand in a core worker task over ECS Exec, never by a process group. Its
# unresolved imports resolve upward into `/app/node_modules`, as the worker's do;
# the map is copied so a failed sweep's stack names a source line.
COPY --from=builder --chown=nextjs:nodejs /app/.data-script/data-script.mjs ./data/data-script.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.data-script/data-script.mjs.map ./data/data-script.mjs.map

# ── /app/aws-tenant-stacks — the AWS hosting templates (MOTIR-12523) ────────
# The AWS hosting adapter READS its CloudFormation templates from disk at run
# time, and its callers here are bundles — `/app/worker/worker.mjs`,
# `/app/hosting/deploy-check.mjs` — which carry code, not data files. Its
# locator (`packages/orchestrator/src/adapters/aws/tenantStacks.ts`) walks up
# from the running module to the first `aws-tenant-stacks/` it meets, so the
# directory is copied here on purpose: one level above every
# `/app/<dir>/<bundle>.mjs`, where every bundle's walk reaches it. The
# standalone tracer happens to leave a copy at
# `/app/packages/orchestrator/aws-tenant-stacks` today, which no walk from a
# bundle passes; relying on it shipped every AWS stack step failing ENOENT. The
# check after the native check below stops the build if this directory is
# incomplete, and `tests/runtime-image.test.ts` runs the real locator from every
# bundle directory this stage copies into.
COPY --from=builder --chown=nextjs:nodejs /app/packages/orchestrator/aws-tenant-stacks ./aws-tenant-stacks

# ── every native file is built for THIS CPU (MOTIR-11718) ───────────────────
# The runner is built once per target CPU, natively or under QEMU, so these run
# AS the image will: `scripts/imageNativeCheck.mjs` reads every ELF file under
# /app and stops the build on one built for another CPU, then `require`s each
# native addon; `sharp` is loaded the way `next/image` resolves it (from
# `next`'s own directory), which links libvips; `prisma --version` runs the
# schema engine the release lane migrates with. The script is bind-mounted from
# the builder, so it is not in the image. An amd64 binary in the arm64 image would still RUN here — QEMU's
# host is amd64 — which is why the check reads the ELF header instead of
# trusting an exit code.
RUN --mount=type=bind,from=builder,source=/app/scripts/imageNativeCheck.mjs,target=/tmp/imageNativeCheck.mjs \
    node /tmp/imageNativeCheck.mjs /app \
 && node -e 'const s = require(require.resolve("sharp", { paths: [require("path").dirname(require.resolve("next/package.json"))] })); console.log("sharp", s.versions.sharp, "libvips", s.versions.vips)' \
 && cd /app/migrate \
 && CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1 node node_modules/prisma/build/index.js --version

# ── the AWS tenant stack templates are where the bundles look (MOTIR-12523) ─
# `scripts/imageTenantStacksCheck.mjs` stops the build unless every template
# `/app/aws-tenant-stacks/parameters.json` lists is there and non-empty.
# Bind-mounted from the builder, so the script is not in the image.
RUN --mount=type=bind,from=builder,source=/app/scripts/imageTenantStacksCheck.mjs,target=/tmp/imageTenantStacksCheck.mjs \
    node /tmp/imageTenantStacksCheck.mjs /app/aws-tenant-stacks

# ── the RUNNING process must be able to name its own build (MOTIR-3760) ─────
# ⚠️ THE BUILDER STAGE'S `MOTIR_RELEASE` DOES NOT REACH HERE, AND FOR MONTHS
# NOTHING NEEDED IT TO. Its `ARG`/`ENV` pair sits in `builder` (see the
# monitoring block above), where `next build` reads it to name the Sentry release
# and tag the source maps it uploads. A Docker `ENV` is scoped to its own stage,
# and this stage copies artifacts rather than inheriting an environment — so
# `process.env.MOTIR_RELEASE` in the SERVER process was `undefined`, and the
# deployment had no way to say which commit it was running.
#
# `/api/health/release` is what needs it: the freshness check outside the
# deployment compares this string against `main`'s head
# (`scripts/deployFreshness.mjs`), and the whole design rests on the deployment
# stating ONE honest fact about itself. Without this line the route answers 503
# `unset` on every release and the check is permanently blind.
#
# ⚠️ IT MUST BE THE SAME VALUE THE BUILDER GOT — one `--build-arg` reaches every
# stage that declares the `ARG`, which is why this re-declares rather than
# re-deriving. `.git` is in `.dockerignore`, so there is no `git rev-parse`
# fallback inside the image and a mismatch could not be detected here.
#
# ⚠️ AND IT SITS AFTER EVERY `COPY`, DELIBERATELY. An `ENV` that changes on every
# commit invalidates every layer built after it; placed at the top of the stage
# it would cost a full re-copy of the standalone bundle on each release for a
# 40-character string.
#
# Empty default, like every other build argument here: a `docker build` with no
# arguments still produces a working self-hosted image, one that honestly reports
# that it cannot name its commit.
ARG MOTIR_RELEASE=""
ENV MOTIR_RELEASE=$MOTIR_RELEASE

USER nextjs
EXPOSE 8080
CMD ["node", "server.js"]
