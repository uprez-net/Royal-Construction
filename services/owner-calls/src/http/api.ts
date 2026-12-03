import { timingSafeEqual } from "node:crypto";

import { Hono, type Context } from "hono";

import {
  cancelOwnerCall,
  listOwnerCalls,
  readOwnerCall,
  requestOwnerCall,
} from "../domain/owner-call.js";
import {
  listOwnerCallHandoffs,
  readOwnerCallHandoff,
  resolveOwnerCallHandoff,
} from "../domain/owner-call-handoff.js";
import { DomainValidationError, isDomainError } from "../lib/errors.js";
import { HERMES_PRINCIPAL } from "../lib/principal.js";
import { reportError } from "../lib/report.js";
import {
  handoffForHermes,
  ownerCallForHermes,
  resolveHandoffInput,
  scheduleOwnerCallInput,
} from "./hermes-format.js";
import type { Runtime } from "./runtime.js";

// The local API Hermes's royal-owner-calls skill calls: what the Eve MCP
// tools (schedule_owner_call and the rest) used to be, now on the same machine
// as Hermes. Bearer-token auth (OWNER_CALLS_API_TOKEN), and loopback only:
// Caddy forwards nothing here (only /telnyx/*), and a request that came
// through a proxy (it carries X-Forwarded-For) is refused anyway.
//
// A domain refusal comes back as { ok: false, refusal } with its status, in
// the domain's own words, for Hermes's model to act on. Anything else is a
// 500, reported.

const MAX_BODY_BYTES = 64 * 1024;

function sameToken(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function respond(
  c: Context,
  source: string,
  run: () => Promise<Record<string, unknown>>,
) {
  try {
    return c.json({ ok: true, ...(await run()) });
  } catch (error) {
    if (isDomainError(error) && error.status < 500) {
      return c.json(
        { ok: false, refusal: error.message },
        error.status as 400 | 403 | 404 | 409 | 422 | 429,
      );
    }
    reportError(error, { source: `api:${source}` });
    return c.json(
      {
        ok: false,
        refusal: isDomainError(error)
          ? error.message
          : "The owner-calls service failed; nothing may have been done. Try again in a minute.",
      },
      500,
    );
  }
}

async function jsonBody(c: Context): Promise<unknown> {
  const length = Number(c.req.header("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) {
    throw new DomainValidationError("The request is too large.", "body");
  }
  const text = await c.req.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new DomainValidationError("The request is too large.", "body");
  }
  try {
    return text ? (JSON.parse(text) as unknown) : {};
  } catch {
    throw new DomainValidationError("The request body is not JSON.", "body");
  }
}

function parse<T>(
  schema: {
    safeParse: (v: unknown) =>
      | { success: true; data: T }
      | {
          success: false;
          error: { issues: { path: PropertyKey[]; message: string }[] };
        };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.map(String).join(".") || "body";
  throw new DomainValidationError(
    `${field}: ${issue?.message ?? "invalid"}`,
    field,
  );
}

export function hermesApi(runtime: Runtime): Hono {
  const api = new Hono();
  const db = runtime.db;

  api.use("*", async (c, next) => {
    if (c.req.header("x-forwarded-for") || c.req.header("forwarded")) {
      return c.json({ ok: false, refusal: "Not found." }, 404);
    }
    const token = runtime.config.apiToken;
    if (!token || !sameToken(c.req.header("authorization"), token)) {
      return c.json({ ok: false, refusal: "Unauthorized." }, 401);
    }
    await next();
  });

  api.post("/owner-calls", (c) =>
    respond(c, "schedule", async () => {
      const input = parse(scheduleOwnerCallInput, await jsonBody(c));
      if (input.handoff_id && input.handoff_revision === undefined) {
        throw new DomainValidationError(
          "Pass handoff_revision (the revision from the post-call handoff) with handoff_id.",
          "handoff_revision",
        );
      }
      const result = await requestOwnerCall(
        HERMES_PRINCIPAL,
        {
          agenda: input.agenda,
          callAt: input.call_at ? new Date(input.call_at) : null,
          category: input.category,
          context: input.context,
          eventAt: input.event_at ? new Date(input.event_at) : null,
          handoffId: input.handoff_id ?? null,
          handoffRevision: input.handoff_revision ?? null,
          idempotencyKey: input.idempotency_key,
          reference: input.reference ?? null,
          subject: input.subject,
        },
        db,
        {
          blockedNumbers: runtime.config.blockedNumbers,
          from: runtime.config.telnyx?.fromNumber ?? null,
          voice: runtime.telnyx,
          voiceAgent: runtime.voiceAgent,
        },
      );
      // A later call (or one Mili was too busy to ring now) waits on a timer.
      if (result.ownerCall.status === "SCHEDULED") {
        await runtime.timers
          .arm({ ownerCallIds: [result.ownerCall.id] })
          .catch((error: unknown) => {
            reportError(error, {
              ids: { ownerCallId: result.ownerCall.id },
              source: "api:arm-timer",
            });
          });
      }
      return {
        ...ownerCallForHermes(result.ownerCall),
        already_requested: result.alreadyRequested,
      };
    }),
  );

  api.get("/owner-calls", (c) =>
    respond(c, "list", async () => {
      const lists = await listOwnerCalls(HERMES_PRINCIPAL, db, {
        recentLimit: 20,
      });
      return {
        pending: lists.pending.map(ownerCallForHermes),
        recent: lists.recent.map(ownerCallForHermes),
      };
    }),
  );

  api.get("/owner-calls/:id", (c) =>
    respond(c, "get", async () =>
      ownerCallForHermes(
        await readOwnerCall(
          HERMES_PRINCIPAL,
          { ownerCallId: c.req.param("id") },
          db,
        ),
      ),
    ),
  );

  api.post("/owner-calls/:id/cancel", (c) =>
    respond(c, "cancel", async () =>
      ownerCallForHermes(
        await cancelOwnerCall(
          HERMES_PRINCIPAL,
          { ownerCallId: c.req.param("id") },
          db,
        ),
      ),
    ),
  );

  api.get("/handoffs", (c) =>
    respond(c, "list-handoffs", async () => {
      const cursor = c.req.query("cursor")?.trim() || null;
      const page = await listOwnerCallHandoffs(HERMES_PRINCIPAL, db, {
        cursor: cursor && cursor.length <= 100 ? cursor : null,
      });
      return {
        next_cursor: page.nextCursor,
        outstanding: page.handoffs.map(handoffForHermes),
      };
    }),
  );

  api.get("/handoffs/:id", (c) =>
    respond(c, "get-handoff", async () =>
      handoffForHermes(
        await readOwnerCallHandoff(
          HERMES_PRINCIPAL,
          { handoffId: c.req.param("id") },
          db,
        ),
      ),
    ),
  );

  api.post("/handoffs/:id/resolve", (c) =>
    respond(c, "resolve-handoff", async () => {
      const input = parse(resolveHandoffInput, await jsonBody(c));
      return handoffForHermes(
        await resolveOwnerCallHandoff(
          HERMES_PRINCIPAL,
          {
            expectedRevision: input.handoff_revision,
            handoffId: c.req.param("id"),
            resolution: input.resolution,
          },
          db,
        ),
      );
    }),
  );

  return api;
}
