---
title: Deploy with Docker
description: Set up an Ignis server with Docker Compose.
---

Ignis runs as a Docker container. These steps set up a persistent instance with Docker Compose, on a machine that already has Docker (see [Requirements](/docs/requirements/)).

## Create the compose file

In an empty directory, save this as `docker-compose.yml`:

```yaml
services:
  ignis:
    image: nobbe/ignis:latest
    ports:
      - "8080:8080"
    # unprivileged, read-only container; ./vaults and ./data must be writable by this UID:GID (run: id)
    user: "1000:1000"
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m
    environment:
      # add any other host name or IP you open Ignis with, such as ignis.example.com
      - ALLOWED_HOSTS=localhost
    volumes:
      - ./vaults:/vaults
      - ./data:/app/data
    restart: unless-stopped
```

This maps two paths onto the host so your data persists across restarts and updates:

- `./vaults` holds your vaults, one sub-folder per vault.
- `./data` holds Ignis state, such as server plugin settings and sync configuration.

To use a different host port, change the left number, for example `9000:8080`.

## Start the container

From the same directory, run:

```bash
docker compose up -d
```

Obsidian is baked into the image at build time and checked against a pinned SHA-256, so the container starts without downloading anything. To check for errors, follow the logs with:

```bash
docker compose logs -f
```

## Open Ignis

Visit `http://localhost:8080`, or the host and port you mapped. You should see Ignis load in your browser.

## Create your first vault

If a vault is already in the `vaults` folder, Ignis will load it automatically. Otherwise it opens the vault manager, where you create your first vault.

---

## Network access

Local access over `http://localhost` works as is, but reaching Ignis over your LAN or the internet requires a secure context. You can achieve this in two ways:

- [Set up TLS](/docs/security/remote-access/#serving-over-https), with a reverse proxy or `tailscale serve`.
- [Treat your host as a secure origin](/docs/security/remote-access/#running-without-tls) without TLS, per browser.

If you make Ignis available to external networks it is highly recommended that you put [Authentication](/docs/security/authentication/) in front.

The compose file above only accepts requests for `localhost`, so that other websites cannot reach Ignis through your browser. To open Ignis by another address, such as your LAN IP or a domain, add it to [`ALLOWED_HOSTS`](/docs/security/hardening/#allowed-hosts).

## Configuration

The compose file above is a basic setup. For the full set of environment variables, see [Environment variables](/docs/server/environment/).

To tune caching, the proxy, and security from inside the app, see [Settings](/docs/using/settings/).

## Notes

### File ownership

Ignis runs as the user and group given by `user:` in the compose file, `1000:1000` by default. It never runs as root and never changes ownership itself, so the mounted folders must already be writable by that user. If your host account uses different IDs (run the `id` command to check), set `user:` to match, so the files stay owned by you. Set it up one of two ways:

- Make the `user:` UID/GID the owner of the folders on the host.
- Export the NFS share with `no_root_squash`.

### Read-only vaults

To publish a vault that visitors can read but not modify, mount it read-only (`./vaults:/vaults:ro`) and set the two [dev flags](/docs/server/environment/#dev-flags):

```yaml
    environment:
      - DEV_SUPPRESS_WRITE_FAILURES=true
      - DEV_FORCE_READING_VIEW=true
```

Ignis does not enforce write protection in any way. **You must handle read-only permissions in the host filesystem or the Docker mount**; these flags only suppress warnings for failed writes and ensure the UI remains in reading view. Do not rely on these flags to protect your files from modification!

### Vaults on other mounts

To include a vault stored elsewhere on the host, such as on a NAS mount, mount the folder into `/vaults` directly:

```yaml
    volumes:
      - ./vaults:/vaults
      - /mnt/nas/MyVault:/vaults/MyVault
```

Symlinks inside the vaults folder are followed only if the link target exists inside the container. Mount the target at the same path it has on the host:

```yaml
    volumes:
      - ./vaults:/vaults # contains symlink: MyVault -> /mnt/nas/Obsidian/MyVault
      - /mnt/nas/Obsidian:/mnt/nas/Obsidian
```

A symlink inside a vault that points outside that vault is not followed.

The startup log lists the vaults that were found. A folder that could not be read is skipped, with a `[config] Skipping unreadable vault entry` line giving the reason.

### Network filesystems

Network filesystems have some constraints that can result in performance issues with large vaults. If a vault on an NFS or SMB mount feels slow, increasing the `UV_THREADPOOL_SIZE` environment variable can help avoid congestion by letting Ignis run more file operations concurrently:

```yaml
    environment:
      - UV_THREADPOOL_SIZE=64 # default is 4
```

Ignis also watches every file in an open vault for changes, and the number of files that can be watched is decided by the host system. If you see startup errors mentioning `fs.inotify.max_user_watches`, you can try raising the limit on the host machine:

```sh
sysctl fs.inotify.max_user_watches=524288
```

You can also exclude folders from being watched, see [Ignored paths](/docs/performance/#ignored-paths).

### Offline install

The image already contains the pinned Obsidian version, so the container needs no internet access to start. Build the image once on a machine with access, then move it.

### Backups

Your vaults are ordinary files under `vaults`. Back them up with whatever you use for other server data. Ignis has no built-in backup.
