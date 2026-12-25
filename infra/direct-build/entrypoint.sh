#!/usr/bin/env bash
#
# Build ONE commit's release image and push it (Story MOTIR-13272 · MOTIR-13493).
#
# Boot environment, set by `lib/hosting/directBuildImageBuilder.ts`:
#   SOURCE_URL          a short-lived link to the commit's archive (a bearer secret)
#   IMAGE_REF           <registry>/<repository>:<commit>
#   REGISTRY            the registry's host
#   REGISTRY_USERNAME   a short-lived login that may push to that repository only
#   REGISTRY_PASSWORD
#
# THE EXIT CODE IS THE ONLY THING ITS CALLER READS (`DIRECT_BUILD_EXIT` in
# `lib/hosting/directBuildImage.ts`):
#   0 pushed · 10 configuration · 20 fetch · 30 build · 40 push ·
#   50 credential refused · 70 unexpected
#
# ⚠️ IT PRINTS NO CREDENTIAL, and the build never sees one: both secrets leave the
# environment before anything runs, and the login happens after the app's own code
# has finished building.

set -uo pipefail

EXIT_CONFIG=10
EXIT_FETCH=20
EXIT_BUILD=30
EXIT_PUSH=40
EXIT_CREDENTIAL_REFUSED=50
EXIT_UNEXPECTED=70

log() { printf '[motir-direct-build] %s\n' "$*"; }
fail() { printf '[motir-direct-build] FAILED: %s\n' "$2" >&2; exit "$1"; }

for name in SOURCE_URL IMAGE_REF REGISTRY REGISTRY_USERNAME REGISTRY_PASSWORD; do
  [ -n "${!name:-}" ] || fail "${EXIT_CONFIG}" "${name} is not set"
done

source_url="${SOURCE_URL}"
password="${REGISTRY_PASSWORD}"
unset SOURCE_URL REGISTRY_PASSWORD

work="$(mktemp -d)" || fail "${EXIT_UNEXPECTED}" 'no working directory'
mkdir "${work}/app" || fail "${EXIT_UNEXPECTED}" 'no working directory'

# The link goes in on stdin, so it is on no command line; curl's own words are
# dropped, because they can quote it.
log 'fetching the source'
printf 'url = "%s"\n' "${source_url}" |
  curl --config - --fail --silent --location --retry 3 --max-time 300 \
    --output "${work}/source.tar.gz" 2>/dev/null ||
  fail "${EXIT_FETCH}" 'the source could not be downloaded'
unset source_url
tar -xzf "${work}/source.tar.gz" -C "${work}/app" --strip-components=1 ||
  fail "${EXIT_FETCH}" 'the source could not be unpacked'

motir-start-dockerd || fail "${EXIT_UNEXPECTED}" 'the Docker daemon did not start'

# One platform and no attestation manifest: the host runs a plain image only.
log 'building the image'
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \
  --progress plain --tag "${IMAGE_REF}" "${work}/app" ||
  fail "${EXIT_BUILD}" 'the image did not build'

printf '%s' "${password}" |
  docker login --username "${REGISTRY_USERNAME}" --password-stdin "${REGISTRY}" >/dev/null 2>&1 ||
  fail "${EXIT_CREDENTIAL_REFUSED}" 'the registry refused the login'
unset password

log 'pushing the image'
docker push --quiet "${IMAGE_REF}" >/dev/null || fail "${EXIT_PUSH}" 'the image was not pushed'
log 'pushed'
