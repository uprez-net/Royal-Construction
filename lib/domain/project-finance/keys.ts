// The stable key a derived commitment is known by.
//
// A trade package is a tradie's committed bookings in one trade on the
// project. Scheduling the tradie from the Milestones tab or the Tradies tab
// writes the same booking rows, so both resolve to this one key, and the
// stored ProjectCommitment row for it (`sourceKey`) is unique per project: two
// entry points cannot make two commitments.

export const HBCF_COMMITMENT_KEY = "hbcf";

/** "the same trade": trimmed and lower-cased, as TradeSelection.tradeKey. */
export function tradeKeyOf(trade: string): string {
  return trade.trim().toLowerCase();
}

export function tradeCommitmentKey(tradieId: string, trade: string): string {
  return `trade:${tradieId}:${tradeKeyOf(trade)}`;
}

/** The tradie a trade key names, or null for any other key. */
export function parseTradeCommitmentKey(
  key: string,
): { readonly tradieId: string; readonly tradeKey: string } | null {
  const match = /^trade:([^:]+):(.+)$/.exec(key);
  return match ? { tradeKey: match[2], tradieId: match[1] } : null;
}

/** Whether a key names a derived commitment rather than a stored row id. */
export function isDerivedCommitmentKey(key: string): boolean {
  return key === HBCF_COMMITMENT_KEY || key.startsWith("trade:");
}
