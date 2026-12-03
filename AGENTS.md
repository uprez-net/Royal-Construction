<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Who actually uses this

Royal Constructions is a residential construction business with **two to three
employees**. They share **one or two login IDs** and everyone is an `ADMIN`.
One real `SITE_MANAGER` exists (onboarded November 2026). They are staff for
**projects** and not for the sales side: no leads, offers, client calls and
texts, the sales dashboard, the operations agent, or a project's money. That is
`isOfficeRole` / `canSeeProjectFinancials` in `lib/domain` — use them, not
`isInternalRole`, whenever a rule opens a prospect's details or a price. So a
site manager is the one case where "everyone is an `ADMIN`" is not true, and a
missing check here has a real person on the other side of it.

This is calibration, not permission to cut corners. It changes which problems
are worth solving now:

**Worth less than it looks**

- **Races between two different users.** Two of three people rarely touch the
  same record in the same second. Weigh a concurrency bug by whether ONE person
  can trigger it — a double-click, a retry after a timeout, two tabs — not by
  whether it is theoretically reachable. Say which kind it is.
- **Role scoping between internal staff.** Everyone is an ADMIN on a shared
  login, so "user A should not see user B's leads" describes nobody today.
  Correct scoping is still worth writing when it is nearly free, and
  `leadListScope` already exists — use it rather than inventing a second rule.
  But do not build machinery for a hierarchy that does not exist yet.
- **Internal-only cosmetics.** Nobody outside the office sees them.

**Worth more than it looks**

- **Anything a client sees.** An email, a PDF, a DocuSign envelope, a quoted
  price, a date. A wrong number in front of a customer is the expensive kind of
  mistake here, and there is no support team to absorb it.
- **Anything reachable without logging in.** The public booking route and the
  inbound lead webhook are on the open internet; the shared-admin argument
  gives them no cover at all.
- **Silent failure.** Reporting success while committing nothing is worse than
  an error, because with three people and no on-call there is nobody watching
  logs — the first sign is a client asking why they never heard back.
- **Anything that loses data or money.**

When an issue's severity depends on which of these it is, say so explicitly
instead of assigning a generic priority.

## Business rules live in `lib/domain`, and the guide is the standard

**Before writing or changing any business rule, authorization check, state
transition, persistence mutation or external-side-effect decision, read
[`lib/domain/GUIDE.md`](./lib/domain/GUIDE.md) and follow it.**
[`lib/domain/README.md`](./lib/domain/README.md) says what a domain module is;
the guide says what to do when you have a change to make — which folder owns
what, what to call instead of writing it again, the command signature, the
error taxonomy, and the order to move one rule in.

App routes, Server Actions, Eve tools, cron jobs, webhooks, Graph and Workflow
steps and the public routes are **adapters**. They authenticate, validate,
format and call a domain command. They do not decide anything.

### Why this is a rule and not a preference

Because the same business rule used to be written twice — once for the screen
and once for Eve — and the two copies did not agree. Every one of these was
found by putting them side by side, and each was live:

- A compliance document could be **approved before the certifier had ever been
  sent it**. The app checked the outbound mail trail first; Eve had no
  equivalent check, so an agent could close an engagement on a review that
  never happened.
- The app's `createTradieSchedule` wrote the booking **with no overlap check
  and no check that the milestone belonged to the project** — the same tradie
  could be booked onto two sites for the same week. Eve had both checks.
- The **last-admin guard** existed only in Eve's team tool. Everyone here is an
  ADMIN on a shared login, so demoting the last one locks the business out with
  nobody left who can undo it.
- Five send routes read an `Idempotency-Key` header that **no caller sent**, so
  every send fell back to a derived key bucketed by day or by body checksum. A
  second follow-up the office meant to send was reported as sent and emailed
  nobody.

Note what these have in common: they are not abstract layering problems. They
are a wrong decision in front of a client, an access check that quietly stopped
checking, a lockout, and a silent failure — the four things the section above
says are worth more than they look here. One copy of a rule is how you stop
writing them.

