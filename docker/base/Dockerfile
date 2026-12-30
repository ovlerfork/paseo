# syntax=docker/dockerfile:1
ARG RUNTIME_IMAGE=node:24.24.0-bookworm-slim

ARG NODE_IMAGE=node:22-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298
# Build the workspace packages once, on the build host. The output is plain JS and is
# the same for every target architecture.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build

ARG PASEO_VERSION

ENV ONNXRUNTIME_NODE_INSTALL=skip

WORKDIR /tmp/paseo-src
COPY . .

RUN set -eux; \
    if [ -n "${PASEO_VERSION:-}" ]; then \
      test "$(node -p "require('./package.json').version")" = "${PASEO_VERSION}"; \
    fi; \
    node -e 'const fs=require("node:fs"); const pkg=JSON.parse(fs.readFileSync("package.json","utf8")); delete pkg.scripts.prepare; fs.writeFileSync("package.json", `${JSON.stringify(pkg)}\n`);'; \
    npm ci

RUN set -eux; \
    npm run build:server; \
    npm run build:daemon-web-ui

# Assemble the daemon's runtime closure on the target platform, from the root
# package-lock.json, root overrides and root patches/, the way the Nix package does.
# Only the daemon workspaces are installed, so native packages (node-pty, the sherpa
# speech runtime) resolve for the architecture the image runs on.
FROM ${NODE_IMAGE} AS closure

ENV ONNXRUNTIME_NODE_INSTALL=skip

WORKDIR /tmp/paseo-src
COPY . .

RUN set -eux; \
    npm ci --ignore-scripts --include-workspace-root \
      --workspace=@getpaseo/server \
      --workspace=@getpaseo/cli; \
    PATH="$PWD/node_modules/.bin:$PATH" node scripts/postinstall-patches.mjs

COPY --from=build /tmp/paseo-src/packages/highlight/dist packages/highlight/dist
COPY --from=build /tmp/paseo-src/packages/relay/dist packages/relay/dist
COPY --from=build /tmp/paseo-src/packages/protocol/dist packages/protocol/dist
COPY --from=build /tmp/paseo-src/packages/client/dist packages/client/dist
COPY --from=build /tmp/paseo-src/packages/plugin/dist packages/plugin/dist
COPY --from=build /tmp/paseo-src/packages/server/dist packages/server/dist
COPY --from=build /tmp/paseo-src/packages/cli/dist packages/cli/dist

RUN set -eux; \
    mkdir -p /opt/paseo; \
    node scripts/trace-daemon.mjs > daemon-files.txt; \
    grep -v '^$' daemon-files.txt | tar --no-recursion -T - -cf - | tar -xf - -C /opt/paseo; \
    cp package.json /opt/paseo/; \
    cp -r packages/server/dist/server/web-ui /opt/paseo/packages/server/dist/server/

FROM ${RUNTIME_IMAGE}

ARG COREPACK_VERSION=0.35.0
ARG GH_CLI_KEYRING_SHA256=6084d5d7bd8e288441e0e94fc6275570895da18e6751f70f057485dc2d1a811b
ARG NODE_VERSION=24.24.0
ARG NPM_VERSION=11.17.0
ARG PASEO_RUNTIME_USER=paseo
ARG PNPM_VERSION=11.6.0
ARG UV_VERSION=0.11.21

ENV HOME=/home/paseo \
    PASEO_HOME=/home/paseo/.paseo \
    PASEO_LISTEN=0.0.0.0:6767 \
    PASEO_WEB_UI_ENABLED=true \
    PASEO_LOG_FORMAT=json \
    PASEO_LOG_LEVEL=info \
    CLAUDE_CONFIG_DIR=/home/paseo/.claude \
    CODEX_HOME=/home/paseo/.codex \
    XDG_CONFIG_HOME=/home/paseo/.config \
    XDG_DATA_HOME=/home/paseo/.local/share \
    XDG_STATE_HOME=/home/paseo/.local/state \
    XDG_CACHE_HOME=/home/paseo/.cache \
    PNPM_HOME=/usr/local/share/pnpm \
    ONNXRUNTIME_NODE_INSTALL=skip \
    PASEO_RUNTIME_USER=${PASEO_RUNTIME_USER}
