// What the call desk can run on an owner call, for Mili.
//
// In the app this is Royal's catalogue of CRM lookups (projects, leads,
// offers, bookings) for a verified caller. Here there are only the two that
// reach Hermes: a question while the owner holds (ask_hermes) and a request
// noted for after the call (hand_to_hermes). Anything about Royal's own
// records is Hermes's to look up through Royal's MCP channel: one source, not
// a second copy of the app's catalogue on this server.

export type VoiceLookupRequest =
  /** A question passed to Hermes while the owner holds (owner-call.ts). */
  | { readonly name: "ask_hermes"; readonly question: string }
  /**
   * Something the owner asked for — a call back with the details, or a thing
   * to do — noted for Hermes once the call ends (owner-call-handoff.ts).
   */
  | {
      readonly name: "hand_to_hermes";
      readonly request: string;
      readonly call_back: boolean;
      /** When they want the call back, in their own words, if they said. */
      readonly timing?: string;
    };

export type VoiceLookupName = VoiceLookupRequest["name"];

export type VoiceLookupDefinition = {
  readonly name: VoiceLookupName;
  readonly description: string;
  /** JSON Schema for the call desk's tool. */
  readonly parameters: {
    readonly type: "object";
    readonly additionalProperties: false;
    readonly properties: Record<string, unknown>;
    readonly required: readonly string[];
  };
  /** How long Mili waits for it; the session's default when absent. */
  readonly timeoutMs?: number;
};
