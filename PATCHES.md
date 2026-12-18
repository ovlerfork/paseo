# Paseo patchset

This repository is maintained as a patch-based fork of `getpaseo/paseo`.

Upstream is treated as read-only. Local changes are stored as replayable patch files in `patches/cur`, `patches/pre-0.20.3` and `patches/main` and applied with `git am --3way`.

## Branches

| Branch | Purpose | Writer |
| --- | --- | --- |
| `patchset` | Patch files, scripts, workflows, and docs. This is the default branch. | Humans |
| `main` | Tracks upstream `main`. | CI / maintainers |
| `patched` | Optional generated branch: upstream plus patches applied. | CI / maintainers |

## Patch series

- `patches/cur` is the release series, for upstream releases and prereleases from v0.20.3 on that still have `sidebar/workspaces-section-header.tsx` (v0.21.6 is the newest stable).
- `patches/pre-0.20.3` is for older releases, where the server builds workspace descriptors in `session.ts` rather than in `workspace-directory.ts` and the Korean strings have no open-location settings. At the moment only the newest Beta, v0.19.0-beta.1, uses it.
- `patches/main` is the series for upstream `main`, which replaced the header file with a `sidebar/workspaces/` directory. It carries the patches that apply there; the sidebar patches are re-cut against the new sidebar. Its "Release"/"Dev" about-label patch (0018) is dropped, so main shows upstream's own stable/nightly names; `patches/cur` keeps it.

All three use the same patch names. In `patches/main` and `patches/pre-0.20.3`, patches that need no change are relative symlinks to `../cur/`; the others are separate files, so a fix to one of those may be needed in more than one series.

`Patch Check` and `Fork Release Build` both run `scripts/apply-series.sh`, which chooses by the upstream tree they checked out, not by ref or publish mode: if it has a `packages/app/src/components/sidebar/workspaces/` directory it applies `patches/main`; otherwise, if it has `packages/app/src/components/sidebar/workspaces-section-header.tsx` it applies `patches/cur`; otherwise, if `packages/server/src/server/workspace-directory.ts` has no `resolveDescriptorProjectFields` function, it applies `patches/pre-0.20.3`. A v0.20.x tree has none of these: it falls through to `patches/cur`, which does not apply there (the Docker patches are anchored on v0.21), so the run uses the Docker-only fallback or fails on a Docker patch. The apply step log prints the chosen directory. A release that ships the new sidebar moves to `patches/main` without a workflow change; because releases are cut from release branches, that series may need re-anchoring for it.

Once the newest Beta is v0.20.3 or later, delete `patches/pre-0.20.3` together with its branch of the selection in `scripts/apply-series.sh`, its sanitizer run in `Patch Check` and its cases in `tests/apply-series.test.sh`.

Once the newest stable release has the `sidebar/workspaces/` directory and `patches/pre-0.20.3` is gone, make the main series the release series: replace `patches/cur` with a copy of `patches/main` that has its symlinks resolved (`cp -rL patches/main patches/next && rm -r patches/cur patches/main && mv patches/next patches/cur`), and remove the selection from `scripts/apply-series.sh`, along with the `patches/main` sanitizer run in `Patch Check` and the selection cases in `tests/apply-series.test.sh`.

## Docker patches and the Docker-only fallback

Docker images should not wait for the app and desktop patches. A patch is a Docker patch when every path it changes is under `docker/` or is `docs/docker.md`; `scripts/apply-series.sh` decides this from the patch's own `diff --git` lines. Every series currently has eleven of them: 0001 to 0005, 0008 to 0012 and 0016. A future Docker patch that also touches another path counts as a non-Docker patch, so it can block the Docker images when it fails.

`scripts/apply-series.sh` applies the whole series first. If a non-Docker patch fails to apply, it resets the tree to the upstream commit and applies the Docker patches alone. It reports `scope=full` or `scope=docker`, the failing patch and the number applied. If a Docker patch fails, in the full run or in the Docker-only retry, there is no further fallback: the apply step fails and names that patch, nothing is built and no image is published. If the series has no Docker patch to fall back to, it fails too.

What a failing non-Docker patch does:

