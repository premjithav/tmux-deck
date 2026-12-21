#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE_NAME="${TMUX_DECK_IMAGE:-tmux-deck:latest}"
CONTAINER_NAME="${TMUX_DECK_CONTAINER:-tmux-deck}"
CADDY_CONTAINER="${TMUX_DECK_CADDY_CONTAINER:-tmux-deck-caddy}"
DOCKER_NET="${TMUX_DECK_NET:-tmux-deck-net}"
HOST_BIND="${TMUX_DECK_HOST_BIND:-127.0.0.1}"
HOST_PORT="${TMUX_DECK_PORT:-3100}"
CADDY_PORT="${TMUX_DECK_CADDY_PORT:-9443}"

uid="$(id -u)"
gid="$(id -g)"
tmux_tmpdir="${TMUX_TMPDIR:-${HOME}/.tmux-sock}"
tmux_sock_dir="${tmux_tmpdir}/tmux-${uid}"

ensure_image() {
  if ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
    echo "Building Docker image $IMAGE_NAME..."
    docker build -t "$IMAGE_NAME" "$SCRIPT_DIR"
  fi
}

generate_scrypt_hash() {
  local password="$1"
  docker run --rm -i -e PASS_INPUT="$password" "$IMAGE_NAME" node -e '
    const crypto = require("crypto");
    const pw = process.env.PASS_INPUT;
    const salt = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(pw, salt, 64, (err, key) => {
      if (err) throw err;
      process.stdout.write(`scrypt$${salt}$${key.toString("hex")}`);
    });
  '
}

ensure_config() {
  if [ -f "$SCRIPT_DIR/config.yaml" ]; then
    return
  fi

  ensure_image
  local init_pass
  init_pass="$(docker run --rm "$IMAGE_NAME" node -e 'process.stdout.write(require("crypto").randomBytes(18).toString("base64url"))')"
  local hash
  hash="$(generate_scrypt_hash "$init_pass")"

  umask 077
  cat > "$SCRIPT_DIR/config.yaml" <<EOF
listen:
  host: "0.0.0.0"
  port: 3000

security:
  sessionNameRegex: "^[A-Za-z0-9._-]{1,64}$"
  allowedHosts:
    - "127.0.0.1:${HOST_PORT}"
    - "localhost:${HOST_PORT}"
    - "localhost:8443"
  allowedOrigins:
    - "http://127.0.0.1:${HOST_PORT}"
    - "http://localhost:${HOST_PORT}"
    - "https://localhost:8443"
  allowedSessionDirs:
    - "${HOME}"

auth:
  mode: "local"
  allowedUsers:
    - "admin"
  users:
    admin: "${hash}"
  proxyHeaderName: "x-forwarded-user"
  # false allows plain HTTP over SSH tunnel (ssh -L ${HOST_PORT}:127.0.0.1:${HOST_PORT} ...).
  # Set to true when terminating TLS in Caddy/nginx.
  cookieSecure: false
  sessionTtlMinutes: 480
  maxFailedAttempts: 5
  lockoutMinutes: 15

limits:
  idleTimeoutMinutes: 30
  maxConcurrentPanes: 16

dataDir: "/app/data"
EOF
  chmod 600 "$SCRIPT_DIR/config.yaml"

  echo "================================================================="
  echo "Created $SCRIPT_DIR/config.yaml with initial credentials:"
  echo "  Username: admin"
  echo "  Password: ${init_pass}"
  echo "Save this password now (or run: ./docker-run.sh passwd to change)."
  echo "================================================================="
}

cmd_build() {
  docker build -t "$IMAGE_NAME" "$SCRIPT_DIR"
}

cmd_test() {
  ensure_image
  docker run --rm "$IMAGE_NAME" npm test
}

ensure_host_tmux() {
  if ! command -v tmux >/dev/null 2>&1; then
    echo "Host tmux is not installed. Install tmux on the host before starting tmux-deck." >&2
    exit 1
  fi
  mkdir -p "$tmux_sock_dir"
  chmod 700 "$tmux_tmpdir" "$tmux_sock_dir"
  # Ensure a host tmux server exists and stays alive even with zero sessions,
  # so tmux-deck never spawns a tmux server inside the container.
  if ! TMUX_TMPDIR="$tmux_tmpdir" tmux start-server \; set-option -s exit-empty off; then
    echo "Failed to start/connect to host tmux server on ${tmux_sock_dir}/default." >&2
    exit 1
  fi
}