ENV PATH="${PNPM_HOME}/bin:${PNPM_HOME}:${PATH}"

# The Ubuntu sandbox image also carries a C and C++ toolchain.
RUN set -eux; \
    . /etc/os-release; \
    if [ "${ID}" = ubuntu ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends \
        binutils \
        clang \
        cmake \
        g++ \
        gcc \
        libc6-dev \
        libncurses6 \
        libsqlite3-dev \
        libssl-dev \
        lld \
        make \
        pkg-config \
        zlib1g-dev; \
      check_dir="$(mktemp -d)"; \
      printf '%s\n' \
        '#include <sqlite3.h>' \
        '#include <stdio.h>' \
        '#include <zlib.h>' \
        'int main(void) { printf("C program runs: sqlite %s, zlib %s\n", sqlite3_libversion(), zlibVersion()); return 0; }' \
        > "${check_dir}/check.c"; \
      printf '%s\n' \
        '#include <iostream>' \
        'int main() { std::cout << "C++ program runs\n"; }' \
        > "${check_dir}/check.cpp"; \
      gcc "${check_dir}/check.c" -o "${check_dir}/check-c" -lsqlite3 -lz; \
      g++ "${check_dir}/check.cpp" -o "${check_dir}/check-cpp"; \
      "${check_dir}/check-c"; \
      "${check_dir}/check-cpp"; \
      printf '%s\n' \
        'cmake_minimum_required(VERSION 3.16)' \
        'project(check C)' \
        'find_package(PkgConfig REQUIRED)' \
        'pkg_check_modules(DEPS REQUIRED IMPORTED_TARGET openssl sqlite3 zlib)' \
        'add_executable(check-cmake check.c)' \
        'target_link_libraries(check-cmake PkgConfig::DEPS)' \
        'target_link_options(check-cmake PRIVATE -fuse-ld=lld)' \
        > "${check_dir}/CMakeLists.txt"; \
      CC=clang cmake -S "${check_dir}" -B "${check_dir}/build"; \
      cmake --build "${check_dir}/build"; \
      "${check_dir}/build/check-cmake"; \
      rm -rf "${check_dir}" /var/lib/apt/lists/*; \
    fi

RUN set -eux; \
    case "${PASEO_RUNTIME_USER}" in paseo|root) ;; *) echo "Unsupported PASEO_RUNTIME_USER=${PASEO_RUNTIME_USER}" >&2; exit 1 ;; esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl; \
    keyring_tmp="$(mktemp)"; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o "${keyring_tmp}"; \
    printf '%s  %s\n' "${GH_CLI_KEYRING_SHA256}" "${keyring_tmp}" | sha256sum -c -; \
    install -m 0755 -d /etc/apt/keyrings /etc/apt/sources.list.d; \
    install -m 0644 "${keyring_tmp}" /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    rm -f "${keyring_tmp}"; \
    printf '%s\n' "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      bash \
      bash-completion \
      btop \
      bubblewrap \
      busybox-static \
      bzip2 \
      dnsutils \
      fd-find \
      file \
      fish \
      gh \
      git \
      gnupg \
      gosu \
      htop \
      inotify-tools \
      iproute2 \
      iputils-ping \
      jq \
      lbzip2 \
      less \
      lsof \
      nano \
      net-tools \
      netcat-openbsd \
      openssh-client \
      openssh-server \
      openssl \
      pipx \
      procps \
      psmisc \
      python3-venv \
      ripgrep \
      rsync \
      socat \
      sqlite3 \
      strace \
      sudo \
      tcpdump \
      tini \
      tmux \
      traceroute \
      tree \
      unzip \
      vim-tiny \
      xz-utils \
      yq \
      zip; \
    if ! command -v node >/dev/null 2>&1; then \
      case "$(dpkg --print-architecture)" in amd64) node_arch=x64 ;; arm64) node_arch=arm64 ;; *) echo "Unsupported Node architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; esac; \
      node_archive="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
      node_tmp="$(mktemp -d)"; \
      curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o "${node_tmp}/SHASUMS256.txt"; \
      curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${node_archive}" -o "${node_tmp}/${node_archive}"; \
      (cd "${node_tmp}" && grep " ${node_archive}$" SHASUMS256.txt | sha256sum -c -); \
      tar -C /usr/local --strip-components=1 -xJf "${node_tmp}/${node_archive}"; \
      rm -rf "${node_tmp}"; \
    fi; \
    rm -f /etc/ssh/ssh_host_*; \
    if command -v fdfind >/dev/null 2>&1 && ! command -v fd >/dev/null 2>&1; then \
      ln -s /usr/bin/fdfind /usr/local/bin/fd; \
    fi; \
    install -d -m 0755 "${PNPM_HOME}" "${PNPM_HOME}/bin" /usr/local/share/uv/tools; \
    npm install -g "npm@${NPM_VERSION}" "corepack@${COREPACK_VERSION}"; \
    corepack enable; \
    corepack install -g "pnpm@${PNPM_VERSION}"; \
    COREPACK_ENABLE_NETWORK=0 pnpm --version; \
    uv_arch="$(dpkg --print-architecture)"; \
    case "${uv_arch}" in amd64) uv_platform="x86_64-unknown-linux-gnu" ;; arm64) uv_platform="aarch64-unknown-linux-gnu" ;; *) echo "Unsupported uv architecture: ${uv_arch}" >&2; exit 1 ;; esac; \
    uv_archive="uv-${uv_platform}.tar.gz"; \
    uv_tmp="$(mktemp -d)"; \
    curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${uv_archive}" -o "${uv_tmp}/${uv_archive}"; \
    curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${uv_archive}.sha256" -o "${uv_tmp}/${uv_archive}.sha256"; \
    (cd "${uv_tmp}" && sha256sum -c "${uv_archive}.sha256"); \
    tar -C "${uv_tmp}" -xzf "${uv_tmp}/${uv_archive}"; \
    install -m 0755 "${uv_tmp}/uv-${uv_platform}/uv" /usr/local/bin/uv; \
    install -m 0755 "${uv_tmp}/uv-${uv_platform}/uvx" /usr/local/bin/uvx; \
    rm -rf "${uv_tmp}"; \
    node --version; \
    npm --version; \
    corepack --version; \
    fish --version; \
    gh --version | head -n 1; \
    busybox --help >/dev/null; \
    test -f /usr/share/bash-completion/bash_completion; \
    command -v btop >/dev/null; \
    command -v gpg >/dev/null; \
    command -v htop >/dev/null; \
    command -v ifconfig >/dev/null; \
    command -v inotifywait >/dev/null; \
    ip -Version >/dev/null; \
    jq --version; \
    nano --version | head -n 1; \
    nc -h >/dev/null 2>&1 || true; \
    command -v openssl >/dev/null; \
    command -v rg >/dev/null; \
    command -v socat >/dev/null; \
    command -v sqlite3 >/dev/null; \
    command -v strace >/dev/null; \
    command -v sudo >/dev/null; \
    command -v tcpdump >/dev/null; \
    command -v tmux >/dev/null; \
    command -v traceroute >/dev/null; \
    command -v yq >/dev/null; \
    uv --version; \
    rm -rf /var/lib/apt/lists/*

# The Ubuntu sandbox image also carries Google Chrome, for agents that drive
# a browser, and CJK fonts, so that pages in Chinese, Japanese and Korean render.
RUN set -eux; \
    . /etc/os-release; \
    if [ "${ID}" = ubuntu ]; then \
      apt-get update; \
      chrome_tmp="$(mktemp -d)"; \
      chrome_deb="${chrome_tmp}/google-chrome.deb"; \
      curl -fsSL "https://dl.google.com/linux/direct/google-chrome-stable_current_$(dpkg --print-architecture).deb" -o "${chrome_deb}"; \
      chmod 755 "${chrome_tmp}"; \
      apt-get install -y --no-install-recommends "${chrome_deb}" fonts-noto-cjk; \
      google-chrome --version; \
      rm -rf "${chrome_tmp}" /var/lib/apt/lists/*; \
    fi

COPY --from=closure /opt/paseo /opt/paseo
RUN set -eux; \
    ln -s /opt/paseo/packages/cli/bin/paseo /usr/local/bin/paseo; \
    server_entry=/opt/paseo/packages/server/dist/scripts/supervisor-entrypoint.js; \
    test -f "$server_entry"; \
    printf '%s\n' "$server_entry" > /etc/paseo-server-entry; \
    node --check "$server_entry"; \
    paseo --version

RUN set -eux; \
    case "${PASEO_RUNTIME_USER}" in paseo|root) ;; *) echo "Unsupported PASEO_RUNTIME_USER=${PASEO_RUNTIME_USER}" >&2; exit 1 ;; esac; \
    existing_group="$(getent group 1000 | cut -d: -f1 || true)"; \
    if [ -n "$existing_group" ] && [ "$existing_group" != "paseo" ]; then \
      groupmod --new-name paseo "$existing_group"; \
    elif [ -z "$existing_group" ]; then \
      groupadd --gid 1000 paseo; \
    fi; \
    existing_user="$(getent passwd 1000 | cut -d: -f1 || true)"; \
    if [ -n "$existing_user" ] && [ "$existing_user" != "paseo" ]; then \
      usermod --login paseo --gid paseo --home /home/paseo --shell /bin/bash "$existing_user"; \
    elif [ -z "$existing_user" ]; then \
      useradd --uid 1000 --gid paseo --create-home --home-dir /home/paseo --shell /bin/bash paseo; \
    fi; \
    if [ "${PASEO_RUNTIME_USER}" = "root" ]; then \
      runtime_home=/root; \
      runtime_owner=root:root; \
    else \
      runtime_home=/home/paseo; \
      runtime_owner=paseo:paseo; \
    fi; \
    mkdir -p \
      /workspace \
      "${runtime_home}/.paseo" \
      "${runtime_home}/.claude" \
      "${runtime_home}/.codex" \
      "${runtime_home}/.config" \
      "${runtime_home}/.local/share" \
      "${runtime_home}/.local/state" \
      "${runtime_home}/.cache"; \
    chown -R "${runtime_owner}" "${runtime_home}" /workspace; \
    if [ "${PASEO_RUNTIME_USER}" = "paseo" ]; then \
      chown -R paseo:paseo /home/paseo; \
    fi

COPY docker/base/rootfs/ /
RUN chmod +x /usr/local/bin/paseo-docker-entrypoint /usr/local/bin/docker-mods /usr/local/bin/paseo-mod-install; \
    if [ -f /etc/bash.bashrc ] && ! grep -q "paseo-path.sh" /etc/bash.bashrc; then \
      printf '\n# Docker Mod binaries live in the pnpm prefix; source the shared\n# PATH helper in interactive shells too.\n. /etc/profile.d/paseo-path.sh\n' >> /etc/bash.bashrc; \
    fi

WORKDIR /workspace

EXPOSE 6767 2222
VOLUME ["/home/paseo"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "const listen=process.env.PASEO_LISTEN||'0.0.0.0:6767'; const m=listen.match(/:(\\d+)$/); const port=m?Number(m[1]):6767; require('http').get({hostname:'127.0.0.1',port,path:'/api/health'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/paseo-docker-entrypoint"]