- `Patch Check` still runs the sanitizer, shell validation and publish-policy tests, and dispatches development publishing when `publish_dev` is set. It then ends red with an error naming the failing patch, so the patch still gets fixed. Because the run is red, the `Fork Release Build` run that normally follows a successful `Patch Check` on `patchset` does not start; development images then come from the dispatch above, a schedule or a manual dispatch.
- `Fork Release Build` builds the Docker images from the Docker-only tree, skips every client build and release step, and ends red with an error naming the patch and the patches left out.
- Development builds publish `:dev`, `:dev-<full-upstream-sha>` and the source-SHA alias, with their `-ubuntu-sandbox` variants, as for a full build. Prerelease builds publish only the source-SHA tags `:prerelease-<source-sha>` and `:<version>-<source-sha>`, so `:prerelease` and `:<version>` do not move. Release builds have no Docker-only fallback: a failing non-Docker patch fails the run without building images. Client-only runs fail the same way.
- A Docker-only build never replaces an image of the same upstream version or commit. It publishes only when neither the default nor the Ubuntu sandbox variant has the `dev-<full-upstream-sha>` tag (development) or the `<version>` tag (prerelease); if either variant has it, no image is built. A full-series build checks only its own immutable source-SHA tag, so it replaces a Docker-only image of the same upstream commit or version, but a Docker-only build does not replace a full one. The trade-off is that a Docker-only `dev-<full-upstream-sha>` blocks a later Docker-only build of that same upstream commit, for example one made with a newer `patchset`; a full build still replaces it.
- The `patched` branch is updated before the image check, so a Docker-only run overwrites `patched` with the Docker-only tree even when the image build is then skipped.

A Docker-only image lacks every non-Docker patch, including the server-side ones, so its daemon differs from a full image beyond the missing client features. In particular, a daemon without `0014-feat-sidebar-project-groups.patch` reads `projects.json` with a schema that does not know the saved group names and drops them. The next project write then removes the saved group names for every project. An image from the Docker-only tree that runs on a Paseo home which already has project groups loses them, and upstream's own image behaves the same way. Moving tags such as `:dev` follow a Docker-only development build, so back up the home, or pin an immutable tag, before running a Docker-only image against a home with project groups.

## Current patch series

The current series carries fork-owned source patches again:

