import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer, type WebSocket } from "ws";

import { recordVoiceAgentEvents } from "../domain/agent-events.js";
import { checkpointAgentTranscript } from "../domain/agent-transcript.js";
import { applyCallEvent } from "../domain/call-events.js";
import { formatVoiceAgentTranscript } from "../domain/voice-agent.js";
import { CommsError } from "../lib/comms.js";
import type { TransactionalDomainDb } from "../lib/db.js";
import type { OwnerAssistantPort } from "../lib/owner-assistant.js";
import { CARRIER_PRINCIPAL } from "../lib/principal.js";
import type { TelnyxVoice } from "../telnyx/client.js";
import { voiceCallerPreparer } from "./caller.js";
import { decideCallMove } from "./desk.js";
import { voiceAgentEventWriter } from "./event-writer.js";
import { loadHoldMusic } from "./hold-music.js";
import { openLiveSession, rawText } from "./live.js";
import { VoiceAgentSession, type VoiceAgentReportBody } from "./session.js";

// wss://calls.<host>/telnyx/stream: where Telnyx opens the WebSocket that
// carries an answered owner call's audio to Mili.
//
// Public — the carrier has no session — and safe because a session only
// starts for a token this service signed for that one call (token.ts). The
// conversation runs on this long-lived process, so unlike the app's Vercel
// route there is no function to keep alive after the owner hangs up: the
// outcome and transcript are written as soon as the session settles.
//
// When the conversation ends, the outcome and transcript go through the same
// call-events command as a carrier webhook (`call.agentEnded`), and whatever
// it decides next (hang up) is issued on the live call.

export const MEDIA_STREAM_PATH = "/telnyx/stream";

export type VoiceAgentStreamDeps = {
  readonly db: TransactionalDomainDb;
  readonly telnyx: TelnyxVoice;
  readonly streamSecret: string;
  /** GPT-Live's voice. */
  readonly voice: string;
  /** Hermes, for the owner's questions. Null: Mili answers from the briefing. */
  readonly assistant: OwnerAssistantPort | null;
  /** Start passing an owner call's handoff to Hermes once it is ready. */
  readonly onHandoffReady: (handoffIds: readonly string[]) => Promise<unknown>;
  /** Swapped in tests. */
  readonly openModel?: typeof openLiveSession;
  readonly decide?: typeof decideCallMove;
  readonly holdMusic?: () => Promise<Uint8Array | null>;
  readonly log?: Pick<Console, "info" | "warn" | "error">;
};

/** Mili is done: record what was said and move the live call on. */
export async function recordVoiceAgentOutcome(
  deps: Pick<VoiceAgentStreamDeps, "db" | "telnyx" | "log" | "onHandoffReady">,
  report: VoiceAgentReportBody,
): Promise<void> {
  const log = deps.log ?? console;
  const outcome = await applyCallEvent(
    CARRIER_PRINCIPAL,
    {
      callId: report.callId,
      outcome: report.outcome,
      providerCallId: report.callControlId,
      transcript: formatVoiceAgentTranscript(report.turns),
      type: "call.agentEnded",
    },
    deps.db,
    { provider: report.provider, voiceAgent: true },
  );
  if (outcome.handoffId) {
    // The call is over: pass what it left to Hermes. Never in the way of the
    // call itself; a start that fails is the hourly backstop's.
    try {
      await deps.onHandoffReady([outcome.handoffId]);
    } catch (error) {
      log.error(
        "[voice-agent] could not start passing the call's handoff to Hermes; the hourly backstop will.",
        error instanceof Error ? error.message : error,
      );
    }
  }
  if (!outcome.instructions?.length) {
    log.info(`[voice-agent] ${report.outcome}: ${outcome.outcome}.`);
    return;
  }
  try {
    await deps.telnyx.execute(
      report.callControlId,
      outcome.callId,
      outcome.instructions,
    );
    log.info(`[voice-agent] ${report.outcome}: next steps issued.`);
  } catch (error) {
    // The decision is recorded; only the carrier refused the next step. The
    // call's own time limit ends a call left up.
    log.error(
      `[voice-agent] the next step after Mili could not be issued (${
        error instanceof CommsError ? error.providerCode : "error"
      }).`,
    );
  }
}

