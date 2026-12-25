# syntax=docker/dockerfile:1
#
# The DIRECT BUILD image (Story MOTIR-13272 · MOTIR-13493): the one-shot container
# that turns a directly built app's commit into its release image and pushes it.
# Booted once per build on Motir's fleet by `lib/hosting/directBuildImageBuilder.ts`;
# built and published by `.github/workflows/direct-build-image.yml`; pinned in
# `infra/image-pins/motir-direct-build-image`.
#
#   docker build -f infra/direct-build/Dockerfile -t motir-direct-build:dev infra
#
# The context is `infra/`, for the one file shared with the CI runner: the script
# that starts a Docker daemon on a fleet machine and proves it can unpack a layer.
# Nothing here floats: the base is a digest, the binaries are versions with
# checksums. It carries no credential; a build's are handed to it at boot.

ARG UBUNTU_DIGEST=sha256:4fbb8e6a8395de5a7550b33509421a2bafbc0aab6c06ba2cef9ebffbc7092d90
FROM ubuntu@${UBUNTU_DIGEST}

LABEL org.opencontainers.image.title="motir-direct-build" \
      org.opencontainers.image.description="Builds one app commit into its release image and pushes it." \
      org.opencontainers.image.source="https://github.com/motir-co/motir-core" \
      org.opencontainers.image.licenses="GPL-3.0-only"

# The same Docker as the CI runner's (`infra/ci-runner/Dockerfile`).
ARG DOCKER_VERSION=29.7.1
ARG DOCKER_SHA256=0fcea2a8b4d1b54ccc9010e3451b78504a369d414f37eb3bb79300e1b5c22ce6
ARG BUILDX_VERSION=0.39.1
ARG BUILDX_SHA256=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl iptables kmod tar xz-utils; \
    rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    curl -fsSLo /tmp/docker.tgz "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz"; \
    echo "${DOCKER_SHA256}  /tmp/docker.tgz" | sha256sum -c -; \
    tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1; \
    rm /tmp/docker.tgz; \
    mkdir -p /usr/local/lib/docker/cli-plugins; \
    curl -fsSLo /usr/local/lib/docker/cli-plugins/docker-buildx "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-amd64"; \
    echo "${BUILDX_SHA256}  /usr/local/lib/docker/cli-plugins/docker-buildx" | sha256sum -c -; \
    chmod 0755 /usr/local/lib/docker/cli-plugins/docker-buildx; \
    dockerd --version; \
    docker buildx version

# Docker Hub limits anonymous pulls per address, and fleet machines share theirs.
COPY direct-build/daemon.json /etc/docker/daemon.json
COPY --chmod=0755 ci-runner/start-dockerd.sh /usr/local/bin/motir-start-dockerd
COPY --chmod=0755 direct-build/entrypoint.sh /usr/local/bin/motir-direct-build

ENTRYPOINT ["/usr/local/bin/motir-direct-build"]
