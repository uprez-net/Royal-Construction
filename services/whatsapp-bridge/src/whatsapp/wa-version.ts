import { fetchLatestWaWebVersion, type WAVersion } from "baileys";
import type { Logger } from "pino";

/**
 * The WhatsApp Web version the bridge announces when it connects.
 *
 * Baileys ships with the version that was current when it was released.
 * WhatsApp refuses to link a new device that announces an old one: the
 * socket opens, then closes with 405 "Connection Failure" before any QR is
 * issued. An already-linked device keeps working, so the problem only shows
 * when a QR is needed. So ask WhatsApp Web for its current revision before
 * each connection, remember it for a while, and fall back to the last good
 * answer, or to Baileys' own default, if the lookup fails.
 */

type Fetch = typeof fetchLatestWaWebVersion;

export const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 10_000;

export type WaVersionSource = () => Promise<WAVersion | undefined>;

export function waVersionSource(options: {
  readonly log: Pick<Logger, "info" | "warn">;
  readonly fetchLatest?: Fetch;
  readonly now?: () => number;
  readonly ttlMs?: number;
}): WaVersionSource {
  const fetchLatest = options.fetchLatest ?? fetchLatestWaWebVersion;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? WA_VERSION_TTL_MS;
  let known: { readonly version: WAVersion; readonly at: number } | null = null;

  return async () => {
    if (known && now() - known.at < ttlMs) return known.version;
    try {
      const answer = await fetchLatest({
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (answer.isLatest) {
        if (known?.version.join(".") !== answer.version.join(".")) {
          options.log.info(
            { version: answer.version.join(".") },
            "using WhatsApp Web's current version",
          );
        }
        known = { at: now(), version: answer.version };
        return known.version;
      }
      options.log.warn(
        { error: describeAnswer(answer) },
        "could not read WhatsApp Web's current version",
      );
    } catch (error) {
      options.log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "could not read WhatsApp Web's current version",
      );
    }
    // The last version that worked is better than Baileys' bundled one.
    return known?.version;
  };
}

function describeAnswer(answer: Awaited<ReturnType<Fetch>>): string {
  const error = (answer as { error?: unknown }).error;
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return "no current version in the answer";
}
