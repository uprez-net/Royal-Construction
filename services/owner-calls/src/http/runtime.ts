import type { PrismaClient } from "@prisma/client";

import type { ServiceConfig } from "../config.js";
import type { HandoffDeliveries } from "../jobs/handoff-deliveries.js";
import type { OwnerCallTimers } from "../jobs/owner-call-timers.js";
import type { RecordingJobs } from "../jobs/recordings.js";
import type { OwnerAssistantPort } from "../lib/owner-assistant.js";
import type { TelnyxVoice } from "../telnyx/client.js";

/** Everything a request handler needs, built once in src/index.ts. */
export type Runtime = {
  readonly config: ServiceConfig;
  readonly db: PrismaClient;
  /** Null: calls are off (Telnyx or the public origin is not configured). */
  readonly telnyx: TelnyxVoice | null;
  /** True when an answered call can go to Mili (stream secret, AI Gateway). */
  readonly voiceAgent: boolean;
  readonly assistant: OwnerAssistantPort | null;
  readonly timers: OwnerCallTimers;
  readonly deliveries: HandoffDeliveries;
  readonly recordings: RecordingJobs;
};
