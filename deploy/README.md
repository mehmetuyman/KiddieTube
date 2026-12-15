# Deploying Kiddie Tube to the home server

Target: `https://kids.tinyapps.dev` on `ubuntu@192.168.0.28` (Ubuntu 24.04,
nginx, PostgreSQL 16, systemd), following the conventions of the other apps in
`/opt` (see `/opt/COMMANDS.md`). Nothing here runs automatically; each step is
done once by hand, then `deploy.sh` handles updates.

| Piece | Location on the server |
|---|---|
| Code | `/opt/kiddietube` (git clone over HTTPS), owned by the `kiddietube-build` system user (nothing runs as it) |
| Secrets | `/opt/kiddietube/.env` (from `deploy/env.example`), `root:root 600` |
| API service | `kiddietube.service` → `127.0.0.1:3007`, runs as the `kiddietube` system user |
| Web app | `/opt/kiddietube/apps/web/dist` (static, served by nginx) |
| nginx | `/etc/nginx/sites-available/kiddietube` + `snippets/kiddietube-headers.conf` + `snippets/kiddietube-cloudflare-realip.conf` |
| Database | `kiddietube` DB, owned by the ordinary `kiddietube` user |
| Deploy | `sudo /opt/kiddietube/deploy/deploy.sh [ref]` as root (from the PC: `ssh home-ops`); log `/var/log/kiddietube-deploy.log` |
| Nightly video check | `kiddietube-check.timer` → `journalctl -u kiddietube-check` |
| Pre-deploy DB backups | `/var/backups/kiddietube/` (last 5) |

## Before you start (owner)

1. **DNS:** done 2026-11-03: `kids` CNAME → `tinyapps.dev`, proxied. SSL/TLS
   mode is **Full** (the origin certificate is self-signed; "Full (strict)"
   would reject it).
2. **Email:** `tinyapps.dev` must show **Verified** in Resend (its DNS records
   are already in Cloudflare). Sign-up needs it: new accounts choose their
   password from a link sent by email.

## First-time setup

Run as an admin (`ssh home-ops`). Who owns what [security review T1]: the code
belongs to `kiddietube-build`, a system user nothing runs as (git, npm and
the build run as it, so package install scripts never run as root); `.env`
belongs to root; the service runs as `kiddietube` and can only read the code.
Neither `ubuntu` (which runs other apps) nor the service can change the code
or read the secrets.

```bash
# 1. Users and code (the repo is public: HTTPS, no key needed)
sudo useradd --system --create-home --home-dir /var/lib/kiddietube-build --shell /usr/sbin/nologin kiddietube-build
sudo useradd --system --no-create-home --shell /usr/sbin/nologin kiddietube
sudo install -d -o kiddietube-build -g kiddietube-build -m 755 /opt/kiddietube
sudo runuser -u kiddietube-build -- git clone https://github.com/mehmetuyman/KiddieTube.git /opt/kiddietube

# 2. Database: an ordinary role (the API refuses to start as a superuser,
#    because row-level security would not apply)
sudo -u postgres psql -v pw="'$(openssl rand -base64 24)'" -f /opt/kiddietube/deploy/setup-db.sql
#    -> put that same password into DATABASE_URL in .env

# 3. Secrets, root only (values with spaces or <> in double quotes, like EMAIL_FROM)
sudo install -o root -g root -m 600 /opt/kiddietube/deploy/env.example /opt/kiddietube/.env
sudo nano /opt/kiddietube/.env  # DATABASE_URL, AUTH_SECRET (openssl rand -base64 48), RESEND_API_KEY

# 4. Service + nightly video availability check (03:30; catches up after the laptop was off)
sudo cp /opt/kiddietube/deploy/kiddietube.service /opt/kiddietube/deploy/kiddietube-check.service /opt/kiddietube/deploy/kiddietube-check.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable kiddietube
sudo systemctl enable --now kiddietube-check.timer

# 5. nginx
sudo cp /opt/kiddietube/deploy/nginx/kiddietube-headers.conf /opt/kiddietube/deploy/nginx/kiddietube-cloudflare-realip.conf /etc/nginx/snippets/
sudo cp /opt/kiddietube/deploy/nginx/kiddietube.conf /etc/nginx/sites-available/kiddietube
sudo ln -s /etc/nginx/sites-available/kiddietube /etc/nginx/sites-enabled/kiddietube
sudo nginx -t && sudo systemctl reload nginx

# 6. First deploy (installs, tests, builds, migrates, starts)
sudo /opt/kiddietube/deploy/deploy.sh                              # master
sudo /opt/kiddietube/deploy/deploy.sh origin/feature/multi-family  # or a branch, to test it first
```

### Moving an existing install to this layout (once, 2026-12)

Installs from before the security review ran everything as `ubuntu`. To move
one over [security review T1]:

```bash
sudo useradd --system --create-home --home-dir /var/lib/kiddietube-build --shell /usr/sbin/nologin kiddietube-build
sudo chown -R kiddietube-build:kiddietube-build /opt/kiddietube
sudo chown root:root /opt/kiddietube/.env && sudo chmod 600 /opt/kiddietube/.env
sudo runuser -u kiddietube-build -- git -C /opt/kiddietube remote set-url origin https://github.com/mehmetuyman/KiddieTube.git
sudo chown root:root /var/log/kiddietube-deploy.log && sudo chmod 640 /var/log/kiddietube-deploy.log
sudo chown -R root:root /var/backups/kiddietube && sudo chmod 700 /var/backups/kiddietube
sudo rm /etc/sudoers.d/kiddietube   # ubuntu no longer restarts or deploys it
# The installed deploy.sh is the old one (runs as ubuntu): run the new one once from a copy
sudo runuser -u kiddietube-build -- git -C /opt/kiddietube fetch -q origin
sudo runuser -u kiddietube-build -- git -C /opt/kiddietube show <ref>:deploy/deploy.sh > /tmp/kt-deploy-once.sh
sudo bash /tmp/kt-deploy-once.sh <ref>
# then the hardened units [security review T2]
sudo cp /opt/kiddietube/deploy/kiddietube.service /opt/kiddietube/deploy/kiddietube-check.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl restart kiddietube
systemd-analyze security kiddietube | tail -1
```