- `0001-fix-docker-restore-sandbox-runtime-tooling.patch` restores the Docker sandbox/runtime/tooling layer in upstream Docker source. It pins the runtime to Node 24.16.0 by default, adds a `RUNTIME_IMAGE` build-arg path for Ubuntu-based variants, adds `PASEO_RUNTIME_USER=paseo|root`, and bakes in `bubblewrap`, GitHub CLI, `uv`, pinned npm/Corepack/pnpm, `ripgrep`, `fd`, `inotifywait`, `pipx`, `rsync`, `openssh-client`, archive helpers, editor/viewer helpers, and Python venv support. Upstream v0.21.6 and `main` install the daemon from a traced closure in `/opt/paseo` instead of global npm tarballs, so `patches/main` carries its own copy of this patch: the runtime stage keeps upstream's closure copy and runs it on the pinned Node 24 runtime.
- `0002-fix-docker-add-fish-completions.patch` adds `fish` and `bash-completion` to both Docker runtime build paths and includes build-time checks for `fish --version` and `/usr/share/bash-completion/bash_completion`.
- `0003-fix-docker-add-ssh-runtime.patch` adds an optional Docker SSH runtime. It installs `openssh-server`, keeps SSH disabled by default, starts key-only `sshd` when `PASEO_SSH_ENABLED=true`, reads authorized keys from a Compose-friendly config path, and documents the opt-in Compose config mount.
- `0004-fix-docker-restore-agent-Docker-Mods.patch` restores runtime agent Docker Mods on the current `tini` entrypoint without baking agent CLIs into the base image. It adds the `docker-mods` loader, a `paseo-mod-install` helper that prefers `pnpm` for global Node tools and `uv` for Python tools, `jq`, `busybox-static`, common diagnostics/networking utilities, and mod images for Claude Code, Codex, Copilot, OpenCode, and Pi. Its child-image examples pass `--allow-build` for `@anthropic-ai/claude-code` and `opencode-ai`, whose postinstall scripts put the platform binary in place and which pnpm otherwise skips.
- `0005-fix-docker-add-extended-runtime-tools.patch` adds extended runtime diagnostics and terminal tools including `tmux`, `htop`, `btop`, `strace`, `socat`, `openssl`, `gnupg`, `yq`, `sqlite3`, `sudo`, `net-tools`, `traceroute`, and `tcpdump`.
- `0006-fix-docker-pin-mod-package-versions.patch` lets Docker Mod images carry the resolved npm package name and version in labels and layer metadata. Mod install hooks read that metadata and install the matching package version instead of implicitly floating at install time.
- `0007-fix-docker-set-Codex-agent-thread-cap.patch` makes the Codex Docker Mod ensure the runtime user's `config.toml` has `[agents] max_threads = 64` before the daemon launches Codex app-server sessions.
- `0008-fix-docker-add-oh-my-pi-omp-Docker-mod.patch` adds an `omp` Docker Mod for Oh My Pi. Because omp ships as a Bun bundle, the hook installs the Bun runtime with `pnpm add -g --allow-build=bun bun` before installing the version-pinned `@oh-my-pi/pi-coding-agent` package.
- `0009-fix-docker-add-ACP-provider-catalog-mods.patch` adds Docker Mods for the npm-installable ACP catalog agents: `amp-acp` (with the `@ampcode/cli` runtime), `codebuddy`, `codewhale`, `junie`, `kilo`, and `kimi`. Packages whose postinstall promotes a platform binary install with `pnpm --allow-build`. Other ACP catalog entries launch through `npx` or `uvx` and need no mod.
- `0010-fix-docker-add-devspace-Docker-mod.patch` adds a `devspace` Docker Mod for the `@waishnav/devspace` MCP server. The hook installs the version-pinned package with `pnpm`, allows the `better-sqlite3` binding build, and creates the runtime user's `~/.devspace` state directory so settings and auth persist with the home volume.
- `0011-fix-docker-run-mod-start-hooks.patch` runs optional `/etc/paseo-mods/<name>/start` hooks from the entrypoint in the background on every container start as the runtime user. The first consumer is the `devspace` mod, which starts `devspace serve` when `~/.devspace/auth.json` or `DEVSPACE_OAUTH_OWNER_TOKEN` is present and honors `DEVSPACE_ENABLED=false`.
- `0012-fix-docker-expose-mod-binaries-to-SSH-shells.patch` adds `/etc/profile.d/paseo-path.sh` and sources it from `/etc/bash.bashrc` so the pnpm mod prefix (`/usr/local/share/pnpm/bin`) is on `PATH` in SSH login and interactive shells, where sshd otherwise supplies its own default `PATH`.
- `0013-fix-desktop-use-fork-github-releases.patch` configures the desktop updater to read releases from the `ovlerfork/paseo` fork.
- `0014-feat-sidebar-project-groups.patch` adds named project groups to the sidebar, with shared membership persistence and daemon protocol support.
- `0016-fix-docker-add-agy-acp-Docker-mod.patch` adds an `agy-acp` Docker Mod for the version-pinned `paseo-agy-acp` Antigravity ACP adapter, allows its `better-sqlite3` native build, and documents runtime-user login, home persistence, and explicit provider setup.
- `0018-fix-about-label-release-and-dev-channels.patch` labels About update channels as Release and Dev across all locales using the existing stable/beta update settings. Release follows upstream stable releases; Dev follows upstream Beta prereleases.
- `0024-feat-switch-workspace-tabs-with-the-mouse-wheel.patch` lets the mouse wheel over the desktop tab row switch to the previous or next tab in the same pane. Trackpad deltas accumulate behind a threshold and cooldown, the ends do not wrap, and horizontal gestures keep panning a row that overflows.

Customized Dockerized Paseo is no longer workflow-only. The `Fork Release Build` workflow applies the matching series with `scripts/apply-series.sh`, updates the generated `patched` branch, and source-builds the fork image with `docker/base/Dockerfile` before publishing to the fork GHCR namespace.

Docker Mods are restored on the current `tini` plus `paseo-docker-entrypoint` runtime. The old s6 overlay runtime remains intentionally absent.

## Apply locally

For upstream `main`; for a release tag, check out the tag and use the series the selection above picks for it.

```bash
git clone https://github.com/getpaseo/paseo.git paseo-source
cd paseo-source
git remote add upstream https://github.com/getpaseo/paseo.git
git fetch upstream main
PATCH_DIR=/path/to/patchset/patches/main /path/to/patchset/scripts/apply-patches.sh
```

## Refresh patches

From a branch containing upstream plus local patch commits:

```bash
UPSTREAM_REF=upstream/main /path/to/patchset/scripts/refresh-patches.sh
```