So: a second copy of a rule is a defect in this repo, not a style question. If
you find a rule that already exists, call it. If you find two that disagree,
resolve them into one — the stricter one — and say in the change which
behaviour you kept and which you dropped, because one of the two callers is
about to start behaving differently.

### The guards, and what they do not catch

- `tests/architecture/domain-boundary.test.ts` — `lib/domain/**` may not reach
  Next, Clerk's Next bindings, React, Eve, `app/`, `agent/` or `components/`.
  Transitive, value edges only, prints the import chain.
- `tests/architecture/agent-operations-prisma.test.ts` — a per-file **ratchet**
  on direct business Prisma in `agent/lib/*-operations.ts`. The number may only
  go down. A new specialist file starts at 0.
- `tests/architecture/domain-error-surfacing.test.ts` — an adapter that catches
  a domain refusal must surface it (`lib/http/domain-response.ts`) or be listed
  with a reason, so an operator never reads a generic 500 for a refusal the
  domain can name.
- `tests/architecture/idempotency-keys.test.ts` — every route that reads an
  `Idempotency-Key` must have a caller that sends one.
- `tests/agent/authored-package-boundary.test.ts` — see the Eve section below.

These catch new duplication at the boundaries. **They cannot tell you that two
rules in two places mean the same thing** — that is the part that needs you to
search first, which is what section 1 of the guide is for.

## Error reporting

Production failures reach Sentry and, from there, the office inbox. The pieces
live in `lib/observability/`; read `lib/observability/report-error.ts` before
adding a call.

- **Production only.** `errorReportingEnabled` is true for the production
  deployment with a DSN, and nothing else. It reuses `notificationEnvironment`
  because the staging project reports `VERCEL_ENV=production` for its own
  domain; `APP_ENV=staging` must win. Preview, staging and local send nothing.
- **What is reported:** an unexpected exception, a 5xx, a failed outside
  service, a `DomainSideEffectError` (the email that never went). **What is
  not:** a refusal — `DomainError` below 500, a validation failure, any 4xx.
  `reportError` drops those itself, so a catch block never has to classify.
- **An outside service fails** → `reportExternalError("graph", "sendMail", e)`.
  It groups by service, operation and status, so one outage is one email. It
  also reports a 401 or 403, because that is our credential expiring.
- **A catch block that answers 500** still `console.error`s, and that is
  enough: the server config captures the `error` level. Reach for `reportError`
  when you want ids and a source label on the event. Do not call both for the
  same error; an already-reported error is skipped, but one call is clearer.
- **Shared code imports `@sentry/core`, never `@sentry/nextjs`.** The Next SDK
  imports `next/*` and fails `eve build`. Only the four Sentry entry points may
  import it, and only `agent/lib/error-reporting.ts` may import `@sentry/node`
  (`tests/architecture/error-reporting.test.ts`). The three Sentry packages are
  pinned to one exact version; bump them together or `reportError` silently
  becomes a no-op.
- **Vendor SDKs are hooked once, not per call site.** Xero's `accountingApi` is
  wrapped in `buildXeroClient` and DocuSign's `callApi` in
  `createDocusignContext`, so a failed call reports with the vendor and the
  operation from wherever it was made. A new Xero or DocuSign call needs nothing.
  An operation that IS the credential (a token grant or refresh) passes
  `force: true`, because DocuSign answers a revoked consent with a 400.
  A vendor whose rejection carries more than should leave the process gets a
  `summarise` stand-in: `xero-node` rejects with a JSON **string** holding the
  response body (the values submitted) and the request headers (the access
  token), so `lib/xero/failure.ts` reports only the status and Xero's error
  type. A new vendor with that habit needs the same; a test pins Xero's.
