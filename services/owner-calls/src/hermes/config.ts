// Where the service reaches Hermes: the royal-construction profile's own API
// server, on this machine. Read from the environment.
//
//   HERMES_API_URL   base URL; /v1/chat/completions is added. Defaults to
//                    http://127.0.0.1:8642, the profile's API server, which
//                    listens on loopback only — nothing leaves the box.
//   HERMES_API_KEY   that server's API key (the profile's API_SERVER_KEY).
//
// Without a key Mili answers from the briefing only and says Agent Factory
// will follow up, and handoffs wait for Hermes to pull them through the
// skill. src/hermes/assistant.ts is the client.

export const DEFAULT_HERMES_API_URL = "http://127.0.0.1:8642";

export type HermesConfig = {
  /** Hermes's API server. Null: not connected. */
  readonly server: {
    readonly url: string;
    readonly token: string;
  } | null;
  /** Misconfigurations worth a log line, never containing a secret. */
  readonly problems: readonly string[];
};

type Env = Record<string, string | undefined>;

export function readHermesConfig(env: Env = process.env): HermesConfig {
  const problems: string[] = [];
  const token = env.HERMES_API_KEY?.trim() || null;
  const rawUrl = env.HERMES_API_URL?.trim() || DEFAULT_HERMES_API_URL;
  let url: URL | null = null;
  try {
    url = new URL(rawUrl);
  } catch {
    problems.push("HERMES_API_URL is not a URL; Agent Factory is off.");
  }
  if (url && url.protocol !== "http:" && url.protocol !== "https:") {
    problems.push("HERMES_API_URL must be http(s); Agent Factory is off.");
    url = null;
  }
  if (url && (url.username || url.password)) {
    problems.push(
      "HERMES_API_URL must not carry a username or password; put the key in HERMES_API_KEY. Agent Factory is off.",
    );
    url = null;
  }
  if (!token) {
    problems.push(
      "HERMES_API_KEY is not set: Mili answers from the briefing only, and handoffs wait for Agent Factory to pull them.",
    );
  }
  return {
    problems,
    server: url && token ? { token, url: url.toString() } : null,
  };
}
