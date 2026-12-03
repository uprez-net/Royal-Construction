import { z } from "zod";

// Telnyx echoes a command's `client_state` (base64) on later events for that
// call. The service uses it to know which Call row an event is about.
//
// It is a hint, never authorisation: the event's signature is what makes it
// trustworthy, and the call is still looked up by its own id and checked to be
// an owner call (src/domain/call-events.ts).
//
//   c   Royal's Call.id
//   r   "a" — the owner's leg (the only leg an owner call has)
//   rk  this recording is the conversation's (with Mili)

const schema = z.object({
  c: z.string().max(64).optional(),
  r: z.enum(["a", "b"]),
  rk: z.literal(1).optional(),
});

export type TelnyxClientState = z.infer<typeof schema>;

export function encodeClientState(state: TelnyxClientState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64");
}

export function decodeClientState(raw: unknown): TelnyxClientState | null {
  if (typeof raw !== "string" || !raw || raw.length > 8_000) return null;
  try {
    const parsed = schema.safeParse(
      JSON.parse(Buffer.from(raw, "base64").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
