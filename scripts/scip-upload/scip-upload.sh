#!/usr/bin/env bash
# Upload a repository's SCIP index to the code graph from its own CI
# (Story MOTIR-12262 · MOTIR-12341).
#
#   MOTIR_SCIP_UPLOAD_TOKEN=… MOTIR_CODEGRAPH_REPOSITORY_ID=… \
#   MOTIR_SCIP_COMMIT=<40 hex> MOTIR_SCIP_BRANCH=main MOTIR_SCIP_DEFAULT_BRANCH=main \
#   MOTIR_SCIP_INDEXER=scip-typescript MOTIR_SCIP_ROOT=. \
#   bash scip-upload.sh
#
# The reusable workflow `.github/workflows/scip-upload.yml` runs this same file, so
# the two forms cannot drift. It needs bash, curl, jq and docker (an x86-64 host:
# the code graph's indexer images are linux/amd64).
#
# The index is the code graph's OWN (MOTIR-12850): the script asks the upload host
# which image the worker runs the indexer in and the commands it runs there
# (GET …/scip-uploads/indexers/<indexer>, MOTIR-12852), and runs them in that
# image, named by digest, as the worker's sandbox does — the install recipe the
# worker would pick for the root (the eligible one with the most `needs` files,
# ties to declaration order), the build when the indexer has one, then the emit,
# which writes index.scip at the root. So a CI upload holds what the worker's run
# of the same commit would. A repository whose install the worker cannot run sets
# MOTIR_SCIP_INSTALL_COMMAND, run in the image in the recipe's place.
#
# What it does, in order:
#   1. Decides whether this is a default-branch run. A `pull_request` event, or a
#      branch that is not the default branch, prints `skipped:` and exits 0 before
#      any indexing or request: precise facts are for the default branch only.
#   2. Decides whether the repository is set up for upload. With neither the token
#      nor the repository id (a new hosted project before the code graph has
#      registered it, or a starter template, which is never registered), it prints
#      `skipped: not configured for SCIP upload` and exits 0 before any indexing or
#      request (MOTIR-12378). The repository id WITHOUT the token is not that: it is a
#      credential that drifted (its secret deleted), which Motir's maintenance pass
#      repairs, so it fails red as a missing setting, below.
#   3. Checks every setting, asks the upload host for the indexer's image and
#      commands, asks whether a build is needed at all (`unchanged` since the latest
#      finished run prints `skipped: inputs unchanged since <run>` and exits 0 before
#      the pull; `deferred`, the target being inside its build gap, prints `skipped: deferred until <gap end>` and exits 0 the same way, MOTIR-12860; a refused or unreachable check, or a state this script does not know, builds anyway, MOTIR-12858), and runs them on the checkout in that image (the token never
#      enters the container). A missing setting, or a failing install, build or
#      emit, exits 2 before the upload.
#   4. Uploads the file ONCE, streamed from disk, to
#      <host>/v1/repositories/<repository id>/scip-uploads for the run's commit,
#      prints the upload id and the state the code graph accepted it in, and exits.
#
# It does not wait for the ingest (MOTIR-12856). Once the code graph has accepted
# the upload, the hand-over is done and the rest is the code graph's: a failed
# ingest is retried through its job queue, the code graph's own index run for the
# commit is held while a CI upload is expected and runs once that hold lapses
# without an ingested upload, and a CI index that lands late still wins at publish.
# A busy code graph is therefore never a failure of the repository's CI. What
# still fails it is a CI that cannot hand an index over at all — a setting, an
# install, build or emit, or the upload request refused — because then every push
# falls back to the code graph's own indexing.
#
# Every request goes to MOTIR_CODEGRAPH_UPLOAD_URL (default https://codegraph.motir.co)
# and nowhere else, so the file never passes through Motir. The token reaches curl on
# its standard input, never on its command line, and is never printed.
#
# Exit codes:
#   0  accepted (the upload id and its state printed: accepted, or the state of an
#      earlier upload of the same file it was answered with), or skipped (not a
#      default-branch run, a repository not configured for upload, inputs
#      unchanged since the latest finished run, or the target deferred by the code
#      graph until its build gap ends)
#   1  refused — by the upload route (HTTP status and error code printed), or
#      answered with an earlier upload of the same file that the code graph refused
#   1  also: the upload host serves no such indexer (indexer_not_found)
#   2  a configuration or indexing error, before the upload — a missing or bad
#      setting, the indexer image refused by its registry (unknown or denied), or
#      the install, build or emit failing (the step named)
#   4  the code graph unreachable (a connection failure, 429 or 503), or the indexer
#      image not pulled from its registry, after retries
set -uo pipefail

