# tmux-deck

A self-hosted, auditable, zero-CDN web UI for organizing host `tmux` sessions into named browser tabs, resizable split panes, and a tile grid — with built-in **Notes** and a **Files** browser drawer that automatically follows your active session's working directory.

Built for single-user workflows (including AI coding CLIs and remote dev boxes) over a private VPN, Tailscale tailnet, or SSH tunnel.

## Highlights

- **Tabs, Split Panes & Tile Grid** — arrange existing `tmux` sessions into named tabs with drag-to-resize splits, renameable tabs, and an overview grid view (`Alt+G`).
- **Grouped Views** — open two panes attached to the same session showing different windows side by side; ephemeral views are cleaned up automatically on close.
- **Session Creation (`+ Session`)** — create new host `tmux` sessions directly inside allowlisted directories (`security.allowedSessionDirs`).
- **Files Browser Drawer** — resizable right-side pane (full-screen overlay on mobile):
  - **`Follow` / `Pinned` mode** — automatically tracks the focused session's `cwd` when you `cd` or switch tabs/panes, or pin any folder to browse independently.
  - Browse folders with clickable breadcrumbs, `↑` up button, and `.*` dotfile toggle.
  - Per-file **Download (`↓`)** forced as safe `attachment` (`application/octet-stream`, `nosniff`) and **Copy path (`⧉`)** for quick pasting into terminals or agents.
  - **Upload** via picker or drag-and-drop with real `%` progress bar, cancel button, atomic writes, overwrite confirmation (`409`), and configurable size limit (`limits.maxUploadBytes`, default `100 MiB`).
  - **New Folder (`+Dir`)**.
  - Zero extra upload libraries (raw streaming `application/octet-stream` uploads).
- **Persistent Notes Drawer** — auto-saved `data/notes.md` scratchpad with copy button and clickable link detection.
- **Mobile Ready** — responsive layout, touch keybar (`Esc`, `Tab`, `Ctrl`, arrows, `^C`, `^B`), and full-screen drawers.
- **Security-First Design** — loopback-only binding, `Host`/`Origin` allowlists, CSRF tokens, `scrypt` local auth with lockout (or loopback-only `proxy_header` auth), strict CSP, OSC 52 read-query stripping, `realpath()` file containment, sensitive dotdir blocking (`.ssh`, `.gnupg`, `.aws`), metadata-only audit log (`data/audit.jsonl`), zero external CDN URLs, and zero outbound network imports.

## Architecture

```text
[Browser] <--(HTTPS / WSS)--> [Tailscale Serve or Caddy] <--(127.0.0.1)--> [tmux-deck]
                                                                              ├── local tmux socket (tmux -N)
                                                                              ├── data/ (layout, notes, audit)
                                                                              └── allowedFileDirs bind mounts
```

## Quick Start with Docker

The `Dockerfile` uses `ubuntu:26.04` (Node 22 + `tmux 3.6`). If your host runs a different `tmux` major/minor version, change the base image so the container's `tmux` client matches your host's `tmux -V`.

```bash
./docker-run.sh start    # Build image, generate config.yaml (if missing), start host tmux, launch container
./docker-run.sh status   # Container status and listening socket
./docker-run.sh logs     # Follow container logs
./docker-run.sh passwd   # Generate a new scrypt hash for config.yaml
./docker-run.sh restart  # Restart container (picks up config.yaml mount changes)
./docker-run.sh stop     # Stop and remove container
./docker-run.sh test     # Run the automated test suite inside Docker
```

### How `docker-run.sh` Keeps Sessions on the Host
- Runs as `--user "$(id -u):$(id -g)"` so files and sockets match your host user.
- Stores the host `tmux` socket in a persistent directory (`${TMUX_TMPDIR:-$HOME/.tmux-sock}/tmux-$UID`) so `/tmp` (`tmpfs`) wipes on reboot cannot cause `root:root` ownership conflicts.
- Starts the host `tmux` server with `exit-empty off` before starting the container, and sets `TMUX_NO_START_SERVER=1` (`tmux -N`) so the container can never spawn an internal `tmux` server.
- Automatically bind-mounts every valid non-root directory listed in `security.allowedFileDirs` from `config.yaml` into the container at the same path.

Add this to your `~/.profile` and `~/.bashrc` so host shells use the same socket:
```bash
export TMUX_TMPDIR="$HOME/.tmux-sock"
```

## Configuration (`config.yaml`)

Copy `config.example.yaml` to `config.yaml` (`chmod 600 config.yaml`):

