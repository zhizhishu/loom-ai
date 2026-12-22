# syntax=docker/dockerfile:1
#
# LOOM Host + Web container — release-profile CANDIDATE, not a release.
#
# Scope and non-claims:
#   * Ships the standalone Server (`loom-server`) plus its matching WebUI and
#     bundled Skill library.
#   * Ships the verified native Pi bundle and the offline Canvas compiler closure.
#     Node comes from that portable bundle, not Ubuntu's outdated Node package.
#   * No automatic authentication, no default token, no seeded Owner session.
#   * No external agent Runtime (Claude Code, Codex, …) is installed here. Core never
#     installs Runtimes (docs/development/server-preview.md).
#   * Not a release channel: no `latest`, no draft Release, no channel pointer.
#
# Build context is the allowlisted staging directory produced by
# .github/workflows/loom-v2-container.yml. It contains exactly:
#   Dockerfile, entrypoint.sh, healthcheck.sh, smoke-linux-server.py, package/
# There is no source checkout, no `.git`, no credential and no whole working
# tree in the context. `package/` is the native Server package built by
# `node scripts/build-server.mjs --target-key linux-x64`, whose
# manifest.json must record dirty=false for the exact source commit.
#
# BASE_IMAGE must be an immutable digest reference
# (`ubuntu@sha256:…`); the workflow resolves and records it. The plain tag is
# only a local fallback so a manual build still fails closed on the ABI gate
# rather than silently using a different base.

ARG BASE_IMAGE=ubuntu:22.04

FROM ${BASE_IMAGE} AS runtime

# Recorded provenance; no secret and no user identity is baked in.
ARG SOURCE_COMMIT=unknown
ARG BUILD_PROFILE=release

LABEL org.opencontainers.image.title="LOOM Host + Web (candidate)" \
      org.opencontainers.image.description="Standalone LOOM Server with Pi, offline Canvas and Office; authentication is a manually retrieved Owner token." \
      org.opencontainers.image.revision="${SOURCE_COMMIT}" \
      org.opencontainers.image.licenses="MIT" \
      dev.loom.channel="candidate" \
      dev.loom.build.profile="${BUILD_PROFILE}" \
      dev.loom.bundle.pi="bundled" \
      dev.loom.auth="manual-owner-token" \
      dev.loom.release="not-a-release"

ENV DEBIAN_FRONTEND=noninteractive

# curl exists only for the container health probe (`GET /` is public and
# returns the WebUI index, crates/loom-web/src/lib.rs:2475-2476).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
      libreoffice-writer libreoffice-impress libreoffice-calc poppler-utils fonts-noto-cjk \
      xvfb fluxbox x11vnc xdotool xclip falkon xterm \
 && rm -rf /var/lib/apt/lists/*

# Dedicated unprivileged identity. The Server must never run as root: opening an
# existing database as root rewrites WAL owner metadata and the next start is
# refused (IdentityChanged{stage:Revalidation}).
RUN groupadd --gid 10001 loom \
 && useradd --uid 10001 --gid 10001 --home-dir /home/loom --create-home \
      --shell /usr/sbin/nologin loom \
 && install -d -o 10001 -g 10001 -m 0700 /data \
 && install -d -o root -g root -m 0755 /opt/loom

# Program files stay root-owned and read-only to the runtime user; only /data
# and HOME are writable.
COPY --chown=root:root package/ /opt/loom/
COPY --chown=root:root entrypoint.sh /usr/local/bin/loom-entrypoint
COPY --chown=root:root healthcheck.sh /usr/local/bin/loom-healthcheck

RUN chmod 0755 /usr/local/bin/loom-entrypoint \
 && chmod 0755 /usr/local/bin/loom-healthcheck \
 && chmod 0755 /opt/loom/loom-server /opt/loom/loom-host /opt/loom/loom \
 && test -f /opt/loom/web-ui/index.html \
 && test -f /opt/loom/skills/cli-operations/SKILL.md \
 && test -f /opt/loom/manifest.json \
 && test -f /opt/loom/linux-abi.json \
 && test -x /opt/loom/runtime/pi/node/node \
 && test -f /opt/loom/runtime/pi/pi-bundle.json \
 && test -f /opt/loom/scripts/loom-canvas/compile-canvas.mjs \
 && test -f /opt/loom/scripts/loom-computer-bridge/mcp_bridge.mjs \
 && test -f /opt/loom/skills/loom-canvas/SKILL.md \
 && test -f /opt/loom/scripts/loom-office/office-cli.mjs \
 && test -f /opt/loom/skills/office-pdf/SKILL.md \
 && test -f /opt/loom/node_modules/exceljs/package.json \
 && test -f /opt/loom/node_modules/docx/package.json \
 && test -f /opt/loom/node_modules/pptxgenjs/package.json \
 && test -f /opt/loom/node_modules/pdf-lib/package.json \
 && test -f /opt/loom/node_modules/esbuild/package.json \
 && ln -s /opt/loom/runtime/pi/node/node /usr/local/bin/node \
 && command -v node \
 && node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' \
 && node --check /opt/loom/scripts/loom-office/office-cli.mjs \
 && node --check /opt/loom/scripts/loom-canvas/compile-canvas.mjs \
 && node --check /opt/loom/scripts/loom-computer-bridge/mcp_bridge.mjs \
 && command -v Xvfb && command -v fluxbox && command -v x11vnc \
 && command -v falkon && command -v xterm && command -v xdotool \
 && command -v libreoffice \
 && command -v pdftoppm \
 && ! command -v pnpm \
 && ! command -v cargo

ENV HOME=/home/loom \
    LOOM_BUILTIN_COMPUTER=1 \
    LOOM_COMPUTER_AGENT_PI_MCP=1 \
    LOOM_COMPUTER_AGENT_NODE=/usr/local/bin/node \
    LOOM_COMPUTER_AGENT_BRIDGE=/opt/loom/scripts/loom-computer-bridge/mcp_bridge.mjs \
    DATA_DIR=/data \
    LISTEN=0.0.0.0:8767 \
    LANG=C.UTF-8 \
    LOOM_EMBEDDED_PI_ROOT=/opt/loom/runtime/pi

EXPOSE 8767
# /data is pre-owned by uid 10001, so a named or anonymous volume inherits that
# ownership instead of being created root-owned.
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["/usr/local/bin/loom-healthcheck"]

STOPSIGNAL SIGTERM
WORKDIR /opt/loom
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/loom-entrypoint"]

FROM runtime AS verify

# Verification-only stage: python3 exists here so the workflow can run the
# repository's own Gate A smoke (scripts/smoke-linux-server.py) as uid 10001
# against this exact package. Nothing here is pushed; the runtime stage above is
# the artifact.
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
COPY --chown=root:root smoke-linux-server.py /opt/loom-verify/smoke-linux-server.py
RUN chmod 0755 /opt/loom-verify/smoke-linux-server.py
USER 10001:10001
WORKDIR /opt/loom
