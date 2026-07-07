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