| Key | Default | Purpose |
| --- | --- | --- |
| `listen.host` / `listen.port` | `127.0.0.1` / `3000` | Bind address (refuses non-loopback if `auth.mode: "none"`) |
| `security.allowedHosts` | loopback | Allowed `Host` headers (anti-DNS-rebinding) |
| `security.allowedOrigins` | loopback | Allowed `Origin` headers for WS upgrades & mutations |
| `security.allowedSessionDirs` | `[]` | Roots for `+ Session` (empty disables UI session creation) |
| `security.allowedFileDirs` | `[]` | Roots for the **Files** drawer (empty disables file API/UI) |
| `auth.mode` | `"local"` | `"local"`, `"proxy_header"`, or `"none"` (loopback only) |
| `auth.cookieSecure` | `true` | Set `false` only for plain HTTP localhost/SSH tunnels |
| `limits.idleTimeoutMinutes` | `30` | Closes idle pane WebSockets without killing sessions |
| `limits.maxConcurrentPanes` | `16` | Maximum simultaneous attached PTYs |
| `limits.maxUploadBytes` | `104857600` | Max single-file upload size (100 MiB) |
| `dataDir` | `"./data"` | Storage for `layout.json`, `notes.md`, and `audit.jsonl` |

Generate a `scrypt` password hash:
```bash
node -e "const c=require('crypto'); const s=c.randomBytes(16).toString('hex'); c.scrypt('YOUR_PASSWORD',s,64,(e,k)=>{if(e)throw e; console.log('scrypt$'+s+'$'+k.toString('hex'))})"
```

## HTTPS Access

### Tailscale Serve (tailnet-only HTTPS)
```bash
tailscale serve --bg http://127.0.0.1:3100
```
Add `<host>.ts.net` to `security.allowedHosts` and `https://<host>.ts.net` to `security.allowedOrigins` in `config.yaml`, then run `./docker-run.sh restart`.

### Caddy + systemd
1. Copy built files to `/opt/tmux-deck` and config to `/etc/tmux-deck/config.yaml` (`dataDir: "/var/lib/tmux-deck"`).
2. Create an unprivileged user:
   ```bash
   sudo useradd --system --home-dir /var/lib/tmux-deck --shell /sbin/nologin tmuxdeck
   ```
3. Install `systemd/tmux-deck.service`:
   ```bash
   sudo cp systemd/tmux-deck.service /etc/systemd/system/tmux-deck.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now tmux-deck
   ```
4. Terminate TLS with Caddy using `deploy/Caddyfile` (or `TMUX_DECK_VPN_IP=<vpn-ip> ./docker-run.sh caddy-start` with `deploy/Caddyfile.docker`).

### SSH Tunnel
```bash
ssh -L 3100:127.0.0.1:3100 user@server
```
Open `http://127.0.0.1:3100`.

## Native Build, Run & Test (Node.js 20+)

```bash
npm ci --ignore-scripts
npm rebuild node-pty
npm run build
npm test
npm start
```

`npm ci --ignore-scripts` skips third-party lifecycle scripts; only `node-pty` is explicitly rebuilt.

## Optional: Reboot Persistence (Host `tmux`)

The Docker container restarts automatically (`unless-stopped`). To also bring back the host `tmux` server and saved sessions on boot **without logging in**:
1. Enable user lingering: `loginctl enable-linger "$USER"`
2. Install [`tmux-resurrect`](https://github.com/tmux-plugins/tmux-resurrect) and configure `set -s exit-empty off` and `set -g @resurrect-capture-pane-contents 'on'` in `~/.tmux.conf`.
3. Optionally relaunch CLI tools on restore via `@resurrect-processes` (e.g., `set -g @resurrect-processes '"mycli->mycli --continue"'`).
4. Run a `systemd --user` service starting `/usr/bin/tmux start-server` with `TMUX_TMPDIR=%h/.tmux-sock` and restoring via `restore.sh` (`TMUX=%h/.tmux-sock/tmux-%U/default`).
5. Save immediately via `tmux` hooks (`session-created`, `after-new-window`, `after-split-window`, `client-detached`) plus a 60s `systemd --user` timer so shutdown races cannot drop newly created sessions.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+1` .. `Alt+9` | Switch to tab 1–9 |
| `Alt+[` / `Alt+]` | Previous / next tab |
| `Alt+G` | Toggle Tabs / Tile Grid view |
| Double-click tab title | Rename tab |
| Drag dividers | Resize split panes or side drawers |

## Security & Testing

See [SECURITY.md](./SECURITY.md) for the threat model and hardening checklist. Run `./docker-run.sh test` (or `npm test`) to execute all unit and integration tests, including:
- Path traversal, symlink escape, sensitive dotdir, CSRF, Origin, and upload-limit tests (`tests/files.test.ts`).
- `tmux` attach, grouped view, and session-creation tests (`tests/integration.test.ts`).
- Auth, lockout, Host/Origin, security headers, OSC 52, and audit metadata tests (`tests/security.test.ts`).
- Zero outbound network imports and zero external CDN URLs (`tests/no-outbound.test.ts`, `tests/web-assets.test.ts`).

## Dependencies

Runtime (`package.json`): `express`, `ws`, `node-pty` *(only native addon)*, `yaml`, `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-canvas` *(vendored locally at build time)*.

Dev: `typescript`, `@types/node`, `@types/express`, `@types/ws`.
