# Security Architecture & Threat Model

## Scope & Trust Boundaries
`tmux-deck` exposes live interactive `tmux` sessions (often running AI coding agents and shells over confidential source code) to a single authenticated user over a company VPN.

```text
[Browser on VPN] <--(TLS / WSS)--> [Caddy on VPN IP] <--(127.0.0.1)--> [tmux-deck] <--(local socket)--> [tmux]
```

## What `tmux-deck` Can and Cannot Access
**Can access:**
- `config.yaml` (read-only configuration).
- `data/layout.json` and `data/audit.jsonl` inside `dataDir`.
- Existing `tmux` sessions belonging to the OS user running `tmux-deck`, strictly via fixed `execFile`/`pty.spawn` argument arrays:
  - `tmux list-sessions -F ...`
  - `tmux attach-session [-r] -t =<validated-name>`
  - `tmux new-session -d -s <validated-view> -t =<validated-base>` (only when `grouped=1`)
  - `tmux kill-session -t =<server-created-view>` (only for ephemeral grouped views created by that WebSocket)

**Cannot access / deliberately excluded:**
- **No arbitrary shell or command execution**: `sh -c`, string-interpolated commands, and user-supplied commands are never used.
- **No base session destruction**: closing a browser tab, losing network, or hitting idle timeout kills only the `tmux attach` PTY client (and server-owned ephemeral `-view-` session), never the underlying `tmux` session.
- **No outbound network access**: the server never imports `https`, `net`, `tls`, `dns`, or `fetch`-style clients; a unit test (`tests/no-outbound.test.ts`) fails the build/test suite if any outbound network module or CDN URL is introduced.
- **No clipboard reading**: OSC 52 read queries (`;?`) are stripped from PTY output on the server and blocked in the browser terminal handler; only OSC 52 writes to the browser clipboard are permitted.
- **No terminal content logging**: `data/audit.jsonl` records metadata only (`ts`, `event`, `user`, `ip`, `session`, `detail`), never keystrokes, terminal output, or passwords.

## Threat Mitigations
| Threat | Mitigation |
| --- | --- |
| Command injection via session name | Strict allowlist regex (`^[A-Za-z0-9._-]{1,64}$`), live existence verification against `tmux list-sessions`, exact-match `-t =NAME`, argument arrays without a shell. |
| Accidental public network exposure | Binds `127.0.0.1` by default. Startup refuses non-loopback `listen.host` unless `auth.mode` is `"local"` or `"proxy_header"`. |
| Credential brute-force / weak cookies | `scrypt` password hashes + `crypto.timingSafeEqual`, 256-bit random session IDs, `HttpOnly; Secure; SameSite=Strict` cookies, per-IP and per-user rate limiting & lockout. |
| Header spoofing on proxy auth | `X-Forwarded-User` is accepted **only** when the TCP peer is loopback (`127.0.0.1` / `::1`) and the username is in `auth.allowedUsers`. |
| CSWSH / CSRF / DNS rebinding | `Host` allowlist check on all requests & upgrades, `Origin` check on all WebSocket upgrades and state-changing HTTP methods, and per-session `X-CSRF-Token` validation. |
| XSS / supply-chain exfiltration | All JS/CSS vendored locally (`dist/web/vendor/`); strict CSP (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`); lockfile-pinned deps; `npm ci --ignore-scripts`. |
| Idle or runaway connections | Idle input timeout detaches WebSocket + PTY; `maxConcurrentPanes` caps simultaneous attached terminals. |

## Hardening Checklist
- [ ] Run `tmux-deck` as a dedicated unprivileged OS user (`tmuxdeck`) with `systemd/tmux-deck.service` (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, empty capabilities).
- [ ] Keep `listen.host: "127.0.0.1"` in `config.yaml` and terminate TLS in Caddy/nginx bound only to your VPN interface IP.
- [ ] Set `auth.mode: "local"` (with a strong `scrypt` password hash and `cookieSecure: true`) or `"proxy_header"` behind an authenticating reverse proxy.
- [ ] Restrict `security.allowedHosts` and `security.allowedOrigins` to exact hostnames/origins used over the VPN or SSH tunnel.
- [ ] Verify listening socket with `ss -tlnp` (only `127.0.0.1` exposed by Node.js).
- [ ] Restrict `config.yaml` and `data/` permissions (`chmod 0700 data`, `chmod 0600 config.yaml`).
