# Deploy — home server behind Cloudflare Tunnel

Reference deployment: a zero-dependency Node.js app (static `dist/` + JSON API
+ SSE + SQLite in `data/`). It listens on loopback so the origin is never
directly exposed; Cloudflare Tunnel provides TLS + DNS.

Written for a Linux host with `cloudflared` + systemd **user** units —
the pattern ports to any such machine (tested on a home server).

## Layout per case

```
~/projects/<case-slug>/          # git clone or rsync target of this repo
  app/                           # code (this repo's contents)
  data/site.db                   # created on first run — NEVER commit
  data/uploads/                  # evidence photos
~/.config/systemd/user/<case-slug>.service
~/backups/scheduled/             # nightly encrypted DB+uploads snapshots
```

Each case gets: its own directory, port, systemd unit, subdomain, tunnel
hostname route, and database. Cases never share data.

## One-time host setup

```bash
# Node 22.5+ required (node:sqlite). User-local install is fine:
mkdir -p ~/.local/node && curl -fsSL https://nodejs.org/dist/v24.x/node-v24.x-linux-x64.tar.xz | tar -xJ -C ~/.local/node --strip-components=1

# cloudflared — usually already present as a system service (token-managed)
systemctl status cloudflared
```

## systemd user unit

`~/.config/systemd/user/<case-slug>.service`:

```ini
[Unit]
Description=<Case Name> search coordination
After=network.target

[Service]
WorkingDirectory=%h/projects/<case-slug>/app
ExecStart=%h/.local/node/bin/node server.js
Environment=PORT=38xxx
Environment=HOST=127.0.0.1
Environment=MPA_DB_PATH=%h/projects/<case-slug>/app/data/site.db
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now <case-slug>.service
loginctl enable-linger bs   # keep it running after logout (once per host)
```

## Cloudflare Tunnel route

Cloudflare dashboard → Zero Trust → Networks → Tunnels → your tunnel →
**Public Hostname**: `<case>.yourdomain.com` → `http://127.0.0.1:<port>`,
path `/`. DNS + certificate are automatic.

## Update / redeploy

```bash
# from the dev machine, inside this repo
rsync -az --delete --exclude 'data/' --exclude 'node_modules/' \
  ./ <user>@<host>:projects/<case-slug>/app/
ssh <user>@<host> "systemctl --user restart <case-slug>.service"
```

Static assets are served with short cache lifetimes; hard-refresh
(`Ctrl+Shift+R`) after UI changes.

## Backups

Nightly encrypted snapshots of DB + uploads via a systemd timer on the host
(see the backup unit pattern below). On-demand
full backups are also available to admin in the UI: Security panel →
"Download backup now".