- **A workflow function** wraps its body so a run that fails after its steps are
  out of retries is reported once: `try { return await runX(input) } catch (e) {
  await reportWorkflowError("x", e); throw e }`. The sandbox cannot load Sentry,
  so the report is a step (`lib/workflow/report-failure.ts`). A new workflow does
  the same; `tests/workflow/report-failure.test.ts` fails if it does not. A
  failure the workflow body catches and continues from should `console.error`;
  the sandbox shares the host console.
  What reaches that `catch` is not the error the step threw: the runtime
  rebuilds `new FatalError(message)` with only the message and stack copied
  across, so the class, `status` and any object mark are gone. A layer that
  reports from inside a step therefore appends a marker line to the stack
  (`lib/observability/workflow-context.ts`) and the workflow layer skips a
  marked failure: one failed run, one report. Do not rely on a property of the
  error surviving a step.
- **The Eve agent** is a separate process. `agent/instrumentation/sentry.ts`
  starts the Node SDK in its `setup` and reports `turn.failed`, `session.failed`,
  `model.call.failed`, `action.failed` (outcome `failed` only), channel delivery
  and memory failures. `runAuditedAgentOperation` reports every failed audited
  write before the adapters turn a `DomainError` into a result the model reads
  back, so a `DomainSideEffectError` is not just chat text.
- **A cron route** exports `GET` through `withCronReporting("/api/cron/…", handle)`
  and the path must be in `vercel.json`; the architecture test fails otherwise.
  A 401 to Vercel's own scheduler is reported (`CRON_SECRET` no longer matches);
  a 401 to anyone else is not, and sends no monitor check-in either, so nobody
  with the URL can keep a dead job looking healthy. A handler that tolerates
  per-item failures and still answers 200 returns
  `cronOutcome(response, { failed })`, so its monitor check-in closes as an
  error. A 5xx is reported by the wrapper only if nothing was logged or reported
  during the run, so one failure is one issue. Missed-run detection is opt-in
  per cron through `SENTRY_CRON_MONITORS` (a list of slugs); the free plan
  includes one monitor.
- **Blob, Novu and AI are hooked once, too.** Import Blob from `@/lib/blob`,
  never `@vercel/blob` (a test fails on it): its errors carry no status, so
  `lib/blob.ts` classifies by the SDK's own classes. Every model comes from the
  wrapped `gateway` in `lib/model.ts`, so a failed `generateText` (or a
  `transcribe` through `gateway.transcription`, as call recordings use) anywhere
  is reported; do not create a second gateway. The Novu client is wrapped because
  `triggerNotification` swallows its failures into `{ success: false }`.
- **A failure inside `after()`** is logged by Next with `console.error` and the
  original error, which console capture reports. `tests/observability/
  after-errors.test.ts` pins that against the installed Next. An `after()` task
  that catches and swallows its own error should `console.error` it, as the Graph
  webhook does.
- **Tags:** `service` is the process (`app` or `eve`); `vendor` is the outside
  service (`graph`, `xero`, `docusign`, `ai`). Do not reuse either key.
- **Never put client data on an event.** `dataCollection` is locked down and
  `redact.ts` strips emails, phones and tokens from messages, but neither
  catches a name or street address. Pass ids in `ids`, never record contents.
  The raw arguments of a `console` call are dropped from events and breadcrumbs
  (an object passed to `console.error` is not text the redactor can walk), so
  put what matters in the message.

Not covered: deliberately silent catches (`catch {}`, `.catch(() => null)`);
Graph calls that do not go through `withGraphRetry` or `sendEmail` (they
`console.error`, which is captured, but carry no vendor tag); an uncaught throw
inside Next's `after()` (unverified); and `step.attempt.failed`, which is a retry, not an
incident.

## Standalone services live in `services/`, apart from the app

