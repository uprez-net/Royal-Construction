# Royal owner calls

Mili, Royal's voice agent, rings the business owner on behalf of **Hermes**
(the `royal-construction` profile, which the owner knows as "Agent Factory"),
from **Hermes's own Telnyx number**. She briefs the owner on the agenda Hermes
gave her, asks Hermes live while the owner holds, and after the call hands
whatever the owner asked for back to Hermes as a **post-call handoff**.

It runs on the Hermes server, beside Hermes, as a systemd user service (no
Docker there). It is a package of its own: nothing in the app imports it, and
it imports nothing from the app.

```
 Hermes ──skill script──▶ /v1 (loopback, bearer)        owner-calls ──▶ Telnyx: ring the owner
   ▲                                                         │
   │  live questions + post-call handoffs                    ▼
   └──────── Hermes API server (127.0.0.1:8642) ◀──── Mili (GPT-Live) ◀── /telnyx/stream
                                                     Telnyx webhooks ──▶ /telnyx/voice
```

## What lives where

| Path | |
| --- | --- |
| `src/domain/` | The rules, ported from the app: scheduling, placing, the owner line, call events, the post-call handoff (revisions, delivery, RESULT lines, the ten-minute check), recordings and transcripts |
| `src/voice/` | Mili: the media stream, GPT-Live session, the desk that asks Hermes, hold music, silence and voicemail |
| `src/telnyx/` | Hermes's number: placing calls, commands, webhook parsing and Ed25519 verification |
| `src/jobs/` | In-process timers in place of the app's Vercel Workflows, and the hourly backstop |
| `src/http/` | `/telnyx/voice`, `/telnyx/stream` (public, through Caddy), `/v1/*` (Hermes, loopback only), `/healthz` |
| `skill/royal-owner-calls/` | The Hermes skill and its stdlib Python client, installed by the deploy |
| `deploy/` | systemd unit, Caddy site, deploy settings, the skill install |
| `prisma/schema.prisma` | Generated subset of the app's schema; see below |

## The database

The service uses **Royal's production database**: `OwnerCall`,
`OwnerCallHandoff*`, `Call`, `CallRecording`, `AgentCallEvent` and the owner
line. The app owns the schema and every migration; this service never migrates.
Its `prisma/schema.prisma` is generated from the app's:

```
python services/owner-calls/scripts/schema-subset.py           # rewrite
python services/owner-calls/scripts/schema-subset.py --check   # CI: fail on drift
```

The app's Admin › Agent calls page still shows these calls (read-only), and
the owner line is still set in the app under Admin › Phone & SMS.

## The local API (for Hermes)

`/v1/*`, bearer `OWNER_CALLS_API_TOKEN`, loopback only: a request carrying a
proxy header (`X-Forwarded-For` …) is refused, and Caddy forwards only
`/telnyx/*`. Hermes uses it through `skill/royal-owner-calls/scripts/owner_calls.py`.

| Route | |
| --- | --- |
| `POST /v1/owner-calls` | Schedule or ring now (idempotent by `idempotency_key`) |
| `GET /v1/owner-calls`, `GET /v1/owner-calls/:id` | Calls, one call with transcript and handoff |
| `POST /v1/owner-calls/:id/cancel` | Cancel before it rings |
| `GET /v1/handoffs`, `GET /v1/handoffs/:id` | Outstanding handoffs |
| `POST /v1/handoffs/:id/resolve` | Close a handoff without a callback |

A refusal is `{ "ok": false, "refusal": "…" }` with a 4xx.

## Timers instead of workflows

A scheduled call due within 70 minutes gets an in-process timer; anything later
is armed by the hourly backstop, which also runs at start-up. The backstop
recovers calls stuck placing, fails stale handoffs, redelivers handoffs and
finishes recordings, so a restart loses nothing. There is no polling.

On SIGTERM the service stops taking calls and lets a call in progress finish
(up to 16 minutes); the unit's `TimeoutStopSec` allows for it.

## Running it

```
cp .env.example .env    # fill it in
pnpm install            # also generates the Prisma client
pnpm dev
pnpm test               # and typecheck, lint, format:check, check:schema
```

## Deploying

Only CI changes the server (`.github/workflows/owner-calls.yml`, on a push to
`main` and never from another branch): it builds, tars the release and runs
`.github/hermes-server/deploy.sh` there over SSH. That script installs a pinned, checksummed Node under
`~/services/runtime`, the release under `~/services/royal-owner-calls/releases/<sha>`,
the systemd user unit and the Caddy site, installs the skill into the
`royal-construction` profile, restarts, and rolls back if `/healthz` fails.

**Settings come from GitHub**, never from a file edited on the server. The
GitHub environment `hermes-server` (Settings › Environments; deployments from
`main` only) holds every value in `.env.example`: credentials as **secrets**
(`DATABASE_URL`, `TELNYX_API_KEY`, `AI_GATEWAY_API_KEY`,
`OWNER_CALLS_STREAM_SECRET`, `OWNER_CALLS_API_TOKEN`, `HERMES_API_KEY`,
`BLOB_READ_WRITE_TOKEN`, `SENTRY_DSN`), the rest as **variables**
(`PUBLIC_ORIGIN`, `TELNYX_CONNECTION_ID`, `TELNYX_PUBLIC_KEY`,
`TELNYX_FROM_NUMBER`, `HERMES_API_URL`, `APP_ENV`, `OWNER_CALLS_VOICE`,
`OWNER_CALLS_BLOCKED_NUMBERS`). The deploy job rebuilds `shared/.env` from
them on every run, fails naming any required one that is missing, and puts
the previous file back if the new release fails its health check. To change
a setting, change it there and re-run the workflow (Actions › Owner Calls ›
Run workflow, `force`). The same environment holds the SSH secrets:
`HERMES_SSH_HOST`, `HERMES_SSH_USER`, `HERMES_SSH_KEY`, `HERMES_SSH_KNOWN_HOSTS`.

The values themselves, once:

1. In Telnyx, on Hermes's number: a Call Control application with webhook
   `$PUBLIC_ORIGIN/telnyx/voice` (API v2), the number assigned to it, and its
   id as `TELNYX_CONNECTION_ID`. The account's public key is `TELNYX_PUBLIC_KEY`.
2. `HERMES_API_KEY` is the `royal-construction` profile's `API_SERVER_KEY`.
3. `PUBLIC_ORIGIN` is `https://calls.<server-ip-dashed>.sslip.io`, never the
   bare sslip.io name (the server's Caddyfile serves that for Hermes).

Check it: `systemctl --user status royal-owner-calls`,
`journalctl --user -u royal-owner-calls -f`, `curl -s 127.0.0.1:8650/healthz`.
