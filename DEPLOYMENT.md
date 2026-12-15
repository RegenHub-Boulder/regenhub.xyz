# regenhub.xyz Deployment Guide

> For humans and agents managing the RegenHub stack on local infrastructure.

## Overview

The regenhub.xyz stack is self-hosted on RegenHub's local compute cluster and exposed publicly via Cloudflare Tunnels. No cloud provider — everything runs at the space.

**Domains:**
- `regenhub.xyz` → Next.js web app (production, via Cloudflare Tunnel)
- `site.regenhub.build` → same app, internal hostname (also works)
- `supabasekong-w8gw0wc80o80c0c8g88kk8og.regenhub.build` → Supabase API (Kong gateway)

**Repo:** `https://github.com/RegenHub-Boulder/regenhub.xyz`  
**Structure:** pnpm monorepo — `apps/web` (Next.js 15), `apps/bot` (Telegram bot), `supabase/migrations/`

---

## Infrastructure

### Machines

| Host | IP | Role |
|------|----|------|
| `regenhub-compute-1.lan` | 192.168.1.200 | Compute: Docker, Coolify, all services |
| `regenhub-compute-2.lan` | 192.168.1.201 | Agent host (OpenClaw runs here) |

Both machines must be on the RegenHub LAN (`192.168.1.x`). Compute-2 can SSH into compute-1 via `steward@regenhub-compute-1.lan` using an ed25519 key.

### Access Required

To manage deployments, you need:
- **Coolify API key** — stored in `~/.openclaw/secrets/credentials.json` → `coolify.apiKey`
- **Coolify base URL** — `http://regenhub-compute-1.lan:8000` (LAN only) or `https://admin.regenhub.build` (public)
- **Cloudflare API token** — `credentials.json` → `cloudflare.apiToken` (zone: `regenhub.build`)
- **SSH access** — `steward@regenhub-compute-1.lan` from compute-2 (ed25519 key pre-configured)
- **GitHub token** — `credentials.json` → `github.token` (regenclaw account, write access to repo)

### Key IDs

| Resource | ID/UUID |
|----------|---------|
| Coolify web app | `ew848c4os44sw0wowwk0ksk8` |
| Coolify bot app | `t84sosw40088kokwco80kksw` |
| Supabase instance | `w8gw0wc80o80c0c8g88kk8og` |
| Cloudflare zone (`regenhub.build`) | `01424a7ad7c85fcfef84033ca540da79` |
| Cloudflare account | `e94c43925ef19151277047a39e65f22d` |
| Site tunnel ID | `9afe98a9-34e0-4e56-835a-a59b31f9a61e` |

---

## Supabase (Self-Hosted)

Supabase runs as ~14 Docker containers on compute-1, managed by Coolify. The Kong gateway is the public entry point.

**Public URL:** `https://supabasekong-w8gw0wc80o80c0c8g88kk8og.regenhub.build`

### Check container health
```bash
ssh steward@regenhub-compute-1.lan \
  "sudo docker ps --filter 'name=supabase-*-w8gw0wc80o80c0c8g88kk8og' --format 'table {{.Names}}\t{{.Status}}'"
```

### Run migrations

Migrations live in `supabase/migrations/` as `NNN_name.sql`. **Merge = deploy: they apply on their own after each
web deploy.** Migration `043_schema_migrations.sql` added a `schema_migrations` ledger, so what has and hasn't been
applied is a fact you can read instead of a thing you remember. (Before it, there was no record at all — which is
how 042 got merged, deployed, and never applied.)

**Normal flow**

1. Merge. Coolify deploys the web app; the SQL ships inside the image (`apps/web/Dockerfile` copies
   `supabase/migrations/`, `scripts/migrate.mts` and `src/lib/migrations.ts`).
2. Coolify's post-deployment command runs the deploy runner in the new container:
   ```
   sudo /opt/shipper/update-route.sh ew848c4os44sw0wowwk0ksk8 regenhub-xyz.yaml 80; node --experimental-strip-types --disable-warning=ExperimentalWarning /app/apps/web/scripts/migrate.mts
   ```
   (`;`, not `&&`: the route update and the migrations don't depend on each other.) This line assumes Coolify runs
   the command inside the new container. If it runs on compute-1 itself (the route setup below passes
   `"post_deployment_command_container": "host"`), the second half must reach into the container instead:
   `sudo docker exec $(sudo docker ps -q --filter name=ew848c4os44sw0wowwk0ksk8 | head -n 1) node --experimental-strip-types --disable-warning=ExperimentalWarning /app/apps/web/scripts/migrate.mts`.
   (`docker ps` lists the newest container first, so during a rolling deploy `head -n 1` is the new one.) Either way
   the deploy log should show a `migrate: …` line. It applies every pending file
   in order, each in its own transaction with its ledger row (`applied_by` = `deploy`, or `MIGRATE_APPLIED_BY`),
   and logs one line per file. It is the same code as the MCP's `run_migration` (`applyPendingMigrations` in
   `lib/migrations.ts`; Node strips the types), under one advisory lock so two deploys or a deploy and an MCP call
   can't apply at once.
   - **Exit 0:** applied, already current (`migrate: up to date; nothing to apply.`), held, or `SUPABASE_DB_URL`
     unset (`migrate: not configured …`).
   - **Exit 1** (`migrate: FAILED: …`): a migration failed (rolled back, no ledger row; later files untouched),
     drift (a file edited after it ran; nothing applied), or no ledger table. The new code is already serving;
     fix the migration in a new PR (never edit an applied one) or apply by hand below.
