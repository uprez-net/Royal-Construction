import type { CommsProvider } from "@prisma/client";

import type { CommsProviderName } from "../lib/comms.js";

// Small helpers the ported call code shares, from the app's
// lib/domain/comms/shared.ts.

const TO_ENUM: Record<CommsProviderName, CommsProvider> = {
  telnyx: "TELNYX",
  twilio: "TWILIO",
};

export function providerColumn(name: CommsProviderName): CommsProvider {
  return TO_ENUM[name];
}

/** "+61412345678" → "+61412***678", for logs. Never log a whole number. */
export function maskNumber(e164: string | null | undefined): string {
  if (!e164) return "unknown";
  return e164.length > 7 ? `${e164.slice(0, 6)}***${e164.slice(-3)}` : "***";
}
