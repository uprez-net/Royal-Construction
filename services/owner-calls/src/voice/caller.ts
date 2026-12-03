import {
  askOwnerAssistant,
  readOwnerCallForVoice,
} from "../domain/owner-call.js";
import { noteOwnerCallRequest } from "../domain/owner-call-handoff.js";
import { OWNER_CALL_SILENCE_POLICY } from "../domain/voice-agent.js";
import {
  ASK_HERMES,
  ASK_HERMES_DEFINITION,
  ASK_HERMES_HOLD_MS,
  HAND_TO_HERMES_DEFINITION,
  OWNER_CALL_HAND_FAILED_CUE,
  OWNER_CALL_HOLD_FAILED_CUE,
  OWNER_CALL_HOLD_LOST_CUE,
  OWNER_CALL_LOOKUP_FAILED_CUE,
  OWNER_CALL_SILENCE_FOLLOW_UP_CUE,
  OWNER_CALL_SILENCE_GOODBYE_CUE,
  OWNER_CALL_WRAP_UP_CUE,
  ownerCallGreetingCue,
  ownerCallHandedCue,
  ownerCallHermesAnswerCue,
  voiceAgentOwnerCallInstructions,
  type OwnerCallVoiceBriefing,
} from "../domain/voice-agent-owner-call.js";
import {
  voiceCallAuthority,
  type VoiceCallAuthority,
} from "../domain/voice-call.js";
import type { TransactionalDomainDb } from "../lib/db.js";
import { DomainSideEffectError } from "../lib/errors.js";
import type { OwnerAssistantPort } from "../lib/owner-assistant.js";
import { reportError } from "../lib/report.js";
import {
  NO_BRIEFING_SETUP,
  type VoiceCallerSetup,
  type VoiceLookupReply,
} from "./session.js";
import type { StreamTokenClaims } from "./token.js";

// The owner call, for Mili: the adapter between her session and the
// owner-call domain.
//
// It only wires: the stream token the session verified becomes the call's
// authority, the domain reads the call's briefing, and this hands the session
// the instructions to start her with and a function that runs the call
// desk's two Hermes tools as that call. It decides nothing.
//
//   ask_hermes      the owner holds (with music) while the Hermes agent on
//                   this server answers, live; if it fails or is slow, a call
//                   back is noted in its place
//   hand_to_hermes  a request noted for after the call, delivered to Hermes
//                   with the post-call handoff
//
// A call with no briefing (it was not an owner call, or the row is gone) gets
// NO_BRIEFING_SETUP: Mili apologises and says goodbye.

/** How long the setup waits for the hold music before going on without it. */
const HOLD_MUSIC_WAIT_MS = 2_000;

function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export type VoiceCallerDeps = {
  /** Transactional: a request the owner makes is noted in one. */
  readonly db: TransactionalDomainDb;
  /**
   * Hermes, for a question the owner asks that the briefing does not cover.
   * Null: Mili answers from the briefing only.
   */
  readonly assistant?: OwnerAssistantPort | null;
  /** The music an owner holds to (hold-music.ts). Absent: silence. */
  readonly holdMusic?: () => Promise<Uint8Array | null>;
  /**
   * A request noted after the call's handoff had already gone to Hermes
   * reopened it: start delivering it again. Absent: the hourly backstop does.
   */
  readonly onHandoffReopened?: (
    handoffIds: readonly string[],
  ) => Promise<unknown>;
  readonly now?: () => Date;
};