The script writes to `patches/cur` unless `PATCH_DIR` is set. With `PATCH_DIR` pointing at `patches/main` or `patches/pre-0.20.3` it writes regular files, so restore the symlinks for patches that still match `patches/cur`.

To add patches again later, create a branch from the upstream ref, make the local commits there, and run `scripts/refresh-patches.sh` with `UPSTREAM_REF` pointing at the same upstream base. Keep each patch focused on a current fork-only delta.

## Automation

- `Upstream Sync` keeps `main` aligned to upstream `getpaseo/paseo:main`.
- `Patch Check` verifies that the matching patch series applies cleanly to current upstream with `scripts/apply-series.sh`, runs the patchset metadata sanitizer on every series, validates the patchset shell scripts, and runs the development publish-policy tests. When only a non-Docker patch fails it still dispatches development publishing, then ends red naming the patch (see "Docker patches and the Docker-only fallback").
- `Fork Release Build` runs after a successful `Patch Check` on `patchset`, by manual dispatch, or on scheduled runs. The five-minute Docker schedule checks for source-image updates and does not build or publish clients. Separate hourly client-only schedules track upstream stable releases and Beta prereleases, skip Docker jobs, and retain the generated `patched` branch. Each schedule has its own concurrency lane. Manual dispatch can use `clients_only` with release or prerelease mode for the same client-only build path. It applies the matching series with `scripts/apply-series.sh`, records the abbreviated post-patch source SHA, then sanitizes upstream-generated source by dropping upstream workflow files before updating `patched` for Docker runs. For release publishing, it builds server images and Windows, Apple Silicon macOS, and Linux client artifacts from that same patched source and publishes them in a fork GitHub Release. The macOS app, its zip and its updater feed are built on a Linux runner: `scripts/add-macos-packages.py` adds the macOS arm64 builds of platform-specific npm packages, `macos/Assets.car` supplies the compiled app icon while the upstream `icon.icon` matches `macos/icon.icon.sha256`, and `scripts/sign-macos-app.sh` signs the app ad hoc with rcodesign. A separate macOS runner job makes the disk image from that same signed app, checks the signatures and launches the app; when no macOS runner is available the release ships without the disk image, and the daily client-only runs add it to stable and Beta releases. Desktop builds explicitly generate updater metadata for the resolved latest, beta, or dev channel. Main development builds publish dev metadata under `v<base-version>-dev.source-<source-sha>` tags, separate from upstream Beta client releases. Development and prerelease releases are marked prerelease; formal releases are published as regular GitHub Releases. Scheduled runs publish source images only when the fork GHCR namespace is missing the current patched upstream version tag.
- The same workflow also publishes the root-runtime Ubuntu sandbox variant as `:<version>-ubuntu-sandbox`, `:<version>-<source-sha>-ubuntu-sandbox`, and `:ubuntu-sandbox`.
- When `Upstream Sync` detects a new upstream commit, it passes that full SHA and an explicit development-publish input to `Patch Check`. Patch Check records its checked-out patchset SHA. After patch application, metadata sanitization, shell validation, and publish-policy tests succeed, it dispatches development publishing directly with both pinned SHAs. Fork Release Build sanitizes generated source later, before building. Development source image tags are `:dev`, `:dev-<full-upstream-sha>`, and the immutable `:dev-<full-upstream-sha>-source-<source-sha>` alias for the default variant, plus `:dev-ubuntu-sandbox`, `:dev-<full-upstream-sha>-ubuntu-sandbox`, and `:dev-<full-upstream-sha>-source-<source-sha>-ubuntu-sandbox` for the Ubuntu sandbox variant. The workflow skips the source-image build only when both immutable development tags already exist.
- The separate hourly `Publish Docker Mods` workflow resolves each mod version and skips publishing when `ghcr.io/<fork-owner>/mods:<mod>-pkg-<package-version>` already exists. The `claude-code` skip tag also ends in `-src-<mod-source-hash>`, so a changed patcher is republished; that mod is published only after its patcher passes a smoke test on x64 and arm64. Add `ghcr.io/ovlerfork/mods:agy` to `DOCKER_MODS` to install Google’s official Antigravity CLI. For personal sign-in, run `docker exec -it --user paseo paseo agy acp --login` with the container name and runtime user for your setup, then select the built-in **Antigravity** provider.

The artifact workflow uses the same empty-patch-safe `nullglob` array pattern as `Patch Check`, so it still produces a valid `patched` branch and fork-owned build outputs if the patch series is pruned again later.
