# Deploying the Hero Auction Clash server on Render

The server is a single Node process (HTTP + WebSocket on one port). It
deploys exactly like the owner's other Render services. **The Muse
agent does not log in to Render for you** — these are the steps to do
in the Render dashboard (phone browser works).

## Option A — Blueprint (render.yaml)

1. Push this `server/` folder to a GitHub repo (e.g.
   `foodievlog422-ui/hero-auction-clash-server`) with `render.yaml` at
   the repo root. (Muse's GitHub app could not create the repo
   itself — 403, no repo-creation permission — so create the empty
   repo on github.com first; afterwards Muse can push into it.)
   If you ever deploy from the whole `hero-auction-clash-godot/`
   project repo instead, copy `render.yaml` to that root and add
   `rootDir: server` to it.
2. Render dashboard → **New** → **Blueprint** → pick the repo → Apply.
3. Set the env vars listed below when prompted (DATABASE_URL is
   optional — without it the server uses its local JSON file, which on
   Render's free tier is **ephemeral** and resets on every deploy/spin-
   down. For real persistence, do the Supabase step.)

## Option B — Manual Web Service

1. Render dashboard → **New** → **Web Service** → connect the repo.
2. Settings:
   - **Root Directory:** `server` (if the repo contains more than the server)
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Instance type:** Free (fine for launch; see keep-alive note)
3. Add env vars (below), Deploy.

## Environment variables

| Var | Required | Value |
|---|---|---|
| `DATABASE_URL` | Recommended | Supabase Postgres connection string (see below). Without it, accounts reset whenever Render restarts the service. |
| `PORT` | No | Render sets this automatically — the server already reads it. |
| `HAC_DB_FILE` | No | JSON store path (only used without DATABASE_URL). |
| `HAC_FAST` | **Never in production** | Test pacing only. |

## Supabase (persistence)

1. Open your Supabase project → **SQL Editor** → paste and run
   `sql/schema.sql` (creates `accounts` + `match_history`).
2. Project Settings → **Database** → Connection string (URI, the
   **Session pooler** string works best on Render) → copy it.
3. Put it in Render as `DATABASE_URL`. Restart the service; the boot
   log should say `persistence: Supabase Postgres (DATABASE_URL)`.

## After deploy

1. Open `https://<your-service>.onrender.com/health` — expect
   `{"ok":true,...,"persistence":"pg"}` (or `"json"` without a DB).
2. Point the game client at it: edit **one line** in
   `game/scripts/online_config.gd` —
   `const SERVER_URL := "wss://<your-service>.onrender.com"`
   (note `wss://`, and no port/path) — then rebuild the APK with
   `../build-apk.sh game HeroAuctionClash-Phase2.apk`.

## Keep-alive (Render free tier sleeps)

Free services spin down after ~15 min idle and cold-start in ~30–60 s;
the client shows that as a slow first connect. The owner's proven fix
(already running for NexaBattle/EXN Pay): an external ping every
5 minutes — Supabase `pg_cron` + `pg_net` calling
`net.http_get('https://<your-service>.onrender.com/health')`. If the
game gets steady traffic, a paid always-on instance (~$7/mo class)
removes the issue entirely — owner's call.