3. `list_migrations()` over the MCP shows what ran, when and by whom.

Because the code goes live before its migration, a migration must work with the code already deployed, and the new
code must work before its migration runs (as every migration here already does).

**Hold.** A migration whose opening comment lines include

```sql
-- deploy: hold
```

is not applied by the runner: it logs `migrate: HELD at NNN_name.sql …` and exits 0, and every later file waits
behind it. Use it when the order is manual ("deploy the bot first", "check no relay jobs are signed, then run it").
Apply it with `run_migration("NNN_name.sql")` when ready; the next deploy (or a by-hand runner run) carries on.
The marker counts only before the first SQL statement.

**By hand.** Over the MCP:

1. `list_migrations()` — shows applied rows (filename / when / who), pending files, and any
   checksum drift.
2. `run_migration("044_whatever.sql")` — applies exactly that file, in one transaction, and writes
   the ledger row with your email as `applied_by`.

Or run the deploy runner itself, from `apps/web` in a checkout:
`SUPABASE_DB_URL=postgres://… node --experimental-strip-types scripts/migrate.mts`.

`run_migration`'s rules, deliberately: the filename is explicit (there is no "run all"); only the
**lowest-numbered pending** migration may run; an applied migration never re-runs; and a file
edited after it was applied is reported as drift and never silently reconciled.

**One-time setup (do this once, in this order)**

1. In Coolify → web app → Environment Variables, set `SUPABASE_DB_URL` to a full connection
   string for the host-exposed Postgres port on compute-1, using the `supabase_admin` role
   (it needs DDL rights that `postgres` via PgBouncer may not have):
   `postgres://supabase_admin:<password>@192.168.1.200:<exposed-port>/postgres`.
   Get the password with the "Get credentials from running container" snippet below.
2. Redeploy web. Until then `list_migrations` will honestly report *"migrations are not configured
   on this deployment"* — it never crashes and never blocks the rest of the MCP.
3. `run_migration("043_schema_migrations.sql")` — the bootstrap. Before the ledger table exists
   this is the *only* file `run_migration` will accept. It creates `schema_migrations` and seeds
   001–043 as already-applied (checksum `NULL` = baseline, applied before there was a ledger),
   including itself.
4. `list_migrations()` again to confirm: 43 applied, 0 pending.

**Fallback (MCP and the deploy runner both unavailable)**

```bash
# From compute-2 (has LAN access)
PGPASSWORD=<db-password> psql \
  -h 192.168.1.200 -p <exposed-port> \
  -U supabase_admin -d postgres \
  -1 -f supabase/migrations/044_whatever.sql
```

Or via the Supabase Studio UI at `https://supabase-studio-w8gw0wc80o80c0c8g88kk8og.regenhub.build`.

If you apply one by hand, **record it** with the file's sha256 (`sha256sum supabase/migrations/044_whatever.sql`) so
the ledger stays true and drift stays checkable (a NULL checksum is never compared):
```sql
insert into schema_migrations (filename, checksum, applied_by)
values ('044_whatever.sql', '<sha256>', 'manual');
```

### Get credentials from running container
```bash
ssh steward@regenhub-compute-1.lan \
  "sudo docker inspect supabase-studio-w8gw0wc80o80c0c8g88kk8og \
   -f '{{range .Config.Env}}{{println .}}{{end}}'" | grep -E "ANON_KEY|SERVICE_ROLE|POSTGRES_PASSWORD"
```