## After the first deploy

1. Open `https://kids.tinyapps.dev/join`, sign up with your `ADMIN_EMAILS`
   address, open the link in the email to choose your password, sign in, then
   create your family. (Only the owner of the inbox can set the password, so
   nobody else can claim the admin address.)
2. Import the current list into **your family only** (family id: Settings
   page, or `GET /api/v1/me`):
   ```bash
   # as the service user with the service's environment (.env is root-only)
   kt() { sudo systemd-run --quiet --wait --pipe --collect --uid=kiddietube --gid=kiddietube \
     -p EnvironmentFile=/opt/kiddietube/.env -p WorkingDirectory=/opt/kiddietube/apps/api "$@"; }
   kt -E GIST_TOKEN=<token> /usr/bin/node --import tsx src/scripts/import-list.ts --family <familyId> --gist <gistId> --dry-run
   kt -E GIST_TOKEN=<token> /usr/bin/node --import tsx src/scripts/import-list.ts --family <familyId> --gist <gistId>
   ```
   (Or `--file apps/web/public/videos.json` for the bundled list.)
3. On each kid's device: open `https://kids.tinyapps.dev`, **Set up this
   device**, sign in, Kids → add the kid → **Use this device**. Install it to
   the home screen. Then set a parent PIN (Settings).
4. Backups: the nightly server backup (`/etc/cron.d/server-backup`, 20:00,
   runs `/usr/local/bin/backup.sh`) already dumps **every** database, so the
   `kiddietube` DB is included automatically. Only the secrets need adding, in
   section "2. App .env files" of `/usr/local/bin/backup.sh` (and the copy in
   `/opt/server-configs`, which is older than the live script):
   ```bash
   cp /opt/kiddietube/.env "$WORK/env/kiddietube.env"
   ```
5. Uptime Kuma: HTTP monitor on `https://kids.tinyapps.dev/api/v1/health`.
6. Copy `kiddietube.service` and the nginx files into `/opt/server-configs`
   and add Kiddie Tube to `/opt/COMMANDS.md`.

## Updating

```bash
sudo /opt/kiddietube/deploy/deploy.sh             # latest master
sudo /opt/kiddietube/deploy/deploy.sh v3.0.1      # a specific tag
```

From the PC: `ssh home-ops 'sudo /opt/kiddietube/deploy/deploy.sh <ref>'`.

## Restore

A failed deploy rolls back the **code** automatically, but not the
**database**: migrations that already ran stay applied. Migrations are
written to be backward-compatible with the previous release (add, don't
rename or drop, in the same release), so the rolled-back code keeps working.
If a migration itself is the problem, restore the dump `deploy.sh` took just
before it:

```bash
sudo systemctl stop kiddietube
sudo -u postgres pg_restore --clean --if-exists -d kiddietube /var/backups/kiddietube/pre-deploy-<when>.dump
sudo /opt/kiddietube/deploy/deploy.sh <previous tag or commit>
```

Restore as `postgres`: row-level security is FORCE'd, and PostgreSQL refuses
to load data (COPY) into such tables as the `kiddietube` role. The dump keeps
the original owners, so the tables still belong to `kiddietube` afterwards.
The nightly server backup dumps as `postgres` too, so its
`db/kiddietube.dump` restores the same way.

## Cloudflare origin hardening (owner; affects all of tinyapps.dev)

Today Cloudflare's SSL mode is **Full** and the origin uses a self-signed
certificate, so Cloudflare encrypts to the server but doesn't check *who*
answers, and anyone who finds the home IP can reach nginx directly
(skipping Cloudflare's protection). To close both [review R3-4]:

1. **Origin certificate:** Cloudflare → tinyapps.dev → SSL/TLS → Origin
   Server → *Create certificate* (hostnames `tinyapps.dev`, `*.tinyapps.dev`,
   15 years). Save it as `/etc/nginx/ssl/cf-origin.pem` and the key as
   `/etc/nginx/ssl/cf-origin.key` (`chmod 600`).
2. Point **every** server block that uses `self.crt` at the new files (the
   other apps too), `sudo nginx -t && sudo systemctl reload nginx`, check each
   site still loads.
3. Switch SSL/TLS mode to **Full (strict)**; check each site again.
4. Optional: let only Cloudflare reach port 443. `deploy/cloudflare-ufw.sh`
   prints the ufw rules from the same ranges as the real-IP snippet; review
   and run them yourself. (SSH on the LAN is unaffected.)

## Notes

- **Client IPs behind Cloudflare:** `snippets/kiddietube-cloudflare-realip.conf`
  makes `$remote_addr` the visitor (from `CF-Connecting-IP`, believed only from
  Cloudflare's ranges). nginx overwrites `X-Forwarded-For`, and the API trusts
  only `127.0.0.1` (`TRUST_PROXY`), so clients can't pick their own IP to
  dodge rate limits. Refresh the ranges from https://www.cloudflare.com/ips/
  now and then.
- **Staging:** same steps with `kiddietube-staging` (service, port 3008, DB
  `kiddietube_staging`, host `kids-staging.tinyapps.dev`).
- **Logs:** `journalctl -u kiddietube -f` (credentials are redacted).
