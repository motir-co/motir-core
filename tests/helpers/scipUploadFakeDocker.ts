import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A stand-in `docker` for driving the shipped SCIP upload script
// (`scripts/scip-upload/scip-upload.sh`) without a docker daemon or a real indexer
// image (MOTIR-12850 builds the index in the code graph's image). The script finds it
// through MOTIR_SCIP_DOCKER. It appends each call to FAKE_DOCKER_LOG when that is set
// and, for `run`, runs the container's command locally — at the mapped working
// directory, with ONLY the environment the call passed (`--env`), as a container
// would — so the steps' real effects and refusals are what the script sees.
//
// FAKE_DOCKER_PULL_EXIT, FAKE_DOCKER_CHOWN_EXIT and FAKE_DOCKER_RUN_EXIT make the
// pull, the hand-back `chown` or every other `run` exit with that code instead.
// FAKE_DOCKER_PULL_ERROR is what a failing pull prints on stderr, and
// FAKE_DOCKER_PULL_FAILS=<n> fails only the first n pulls (counted from
// FAKE_DOCKER_LOG), so a registry that recovers can be driven (MOTIR-13695).

export const FAKE_DOCKER = [
  '#!/usr/bin/env bash',
  'if [ -n "${FAKE_DOCKER_LOG:-}" ]; then',
  '  line="$(IFS=$\'\\t\'; printf \'%s\' "$*")"',
  '  printf \'%s\\n\' "${line//$\'\\n\'/\\\\n}" >> "$FAKE_DOCKER_LOG"',
  'fi',
  'case "$1" in',
  '  pull)',
  '    code="${FAKE_DOCKER_PULL_EXIT:-0}"',
  '    if [ -n "${FAKE_DOCKER_PULL_FAILS:-}" ]; then',
  '      code=0',
  '      [ "$(grep -c "^pull" "$FAKE_DOCKER_LOG")" -le "$FAKE_DOCKER_PULL_FAILS" ] && code=1',
  '    fi',
  '    [ "$code" != 0 ] && [ -n "${FAKE_DOCKER_PULL_ERROR:-}" ] && printf \'%s\\n\' "$FAKE_DOCKER_PULL_ERROR" >&2',
  '    exit "$code"',
  '    ;;',
  '  run) shift ;;',
  '  *) exit 0 ;;',
  'esac',
  'envs=("PATH=$PATH") workdir=/src volume= entry=',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in',
  '    --rm) shift ;;',
  '    --platform | --user) shift 2 ;;',
  '    --env) if [[ "$2" == *=* ]]; then envs+=("$2"); else envs+=("$2=${!2-}"); fi; shift 2 ;;',
  '    --volume) volume="$2"; shift 2 ;;',
  '    --workdir) workdir="$2"; shift 2 ;;',
  '    --entrypoint) entry="$2"; shift 2 ;;',
  '    *) break ;;',
  '  esac',
  'done',
  'shift',
  '[ "$entry" = chown ] && exit "${FAKE_DOCKER_CHOWN_EXIT:-0}"',
  '[ -n "${FAKE_DOCKER_RUN_EXIT:-}" ] && exit "$FAKE_DOCKER_RUN_EXIT"',
  'cd "${volume%:/src}${workdir#/src}" || exit 125',
  'exec env -i "${envs[@]}" "$entry" "$@"',
  '',
].join('\n');

/** Write the stand-in docker into `dir` as an executable `docker`; returns its path. */
export function writeFakeDocker(dir: string): string {
  const path = join(dir, 'docker');
  writeFileSync(path, FAKE_DOCKER);
  chmodSync(path, 0o755);
  return path;
}