### Configure SMTP (email)
Set these env vars on the Supabase auth container in Coolify (`supabase-auth-w8gw0wc80o80c0c8g88kk8og`):
```
GOTRUE_SMTP_HOST=smtp.resend.com
GOTRUE_SMTP_PORT=587
GOTRUE_SMTP_USER=resend
GOTRUE_SMTP_PASS=<resend-api-key>
GOTRUE_SMTP_ADMIN_EMAIL=noreply@regenhub.xyz
GOTRUE_SMTP_SENDER_NAME=RegenHub
```
Recommended provider: [Resend](https://resend.com) — 3,000 free emails/month. Verify the sending domain in the Resend dashboard and add the DNS TXT record to the `regenhub.xyz` Cloudflare zone.

---

## Backups & Recovery

> **Status (2026-05-01):** No automated backups exist. The Apr 27 incident (#38) recovered cleanly only because the Docker volumes survived a host reboot. If a volume is lost — disk failure, accidental `docker volume rm`, a botched `docker compose down -v` — there is currently no way to recover the data. Setting up a weekly `pg_dump` to an off-host location is the single highest-leverage operational win for this stack and is recommended below.

### What holds state

The Supabase instance ID is `w8gw0wc80o80c0c8g88kk8og` (used as a suffix on every container and volume name). The stack runs ~14 containers but only a handful hold persistent data:

| Volume | What's in it | Recovery cost if lost |
|---|---|---|
| `w8gw0wc80o80c0c8g88kk8og_supabase-db-data` | Postgres data directory (members, day codes, applications, free-day claims, access logs, auth users) | **Total** — every member record, every code ever issued, every login. No way to rebuild without a backup. |
| `w8gw0wc80o80c0c8g88kk8og_supabase-db-config` | Postgres config (`postgresql.conf`, `pg_hba.conf`) | Low — recreatable from the Supabase image defaults. |
| `w8gw0wc80o80c0c8g88kk8og_supabase-storage` | Supabase Storage bucket files | Currently unused — `members.profile_photo_url` is a free-text URL column, no uploads land in Storage. Safe to ignore for now; revisit when uploads are added. |
| `/data/coolify/services/w8gw0wc80o80c0c8g88kk8og/.env` | Service env (anon key, service-role key, JWT secret, Postgres password, etc.) | High — without these, the surviving DB is unreachable. Coolify's DB is the source of truth, but env drift between Coolify and this on-disk file caused the Kong-key half of #38. |
| `/data/coolify/services/w8gw0wc80o80c0c8g88kk8og/docker-compose.yaml` | Generated compose file | Low — Coolify regenerates it. |

List the live volumes:
```bash
ssh steward@regenhub-compute-1.lan \
  "sudo docker volume ls --filter name=w8gw0wc80o80c0c8g88kk8og"
```

### Recommended backup strategy

Until something better is in place, do **at least** one of these. (A) is highest-leverage and cheapest:

**(A) Weekly `pg_dump` to off-host storage.** A logical dump is portable across Postgres versions, small (~tens of MB compressed for this dataset), and restores cleanly into a fresh container. Suggested cadence: weekly via cron on compute-1, retain the last 8 dumps.

```bash
# Example cron entry on compute-1 (steward crontab):
# Sunday 03:00 — dump, gzip, push off-host, prune local copies
0 3 * * 0 /home/steward/backup-supabase.sh
```

The script (sketch — needs to be written and tested):
```bash
#!/usr/bin/env bash
set -euo pipefail
INSTANCE=w8gw0wc80o80c0c8g88kk8og
TS=$(date +%Y%m%d-%H%M%S)
OUT=/var/backups/supabase/${INSTANCE}-${TS}.sql.gz
mkdir -p /var/backups/supabase
sudo docker exec supabase-db-${INSTANCE} \
  pg_dump -U supabase_admin -d postgres --no-owner --clean --if-exists \
  | gzip > "$OUT"
# Off-host: rsync to a separate box, S3-compatible bucket, or compute-2
rsync -a "$OUT" steward@regenhub-compute-2.lan:/srv/backups/supabase/
# Prune: keep last 8 weekly dumps locally
ls -1t /var/backups/supabase/*.sql.gz | tail -n +9 | xargs -r rm
```

**(B) Volume snapshots.** Lower priority than (A) — `docker run --rm -v <vol>:/v -v $(pwd):/out alpine tar czf /out/<vol>-<ts>.tar.gz -C /v .` produces a tarball of the raw data directory. Restore is `tar xzf` into a fresh empty volume. Snapshot from a stopped or pause-and-checkpoint Postgres for consistency, or accept a slightly inconsistent snapshot and hope the WAL replays cleanly. `pg_dump` is more robust.

**(C) Off-site copy.** Whatever path you pick for (A) or (B), a copy should leave the building. Compute-2 on the same LAN survives compute-1 failure but not site-wide events (fire, theft, internet loss). A weekly push to S3 / B2 / a remote VPS via `rclone` or `restic` is the gold standard.

### Verifying a backup actually restores

A backup that hasn't been restored is a hope, not a backup. Once a dump cadence is in place, restore the latest dump into a throwaway Postgres container and confirm the row counts match prod, at least quarterly:

```bash
# On any Linux box with Docker
gunzip -c <dump>.sql.gz | docker exec -i <test-pg-container> psql -U postgres -d test_restore
docker exec <test-pg-container> psql -U postgres -d test_restore -c "SELECT count(*) FROM members;"
```

### Recovery: DB container missing, volumes survive

This is the failure mode hit on 2026-04-27 (#38). The host rebooted, every Supabase service came back **except** `supabase-db-w8gw0wc80o80c0c8g88kk8og`, which was missing entirely from `docker ps -a`. Auth/storage/supavisor crash-looped trying to reach a database that wasn't there.

The trap: don't use Coolify's UI "Start" or "Redeploy" — those regenerate `SERVICE_PASSWORD_*` values, and the existing data volume's password won't match. Instead, recreate **only the db service** using the existing compose file and on-disk env:

```bash
ssh steward@regenhub-compute-1.lan
cd /data/coolify/services/w8gw0wc80o80c0c8g88kk8og
sudo docker compose up -d --no-deps supabase-db
```

`--no-deps` is the important flag — it stops compose from also touching `supabase-auth`, `supabase-kong`, etc. The auth/storage/supavisor/analytics containers that were crash-looping will reconnect within ~30 seconds once Postgres is reachable.

Verify:
```bash
sudo docker ps --filter name=supabase-db-w8gw0wc80o80c0c8g88kk8og
sudo docker exec supabase-db-w8gw0wc80o80c0c8g88kk8og pg_isready -U supabase_admin
```

If a migration was pending when the outage hit, apply it directly with `psql` (Studio UI may also be unreachable until Kong recovers — see next section):
```bash
sudo docker exec supabase-db-w8gw0wc80o80c0c8g88kk8og \
  psql -U supabase_admin -d postgres -f - < supabase/migrations/0XX_whatever.sql
```
Then record it in the ledger with its sha256 (see "Run migrations") so the next deploy doesn't run it again.

### Recovery: Kong consumer keys stale (`Invalid authentication credentials`)

Symptom: every API call from the web app gets `401 Invalid authentication credentials` even though the anon key in `apps/web/.env.production` is the same one that worked yesterday.

Cause: Kong's `kong.yml` substitutes `$SUPABASE_ANON_KEY` and `$SUPABASE_SERVICE_KEY` from `/data/coolify/services/<id>/.env` at container startup. These env values can drift from the live `JWT_SECRET` used by auth/postgrest/db — usually because Coolify regenerated them but the JWT secret wasn't rotated in lockstep. Web's anon key (signed with the live secret) is correct; Kong's stored copy (signed with an older secret) is stale → Kong rejects everything.

**Verify which key is stale.** For each candidate JWT, recompute the signature against the live `JWT_SECRET` (read from the running auth container env) and compare to the JWT's signature segment:

```bash
# Get live JWT_SECRET
ssh steward@regenhub-compute-1.lan \
  "sudo docker inspect supabase-auth-w8gw0wc80o80c0c8g88kk8og \
   --format '{{range .Config.Env}}{{println .}}{{end}}'" \
  | grep '^GOTRUE_JWT_SECRET=' | cut -d= -f2-

# Recompute signature for a candidate JWT (header.payload portion)
HP='eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJzdXBhYmFzZSIsImlhdCI6...'
SECRET='<the JWT_SECRET above>'
printf '%s' "$HP" | openssl dgst -sha256 -hmac "$SECRET" -binary \
  | openssl base64 -A | tr -d '=' | tr '/+' '_-'
```

Compare to the JWT's third segment (everything after the final dot). Match = good; mismatch = stale.

**Fix.** Patch the stale key(s) in `.env` and restart only Kong:

```bash
ssh steward@regenhub-compute-1.lan
cd /data/coolify/services/w8gw0wc80o80c0c8g88kk8og
sudo cp .env .env.bak.$(date +%s)
# Edit: set SERVICE_SUPABASEANON_KEY and/or SERVICE_SUPABASESERVICE_KEY
# to JWTs that verify against the live JWT_SECRET. The web app's
# NEXT_PUBLIC_SUPABASE_ANON_KEY (in apps/web/.env.production) is the
# canonical anon key.
sudo nano .env
sudo docker compose up -d --no-deps supabase-kong
```

Smoke-test:
```bash
ANON='<the now-correct anon key>'
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
  https://supabasekong-w8gw0wc80o80c0c8g88kk8og.regenhub.build/auth/v1/settings
# Expect: 200
```

**Make it durable.** The `.env` patch lives only on disk — Coolify's UI/DB is the source of truth and a future Coolify-driven service redeploy will overwrite the file. Update the same env vars in the Coolify UI for the `regenhub-supabase` service so the next redeploy doesn't reintroduce stale keys.

### Recovery: total volume loss (the one we don't have a story for)

If the Postgres data volume is destroyed and there's no backup, the data is gone. Members would need to re-register, applications re-submit, day-pass balances re-credit by hand against payment-receipt records. Avoid by implementing the backup strategy above; this entry exists to make the consequence visible, not because there's a procedure.

If a backup exists, restore looks like:

```bash
# 1. Stop dependents so nothing writes during restore
sudo docker compose stop supabase-auth supabase-rest supabase-storage supabase-supavisor supabase-realtime

# 2. Drop the broken volume and let compose recreate it empty
sudo docker compose rm -f supabase-db
sudo docker volume rm w8gw0wc80o80c0c8g88kk8og_supabase-db-data
sudo docker compose up -d --no-deps supabase-db

# 3. Wait until Postgres is ready, then load the dump
sudo docker exec -i supabase-db-w8gw0wc80o80c0c8g88kk8og \
  psql -U supabase_admin -d postgres < <(gunzip -c /path/to/dump.sql.gz)

# 4. Bring everything else back
sudo docker compose up -d
```

Test this path against a non-prod instance before you need it for real.

---

## Web App (Next.js)

Deployed via Coolify as a Dockerfile build (not Nixpacks).

### Monorepo structure note
This is a pnpm monorepo. Next.js `output: "standalone"` nests the output under the monorepo path:
- `server.js` → `apps/web/apps/web/server.js` (double-nested)
- Static assets → `apps/web/apps/web/.next/static/`

The `apps/web/Dockerfile` handles this correctly — don't change the `CMD` or `COPY` paths without checking.

### Environment variables
`NEXT_PUBLIC_*` variables are **baked at build time**. Changing them requires a rebuild+redeploy.

| Variable | Value |
|----------|-------|
| `NEXT_PUBLIC_SUPABASE_URL` | `https://supabasekong-w8gw0wc80o80c0c8g88kk8og.regenhub.build` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Get from Supabase container (see above) |

### Deploy / Redeploy
```bash
COOLIFY_TOKEN="<from credentials.json>"
COOLIFY_URL="https://admin.regenhub.build"
APP_ID="ew848c4os44sw0wowwk0ksk8"

# Trigger rebuild + deploy
curl -X GET "$COOLIFY_URL/api/v1/deploy?uuid=$APP_ID&force=true" \
  -H "Authorization: Bearer $COOLIFY_TOKEN"
```

### Watch deployment logs
```bash
DEP_UUID="<deployment_uuid from above response>"
curl "$COOLIFY_URL/api/v1/deployments/$DEP_UUID" \
  -H "Authorization: Bearer $COOLIFY_TOKEN" | jq '.status'
```

### GitHub autodeploy
To trigger deploys on push, add a GitHub webhook to the repo:
- **Payload URL:** `https://admin.regenhub.build/webhooks/deploy/<webhook-secret>`
- **Content type:** `application/json`
- **Events:** Just the push event

Get the webhook URL from Coolify UI → app → Webhooks tab.

---

## Networking: Cloudflare Tunnels + Traefik

### How it works
```
Browser → Cloudflare Edge → Cloudflare Tunnel (cloudflared on compute-1)
  → Traefik (port 80/443 on compute-1)
  → Docker container (via static route or Docker label)
```

### Known issue: Traefik + Docker Engine 29.2
Docker Engine 29.2 raised the minimum API version to 1.44. Traefik v3.1 requests v1.24 — **Docker-based service discovery is broken** for new containers. Existing containers still work.

**Workaround:** Write a static Traefik route file:
```bash
ssh steward@regenhub-compute-1.lan "sudo tee /data/coolify/proxy/dynamic/<appname>.yaml" << 'EOF'
http:
  routers:
    myapp-https:
      rule: "Host(`myapp.regenhub.build`)"
      entryPoints: [https]
      service: myapp
      tls:
        certResolver: letsencrypt
    myapp-http:
      rule: "Host(`myapp.regenhub.build`)"
      entryPoints: [http]
      service: myapp
  services:
    myapp:
      loadBalancer:
        servers:
          - url: "http://<container-docker-ip>:<port>"
EOF
```

Get the container's Docker network IP:
```bash
ssh steward@regenhub-compute-1.lan \
  "sudo docker inspect <container-name> --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'"
```

Traefik watches `/data/coolify/proxy/dynamic/` and picks up changes live — no restart needed.

### Add a new tunnel
```bash
ssh steward@regenhub-compute-1.lan "sudo /opt/shipper/tunnel.sh create <name> <local-port>"
# Creates: https://<name>.regenhub.build → localhost:<local-port>
```

If the service doesn't have a host port (Docker-only network), either:
1. Add a static Traefik route (route to Docker network IP) + point tunnel to port 80 (Traefik)
2. Use `socat` to forward a localhost port to the Docker network IP

### Add hostname to existing tunnel
To route a new hostname through the same tunnel as `site.regenhub.build`:
1. Add a DNS CNAME in Cloudflare → `48f43c33-153d-4105-aa0e-f214f8c58961.cfargotunnel.com` (proxied)
2. Update the tunnel ingress config via CF API to include the new hostname
3. Restart the tunnel service: `sudo systemctl restart shipper-tunnel-site.service`
4. Add a Traefik static route for the new hostname

### List active tunnels
```bash
ssh steward@regenhub-compute-1.lan "sudo /opt/shipper/tunnel.sh list"
```

---

## Telegram Bot

The bot (`apps/bot`) is **Coolify-managed** since 2026-04-28 (migrated off bare-metal `docker run`). It runs as a normal Coolify application alongside the web app, with env vars stored durably in Coolify's DB.

**Coolify app UUID:** `t84sosw40088kokwco80kksw` (`regenhub-bot`, build_pack: dockerfile, dockerfile: `/apps/bot/Dockerfile`, port: 3000)

### Redeploy / rebuild

```bash
COOLIFY_TOKEN="<from credentials.json>"
curl -X GET "http://192.168.1.200:8000/api/v1/deploy?uuid=t84sosw40088kokwco80kksw&force=true" \
  -H "Authorization: Bearer $COOLIFY_TOKEN"
```

Or via the Coolify UI — same workflow as the web app. Deploys take ~45s (Dockerfile build).

### Health check

The bot exposes `GET /health` on port 3000 returning `200 {"ok":true,"ts":...}`. Used by Coolify/Traefik to consider the container healthy. The actual bot work (Telegram polling, scheduler) runs in parallel — `/health` doesn't represent Telegram connectivity, just process liveness.

### Required env vars (set in Coolify UI for `t84sosw40088kokwco80kksw`)

| Variable | Source / Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | BotFather → `/mybots` → API Token |
| `SUPABASE_URL` | `https://supabasekong-w8gw0wc80o80c0c8g88kk8og.regenhub.build` |
| `SUPABASE_SERVICE_ROLE_KEY` | From running Supabase auth container env (`SERVICE_PASSWORD_JWT`-signed JWT for `service_role`) |
| `HA_URL` | `http://192.168.1.141:8123/api` (direct IP — `homeassistant.lan` does not resolve) |
| `HA_TOKEN` | Long-lived HA access token |
| `HA_LOCK_ENTITIES` | `lock.front_door_lock,lock.back_door_lock` |
| `GUEST_WIFI_NAME` / `GUEST_WIFI_PASSWORD` | The guest network (never in git; same values as web). The free-day approval the chat card sends puts them under "When you arrive"; unset = left out. |
| `EMAIL_PROVIDER` | `resend` (default) or `ses`, the same as web (T-651). With `ses`: `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY`, `AWS_SES_REGION` (`us-east-2`), `AWS_SES_CONFIGURATION_SET` (`ses-bounces-regenhub_xyz`). See "Email: Amazon SES" below. |
| `TIMEZONE` | `America/Denver` |
| `HEALTH_PORT` | `3000` (default; only set to override) |

Get `SUPABASE_SERVICE_ROLE_KEY` from the running Supabase container if needed:
```bash
sudo docker inspect supabase-analytics-w8gw0wc80o80c0c8g88kk8og \
  --format '{{range .Config.Env}}{{println .}}{{end}}' | grep SERVICE_ROLE
```
Verify the JWT signature matches the live `JWT_SECRET` (see #38 appendix) — Kong will reject keys signed with a stale secret.

### Legacy bare-metal fallback (deprecated)

A `rebuild-bot.sh` script exists at `/home/steward/rebuild-bot.sh` on compute-1 from the bare-metal era. It is **deprecated** and should not be used in normal operation — Coolify is now the source of truth. Kept on disk only as an emergency fallback if Coolify itself is unhealthy and the bot needs to come back up via a hand-rolled `docker run`.

---

## Common Operations

### Check what's running
```bash
ssh steward@regenhub-compute-1.lan "sudo docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' | grep -v supabase"
```

### View app logs
```bash
ssh steward@regenhub-compute-1.lan "sudo docker logs ew848c4os44sw0wowwk0ksk8-<suffix> --tail 50"
# Get current container name first:
ssh steward@regenhub-compute-1.lan "sudo docker ps --format '{{.Names}}' | grep ew848c"
```

### Access Coolify dashboard
- Local: `http://regenhub-compute-1.lan:8000`
- Public: `https://admin.regenhub.build`

### Access Supabase Studio
- `https://supabase-studio-w8gw0wc80o80c0c8g88kk8og.regenhub.build`

---

## DNS Flip (regenhub.xyz → site.regenhub.build)

The `regenhub.xyz` domain is managed in a separate Cloudflare account (not the `regenhub.build` account). Whoever controls that zone needs to:

1. Change the A records from GitHub Pages IPs (`185.199.x.x`) to Cloudflare Tunnel:
   - Remove existing A records for `@` and `www`
   - Add CNAME: `@` → `48f43c33-153d-4105-aa0e-f214f8c58961.cfargotunnel.com` (proxied)
   - Add CNAME: `www` → same
2. Update tunnel ingress to accept `regenhub.xyz` and `www.regenhub.xyz`
3. Add Traefik static routes for both hostnames

---

*Last updated: 2026-03-11*

---

## Post-Deploy Route Update (automated)

Every Coolify redeploy creates a new container with a new Docker IP. A post-deploy hook handles this automatically.

**Script:** `/opt/shipper/update-route.sh` on compute-1  
**Coolify config:** set as `post_deployment_command` on the web app (already configured). On the web app the same
command also runs the migrations, after the route update: see "Run migrations" for the full line.

To set it up on a new app:
```bash
# 1. Script usage
ssh steward@regenhub-compute-1.lan "sudo /opt/shipper/update-route.sh <coolify-name-label> <route-file.yaml> <port>"

# 2. Register with Coolify
curl -X PATCH "$COOLIFY_URL/api/v1/applications/<app-uuid>" \
  -H "Authorization: Bearer $COOLIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"post_deployment_command": "sudo /opt/shipper/update-route.sh <name> <route.yaml> <port>", "post_deployment_command_container": "host"}'
```

**Note on Traefik + Docker Engine 29.2:** Docker's label-based auto-discovery is broken (Traefik v3.x sends API v1.24, Docker 29.2 requires min v1.44). The fix requires upgrading Docker Engine to a version with a lower minimum, or waiting for Coolify to ship a Traefik version that negotiates API version correctly. Until then, static route files + the update script are the workaround.

## Door-code writer lease

Every door-code change (member PINs, guest and free-day codes, clears, the bot's expiry sweep) runs under one writer
row, `lock_slot_writer` (migrations 053/054). Since migration `070_lock_writer_lease.sql` it is a **lease**: a live
writer renews `renewed_at` every 20 s (`withLockWriter`, packages/shared/src/lockSlotSafety.ts), and the next
`acquire_lock_writer` takes over a row silent for more than 2 minutes (`lock_writer_lease_seconds()`; the slowest HA set
or clear with every retry is about 80 s). Each takeover writes an `admin_actions` row `lock_writer_taken_over` (the
stale holder, its times, the quarantined slots then). A takeover never touches `lock_slot_quarantine` (a slot the dead
writer was setting or clearing stays quarantined), starts the new holder with empty `cleared_slots`, and the dead token
fails `check_lock_writer`, which every HA attempt asks first, so a writer that wakes after a takeover can't reach a lock.
The residual risk is a process frozen for over 2 minutes between that check and its HTTP call to HA.

A writer that can't start within 10 s answers "Another door-code change is running; try again in a minute." Busy
acquires and changes that broke part-way are recorded (`admin_actions` `lock_writer_failed`); the admin home's
"Waiting on you" counts the last day's, and Door → Lock Sync lists them and shows a stuck writer (who, since when).

**Deploy order:** deploy web and bot (rebuild the shared package first), then `run_migration("070_lock_writer_lease.sql")`.
Before 070 runs, the code works as under 054: renewing and recording fail quietly, nothing takes over, and Lock Sync
says a stuck writer needs the recovery below.

### Stuck writer before 070

Only before migration 070 runs (after it, the next door-code change takes a dead writer over by itself): stop every
PIN writer (web and bot), check the holder can't resume, then delete **only** the writer row:

```sql
delete from public.lock_slot_writer where id = 1;
```

Never delete `lock_slot_quarantine` rows to make slots free. Use **Clear** on Door → Lock Sync: it clears the chosen
slots one at a time under one writer, and releases a slot only when every configured door confirms; an offline or
failed door keeps the slot held.

## Email: Amazon SES (T-651)

SES (account `345591318504`, `us-east-2`) is set up: production access, verified identity `regenhub.xyz` with DKIM,
MAIL FROM `mail.regenhub.xyz`, HTTPS tracking domain `t.regenhub.xyz`, configuration set `ses-bounces-regenhub_xyz`
publishing events to the SNS topic `arn:aws:sns:us-east-2:345591318504:ses-bounces-regenhub_xyz`. The code is merged
with `resend` still the default, so nothing changes until the env vars below are set.

**Cutover, in order** (needs Aaron's go-ahead: it is a production change):
1. Deploy web (migration `077_email_events.sql` applies after the deploy). Check `list_migrations()` shows it applied.
2. Web app env in Coolify: `AWS_SES_SNS_TOPIC_ARN=arn:aws:sns:us-east-2:345591318504:ses-bounces-regenhub_xyz`. Redeploy.
3. Subscribe the webhook (an AWS admin, from any machine with the AWS CLI):
   ```bash
   aws sns subscribe --region us-east-2 \
     --topic-arn arn:aws:sns:us-east-2:345591318504:ses-bounces-regenhub_xyz \
     --protocol https --notification-endpoint https://regenhub.xyz/api/webhooks/ses-sns
   ```
   The route verifies the signed SubscriptionConfirmation and confirms it itself. Then give the subscription a long
   retry policy, so an event refused while the webhook was busy or down (503) is retried for about half an hour, not
   lost (AWS caps a policy at an hour in all; if it refuses these numbers, lower `numRetries`):
   ```bash
   aws sns set-subscription-attributes --region us-east-2 --subscription-arn <the endpoint's SubscriptionArn> \
     --attribute-name DeliveryPolicy --attribute-value \
     '{"healthyRetryPolicy":{"numRetries":15,"numNoDelayRetries":0,"minDelayTarget":20,"maxDelayTarget":240,"numMinDelayRetries":0,"numMaxDelayRetries":0,"backoffFunction":"linear"}}'
   ```
   Check with `aws sns list-subscriptions-by-topic --region us-east-2 --topic-arn …`: the endpoint's SubscriptionArn is a real ARN,
   not `PendingConfirmation`. The web log says `[ses-sns] subscription confirmed`.
4. The configuration set's event destination should publish Send, Delivery, Delivery Delay, Open, Click, Bounce,
   Complaint, Reject and Rendering Failure to that topic (check in the SES console → Configuration sets → Event destinations).
5. Web and bot env in Coolify: `EMAIL_PROVIDER=ses`, `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY` (an IAM key
   with `ses:SendEmail` only), `AWS_SES_REGION=us-east-2`, `AWS_SES_CONFIGURATION_SET=ses-bounces-regenhub_xyz`, and
   `EMAIL_FROM` on the verified domain (e.g. `RegenHub <hello@regenhub.xyz>`). Redeploy both.
6. Send one email to yourself (e.g. a newsletter preview from `/admin/mail`), then open `/admin/mail?tab=analytics`:
   it shows as sent, and as delivered once SES reports it.

**Rollback:** set `EMAIL_PROVIDER=resend` on both apps and redeploy. The events and suppressions tables stay.

**What changes with SES:** SES takes no idempotency key, so a send whose outcome was unclear (a timeout or 5xx) is
never sent again automatically: a newsletter row goes to `needs_review`, a night follow-up stays "not confirmed".
Analytics shows totals, not one address, so check a held row by SQL (psql on compute-1, read-only):
```sql
select s.email, s.last_error, e.event_type, e.occurred_at
  from newsletter_sends s
  left join email_events e on e.recipient_email = s.email and e.kind = 'newsletter'
                          and e.occurred_at between s.first_attempt_at - interval '1 minute'
                                                and s.dispatched_at + interval '3 days'
                          and not exists (select 1 from newsletter_sends o
                                           where o.resend_id = e.provider_id and o.id <> s.id)
 where s.issue_id = <issue id> and s.status = 'needs_review'
 order by s.email, e.occurred_at;
```
The window covers every attempt of the row and SES's retries after it (from its first to three days after its last,
`dispatched_at`); an event whose SES message id belongs to another row (another issue to the same address) is left out. Every newsletter we send through SES is tagged `kind = newsletter`; untagged events are other mail. Any `send`, `delivery` or `delivery_delay` event means SES took it: don't resend (mark
the row `sent` once a `delivery` shows; SES may retry a greylisted message for hours). No event means it didn't go **only if the webhook was receiving events then** (other rows of that
issue have events, and no 503s from `/api/webhooks/ses-sns` in the web log that hour); then Retry it.
If in doubt, skip it: a missed newsletter is better than a duplicate. Since migration 082 (T-660) the studio on
`/admin/mail` shows held rows in **Delivery needs review** with **Skip (mark done)** and **Retry send** (with a confirm);
both go through `POST /api/admin/newsletter/recover` and are audited (`newsletter_sends_skipped` / `_retried`). A
`sending` row stuck over 15 minutes after it was dispatched is skip-only (it may still be in flight); the next Send
moves it to `needs_review`. Before 082 runs, the buttons answer "needs migration 082" and sending works as before. A hard bounce or spam complaint puts the
address on `email_suppressions`: the newsletter, group messages, notes after a night, nudges and digests skip it;
sign-in links, receipts, billing and approvals still go. "Mail again" on the Analytics tab removes one (audited).
SES keeps its own account-level suppression list too.

**Known limits with SES (follow-ups):** until migration 082 runs, 055's newsletter claim still moves any row first
tried more than 23 hours ago to `needs_review` ("Provider idempotency window expired"), a Resend rule; with SES a row
the daily quota sent back to `pending` and resumed the next day lands there too, though it never went. 082 keeps that
rule for Resend only. The
night follow-ups' preview doesn't know about suppressions yet (`night_followup_hold`), so a suppressed guest shows as
getting a note and is held only at Send.

**Supabase auth mail (GoTrue SMTP)** is separate and still Resend ("Configure SMTP" above). To move it: SES SMTP
credentials (`email-smtp.us-east-2.amazonaws.com`, port 587, an SMTP user from the SES console), set on the
Supabase auth container. Not part of this change.

## The hub wall (`/wall`, T-663)

`/wall` shows who is in the hub right now and what they're working on, the next nights, and a QR code for a free
day. It never opens to the public internet: it renders only for a signed-in hub member (in standing, co-op or
admin), or for the screen in the hub with the wall token in its URL.

| Variable | Where | Notes |
|----------|-------|-------|
| `HUB_WALL_TOKEN` | Web (runtime) | **Secret.** A long random string (`openssl rand -hex 24`); Coolify only, never committed. The screen opens `https://regenhub.xyz/wall?k=<token>` and stays signed out. Compared timing-safely (`lib/wallAccess.ts`). Unset = only signed-in members see the wall; a signed-out visitor, with or without a `k`, is sent to `/auth/login`. |

**Set up the screen:** set `HUB_WALL_TOKEN` in Coolify, redeploy web, open the URL above full screen on the wall
tablet or monitor. It re-reads once a minute. **Rotate** by changing the value and redeploying; the old URL stops
working at once. The page sends no referrer, so the token doesn't leak to the sites its links open.

Migration `080_hub_presence.sql` adds `members.show_on_hub_wall` (off for everyone) and `hub_checkins`. It's additive
and applies after the web deploy like any other; until then the portal's check-in strip is hidden and the wall says
"Check-ins start soon."
