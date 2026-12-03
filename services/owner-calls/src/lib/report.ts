import * as Sentry from "@sentry/node";

import { isDomainError } from "./errors.js";

// Error reporting for the owner-calls service.
//
// The app's rule, kept: an unexpected failure is reported, a refusal (a
// DomainError below 500) is not. Every report is also a console.error line,
// which lands in the service's journal (journalctl --user -u
// royal-owner-calls). When SENTRY_DSN is set the report also goes to Sentry
// (tag service=owner-calls), and from there to the office inbox like the
// app's; without it the journal is the only record.
//
// Never client data: callers pass ids, and messages are redacted of emails,
// phone numbers, bearer tokens and connection strings before they leave.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+\d{1,3}|\b0)[\s-]?\d(?:[\s-]?\d){7,11}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g;
const DATABASE_URL = /\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi;

export function redactText(text: string): string {
  return text
    .replace(DATABASE_URL, "[connection-string]")
    .replace(BEARER, "Bearer [token]")
    .replace(EMAIL, "[email]")
    .replace(PHONE, "[phone]");
}

let sentryOn = false;

/** Start Sentry when a DSN is set. Called once, at startup. */
export function initErrorReporting(input: {
  readonly dsn: string | null;
  readonly environment: string;
  readonly release: string | null;
}): void {
  if (!input.dsn) return;
  Sentry.init({
    beforeSend(event) {
      if (event.message) event.message = redactText(event.message);
      for (const value of event.exception?.values ?? []) {
        if (value.value) value.value = redactText(value.value);
      }
      return event;
    },
    dsn: input.dsn,
    environment: input.environment,
    initialScope: { tags: { service: "owner-calls" } },
    release: input.release ?? undefined,
  });
  sentryOn = true;
}

export async function flushErrorReporting(): Promise<void> {
  if (sentryOn) await Sentry.flush(2_000).catch(() => false);
}

export type ErrorContext = {
  /** Where it failed: "voice-agent:ask-hermes", "jobs:handoff", … */
  readonly source: string;
  /** Record ids only, never their contents. */
  readonly ids?: Readonly<Record<string, string | null | undefined>>;
  readonly tags?: Readonly<Record<string, string>>;
};

const reported = new WeakSet<object>();

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function capture(error: unknown, context: ErrorContext): void {
  if (error && typeof error === "object") reported.add(error);
  console.error(
    redactText(`[${context.source}] ${describe(error)}`),
    context.ids ? JSON.stringify(context.ids) : "",
  );
  if (!sentryOn) return;
  try {
    Sentry.withScope((scope) => {
      scope.setTag("source", context.source);
      for (const [key, value] of Object.entries(context.tags ?? {})) {
        scope.setTag(key, value);
      }
      if (context.ids) {
        const ids = Object.fromEntries(
          Object.entries(context.ids).filter(([, v]) => v != null),
        );
        if (Object.keys(ids).length > 0) scope.setContext("ids", ids);
      }
      Sentry.captureException(error);
    });
  } catch {
    // Reporting never fails what is already failing.
  }
}

/**
 * Report an unexpected failure. A refusal (a DomainError below 500) is
 * dropped, so a catch block can call this without classifying first.
 */
export function reportError(error: unknown, context: ErrorContext): void {
  if (error && typeof error === "object" && reported.has(error)) return;
  if (isDomainError(error) && error.status < 500) return;
  capture(error, context);
}

/**
 * An outside service failed: Hermes, Telnyx, AI Gateway, Blob. Grouped by
 * vendor and operation, so one outage is one issue.
 */
export function reportExternalError(
  vendor: string,
  operation: string,
  error: unknown,
  context: { readonly ids?: ErrorContext["ids"] } = {},
): void {
  if (error && typeof error === "object" && reported.has(error)) return;
  capture(error, {
    ids: context.ids,
    source: `${vendor}:${operation}`,
    tags: { operation, vendor },
  });
}
