FROM rust:1.95-bookworm AS rust-toolchain

FROM node:22-bookworm

COPY --from=rust-toolchain /usr/local/cargo /usr/local/cargo
COPY --from=rust-toolchain /usr/local/rustup /usr/local/rustup

ENV PATH="/opt/cloister/bin:/usr/local/cargo/bin:${PATH}"
ENV RUSTUP_HOME="/usr/local/rustup"
ENV CARGO_HOME="/usr/local/cargo"
ENV CLOISTER_BIN_DIR="/opt/cloister/bin"
ENV CLOISTER_LIBEXEC_DIR="/opt/cloister/libexec"

# `task install` builds cloister-host-runtime with `--features llo-execution`,
# which pulls ley-line-open's runtime and, through it, `capnp-json`. That
# crate's build script shells out to the `capnp` compiler (package
# `capnproto`) and its schema imports `/capnp/c++.capnp`, which only
# `libcapnp-dev` ships — the compiler package alone is just the binary and
# fails with "Import failed: /capnp/c++.capnp".
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    capnproto \
    curl \
    git \
    libcapnp-dev \
    libdbus-1-dev \
    pkg-config \
  && rm -rf /var/lib/apt/lists/*

# Task publishes exact-version release archives and checksums. Pulling the
# verified binary avoids making the onboarding test depend on a registry login.
# The release is the one CI installs, which lint/test/task-pin.test.mjs holds.
# The two checksums are that release's, from its task_checksums.txt: a new
# release needs both replaced, and the download fails until they are.
ARG TASK_VERSION=3.55.0
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) task_sha="82ed42072d958476ee5da1619366bcc6bff06cc567eb1403e83be3b03a21dd03" ;; \
      arm64) task_sha="6dadcfe592c04b1ac4cbb3175cf4388a61e01359ce699164a2ddf441a50d36db" ;; \
      *) echo "unsupported Task architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
  && curl -fsSLo /tmp/task.tar.gz \
    "https://github.com/go-task/task/releases/download/v${TASK_VERSION}/task_linux_${TARGETARCH}.tar.gz" \
  && echo "${task_sha}  /tmp/task.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/task.tar.gz -C /usr/local/bin task \
  && rm /tmp/task.tar.gz \
  && test "$(task --version)" = "${TASK_VERSION}"

WORKDIR /workspace
COPY . .

# The context must contain source only. This check would have caught the local
# node_modules tree that hid the undeclared smol-toml dependency. It reads the
# CLI's dependencies from package.json, which names each one once.
RUN test ! -e node_modules \
  && node --input-type=module -e \
    'import pkg from "./package.json" with { type: "json" }; for (const name of Object.keys(pkg.dependencies)) { try { await import(name); throw new Error(`${name} was present before install`); } catch (error) { if (error.code !== "ERR_MODULE_NOT_FOUND") throw error; } }'

# The pnpm package.json pins, from npm: this file writes no pnpm version.
# lint/test/pnpm-pin.test.mjs runs this instruction with an npm that records
# what it is asked for, so keep it to the one command.
RUN npm install -g "$(node -p 'require("./package.json").packageManager')"

# This is the command in the README. It must bootstrap its own locked Node
# dependencies before the dependency-using CLI modules are imported.
RUN task install

# The checkout's cluster.toml declares the pr-board skill, which a clean image
# does not hold: `skills list` reports it ABSENT and exits 1, as a run refuses
# to start until the skill is there (ADR-0061). The dry run reads the same
# state with the same function, says a run refuses to start, and exits 0.
# It is given a repository of its own: the checkout serves the run, so a run
# and its dry run refuse a --repo that reaches it, with exit 2 (ADR-0042,
# amended 2026-12-21). cli/test/install.test.mjs expects the same of a fresh
# install.
RUN node --input-type=module -e \
    'import pkg from "./package.json" with { type: "json" }; await Promise.all(Object.keys(pkg.dependencies).map((name) => import(name)))' \
  && cloister --help \
  && { status=0; skills=$(cloister skills list --dir /workspace --color never) || status=$?; \
       printf '%s\n' "$skills"; test "$status" -eq 1; } \
  && printf '%s\n' "$skills" | grep -q "declared and ABSENT" \
  && cloister cluster generate --check --dir /workspace \
  && repo=$(mktemp -d) \
  && dry=$(cloister run --harness claude-code --repo "$repo" --dry-run --color never) \
  && printf '%s\n' "$dry" \
  && printf '%s\n' "$dry" | grep -q "A run refuses to start: pr-board is ABSENT" \
  && rmdir "$repo" \
  && { status=0; refused=$(cloister run --harness claude-code --repo /workspace --dry-run --color never 2>&1) || status=$?; \
       printf '%s\n' "$refused"; test "$status" -eq 2; } \
  && printf '%s\n' "$refused" | grep -qF "cloister run: --repo /workspace is the checkout that serves this run."

# A clean install is not proven by help text alone: execute the installed Rust
# binary and require a real Linux confinement boundary. Unsupported kernels are
# a named failure in this image, never a green skip.
RUN CLOISTER_HARNESS_BIN=/opt/cloister/libexec/cloister-harness \
    CLOISTER_REQUIRE_CONFINEMENT=1 \
    node --test tools/harness-sandbox/test/cloister-harness-binary.test.mjs
