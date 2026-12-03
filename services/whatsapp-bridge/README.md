# Royal WhatsApp bridge

One WhatsApp session — Royal's number, linked by QR code like WhatsApp Web —
behind a small token-authenticated HTTP API, so the Royal app can create
project groups, post in them, and receive what the owners post. Built on
[Baileys](https://baileys.wiki/introduction) 7.

**The contract with the app (routes, events, signing, error codes) is
[`docs/whatsapp-bridge.md`](../../docs/whatsapp-bridge.md).** This page is
about running the service.

This folder is a standalone package: its own `package.json`, lockfile,
TypeScript config, tests, ESLint and Prettier config, Dockerfile and compose
file. The
Next.js app's typecheck, lint, tests and build never look in here, and this
service imports nothing from the app.

```
src/
  index.ts            start-up and shutdown
  config.ts           environment (refuses to start without a strong token)
  http/app.ts         the API (Hono); http/auth.ts the bearer check
  whatsapp/session.ts the Baileys socket: QR, reconnects, groups, sending, events
  whatsapp/normalise.ts  WhatsApp message → text / media / unsupported
  events/outbox.ts    durable, signed, in-order delivery to the app
  store/              mappings, sent-message keys, downloaded media (JSON files)
tests/                Vitest, with a fake WhatsApp client
scripts/ci-changes.mjs  skips CI for formatting-only changes
```

## Running it locally

Node 22+ and pnpm 9.

```sh
cd services/whatsapp-bridge
pnpm install
cp .env.example .env      # set BRIDGE_API_TOKEN (openssl rand -hex 32)
pnpm dev                  # builds, then serves on :8080 with ./data
```

Point the app at it with `WHATSAPP_BRIDGE_URL=http://localhost:8080` and the same
token as `WHATSAPP_BRIDGE_API_TOKEN`, then open Admin › WhatsApp bridge and
scan the QR with a **test** WhatsApp number. For events to reach a local app,
set `APP_WEBHOOK_URL=http://localhost:3000/api/whatsapp-bridge/webhook` and
`BRIDGE_WEBHOOK_SECRET` (same value as the app's
`WHATSAPP_BRIDGE_WEBHOOK_SECRET`).

| Command | Does |
| --- | --- |
| `pnpm test` / `pnpm test:watch` | Vitest |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm lint` | ESLint (type-aware), with this folder's config |
| `pnpm format` / `pnpm format:check` | Prettier, with this folder's config |
| `pnpm build` / `pnpm start` | compile to `dist/`, run it |

## Tokens

Two secrets, each generated once per deployment with `openssl rand -hex 32` and
set on **both** sides:

| Bridge (`.env`) | App (Vercel env) | Direction |
| --- | --- | --- |
| `BRIDGE_API_TOKEN` | `WHATSAPP_BRIDGE_API_TOKEN` | app → bridge, `Authorization: Bearer` |
| `BRIDGE_WEBHOOK_SECRET` | `WHATSAPP_BRIDGE_WEBHOOK_SECRET` | bridge → app, HMAC signature |

To rotate one: set the new value on the bridge and restart it, then on the app
and redeploy. Events the app refuses in between (401) wait on the bridge and
are delivered once both agree; app calls fail with a clear "token doesn't
match" until then.

## Deploying

The bridge runs anywhere that keeps a persistent disk and reaches the app over
HTTPS: from its Dockerfile (Railway, Compose), or without Docker on the Hermes
server, where CI deploys it.

### The Hermes server (CI deploys, no Docker)

The bridge runs there as the systemd user service `royal-whatsapp-bridge`,
beside the owner-calls service, on loopback port 8080 behind Caddy. Only CI
changes the server: `.github/workflows/whatsapp-bridge.yml` deploys on a push
to `main` through `.github/hermes-server/deploy.sh`, **once the repository
variable `WHATSAPP_BRIDGE_HOST` is `hermes`**. Until then it deploys nothing,
and Railway (below) stays live.

Cutting over from Railway, once:

1. Check the settings in the GitHub environment `hermes-server` (deployments
   from `main` only). The deploy rebuilds `shared/.env` from it on every run
   and fails naming anything required that is missing. **Secrets**:
   `BRIDGE_API_TOKEN`, `BRIDGE_WEBHOOK_SECRET` (as on Railway). **Variables**:
   `APP_WEBHOOK_URL`, `BRIDGE_DOMAIN` (`whatsapp.<server-ip-dashed>.sslip.io`,
   which points at the server by itself; not the bare sslip.io name, which the
   server's Caddyfile already serves for Hermes), and optionally `LOG_LEVEL`,
   `MEDIA_RETENTION_DAYS`, `MEDIA_MAX_BYTES`. The unit sets `HOST`, `PORT` and
   `DATA_DIR` itself; the Caddy site for `BRIDGE_DOMAIN` is written for you.
   Change a setting there, never on the server, and re-run the workflow.
2. Stop the Railway service. Never run both: two linked sessions on one
   number deliver every event twice.
3. Set `WHATSAPP_BRIDGE_HOST=hermes` (Settings › Variables › Actions) and run
   the workflow with `force`.
4. Set the app's `WHATSAPP_BRIDGE_URL=https://<BRIDGE_DOMAIN>` and **scan a new
   QR** on Admin › WhatsApp bridge. Railway's volume is not copied over, so the
   server starts unlinked. Then press **Resync** there, so the app sends its
   group mappings again (the daily sweep would, too).

State lives in `~/services/royal-whatsapp-bridge/shared/data` and survives
every release. Logs: `journalctl --user -u royal-whatsapp-bridge -f`.

### Railway

1. New service from this repo, **Root Directory** `services/whatsapp-bridge`.
   Railway finds the Dockerfile.
2. Add a **Volume** mounted at `/data`. Without it the linked device is lost
   on every deploy and the QR has to be scanned again.
3. Variables: `BRIDGE_API_TOKEN`, `BRIDGE_WEBHOOK_SECRET`, `APP_WEBHOOK_URL`
   (see `.env.example`). Railway sets `PORT`; the bridge listens on it.
   Leave `HOST` unset (or `0.0.0.0`): `127.0.0.1` hides the bridge from
   Railway's healthcheck and domain, and the deploy never goes live.
4. Networking: generate a public domain. Settings › Deploy: health check path
   `/healthz`.
5. Set the app's `WHATSAPP_BRIDGE_URL=https://<that domain>` and the two
   tokens, and scan the QR on Admin › WhatsApp bridge.

Railway mounts the volume root-owned; `docker-entrypoint.sh` hands it to the
`node` user before the bridge starts, so no `RAILWAY_RUN_UID` is needed. Keep
the service at one replica: two would fight over one WhatsApp session.

### A server with Docker Compose

```sh
sudo mkdir -p /opt/royal-whatsapp-bridge && cd /opt/royal-whatsapp-bridge
# copy this folder here, then:
cp .env.example .env && nano .env     # tokens, APP_WEBHOOK_URL, BRIDGE_DOMAIN
docker compose --profile tls up -d --build   # or without the profile behind your own proxy
```

Point `BRIDGE_DOMAIN`'s DNS at the server and open ports 80 and 443. Then set
the app's `WHATSAPP_BRIDGE_URL=https://<BRIDGE_DOMAIN>` and the two tokens, and
scan the QR on Admin › WhatsApp bridge.

### Either way

Everything that must survive a redeploy is in `/data` (the Railway Volume, or
the `bridge-data` volume under Compose): the linked device's keys (`auth/`),
`mappings.json`, the event outbox, sent-message keys and media. **Back up
`auth/` like a password** — whoever has it can act as Royal's number.

Staging and production need **separate services and separate WhatsApp
numbers**.

## Operating it

- **Admin › WhatsApp bridge** in the app is the control panel: status, the QR,
  *Disconnect*, the groups and their projects, and the event queue.
- `docker compose logs -f whatsapp-bridge` — JSON logs (pino) with ids and
  states, never message text or phone numbers.
- **Logged out?** Scan a new QR on the admin page. Nothing queued is lost.
- **Events stuck?** The admin page shows the last delivery error. `outbox-dead/`
  holds events the app refused with a 400 (a contract mismatch — check both
  sides are on the same version); they are not retried.
- **Restart**: `docker compose restart whatsapp-bridge`. It reconnects with the
  saved keys.
