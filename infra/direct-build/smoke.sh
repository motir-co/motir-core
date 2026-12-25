#!/usr/bin/env bash
#
# Prove a built direct-build image: `infra/direct-build/smoke.sh <image>`.
#
# Boots it as the fleet does (its own Docker daemon, its own disk) against a
# registry and a source archive on this machine, and holds it to what
# `lib/hosting/directBuildImageBuilder.ts` relies on: a good app is pushed at the
# tag it was given, each failure ends with its own exit code, the app's build sees
# no secret, and no secret is printed.

set -euo pipefail

IMAGE="${1:?usage: smoke.sh <image>}"
REGISTRY_IMAGE='mirror.gcr.io/library/registry:2'
REGISTRY=127.0.0.1:5055
SOURCES=http://127.0.0.1:5056
PASSWORD=smoke-registry-password
SIGNATURE=smoke-source-signature
COMMIT="$(printf 'a%.0s' $(seq 40))"

work="$(mktemp -d)"
registry_id="$(docker run -d --network host -e "REGISTRY_HTTP_ADDR=${REGISTRY}" "${REGISTRY_IMAGE}")"
server_pid=''
cleanup() {
  [ -z "${server_pid}" ] || kill "${server_pid}" 2>/dev/null || true
  docker rm -f "${registry_id}" >/dev/null 2>&1 || true
  rm -rf "${work}"
}
trap cleanup EXIT

# An archive wraps the tree in one folder, as the git host's does.
archive() { # name, Dockerfile
  mkdir -p "${work}/$1/app-root"
  printf '%b' "$2" >"${work}/$1/app-root/Dockerfile"
  tar -C "${work}/$1" -czf "${work}/$1.tgz" app-root
}
archive good 'FROM busybox:1.37\nRUN ! env | grep -e PASSWORD -e SOURCE_URL && rm /bin/vi\nCMD ["true"]\n'
archive broken 'FROM busybox:1.37\nRUN exit 3\n'
echo 'not an archive' >"${work}/junk.tgz"
python3 -m http.server 5056 --bind 127.0.0.1 --directory "${work}" >/dev/null 2>&1 &
server_pid=$!
sleep 2

expect() { # name, exit code, source, image reference
  local status=0 out="${work}/$1.out"
  docker run --rm --privileged --network host -v /var/lib/docker \
    -e "SOURCE_URL=$3" -e "IMAGE_REF=$4" -e "REGISTRY=${REGISTRY}" \
    -e REGISTRY_USERNAME=AWS -e "REGISTRY_PASSWORD=${PASSWORD}" \
    "${IMAGE}" >"${out}" 2>&1 || status=$?
  if [ "${status}" -ne "$2" ]; then
    cat "${out}"
    echo "FAILED: $1 ended with ${status}, not $2" >&2
    exit 1
  fi
  if grep -q -e "${PASSWORD}" -e "${SIGNATURE}" "${out}"; then
    echo "FAILED: $1 printed a secret" >&2
    exit 1
  fi
  echo "ok: $1 (exit ${status})"
}

repository="${REGISTRY}/mh/smoke/production"
expect good 0 "${SOURCES}/good.tgz?sig=${SIGNATURE}" "${repository}:${COMMIT}"
curl -fsS -o /dev/null -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
  -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
  "http://${REGISTRY}/v2/mh/smoke/production/manifests/${COMMIT}"
echo 'ok: the registry holds one plain image at the tag'
expect configuration 10 '' "${repository}:c"
expect missing 20 "${SOURCES}/none.tgz?sig=${SIGNATURE}" "${repository}:m"
expect junk 20 "${SOURCES}/junk.tgz?sig=${SIGNATURE}" "${repository}:j"
expect broken 30 "${SOURCES}/broken.tgz?sig=${SIGNATURE}" "${repository}:b"
