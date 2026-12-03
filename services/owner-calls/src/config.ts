import { readHermesConfig, type HermesConfig } from "./hermes/config.js";
import { VOICE_AGENT_SECRET_MIN_LENGTH } from "./voice/token.js";

// The service's configuration, read once from the environment at startup.
// .env.example lists every variable with what it is for. Nothing here is ever
// logged; `problems` says what is missing without saying what anything is.

export type ServiceConfig = {
  readonly host: string;
  readonly port: number;
  readonly environment: string;
  readonly release: string | null;
  readonly databaseUrl: string;
  /** Bearer token the royal-owner-calls skill sends to the local API. */
  readonly apiToken: string | null;
  /** https://calls.<host>: Telnyx's webhooks and media stream. */
  readonly publicOrigin: string | null;
  readonly telnyx: {
    readonly apiKey: string;
    readonly connectionId: string;
    readonly publicKey: string;
    /** Hermes's own number, E.164: owner calls ring from it. */
    readonly fromNumber: string;
  } | null;
  readonly streamSecret: string | null;
  /** GPT-Live, the call desk and transcription all go through AI Gateway. */
  readonly aiGateway: boolean;
  readonly voice: string | null;
  readonly blobToken: string | null;
  /** Royal's own numbers, which an owner line may never be. */
  readonly blockedNumbers: readonly string[];
  readonly hermes: HermesConfig;
  readonly sentryDsn: string | null;
  readonly problems: readonly string[];
};

type Env = Record<string, string | undefined>;

const E164 = /^\+[1-9]\d{6,14}$/;

function value(env: Env, key: string): string | null {
  const raw = env[key]?.trim();
  return raw ? raw : null;
}

export function readConfig(env: Env = process.env): ServiceConfig {
  const problems: string[] = [];
  const databaseUrl = value(env, "DATABASE_URL");
  if (!databaseUrl) throw new Error("DATABASE_URL is not set.");

  const port = Number(value(env, "PORT") ?? "8650");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("PORT is not a port number.");
  }

  let publicOrigin = value(env, "PUBLIC_ORIGIN");
  if (publicOrigin) {
    try {
      const url = new URL(publicOrigin);
      if (url.protocol !== "https:" && url.hostname !== "localhost") {
        problems.push("PUBLIC_ORIGIN must be https: calls are off.");
        publicOrigin = null;
      } else {
        publicOrigin = url.origin;
      }
    } catch {
      problems.push("PUBLIC_ORIGIN is not a URL: calls are off.");
      publicOrigin = null;
    }
  } else {
    problems.push("PUBLIC_ORIGIN is not set: calls are off.");
  }

  const apiKey = value(env, "TELNYX_API_KEY");
  const connectionId = value(env, "TELNYX_CONNECTION_ID");
  const publicKey = value(env, "TELNYX_PUBLIC_KEY");
  const fromNumber = value(env, "TELNYX_FROM_NUMBER");
  let telnyx: ServiceConfig["telnyx"] = null;
  if (apiKey && connectionId && publicKey && fromNumber) {
    if (E164.test(fromNumber)) {
      telnyx = { apiKey, connectionId, fromNumber, publicKey };
    } else {
      problems.push("TELNYX_FROM_NUMBER must be E.164 (+61…): calls are off.");
    }
  } else {
    problems.push(
      "TELNYX_API_KEY, TELNYX_CONNECTION_ID, TELNYX_PUBLIC_KEY and TELNYX_FROM_NUMBER are all needed: calls are off.",
    );
  }

  let streamSecret = value(env, "OWNER_CALLS_STREAM_SECRET");
  if (!streamSecret || streamSecret.length < VOICE_AGENT_SECRET_MIN_LENGTH) {
    problems.push(
      `OWNER_CALLS_STREAM_SECRET must be at least ${VOICE_AGENT_SECRET_MIN_LENGTH} characters: Mili is off.`,
    );
    streamSecret = null;
  }

  const aiGateway = Boolean(value(env, "AI_GATEWAY_API_KEY"));
  if (!aiGateway) {
    problems.push(
      "AI_GATEWAY_API_KEY is not set: Mili and transcription are off.",
    );
  }

  const apiToken = value(env, "OWNER_CALLS_API_TOKEN");
  if (!apiToken || apiToken.length < 32) {
    problems.push(
      "OWNER_CALLS_API_TOKEN must be at least 32 characters: Agent Factory's API is closed.",
    );
  }

  const blobToken = value(env, "BLOB_READ_WRITE_TOKEN");
  if (!blobToken) {
    problems.push(
      "BLOB_READ_WRITE_TOKEN is not set: recordings stay on Telnyx until it is.",
    );
  }

  const blockedNumbers = (value(env, "OWNER_CALLS_BLOCKED_NUMBERS") ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter((n) => E164.test(n));

  const hermes = readHermesConfig(env);
  return {
    aiGateway,
    apiToken: apiToken && apiToken.length >= 32 ? apiToken : null,
    blobToken,
    blockedNumbers,
    databaseUrl,
    environment: value(env, "APP_ENV") ?? "production",
    hermes,
    host: value(env, "HOST") ?? "127.0.0.1",
    port,
    problems: [...problems, ...hermes.problems],
    publicOrigin,
    release: value(env, "RELEASE"),
    sentryDsn: value(env, "SENTRY_DSN"),
    streamSecret,
    telnyx,
    voice: value(env, "OWNER_CALLS_VOICE"),
  };
}