/** Run one carrier socket as a Mili session until it is over and reported. */
export async function runVoiceAgentSocket(
  ws: WebSocket,
  urlToken: string | null,
  deps: VoiceAgentStreamDeps,
): Promise<void> {
  const log = deps.log ?? console;
  const open = deps.openModel ?? openLiveSession;
  const session: VoiceAgentSession = new VoiceAgentSession({
    carrier: {
      close: () => {
        if (ws.readyState === ws.OPEN) ws.close(1000);
      },
      send: (frame) => {
        if (ws.readyState === ws.OPEN) ws.send(frame);
      },
    },
    checkpoint: async (progress) => {
      const transcript = formatVoiceAgentTranscript(progress.turns);
      if (!transcript) return;
      await checkpointAgentTranscript(
        CARRIER_PRINCIPAL,
        {
          callId: progress.callId,
          provider: progress.provider,
          providerCallId: progress.callControlId,
          transcript,
        },
        deps.db,
      );
    },
    decide: deps.decide ?? decideCallMove,
    dialect: "telnyx",
    // What the desk did on the call: queued and written in batches, never in
    // the way of what Mili says next.
    events: voiceAgentEventWriter(
      (batch) => recordVoiceAgentEvents(CARRIER_PRINCIPAL, batch, deps.db),
      { log },
    ),
    log,
    openModel: () =>
      open(
        (event) => session.handleModelEvent(event),
        () => session.handleModelClosed(),
        log,
      ),
    prepare: voiceCallerPreparer({
      assistant: deps.assistant,
      db: deps.db,
      holdMusic: deps.holdMusic ?? loadHoldMusic,
      onHandoffReopened: deps.onHandoffReady,
    }),
    report: (report) => recordVoiceAgentOutcome(deps, report),
    secret: deps.streamSecret,
    urlToken,
    voice: deps.voice,
  });
  ws.on("message", (data, isBinary) => {
    if (!isBinary) session.handleCarrierText(rawText(data));
  });
  ws.on("close", () => session.handleCarrierClosed());
  ws.on("error", (error) =>
    log.warn("[voice-agent] carrier socket error:", error.message),
  );
  await session.done;
}

export type MediaStreamUpgrade = {
  /** The Node server's `upgrade` listener. */
  readonly handle: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
  /** Calls with Mili on them right now. */
  readonly active: () => number;
  /** Resolves once every call in progress has ended and been reported. */
  readonly drained: () => Promise<void>;
};

/**
 * The upgrade handler for the HTTP server: the media-stream path becomes a
 * Mili session, anything else is refused. A 64 KB frame cap is far above a
 * 20 ms μ-law frame and keeps a stranger from pushing megabytes at it.
 */
export function mediaStreamUpgrade(
  deps: VoiceAgentStreamDeps,
): MediaStreamUpgrade {
  const log = deps.log ?? console;
  const wss = new WebSocketServer({ maxPayload: 64 * 1024, noServer: true });
  const sessions = new Set<Promise<void>>();
  return {
    active: () => sessions.size,
    drained: async () => {
      while (sessions.size) await Promise.allSettled([...sessions]);
    },
    handle: (request, socket, head) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== MEDIA_STREAM_PATH) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = url.searchParams.get("token");
      wss.handleUpgrade(request, socket, head, (ws) => {
        const session: Promise<void> = runVoiceAgentSocket(ws, token, deps)
          .catch((error: unknown) => {
            log.error(
              "[voice-agent] a call's session failed.",
              error instanceof Error ? error.message : error,
            );
          })
          .finally(() => sessions.delete(session));
        sessions.add(session);
      });
    },
  };
}
