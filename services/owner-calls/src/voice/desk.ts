import { gateway, generateText, jsonSchema, tool } from "ai";
import { z } from "zod";

import {
  formatVoiceAgentTranscript,
  VOICE_AGENT_TOOLS,
  voiceAgentDeskInstructions,
  type VoiceAgentTurn,
} from "../domain/voice-agent.js";
import {
  ASK_HERMES_QUESTION_MAX_CHARS,
  voiceAgentOwnerDeskInstructions,
} from "../domain/voice-agent-owner-call.js";
import type { VoiceLookupDefinition, VoiceLookupRequest } from "./lookups.js";
import { VOICE_AGENT_DESK_MODEL } from "./settings.js";

// The call desk: the second model behind Mili, and the delegation agent of an
// owner call.
//
// GPT-Live carries the conversation but cannot call tools, so after each
// thing Mili says (and whenever Live delegates) this asks a fast text model on
// AI Gateway whether the call must now move on, and whether she is waiting on
// Hermes: a question while the owner holds (ask_hermes, answered by the
// Hermes agent on this server, live) or a request to note for after the call
// (hand_to_hermes). Its tool call is the decision; no tool means carry on.
//
// The model's arguments are parsed here (shape only); the domain decides
// again what each one does (owner-call.ts, owner-call-handoff.ts).

export type DeskDecision =
  | { readonly action: "end" }
  | { readonly action: "lookup"; readonly request: VoiceLookupRequest }
  | null;

/**
 * An owner call: nobody to transfer to, and the desk can pass a question to
 * Hermes when it is connected.
 */
export type DeskMode = {
  readonly kind: "owner_call";
  readonly canAskAssistant: boolean;
};

/** Long enough for a slow reply, short enough that a hung one is dropped. */
const DESK_TIMEOUT_MS = 8_000;

/**
 * The desk's output budget. Its model reasons, and the reasoning counts
 * against this before the tool call is written (lib/model.ts), so a tight cap
 * returns no tool call at all — the call never ends, transfers or looks
 * anything up. A lookup carries arguments (a question to Hermes is up to 400
 * characters), so this leaves a few hundred tokens beyond the reasoning.
 */
const DESK_MAX_OUTPUT_TOKENS = 800;

/** The shape of each lookup's arguments, as the desk model sends them. */
const LOOKUP_INPUT = z.discriminatedUnion("name", [
  z.object({
    name: z.literal("ask_hermes"),
    question: z.string().trim().min(1).max(ASK_HERMES_QUESTION_MAX_CHARS),
  }),
  z.object({
    call_back: z.boolean(),
    name: z.literal("hand_to_hermes"),
    request: z.string().trim().min(1).max(ASK_HERMES_QUESTION_MAX_CHARS),
    timing: z.string().trim().min(1).max(80).optional(),
  }),
]);

/** A desk tool call → a lookup request, or null when it is not one. */
export function parseLookupCall(
  toolName: string,
  input: unknown,
): VoiceLookupRequest | null {
  const args = input && typeof input === "object" ? input : {};
  const parsed = LOOKUP_INPUT.safeParse({ ...args, name: toolName });
  return parsed.success ? parsed.data : null;
}

function asTool(definition: {
  readonly description: string;
  readonly parameters: unknown;
}) {
  return tool({
    description: definition.description,
    inputSchema: jsonSchema<Record<string, unknown>>(
      JSON.parse(JSON.stringify(definition.parameters)) as Record<
        string,
        unknown
      >,
    ),
  });
}

const callTools = Object.fromEntries(
  VOICE_AGENT_TOOLS.map((definition) => [definition.name, asTool(definition)]),
);

function deskSystem(mode: DeskMode | undefined): string {
  return mode
    ? voiceAgentOwnerDeskInstructions({
        canAskAssistant: mode.canAskAssistant,
      })
    : voiceAgentDeskInstructions();
}

export async function decideCallMove(
  turns: readonly VoiceAgentTurn[],
  lookups: readonly VoiceLookupDefinition[] = [],
  mode?: DeskMode,
): Promise<DeskDecision> {
  const transcript = formatVoiceAgentTranscript(turns);
  if (!transcript) return null;
  const offered = new Set<string>(lookups.map((lookup) => lookup.name));
  const result = await generateText({
    abortSignal: AbortSignal.timeout(DESK_TIMEOUT_MS),
    maxOutputTokens: DESK_MAX_OUTPUT_TOKENS,
    messages: [{ content: transcript, role: "user" }],
    model: gateway(VOICE_AGENT_DESK_MODEL),
    providerOptions: {
      gateway: { tags: ["voice-agent", "mili-desk", "owner-calls"] },
    },
    system: deskSystem(mode),
    toolChoice: "auto",
    tools: {
      ...callTools,
      ...Object.fromEntries(
        lookups.map((lookup) => [lookup.name, asTool(lookup)]),
      ),
    },
  });
  // Moving the call on wins over a lookup in the same reply.
  for (const call of result.toolCalls) {
    if (call.toolName === "end_call") return { action: "end" };
  }
  for (const call of result.toolCalls) {
    if (!offered.has(call.toolName)) continue;
    const request = parseLookupCall(call.toolName, call.input);
    if (request) return { action: "lookup", request };
  }
  return null;
}
