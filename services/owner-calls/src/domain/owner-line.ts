import type { CommsOwnerLine } from "@prisma/client";

import type { DomainDb } from "../lib/db.js";

// The owner line: the business owner's own phone, the only number an owner
// call can ever ring. An admin sets it in the Royal app (Admin → Phone & SMS),
// which owns the row; this service only reads it. Hermes names what to say,
// never who to call, so a leaked API token can bother the owner but cannot
// dial anyone else on the Telnyx account.

const OWNER_LINE_ID = "owner";

export type OwnerLineRecord = {
  /** How Mili greets whoever answers: "Raj". */
  readonly nickname: string;
  readonly e164: string;
  readonly updatedAt: Date;
};

function toRecord(row: CommsOwnerLine): OwnerLineRecord {
  return { e164: row.e164, nickname: row.nickname, updatedAt: row.updatedAt };
}

/**
 * Never one of the numbers calls come from (Hermes's own Telnyx number, or a
 * Royal business number listed in OWNER_CALLS_BLOCKED_NUMBERS): Mili would
 * ring a line she answers herself. The app checks Royal's numbers when the
 * line is saved; this is checked again when a call is placed.
 */
export function isBusinessNumber(
  e164: string,
  businessNumbers: readonly { readonly e164: string }[],
): boolean {
  return businessNumbers.some((number) => number.e164 === e164);
}

/** The owner line for placing a call, or null when none is set. */
export async function readOwnerLine(
  db: DomainDb,
): Promise<OwnerLineRecord | null> {
  const row = await db.commsOwnerLine.findUnique({
    where: { id: OWNER_LINE_ID },
  });
  return row ? toRecord(row) : null;
}
