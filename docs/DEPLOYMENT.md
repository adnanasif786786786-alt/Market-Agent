# Deployment

MarketMind needs **five long-running processes**: PostgreSQL, Redis, the API, a Celery worker and Celery beat
(plus a one-off `migrate` step). It is one Docker image with roles: `api | worker | beat | migrate | all`.

> Free hosting tiers usually sleep idle services, cap hours, or restart without notice. They do **not** provide
> 24/7 monitoring. Use a paid always-on plan for the worker and beat, and configure an external uptime check.

## Option A — single VPS with Docker Compose (recommended: DigitalOcean, Hetzner, Lightsail, any VM)

1. Ubuntu 22.04+/24.04, 2 vCPU / 4 GB RAM minimum. Install Docker Engine + compose plugin.
2. `git clone …/marketmind && cd marketmind && cp .env.example .env` and fill it in.
3. `docker compose up -d --build` — `migrate` runs `alembic upgrade head` and exits; `api`, `worker`, `beat` start
   with `restart: unless-stopped` (they restart after crashes and reboots).
4. HTTPS: point a DNS A record at the server, then
   ```bash
   mkdir -p nginx/certs nginx/acme && sed -i 's/marketmind.example.com/your.domain/g' nginx/nginx.conf
   sudo certbot certonly --webroot -w ./nginx/acme -d your.domain   # first time: use --standalone before nginx runs
   sudo cp /etc/letsencrypt/live/your.domain/{fullchain,privkey}.pem nginx/certs/
   docker compose --profile proxy up -d
   ```
   Renew via cron (`certbot renew --deploy-hook "docker compose --profile proxy restart nginx"`).
5. Firewall: allow 22, 80, 443 only (the API binds to 127.0.0.1:8000).
6. Backups: see [BACKUP.md](BACKUP.md). 7. Run `docker compose exec worker python scripts/smoke_test.py --email`.

## Option B — Railway / Render (managed PaaS)

Create **managed PostgreSQL** and **managed Redis**, then three services from this repo's Dockerfile:

| Service | Start command | Notes |
|---|---|---|
| web | `scripts/entrypoint.sh api` | public; set `PORT` if the platform provides it; TLS is terminated by the platform |
| worker | `scripts/entrypoint.sh worker` | private/background worker, always on |
| beat | `scripts/entrypoint.sh beat` | exactly **one** instance |

Run `scripts/entrypoint.sh migrate` as a release/pre-deploy command. Set `DATABASE_URL` to the platform's URL but
with the `postgresql+psycopg2://` scheme. If your plan allows only one service, `scripts/entrypoint.sh all` runs
API + worker + beat in one container (less resilient: a crash stops everything).

## Option C — AWS / Google Cloud / Azure

* Containers: ECS Fargate / Cloud Run (web only — Cloud Run is request-driven, so run worker/beat on GKE Autopilot,
  Compute Engine or a min-instances-1 service with CPU always allocated) / Azure Container Apps (min replicas 1).
* Managed PostgreSQL: RDS / Cloud SQL / Azure Database for PostgreSQL. Managed Redis: ElastiCache / Memorystore /
  Azure Cache for Redis.
* Secrets: provide env vars from the platform secret store (Secrets Manager / Secret Manager / Key Vault).

## Reliability features (already built in)

* Schedules persist in Postgres (`job_schedules`); beat restarts lose nothing.
* `FOR UPDATE SKIP LOCKED` dispatching + per-job advisory locks → no duplicate or overlapping runs, even with
  several workers.
* `acks_late` + `reject_on_worker_lost` → tasks from a crashed worker are re-queued.
* Provider retries with exponential backoff; shared rate limits; failure counter → *Data Feed Failure* email after
  N consecutive failures → *System Recovery* email when it works again.
* The API runs a watchdog that emails *Server Failure* if the scheduler heartbeat stops.
* `HEALTHCHECK_PING_URL` (e.g. healthchecks.io) receives a ping each health cycle — the external service alerts you
  if the whole host goes down (something no in-host check can do).
* Container `HEALTHCHECK` on `/health`; `/ready` checks DB and Redis for load balancers.

## Scaling notes

Increase `WORKER_CONCURRENCY` or run more worker containers (never more than one beat). Candles are the largest
table: 14 pairs × 1m × 2 years ≈ 10M rows (~1.5 GB); store 1m only if you need it (`stored_timeframes`).
