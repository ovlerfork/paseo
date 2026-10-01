# Fork Image Additions

How to use what the fork's image adds to the official one. For everything else
(Compose, volumes, reverse proxy, security, troubleshooting), see the
[Docker documentation](https://paseo.sh/docs/server/docker).

## Optional SSH Access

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

The image defaults:

| Variable                         | Default                                  |
| -------------------------------- | ---------------------------------------- |
| `PASEO_SSH_ENABLED`              | `false`                                  |
| `PASEO_SSH_AUTHORIZED_KEYS_FILE` | `/run/configs/paseo_ssh_authorized_keys` |
| `PASEO_SSH_PORT`                 | `2222`                                   |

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
