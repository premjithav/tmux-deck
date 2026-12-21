# tmux-deck

A self-hosted, auditable web UI for organizing host `tmux` sessions into named browser tabs, resizable split panes, and a tile grid — with built-in **Notes** and a **Files** browser drawer (auto-following active session `cwd`, streaming upload/download, and copy-path) designed for single-user use over a private VPN / Tailscale tailnet.

## Features
- **Tabs, Split Panes & Tile Grid** — organize existing `tmux` sessions into named tabs with drag-to-resize splits (`Alt+1..9`, `Alt+[/]`, `Alt+G` grid view), plus grouped views for viewing different windows of the same session side by side.
- **Host Session Creation** — `+ Session` creates sessions directly in allowlisted roots (`security.allowedSessionDirs`).
- **Files Browser Drawer** — resizable right-side pane that can automatically follow the focused session's working directory (`Follow` / `Pinned`), browse folders, toggle dotfiles, create folders (`+Dir`), copy full paths (`⧉`), download files (`↓` as safe attachments), and upload files via button or drag-and-drop with progress bar (`security.allowedFileDirs`, `limits.maxUploadBytes`).
  - Zero new npm dependencies (raw streaming `application/octet-stream` uploads).
  - `realpath()` containment checks block traversal and escaping symlinks; sensitive directories (`.ssh`, `.gnupg`, `.aws`) are hard-blocked.
- **Persistent Notes Drawer** — auto-saved `data/notes.md` scratchpad with clickable link detection.
- **Security-First Defaults** — `Host`/`Origin` allowlists, CSRF protection, `scrypt` local auth with lockout (or loopback-only `proxy_header` auth), strict CSP, OSC 52 read-query stripping, metadata-only audit log (`data/audit.jsonl`), zero external CDN URLs, and zero outbound network imports (enforced by automated tests).
- **Mobile Support** — responsive layout, touch keybar, and full-screen drawer overlays.

## Dependencies (Audited & Minimal)
Runtime dependencies in `package.json`:
- `express` — static asset serving and REST API routing.
- `ws` — WebSocket server (`noServer: true`).
- `node-pty` — PTY allocation for `tmux attach-session` (**only dependency with a native C++ addon**; requires `python3`, `make`, `g++` during build).
- `yaml` — zero-dependency YAML parser for `config.yaml`.
- `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-canvas` — terminal UI copied locally into `dist/web/vendor/` at build time (zero runtime CDN requests).

Dev dependencies:
- `typescript`, `@types/node`, `@types/express`, `@types/ws`.

Tests use Node.js's built-in `node:test` runner (`>=20.0.0`).

## Quick Start with Docker

The `Dockerfile` uses `ubuntu:26.04` (Node 22 + `tmux 3.6`). If your host runs a different `tmux` major/minor version, adjust the base image so the container's `tmux` client matches your host's `tmux -V`.

```bash
./docker-run.sh start    # Builds image, creates config.yaml with random password if missing, starts host tmux & mounts socket + allowedFileDirs
./docker-run.sh status   # Shows container status and listening socket
./docker-run.sh logs     # Follows container logs
./docker-run.sh passwd   # Generates a new scrypt hash for config.yaml
./docker-run.sh restart  # Restarts container
./docker-run.sh stop     # Stops and removes container
./docker-run.sh test     # Runs npm test inside Docker
```

Key Docker behaviors in `docker-run.sh`:
- Runs as `--user "$(id -u):$(id -g)"` so files and sockets match your host user.
- Uses a persistent host tmux socket directory (`${TMUX_TMPDIR:-$HOME/.tmux-sock}/tmux-$UID`) so `/tmp` wipes on reboot cannot break ownership.
- Starts the host `tmux` server with `exit-empty off` before launching the container, and sets `TMUX_NO_START_SERVER=1` (`tmux -N`) so the container can never accidentally spawn an internal tmux server.
- Automatically bind-mounts every valid non-root entry in `security.allowedFileDirs` from `config.yaml` into the container at the same path.

> Tip: Set `export TMUX_TMPDIR="$HOME/.tmux-sock"` in your shell profile (`~/.profile` / `~/.bashrc`) so host `tmux` commands talk to the same persistent socket.

Manual build & test:
```bash
docker build -t tmux-deck:latest .
docker run --rm tmux-deck:latest npm test
```

## Native Build, Run, and Test (Node.js 20+)

`npm ci --ignore-scripts` skips third-party lifecycle scripts; only `node-pty` is explicitly rebuilt:
```bash
npm ci --ignore-scripts
npm rebuild node-pty
npm run build
npm test
```

Create your configuration:
```bash
cp config.example.yaml config.yaml
chmod 600 config.yaml
```

Generate a `scrypt` password hash for `config.yaml`:
```bash
node -e "const c=require('crypto'); const s=c.randomBytes(16).toString('hex'); c.scrypt('YOUR_PASSWORD',s,64,(e,k)=>{if(e)throw e; console.log('scrypt$'+s+'$'+k.toString('hex'))})"
```

Start the server:
```bash
npm start
```

## HTTPS Exposure (Tailscale Serve or Caddy)

### Tailscale Serve (tailnet-only HTTPS)
```bash
tailscale serve --bg http://127.0.0.1:3100
```
Then add your `*.ts.net` hostname to `security.allowedHosts` and `https://<host>.ts.net` to `security.allowedOrigins` in `config.yaml`.

### systemd + Caddy
1. Install built files to `/opt/tmux-deck` and config to `/etc/tmux-deck/config.yaml` (with `dataDir: "/var/lib/tmux-deck"`).
2. Create the unprivileged `tmuxdeck` user:
   ```bash
   sudo useradd --system --home-dir /var/lib/tmux-deck --shell /sbin/nologin tmuxdeck
   ```
3. Install and enable the hardened systemd unit:
   ```bash
   sudo cp systemd/tmux-deck.service /etc/systemd/system/tmux-deck.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now tmux-deck
   ```
4. Configure Caddy with `deploy/Caddyfile` to terminate TLS on your VPN interface and reverse-proxy to `127.0.0.1:3000` (or set `TMUX_DECK_VPN_IP=<your-vpn-ip> ./docker-run.sh caddy-start` with `deploy/Caddyfile.docker`).

## Reaching via SSH Tunnel
```bash
ssh -L 3100:127.0.0.1:3100 user@server
```
Open `http://127.0.0.1:3100` (with `cookieSecure: false` in `config.yaml` only for plain HTTP localhost tunnels).

## Keyboard Shortcuts
- `Alt+1` .. `Alt+9`: Switch to tab 1–9
- `Alt+[` / `Alt+]`: Previous / next tab
- `Alt+G`: Toggle Tabs / Tile Grid view
- Double-click a tab title to rename it
- Drag dividers to resize split panes and side drawers