`services/whatsapp-bridge` is Royal's WhatsApp bridge: a Baileys session on its
own server that carries **project groups** (Meta's API is for leads only). It
is a separate package — its own `package.json`, lockfile, tsconfig, Vitest
suite, Prettier config, Dockerfile and workflow
(`.github/workflows/whatsapp-bridge.yml`).

- The app's typecheck, lint, Prettier, tests and CI decision exclude
  `services/`; a change only there runs only the service's workflow. Keep it
  that way: never import across the boundary in either direction.
- They talk over HTTP only, and
  [`docs/whatsapp-bridge.md`](./docs/whatsapp-bridge.md) is the contract. A
  change to a route or an event changes the bridge, `lib/whatsapp-bridge/` and
  that doc together.
- Group rules stay in `lib/domain/projects/whatsapp`; the bridge decides
  nothing about projects, it only forwards the groups the app has mapped.

`services/owner-calls` is where owner calls live: Mili ringing the business
owner for Hermes (the owner's assistant, "Agent Factory"), from Hermes's own
Telnyx number, on Hermes's server. Same package rules as the bridge, plus:

- **The owner-call rules moved there; they are not copied.** Scheduling,
  placing, the post-call handoff (revisions, RESULT lines, the ten-minute
  check, voicemail and silence) and Mili's owner-call setup exist only in
  `services/owner-calls/src/domain`. The app keeps the owner line
  (`lib/domain/comms/owner-line.ts`) and read-only readers for Admin → Agent
  calls (`lib/domain/comms/calls/owner-call*.ts`). A rule for owner calls is
  written in the service; do not grow one back in the app.
- **One database, the app's schema.** The service writes Royal's production
  tables and never migrates. Its `prisma/schema.prisma` is generated from the
  app's by `services/owner-calls/scripts/schema-subset.py`, and its CI fails
  when they drift, so a change to an owner-call table changes the app's
  schema and migration first, then the subset.
- **Hermes talks to it through a skill**, not the Eve MCP channel:
  `services/owner-calls/skill/royal-owner-calls`, installed by the deploy into
  the `royal-construction` profile only. `docs/hermes-owner-calls.md` is the
  behaviour; the service README is the setup.

**The Hermes server is changed by CI only.** `.github/hermes-server/deploy.sh`
installs a service release there (systemd user units, no Docker, a Caddy site
per service, a health check with rollback), run by each service's workflow
over SSH. Never hand-edit the server; change the repo and deploy.

## The suite runs on Vitest

`node:test` is gone (issue #326). A new test imports `test`/`describe`/`it` and
the lifecycle hooks from `vitest`, and keeps asserting with
`node:assert/strict` — the assertions were never the thing being migrated, and
mixing in `expect` would leave two idioms side by side.

Practical rules, all of which the suite already follows:

- Put the file at `tests/<area>/<name>.test.ts`; that is what
  `vitest.config.mts` collects. A helper or fixture that is not a test does not
  end in `.test.ts`, so it is imported rather than run.
- Reach application code through `@/` (`@/lib/offer/pricing`) and sibling
  fixtures relatively (`./tender-fixtures`). The distinction carries meaning:
  relative is "next to this test", `@/` is "the code under test".
- Need the repository root? Import `REPO_ROOT` from `tests/support/repo-root.ts`.
  `__dirname` does not exist under the ESM transform, and `process.cwd()` is
  wherever the command was typed.
- Mutating `process.env`, or anything else global, still gets restored in
  `afterEach`. Per-file process isolation is a second line of defence.
- Anything that needs a real browser belongs in the `print` project in
  `vitest.config.mts`, not in the CI lane. It must still fail loudly when
  Chromium is missing — never `skip`.

`pnpm test:unit` is what CI runs; `pnpm test:watch` is the loop to work in.

## Royal Construction Eve operations agent

The authenticated orchestrator in `agent/agent.ts` routes requests to the
smallest matching specialist. The lead, offer, project, tradie, and admin
specialists in `agent/subagents/` call application-owned domain services and
must preserve Clerk authentication, owner-scoped sessions, authorization,
approval, idempotency, and audit boundaries. Variation operations are
currently unavailable.

The orchestrator reaches a specialist **only** through the blocking
`agent/tools/delegate.ts` workflow tool, and every specialist sets
`tool: false`. Do not give a specialist its own model tool back: eve runs a
declared subagent's tool as a background task, so the orchestrator's turn ends
on a "working" receipt. An MCP invocation then settles as `completed` with
"I'll report back" and eve terminates the specialist, and the `/agent`
workspace detaches and later shows the result as a raw-JSON "user" message.
The specialist list lives once in `agent/lib/specialists.ts`;
`tests/agent/specialist-delegation.test.ts` holds these invariants.

`delegate` waits, but it does not have to wait one specialist at a time: its
`tasks` form runs independent specialists in parallel and hands a dependent
task (`after`) its teammates' findings. The orchestrator also starts every
session with the office digest and can `recall_crm_context` any live lead,
project or tradie by the words the office uses. That index is deterministic
text from the CRM, embedded for dot-product search and rebuilt nightly. Every
audited agent write expires the app's caches for what it touched through
`/api/agent/effects`. See [`docs/eve-office-context.md`](./docs/eve-office-context.md).

The orchestrator uses `openai/gpt-6-luna-fast` ($0.20 per million input
tokens, $0.02 cached, $1.00 per million output) with reasoning off, a
1,000,000-token context window, and per-session limits of 36,000,000 input
tokens, 600,000 output tokens, $3 maximum token cost, and a seven-day timeout.
Dynamic specialists use the same model and context window with low reasoning
and separate limits of 12,000,000 input tokens, 200,000 output tokens, $1
maximum token cost, and a 24-hour timeout. The model and its price live once in
`lib/agent/model.ts` (which also says why it replaced GLM-5.3-flash), the
ceilings in `lib/agent/session-limits.ts`. The token ceilings cost more than
the dollar ceiling at list price, so the dollar ceiling is what binds
(`tests/agent/session-limits.test.ts`). A specialist or MCP invocation that
reaches a ceiling fails outright rather than pausing, so keep specialist
ceilings above a full multi-tool request.

Instruction files compose in filename order, and a provider's prompt cache
only reuses an unchanged prefix. Keep what changes every turn last: the clock
lives in `instructions/sydney-clock.ts` so it sorts after the handbook and the
office snapshot, rather than invalidating them on every call.

Use the agent through the feature-flagged `/agent` workspace and its
authenticated API routes. The hand-written `(mcp)` route group that used to
sit at `/api/mcp` is gone (#303): an external MCP client now connects to
`agent/channels/mcp.ts` at `/eve/v1/mcp` and reaches this same orchestrator,
so there is one tool catalogue and one set of domain rules rather than two.
See [`docs/eve-mcp-endpoint.md`](./docs/eve-mcp-endpoint.md).

### Agent code cannot import Next.js-only packages

`eve build` bundles authored code — everything under `agent/` plus the
application modules it imports by value — and leaves installed packages
external for Node's own ESM loader. `@clerk/nextjs`, `next/headers`,
`next/cache`, `next/server` and `next/navigation` publish extensionless
relative imports that only a bundler resolves, and `server-only` throws on
import outside a React bundler. A value import of any of them from `agent/`
fails the build. `build: { externalDependencies: [...] }` does not rescue it;
that setting makes a package more external, never bundled. `import type` edges
are erased before the bundler sees them and are safe.

Clerk authentication is preserved at the channel boundary instead, not inside
tools. `agent/channels/eve.ts` authenticates every request through
`agent/lib/channel-auth.ts`, which uses `@clerk/backend` (Node-clean), maps the
Clerk user to the application `User`, rejects a session the caller does not
own, and returns the principal. Tools read that principal back from
`ctx.session.auth.current`, normally via `requireCurrentAgentActor` in
`agent/lib/actor.ts`, and `runAuditedAgentOperation` re-checks session
ownership inside the transaction it audits. No tool needs Clerk itself.

`tests/agent/authored-package-boundary.test.ts` fails in about a second when
authored agent code reaches a package Node cannot load, and prints the import
chain that caused it. CI's "Eve build" job catches the same class, more slowly
and without naming the chain.

Session titles are generated after the event is persisted through the injected
AI Gateway model (`meta/llama-3.1-8b-instruct`). The generator normalises the
incoming text, wraps it in `<user_message>` as source material, and requests a
3–7 word Australian-English title. It has a five-second timeout and returns
`null` on empty input, invalid output, or generation failure; title generation
is asynchronous and never delays event persistence.
