# Running Paseo in Docker

Paseo publishes a container image for running the daemon on a server, VM, NAS,
or homelab box. The image also serves the bundled browser web UI, so one
container gives you both the daemon API and a self-hosted UI.

The image source lives in [`docker/`](../docker/).

## How it works

The official image:

- installs the daemon and CLI from the repository's `package-lock.json`, `overrides` and `patches/`, tracing the runtime files with the same script the Nix package uses (`scripts/trace-daemon.mjs`), and puts `paseo` on `PATH`
- runs the daemon as the non-root `paseo` user
- listens on `0.0.0.0:6767` inside the container
- enables the bundled daemon web UI with `PASEO_WEB_UI_ENABLED=true`
- stores daemon state and agent credentials under `/home/paseo`
- leaves agent CLIs out of the base image

Open the container's HTTP origin, for example `http://localhost:6767`, to load
the web UI. The served app receives a same-origin connection hint and connects
back to that daemon. Static UI files load without daemon auth; API and
WebSocket requests still require `PASEO_PASSWORD` when one is configured.

Host-side CLI commands select the container explicitly, for example `paseo project ls --host 127.0.0.1:6767`. Without an endpoint selector the CLI looks for a local home’s supervisor. Container environment settings are deployment overrides; worker restart preserves them. Your container manager owns full supervisor replacement.

## Quick Start

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

Then open:

```text
http://localhost:6767
```

If you set `PASEO_PASSWORD`, enter the same password when adding the direct
daemon connection in the web UI or another Paseo client.

## Docker Compose

Use [`docker/docker-compose.example.yml`](../docker/docker-compose.example.yml):

```bash
cp docker/docker-compose.example.yml docker-compose.yml
$EDITOR docker-compose.yml
docker compose up -d
```

Minimal example:

```yaml
services:
  paseo:
    image: ghcr.io/getpaseo/paseo:latest
    restart: unless-stopped
    ports:
      - "6767:6767"
    environment:
      PASEO_PASSWORD: "change-me"
    volumes:
      - ./paseo-home:/home/paseo
      - ./workspace:/workspace
```

### Optional SSH Access

The image can start an SSH daemon for direct shell access to the same runtime
user that runs Paseo. SSH is disabled by default and accepts authorized keys
only.

Write your public key to a local file:

```bash
cp ~/.ssh/id_ed25519.pub paseo_ssh_authorized_keys.pub
```

Then enable SSH in Compose with a config mount:

```yaml
services:
  paseo:
    ports:
      - "6767:6767"
      - "2222:2222"
    environment:
      PASEO_PASSWORD: "change-me"
      PASEO_SSH_ENABLED: "true"
      PASEO_SSH_AUTHORIZED_KEYS_FILE: "/run/configs/paseo_ssh_authorized_keys"
    configs:
      - source: paseo_ssh_authorized_keys
        target: /run/configs/paseo_ssh_authorized_keys

configs:
  paseo_ssh_authorized_keys:
    file: ./paseo_ssh_authorized_keys.pub
```

Connect as the runtime user:

```bash
ssh -p 2222 paseo@localhost
```

The SSH port can be changed with `PASEO_SSH_PORT`. If you build or run the
image with `PASEO_RUNTIME_USER=root`, connect as `root`; root SSH login still
requires a key.

The image ships no SSH host keys. When SSH is enabled, the container generates
any missing keys in `$PASEO_HOME/ssh-host-keys` (by default
`/home/paseo/.paseo/ssh-host-keys`), readable by root only. They persist with
the volume that holds `PASEO_HOME`, so a recreated container keeps the same
fingerprints. With `PASEO_RUNTIME_USER=root` the default directory is
`/root/.paseo/ssh-host-keys`; mount a volume on `/root` to keep it.

Print the fingerprints to check them against what your SSH client shows:

```bash
docker compose exec paseo sh -c 'cat /home/paseo/.paseo/ssh-host-keys/*.pub | ssh-keygen -lf -'
```

## Installing Agents

The base image does not preinstall Claude Code, Codex, OpenCode, Copilot, Pi,
omp, or other agent CLIs. That keeps the default image small and avoids coupling
Paseo releases to third-party agent release cycles.

