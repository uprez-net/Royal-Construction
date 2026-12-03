// The reference a supplier order goes out with, and how a supplier's bill is
// matched back to it.
//
// Merchants print the customer's order number on their invoice ("Your ref",
// "PO number"), so the reference is what places an emailed bill on its
// project and order. Pure and dependency-free, like the tradie references:
// the email template renders it and the mail workflow reads it.

export const SUPPLIER_ORDER_REF_PREFIX = "RCPO";

/**
 * Case-insensitive, and tolerant of the hyphen being dropped or turned into a
 * space: a merchant's system that copies "our ref" into a fixed-width field
 * often does both.
 */
const SUPPLIER_ORDER_REF_RE = /\bRCPO[-\s]?([0-9A-F]{12})\b/i;

/** Six random bytes, as the other mail tokens: unguessable enough, not secret. */
export function generateSupplierOrderRef(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `${SUPPLIER_ORDER_REF_PREFIX}-${hex}`;
}

/** The first order reference found, normalised to "RCPO-XXXXXXXXXXXX". */
export function extractSupplierOrderRef(
  ...texts: readonly (string | null | undefined)[]
): string | null {
  for (const text of texts) {
    const match = text ? SUPPLIER_ORDER_REF_RE.exec(text) : null;
    if (match) return `${SUPPLIER_ORDER_REF_PREFIX}-${match[1].toUpperCase()}`;
  }
  return null;
}