cmd_start() {
  ensure_image
  ensure_config
  mkdir -p "$SCRIPT_DIR/data" "$tmux_sock_dir"
  chmod 700 "$SCRIPT_DIR/data"

  if ss -tln 2>/dev/null | grep -qE ":${HOST_PORT}\b"; then
    echo "Port ${HOST_PORT} is already in use on the host. Override with: TMUX_DECK_PORT=3101 $0 start" >&2
    exit 1
  fi

  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    docker rm -f "$CONTAINER_NAME" >/dev/null
  fi

  ensure_host_tmux

  docker network inspect "$DOCKER_NET" >/dev/null 2>&1 || docker network create "$DOCKER_NET" >/dev/null

  # Mount any configured security.allowedFileDirs into the container at the same path
  local file_mount_args=()
  local file_dirs_raw=""
  file_dirs_raw="$(docker run --rm --user "${uid}:${gid}" -v "${SCRIPT_DIR}/config.yaml:/app/config.yaml:ro" "$IMAGE_NAME" node -e '
    import("node:fs").then(async ({ default: fs }) => {
      const YAML = (await import("yaml")).default;
      const cfg = YAML.parse(fs.readFileSync("/app/config.yaml", "utf8")) || {};
      const dirs = Array.isArray(cfg?.security?.allowedFileDirs) ? cfg.security.allowedFileDirs : [];
      for (const raw of dirs) {
        const d = String(raw || "").trim().replace(/\/+$/, "");
        if (d && d.startsWith("/") && d !== "/" && !d.split("/").includes("..") && !d.includes(":") && !d.includes("\n")) {
          process.stdout.write(d + "\n");
        }
      }
    });
  ' 2>/dev/null || true)"
  while IFS= read -r fdir; do
    [ -z "$fdir" ] && continue
    if [ -d "$fdir" ]; then
      file_mount_args+=(-v "${fdir}:${fdir}")
    else
      echo "Warning: allowedFileDirs entry '$fdir' does not exist on host; skipping mount." >&2
    fi
  done <<< "$file_dirs_raw"

  docker run -d \
    --name "$CONTAINER_NAME" \
    --network "$DOCKER_NET" \
    --restart unless-stopped \
    --user "${uid}:${gid}" \
    --security-opt label=disable \
    -p "${HOST_BIND}:${HOST_PORT}:3000" \
    -v "${tmux_sock_dir}:/tmp/tmux-${uid}" \
    -v "${SCRIPT_DIR}/config.yaml:/app/config.yaml:ro" \
    -v "${SCRIPT_DIR}/data:/app/data" \
    "${file_mount_args[@]}" \
    -e TMUX_TMPDIR=/tmp \
    -e TMUX_NO_START_SERVER=1 \
    -e HOME=/tmp \
    -e SHELL=/bin/sh \
    -e LANG=C.UTF-8 \
    -e LC_ALL=C.UTF-8 \
    -e TMUX_DECK_CONFIG=/app/config.yaml \
    "$IMAGE_NAME" >/dev/null

  echo "tmux-deck started in container '$CONTAINER_NAME' at http://${HOST_BIND}:${HOST_PORT}"
  echo "Host tmux socket mounted: ${tmux_sock_dir} -> /tmp/tmux-${uid}"
  if [ "${#file_mount_args[@]}" -gt 0 ]; then
    echo "File browser mounts active: $(( ${#file_mount_args[@]} / 2 )) root(s)"
  fi
}

cmd_stop() {
  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    docker rm -f "$CONTAINER_NAME" >/dev/null
    echo "Stopped and removed container '$CONTAINER_NAME'."
  else
    echo "Container '$CONTAINER_NAME' is not running."
  fi
}

cmd_logs() {
  docker logs -f "$CONTAINER_NAME"
}

cmd_status() {
  docker ps -a --filter "name=^/${CONTAINER_NAME}$"
  echo "--- Listening socket ---"
  ss -tlnp 2>/dev/null | grep -E ":${HOST_PORT}\b" || true
}

cmd_passwd() {
  ensure_image
  read -r -s -p "New password for admin: " pw1
  echo ""
  read -r -s -p "Confirm password: " pw2
  echo ""
  if [ "$pw1" != "$pw2" ] || [ -z "$pw1" ]; then
    echo "Passwords did not match or were empty." >&2
    exit 1
  fi
  local hash
  hash="$(generate_scrypt_hash "$pw1")"
  echo "Generated scrypt hash (update auth.users.admin in config.yaml and run ./docker-run.sh restart):"
  echo "  \"${hash}\""
}

cmd_caddy_start() {
  local vpn_ip="${TMUX_DECK_VPN_IP:-127.0.0.1}"
  if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    cmd_start
  fi
  mkdir -p "$SCRIPT_DIR/data/caddy-data" "$SCRIPT_DIR/data/caddy-config"
  if docker ps -a --format '{{.Names}}' | grep -qx "$CADDY_CONTAINER"; then
    docker rm -f "$CADDY_CONTAINER" >/dev/null
  fi
  docker run -d \
    --name "$CADDY_CONTAINER" \
    --network "$DOCKER_NET" \
    --restart unless-stopped \
    -p "${vpn_ip}:${CADDY_PORT}:9443" \
    -p "127.0.0.1:${CADDY_PORT}:9443" \
    -v "${SCRIPT_DIR}/deploy/Caddyfile.docker:/etc/caddy/Caddyfile:ro" \
    -v "${SCRIPT_DIR}/data/caddy-data:/data" \
    -v "${SCRIPT_DIR}/data/caddy-config:/config" \
    caddy:2-alpine >/dev/null
  echo "Caddy HTTPS proxy started on https://${vpn_ip}:${CADDY_PORT} (and https://localhost:${CADDY_PORT})"
}

cmd_caddy_stop() {
  if docker ps -a --format '{{.Names}}' | grep -qx "$CADDY_CONTAINER"; then
    docker rm -f "$CADDY_CONTAINER" >/dev/null
    echo "Stopped and removed Caddy container '$CADDY_CONTAINER'."
  else
    echo "Caddy container '$CADDY_CONTAINER' is not running."
  fi
}

case "${1:-start}" in
  start)       cmd_start ;;
  stop)        cmd_stop ;;
  restart)     cmd_stop; cmd_start ;;
  caddy-start) cmd_caddy_start ;;
  caddy-stop)  cmd_caddy_stop ;;
  build)       cmd_build ;;
  test)        cmd_test ;;
  logs)        cmd_logs ;;
  status)      cmd_status ;;
  passwd)      cmd_passwd ;;
  *)
    echo "Usage: $0 {start|stop|restart|caddy-start|caddy-stop|build|test|logs|status|passwd}" >&2
    exit 1
    ;;
esac