Use Docker Mods to install agent CLIs at container startup:

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -e 'DOCKER_MODS=ghcr.io/ovlerfork/mods:codex|ghcr.io/ovlerfork/mods:claude-code' \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/ovlerfork/paseo:latest
```

`DOCKER_MODS` is a pipe-separated list of mod images. Each mod image carries a
small install hook under `/etc/paseo-mods/<name>/install`. The base entrypoint
pulls those mod layers, extracts them, and runs the hooks before starting the
daemon. A configured mod failure stops startup by default so missing agent CLIs
do not go unnoticed. Set `DOCKER_MODS_STRICT=false` to log mod failures and keep
starting the daemon.

Mod images may also carry a `start` hook at `/etc/paseo-mods/<name>/start`. The
entrypoint runs each start hook in the background on every container start, as
the runtime user, and never waits for it, so a mod service can come up
alongside the daemon without blocking it. A start hook should exec a
long-running process and exit 0 when the service is not configured or not
wanted; a failing start hook is logged and does not stop the daemon.

Mod binaries install into `/usr/local/share/pnpm/bin`. The image puts that
prefix on `PATH` for processes started by the entrypoint and for SSH login and
interactive shells, so mod CLIs resolve in `docker exec`, a Paseo terminal, and
an SSH session alike.

Native provider mods:

| Mod tag       | Package                           | Binary     |
| ------------- | --------------------------------- | ---------- |
| `claude-code` | `@anthropic-ai/claude-code`       | `claude`   |
| `codex`       | `@openai/codex`                   | `codex`    |
| `copilot`     | `@github/copilot`                 | `copilot`  |
| `opencode`    | `opencode-ai`                     | `opencode` |
| `pi`          | `@earendil-works/pi-coding-agent` | `pi`       |
| `omp`         | `@oh-my-pi/pi-coding-agent`       | `omp`      |

ACP catalog mods preinstall the CLI that the matching in-app ACP provider
expects, so selecting that provider in Paseo works without a custom image:

| Mod tag     | Package                      | Binary      |
| ----------- | ---------------------------- | ----------- |
| `amp-acp`   | `amp-acp` and `@ampcode/cli` | `amp-acp`   |
| `codebuddy` | `@tencent-ai/codebuddy-code` | `codebuddy` |
| `codewhale` | `codewhale`                  | `codewhale` |
| `junie`     | `@jetbrains/junie`           | `junie`     |
| `kilo`      | `@kilocode/cli`              | `kilo`      |
| `kimi`      | `@moonshot-ai/kimi-code`     | `kimi`      |

Other ACP catalog entries launch through `npx -y <package>@<version>` or `uvx`,
and the base image already ships Node, pnpm, and uv, so they need no mod.
`amp-acp` is only the ACP adapter; the mod also installs the Amp CLI, and the
user still has to run `amp login` inside the container.

The Antigravity ACP adapter is available as a separate mod:

| Mod tag   | Package         | Binaries                  |
| --------- | --------------- | ------------------------- |
| `agy-acp` | `paseo-agy-acp` | `agy-acp`, `paseo-agy-acp` |

Add `ghcr.io/ovlerfork/mods:agy-acp` to `DOCKER_MODS`, then log in as the
runtime user:

```bash
docker exec -it --user paseo paseo agy-acp --login
```

The first login downloads Google's official Antigravity ACP kernel, about
320 MiB, into `~/.local/opt`. Keep the runtime home mounted at `/home/paseo`
so the downloaded kernel and login state survive container recreation. For
`PASEO_RUNTIME_USER=root`, run login as root and persist `/root` instead.
Configure the provider in `$PASEO_HOME/config.json` or `~/.paseo/config.json`:

```json
{
  "providers": {
    "antigravity": {
      "type": "acp",
      "command": ["agy-acp"]
    }
  }
}
```

Restart Paseo after updating its provider configuration. For accounts shared
by multiple agents, follow the adapter's [Admission setup instructions](https://github.com/tiezbro/paseo-agy-acp/blob/main/README.zh-CN.md)
to prepare an account-specific state directory and enable Admission explicitly.

DevSpace installs as a tool mod rather than as an agent provider:

| Mod tag    | Package              | Binary     |
| ---------- | -------------------- | ---------- |
| `devspace` | `@waishnav/devspace` | `devspace` |

It serves a self-hosted MCP endpoint that exposes the container workspace to MCP
clients such as ChatGPT. DevSpace keeps durable settings and auth in
`~/.devspace`, inside the persistent `/home/paseo` volume, so the owner password
and client approvals survive container recreation.

The mod ships a start hook, so once DevSpace is initialized the entrypoint
starts `devspace serve` on every container start as the runtime user. Initialize
it once:

```bash
docker exec -it --user paseo paseo devspace init
```

Auto-start requires `${HOME}/.devspace/auth.json`, written by `devspace init`,
or `DEVSPACE_OAUTH_OWNER_TOKEN`. Set `DEVSPACE_ENABLED=false` to keep the CLI
installed without starting the server. `devspace serve` serves MCP on port
`7676` by default. See the
[DevSpace documentation](https://github.com/Waishnav/devspace) for how to
expose it through a tunnel you control and connect an MCP client.

Node-based mod hooks install global packages with `pnpm` first and fall back to
`npm` only when `pnpm` is unavailable. Python-based mod hooks should use
`paseo-mod-install python <package>`, which prefers `uv tool install` and falls
back to `pipx`.

The `omp` mod also installs the Bun runtime with
`pnpm add -g --allow-build=bun bun`, because `@oh-my-pi/pi-coding-agent` ships
as a Bun bundle.

Codex is intentionally installed through the `codex` mod instead of baked into
the base image, so a newly created container can pick up the current
`@openai/codex` release without waiting for a new Paseo image.

You can still create a child image when you want a fully offline or internally
mirrored agent install:

```Dockerfile
FROM ghcr.io/ovlerfork/paseo:latest