token="${MOTIR_SCIP_UPLOAD_TOKEN:-}"
repository_id="${MOTIR_CODEGRAPH_REPOSITORY_ID:-}"
host="${MOTIR_CODEGRAPH_UPLOAD_URL:-}"
host="${host:-https://codegraph.motir.co}"
commit="${MOTIR_SCIP_COMMIT:-}"
branch="${MOTIR_SCIP_BRANCH:-}"
default_branch="${MOTIR_SCIP_DEFAULT_BRANCH:-}"
event="${MOTIR_SCIP_EVENT:-}"
indexer="${MOTIR_SCIP_INDEXER:-}"
install_command="${MOTIR_SCIP_INSTALL_COMMAND:-}"
workspace="${MOTIR_SCIP_WORKSPACE:-}"
workspace="${workspace:-$PWD}"
docker="${MOTIR_SCIP_DOCKER:-}"
docker="${docker:-docker}"
root="${MOTIR_SCIP_ROOT:-}"
root="${root:-.}"
file=index.scip
retries="${MOTIR_SCIP_RETRIES:-4}"
retry_seconds="${MOTIR_SCIP_RETRY_SECONDS:-5}"

say() { printf '%s\n' "$*"; }
config_error() {
  say "error: $*"
  exit 2
}

# ── 1. Is this a default-branch run? ───────────────────────────────────────────

if [ "$event" = "pull_request" ] || [ "$event" = "pull_request_target" ]; then
  say "skipped: a ${event} run${branch:+ on branch '${branch}'} — only the default branch is uploaded"
  exit 0
fi
[ -n "$branch" ] || config_error "MOTIR_SCIP_BRANCH is not set — the run's branch is needed to tell a default-branch run"
[ -n "$default_branch" ] || config_error "MOTIR_SCIP_DEFAULT_BRANCH is not set — the repository's default branch is needed"
if [ "$branch" != "$default_branch" ]; then
  say "skipped: branch '${branch}' is not the default branch '${default_branch}' — only the default branch is uploaded"
  exit 0
fi

# ── 2. Is the repository set up for upload? ────────────────────────────────────

if [ -z "$token" ] && [ -z "$repository_id" ]; then
  say "skipped: not configured for SCIP upload — neither MOTIR_SCIP_UPLOAD_TOKEN nor MOTIR_CODEGRAPH_REPOSITORY_ID is set, so nothing was indexed or uploaded"
  exit 0
fi

# ── 3. Settings, the index, the file ───────────────────────────────────────────