export function voiceCallerPreparer(
  deps: VoiceCallerDeps,
): (claims: StreamTokenClaims) => Promise<VoiceCallerSetup> {
  const now = deps.now ?? (() => new Date());

  const ownerCallSetup = async (
    briefing: OwnerCallVoiceBriefing,
    authority: VoiceCallAuthority,
  ): Promise<VoiceCallerSetup> => {
    const assistant = deps.assistant ?? null;
    const canAskAssistant = assistant !== null;
    // Music that is missing or slow means silence on hold, never a slower
    // start or a lost briefing.
    const holdAudio =
      canAskAssistant && deps.holdMusic
        ? await within(deps.holdMusic(), HOLD_MUSIC_WAIT_MS).catch(
            // loadHoldMusic reports its own failure.
            () => null,
          )
        : null;

    /** Note a request for Hermes; null when it could not be written. */
    const note = async (request: {
      readonly request: string;
      readonly callBack: boolean;
      readonly timing: string | null;
      readonly source: "owner" | "hold_failed";
    }): Promise<string | null> => {
      try {
        const noted = await noteOwnerCallRequest(
          authority,
          { ...request, now: now() },
          deps.db,
        );
        if (noted.reopened && deps.onHandoffReopened) {
          // Off the call's path; the backstop starts it if this fails.
          void deps
            .onHandoffReopened([noted.handoffId])
            .catch((error: unknown) => {
              console.error(
                "[voice-agent] could not restart delivery of a reopened handoff; the hourly backstop will.",
                error instanceof Error ? error.message : error,
              );
            });
        }
        return noted.handoffId;
      } catch (error) {
        reportError(error, {
          ids: { callId: authority.callId },
          source: "voice-agent:hand-to-hermes",
        });
        return null;
      }
    };

    /**
     * The owner chose to hold for Hermes. Its answer, or — when Hermes fails
     * or is slower than ASK_HERMES_HOLD_MS — a call back noted in its place,
     * so a question they waited on is never simply dropped.
     */
    const askWhileHolding = async (
      question: string,
    ): Promise<VoiceLookupReply> => {
      let failure: string;
      try {
        const answer = await within(
          askOwnerAssistant(authority, { question }, deps.db, { assistant }),
          ASK_HERMES_HOLD_MS,
        );
        if (answer !== null) {
          return {
            answered: true,
            cue: ownerCallHermesAnswerCue(answer),
            text: answer,
          };
        }
        failure = "timeout";
      } catch (error) {
        // Hermes's own failure was reported by its client (src/hermes);
        // anything else is reported here.
        if (!(error instanceof DomainSideEffectError)) {
          reportError(error, {
            ids: { callId: authority.callId },
            source: "voice-agent:ask-hermes",
          });
        }
        failure = error instanceof Error ? error.name : "error";
      }
      const handoffId = await note({
        callBack: true,
        request: question,
        source: "hold_failed",
        timing: null,
      });
      return {
        answered: handoffId !== null,
        cue: handoffId ? OWNER_CALL_HOLD_FAILED_CUE : OWNER_CALL_HOLD_LOST_CUE,
        failure,
        text: handoffId ? `noted for a call back (handoff ${handoffId})` : null,
      };
    };

    return {
      callerClass: "owner",
      cues: {
        lookupFailed: OWNER_CALL_LOOKUP_FAILED_CUE,
        silenceFollowUp: OWNER_CALL_SILENCE_FOLLOW_UP_CUE,
        silenceGoodbye: OWNER_CALL_SILENCE_GOODBYE_CUE,
        wrapUp: OWNER_CALL_WRAP_UP_CUE,
      },
      desk: { canAskAssistant, kind: "owner_call" },
      greetingCue: ownerCallGreetingCue(briefing),
      hold: holdAudio ? { audio: holdAudio, lookups: [ASK_HERMES] } : null,
      instructions: voiceAgentOwnerCallInstructions(briefing, {
        canAskAssistant,
      }),
      lookup: async (request): Promise<VoiceLookupReply> => {
        if (request.name === "ask_hermes") {
          return askWhileHolding(request.question);
        }
        const timing = request.timing?.trim() || null;
        const handoffId = await note({
          callBack: request.call_back,
          request: request.request,
          source: "owner",
          timing,
        });
        return handoffId
          ? {
              answered: true,
              cue: ownerCallHandedCue({ callBack: request.call_back, timing }),
              text: `noted (handoff ${handoffId})`,
            }
          : {
              answered: false,
              cue: OWNER_CALL_HAND_FAILED_CUE,
              failure: "not_noted",
              text: null,
            };
      },
      // Noting a request for Hermes needs nothing connected: it is kept for
      // Hermes to pick up whether or not the service can reach it.
      lookups: [
        ...(canAskAssistant ? [ASK_HERMES_DEFINITION] : []),
        HAND_TO_HERMES_DEFINITION,
      ],
      silence: OWNER_CALL_SILENCE_POLICY,
    };
  };

  return async (claims) => {
    try {
      const authority = voiceCallAuthority(claims);
      const briefing = await readOwnerCallForVoice(authority, deps.db);
      if (briefing) return await ownerCallSetup(briefing, authority);
      return NO_BRIEFING_SETUP;
    } catch (error) {
      reportError(error, {
        ids: { callId: claims.callId },
        source: "voice-agent:owner-call-setup",
      });
      throw error;
    }
  };
}