USER root
RUN pnpm add -g --allow-build=@anthropic-ai/claude-code --allow-build=opencode-ai @openai/codex @anthropic-ai/claude-code opencode-ai
```

You can also mount credentials from the host or run agent login once inside the
container:

```bash
docker exec -it --user paseo paseo codex
docker exec -it --user paseo paseo claude
```

Agent credentials and config persist in `/home/paseo`, alongside daemon state.
Provider environment variables such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`OPENAI_BASE_URL`, or `ANTHROPIC_BASE_URL` can be passed through `docker run -e`
or `compose.environment`; Paseo passes them to launched agents.

## Volumes

| Mount         | Purpose                                                                  |
| ------------- | ------------------------------------------------------------------------ |
| `/home/paseo` | Paseo state under `.paseo` plus agent config such as `.codex`, `.claude` |
| `/workspace`  | Code that Paseo and launched agents can read and write                   |

The image defaults:

| Variable                         | Default                                  |
| -------------------------------- | ---------------------------------------- |
| `HOME`                           | `/home/paseo`                            |
| `PASEO_HOME`                     | `/home/paseo/.paseo`                     |
| `PASEO_LISTEN`                   | `0.0.0.0:6767`                           |
| `PASEO_SSH_ENABLED`              | `false`                                  |
| `PASEO_SSH_AUTHORIZED_KEYS_FILE` | `/run/configs/paseo_ssh_authorized_keys` |
| `PASEO_SSH_PORT`                 | `2222`                                   |

If you bind-mount host directories on Linux, make sure the container user can
write them. The built-in `paseo` user has uid/gid `1000:1000`. For a different
host uid/gid, either adjust ownership on the mounted directories or run the
container with Docker's `--user` / Compose `user:` option.

## Reverse Proxies

When serving Paseo behind a reverse proxy, forward normal HTTP requests and
WebSocket upgrades to the same daemon port.

Caddy example:

```caddy
paseo.example.com {
  reverse_proxy 127.0.0.1:6767
}
```

Nginx example:

```nginx
server {
    listen 443 ssl;
    server_name paseo.example.com;

    location / {
        proxy_pass http://127.0.0.1:6767;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

If you reach the daemon by DNS name, set `PASEO_HOSTNAMES` so host-header
validation allows that name:

```yaml
environment:
  PASEO_HOSTNAMES: "paseo.example.com,.lan"
```

IPs and `localhost` are allowed by default.

## Security

- Set `PASEO_PASSWORD` for any published port or network-reachable deployment.
- Prefer HTTPS at the reverse proxy for direct browser access.
- Use the [official Paseo relay](https://github.com/getpaseo/paseo-relay) for
  untrusted networks or mobile access when you do not want to expose the daemon
  port directly.
- The container is the isolation boundary for agents. Agents can read and write
  whatever you mount into `/workspace` and whatever credentials you place in
  `/home/paseo`.
- The bundled web UI static files are public on the daemon origin. The daemon
  API and WebSocket remain protected by password auth when configured.

See [SECURITY.md](../SECURITY.md) for the daemon trust model.

## Building Locally

```bash
docker build -f docker/base/Dockerfile -t paseo:local .
```

To assert the source tree version while building:

```bash
docker build \
  --build-arg PASEO_VERSION=0.1.102 \
  -t paseo:0.1.102 \
  -f docker/base/Dockerfile \
  .
```

The Docker workflow builds the image on `main` as a non-publishing check.
Stable `vX.Y.Z` tag pushes publish `ghcr.io/getpaseo/paseo:X.Y.Z` and
`ghcr.io/getpaseo/paseo:latest`. Beta tags publish only the exact prerelease tag, such as
`ghcr.io/getpaseo/paseo:0.1.102-beta.1`, and do not update `latest`.

To replace a Docker image in place without rebuilding desktop, APK, or EAS
mobile release artifacts, dispatch the Docker workflow manually instead of
pushing a `v*` release tag:

```bash
gh workflow run docker.yml \
  --ref main \
  -f paseo_version=0.1.102-beta.1 \
  -f publish=true
```

Manual Docker publishes require an explicit `paseo_version`. The workflow builds
from the checked-out source tree and publishes only the exact prerelease image
tag for prerelease versions.

The published image is multi-arch for `linux/amd64` and `linux/arm64`. The
Dockerfile builds the workspace JavaScript once on the build host, then installs
and traces the daemon closure on each target platform, so native packages
(`node-pty`, the sherpa speech runtime) match the image's architecture. The
runtime stage runs no `npm` command and never contacts the registry.

## Troubleshooting

- **The web UI loads but cannot connect**: if `PASEO_PASSWORD` is set, add a
  direct connection with the same password.
- **403 Host not allowed**: set `PASEO_HOSTNAMES` to the DNS names you use.
- **Provider not available**: install that agent CLI in a child image or mount a
  runtime where the binary is on `PATH`.
- **Permission errors in `/workspace`**: make the mounted directory writable by
  uid/gid `1000:1000`, or run the container as the host uid/gid.
- **Logs**: inspect `docker logs paseo` or
  `/home/paseo/.paseo/daemon.log` inside the container.
