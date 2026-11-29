# agentkit eval sandbox. Built locally by `agentkit eval run`; the tag is a hash of this file.
# Versions are pinned. mise is verified against checksums recorded here; mise verifies Node itself.
FROM debian:bookworm-slim

ARG MISE_VERSION=v2026.11.14
ARG MISE_SHA256_ARM64=6afd537b39e2b1fe6594d4448318293d7e8c85469cbb51a6a01b28a6f26fbaf5
ARG MISE_SHA256_X64=42a3ff51c24b4315d679a07bbc598e299dda12fea0dfc0d6f90a543495834831
ARG NODE_VERSION=26.13.1
# At least 7 days old when pinned (dependency policy minimum release age).
ARG CLAUDE_CODE_VERSION=2.1.330

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git build-essential pkg-config \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64; sum="$MISE_SHA256_ARM64" ;; \
      amd64) arch=x64; sum="$MISE_SHA256_X64" ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/mise.tar.gz "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-${arch}.tar.gz"; \
    echo "${sum}  /tmp/mise.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/mise.tar.gz -C /tmp; \
    install -m 0755 /tmp/mise/bin/mise /usr/local/bin/mise; \
    rm -rf /tmp/mise /tmp/mise.tar.gz

# Image toolchain (proxy, deps.ts, claude CLI) lives outside the shared tools volume.
ENV MISE_DATA_DIR=/opt/mise \
    MISE_YES=1 \
    PATH=/opt/mise/shims:/opt/base/bin:/usr/local/bin:/usr/bin:/bin
RUN set -eu; \
    MISE_DATA_DIR=/opt/base-mise mise install "node@${NODE_VERSION}"; \
    mkdir -p /opt/base/bin; \
    ln -s "$(MISE_DATA_DIR=/opt/base-mise mise where node@${NODE_VERSION})/bin/node" /opt/base/bin/node; \
    ln -s "$(MISE_DATA_DIR=/opt/base-mise mise where node@${NODE_VERSION})/bin/npm" /opt/base/bin/npm; \
    npm install -g --prefix /opt/base --ignore-scripts "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
    chmod -R a+rX /opt/base /opt/base-mise

# The tools volume (/opt/mise) is seeded from this directory on first use; trials run as the host uid,
# so every directory mise writes to must be world-writable (sticky).
RUN rm -rf /opt/mise \
 && mkdir -p /opt/mise/shims /home/agent \
 && chmod 1777 /opt/mise /opt/mise/shims /home/agent
WORKDIR /work