command -v curl > /dev/null 2>&1 || config_error "curl is not installed"
command -v jq > /dev/null 2>&1 || config_error "jq is not installed"
[ -n "$token" ] || config_error "MOTIR_SCIP_UPLOAD_TOKEN is not set but MOTIR_CODEGRAPH_REPOSITORY_ID is — the upload secret is missing: on a Motir-hosted repository Motir's hourly credential maintenance re-installs it, on an imported one mint an upload credential in Motir's Repositories room"
[ -n "$repository_id" ] || config_error "MOTIR_CODEGRAPH_REPOSITORY_ID is not set"
[[ "$repository_id" =~ ^[A-Za-z0-9_-]+$ ]] || config_error "MOTIR_CODEGRAPH_REPOSITORY_ID is not a repository id"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || config_error "MOTIR_SCIP_COMMIT must be the run's full commit, 40 lowercase hex"
[ -n "$indexer" ] || config_error "MOTIR_SCIP_INDEXER is not set — name the indexer, such as scip-typescript"
[[ "$indexer" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || config_error "MOTIR_SCIP_INDEXER '${indexer}' is not an indexer name"
host="${host%/}"
# https only; plain http only to this machine, for a local code graph.
[[ "$host" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ || "$host" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]] \
  || config_error "MOTIR_CODEGRAPH_UPLOAD_URL '${host}' must be an https:// host with no path"
for n in "$retries" "$retry_seconds"; do
  [[ "$n" =~ ^[0-9]+$ ]] || config_error "the retry settings must be whole numbers"
done
[ -d "$root" ] || config_error "the root '${root}' is not a directory"

command -v "$docker" > /dev/null 2>&1 || config_error "docker is not installed — the index is built in the code graph's indexer image"
workspace_real="$(cd "$workspace" 2> /dev/null && pwd -P)" || config_error "the workspace '${workspace}' is not a directory"
root_real="$(cd "$root" && pwd -P)"
case "$root_real/" in
  "$workspace_real"/*) root_in="${root_real#"$workspace_real"}" ;;
  *) config_error "the root '${root}' is not inside the checkout '${workspace}'" ;;
esac
root_in="${root_in#/}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
body="$work/body"

# One request, retried only on what is retryable. Sets `status` (000 when the
# connection failed) and leaves the answer in $body. Returns 4 once retries run out.
request() {
  local attempt=0 wait="$retry_seconds"
  while :; do
    status="$(
      printf 'header = "Authorization: Bearer %s"\n' "$token" \
        | curl --silent --show-error --config - --output "$body" --write-out '%{http_code}' \
          --connect-timeout 30 --max-time 3600 "$@" 2> "$work/curl-error"
    )" || status="${status:-000}"
    case "$status" in
      000 | 429 | 503) ;;
      *) return 0 ;;
    esac
    if [ "$attempt" -ge "$retries" ]; then return 4; fi
    attempt=$((attempt + 1))
    say "retrying: the code graph answered ${status/#000/no connection} — attempt ${attempt} of ${retries} in ${wait}s"
    sleep "$wait"
    wait=$((wait * 2))
  done
}

unreachable() {
  say "unreachable: the code graph at ${host} could not be reached (last answer: ${status/#000/no connection}) — re-run the job"
  exit 4
}

# Docker's own words for a pull no retry can fix: the image or its platform is not
# there, or this machine may not read it. Anything else — a timeout, a reset, a 5xx, a
# 429, a message this script does not know — is taken for a passing registry failure.
permanent_pull_error() {
  grep -Eqi 'manifest unknown|no matching manifest|denied|unauthorized|: not found' "$1"
}

# Pull the indexer image, retried like a request to the code graph (MOTIR-13695): one
# slow answer from the registry must not cost the upload. Docker's error is printed for
# every failed attempt, so the log says which kind of failure it was. A permanent refusal
# is a configuration error (exit 2) at once; running out of attempts exits 4.
pull_image() {
  local attempt=0 wait="$retry_seconds" code error="$work/pull-error"
  while :; do
    "$docker" pull --quiet --platform linux/amd64 "$image" > /dev/null 2> "$error" && return 0
    code=$?
    if [ -s "$error" ]; then
      say "docker pull failed (exit ${code}): $(cat "$error")"
    else
      say "docker pull failed (exit ${code}) and printed no error"
    fi
    if permanent_pull_error "$error"; then
      config_error "the indexer image ${image} could not be pulled — nothing was uploaded"
    fi
    if [ "$attempt" -ge "$retries" ]; then
      say "unreachable: the indexer image ${image} could not be pulled after $((attempt + 1)) attempts — nothing was uploaded, re-run the job"
      exit 4
    fi
    attempt=$((attempt + 1))
    say "retrying: the indexer image ${image} could not be pulled — attempt ${attempt} of ${retries} in ${wait}s"
    sleep "$wait"
    wait=$((wait * 2))
  done
}

# A refusal of the request itself: its HTTP status, error code and message.
refused_request() {
  local code message
  code="$(jq -r '.error.code // .code // "unknown"' "$body" 2> /dev/null || echo unknown)"
  message="$(jq -r '.error.message // .message // .detail // ""' "$body" 2> /dev/null || true)"
  code="${code:-unknown}"
  say "refused: $1 answered HTTP ${status} ${code}${message:+: ${message}}"
  exit 1
}

field() { jq -r --arg f "$1" '.[$f] // empty | tostring' "$body" 2> /dev/null; }

upload_url="${host}/v1/repositories/${repository_id}/scip-uploads"

# ── 3b. The code graph's own index ─────────────────────────────────────────────

request "${upload_url}/indexers/$(jq -rn --arg v "$indexer" '$v|@uri')" || unreachable
[ "$status" = "200" ] || refused_request "the indexer read"
described="$work/indexer.json"
cp "$body" "$described"
image="$(jq -r '.image // empty' "$described")"
[[ "$image" =~ ^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$ ]] \
  || { say "refused: the indexer read named no image by digest"; exit 1; }
build_command="$(jq -r '.buildCommand // empty' "$described")"
emit_command="$(jq -r '.emitCommand // empty' "$described")"
[ -n "$emit_command" ] || { say "refused: the indexer read named no emit command"; exit 1; }

# ── 3c. Is a build needed? (MOTIR-12858) ───────────────────────────────────────
#
# Ask the code graph whether this commit's inputs to the indexer at this root equal
# those of its latest finished run (GET …/scip-uploads/needed, MOTIR-12377, the
# planner's own rule). `unchanged` ends the job here, before the pull, the install,
# the build and the upload: the build would emit what the code graph already holds.
# `deferred` (MOTIR-12859, MOTIR-12860) ends it the same way: the target is inside its
# build gap and the code graph builds the newest commit itself when the gap ends
# (`deferredUntil`). Any other answer builds as before — `needed`, a state a newer
# code graph adds that this script does not know (named in the log), a refused read (a code graph without
# the route answers 404), an unreachable one, or an answer this script cannot read —
# so a broken check never costs an index.
indexer_version="$(jq -r '.version // empty' "$described")"
needed_query="commit=${commit}&indexer=$(jq -rn --arg v "$indexer" '$v|@uri')&root=$(jq -rn --arg v "$root" '$v|@uri')"
if [ -n "$indexer_version" ]; then
  needed_query="${needed_query}&version=$(jq -rn --arg v "$indexer_version" '$v|@uri')"
fi
if request "${upload_url}/needed?${needed_query}"; then
  if [ "$status" = "200" ]; then
    needed_state="$(field state)"
    case "$needed_state" in
      unchanged)
        say "skipped: inputs unchanged since $(jq -r '.reusedRun.runId // "the latest finished run"' "$body" 2> /dev/null) — ${indexer} in ${root} would build the index the code graph already holds, so nothing was indexed or uploaded"
        exit 0
        ;;
      needed) say "build needed: $(field reason)" ;;
      deferred)
        say "skipped: deferred until $(jq -r '.deferredUntil // "its build gap ends"' "$body" 2> /dev/null) — the code graph builds the newest commit when the gap ends, so nothing was indexed or uploaded"
        exit 0
        ;;
      '') say "warning: the needed check answered no state — building" ;;
      *) say "warning: the needed check answered the state '${needed_state}', which this script does not know — building as if a build were needed" ;;
    esac
  else
    code="$(jq -r '.error.code // .code // "unknown"' "$body" 2> /dev/null || echo unknown)"
    say "warning: the needed check answered HTTP ${status} ${code:-unknown} — building anyway"
  fi
else
  say "warning: the needed check could not be reached (last answer: ${status/#000/no connection}) — building anyway"
fi

if [ -n "$install_command" ]; then
  install_source="MOTIR_SCIP_INSTALL_COMMAND"
else
  # The recipe the worker picks for this root: every `needs` file present, the
  # most `needs`, ties to declaration order (motir-codegraph's pickRecipe).
  best=-1 best_needs=-1
  recipes="$(jq '.recipes | length' "$described")"
  for ((i = 0; i < recipes; i++)); do
    eligible=1 needs=0
    while IFS= read -r need; do
      needs=$((needs + 1))
      [ -f "${root%/}/${need}" ] || eligible=0
    done < <(jq -r --argjson i "$i" '.recipes[$i].needs[]' "$described")
    if [ "$eligible" = 1 ] && [ "$needs" -gt "$best_needs" ]; then
      best="$i" best_needs="$needs"
    fi
  done
  [ "$best" -ge 0 ] || { say "refused: the indexer read named no install the root can run"; exit 1; }
  install_command="$(jq -r --argjson i "$best" '.recipes[$i].command' "$described")"
  install_source="recipe $(jq -r --argjson i "$best" '.recipes[$i].id' "$described")"
fi

say "indexing: ${indexer} in ${root} with ${image} (${install_source})"
pull_image
rm -f "${root%/}/${file}"
# The image's user writes the checkout, as the worker's sandbox user writes its
# copy of the source; the files go back to this user afterwards.
chmod -R a+rwX "$workspace_real" || config_error "the checkout could not be opened to the indexer image's user"
# Each step is its own `sh -c`, run at the root with the image's PATH, the
# sandbox user's HOME and LANG, as the worker runs it. Only the steps' own
# commands are passed in; the token is never.
MOTIR_SCIP_STEP_INSTALL="$install_command" MOTIR_SCIP_STEP_BUILD="$build_command" \
  MOTIR_SCIP_STEP_EMIT="$emit_command" \
  "$docker" run --rm --platform linux/amd64 --user 10001:10001 \
  --env HOME=/home/sandbox --env LANG=C.UTF-8 \
  --env MOTIR_SCIP_STEP_INSTALL --env MOTIR_SCIP_STEP_BUILD --env MOTIR_SCIP_STEP_EMIT \
  --volume "${workspace_real}:/src" --workdir "/src${root_in:+/${root_in}}" \
  --entrypoint sh "$image" -c '
    install="$MOTIR_SCIP_STEP_INSTALL" build="$MOTIR_SCIP_STEP_BUILD" emit="$MOTIR_SCIP_STEP_EMIT"
    unset MOTIR_SCIP_STEP_INSTALL MOTIR_SCIP_STEP_BUILD MOTIR_SCIP_STEP_EMIT
    sh -c "$install" || exit 101
    if [ -n "$build" ]; then sh -c "$build" || exit 102; fi
    sh -c "$emit" || exit 103
  '
step_code=$?
"$docker" run --rm --platform linux/amd64 --user 0:0 --volume "${workspace_real}:/src" \
  --entrypoint chown "$image" -R "$(id -u):$(id -g)" /src > /dev/null 2>&1 \
  || say "warning: the checkout's files could not be handed back to this user"
case "$step_code" in
  0) ;;
  101) config_error "the install failed (${install_source}) — nothing was uploaded" ;;
  102) config_error "the build failed — nothing was uploaded" ;;
  103) config_error "the emit failed — nothing was uploaded" ;;
  *) config_error "the indexer image did not run (exit ${step_code}) — nothing was uploaded" ;;
esac
path="${root%/}/${file}"
[ -f "$path" ] || config_error "the emit wrote no SCIP file at '${path}'"
[ -s "$path" ] || config_error "the SCIP file '${path}' is empty"

# ── 4. The upload ──────────────────────────────────────────────────────────────

query="commit=${commit}&indexer=$(jq -rn --arg v "$indexer" '$v|@uri')&root=$(jq -rn --arg v "$root" '$v|@uri')"

say "uploading: $(wc -c < "$path" | tr -d ' ') bytes for ${commit} (${indexer}, root ${root})"
request -X POST -H 'Content-Type: application/octet-stream' --upload-file "$path" \
  "${upload_url}?${query}" || unreachable
[ "$status" = "202" ] || refused_request "the upload"
upload_id="$(field uploadId)"
state="$(field state)"
state="${state:-accepted}"
[ -n "$upload_id" ] || { say "refused: the upload answered 202 with no upload id"; exit 1; }
# The same file uploaded again is answered with the earlier upload, in its state —
# one the code graph already refused stays refused, so this run hands nothing over.
if [ "$state" = "refused" ]; then
  say "refused: upload ${upload_id} is an earlier upload of the same file, which the code graph refused — read its reason at ${upload_url}/${upload_id}"
  exit 1
fi
say "accepted: upload ${upload_id} is ${state} for ${commit} — the code graph ingests it from here"
exit 0
