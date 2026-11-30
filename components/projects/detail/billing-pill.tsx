"use client";

import { StatusPill } from "@/components/common/status-pill";
import {
  BILLING_STATE_LABELS,
  type BookingBillingState,
} from "@/lib/domain/tradies/billing-rules";

const BILLING_TONE: Record<
  BookingBillingState,
  "neutral" | "primary" | "success" | "warning" | "danger"
> = {
  INVOICED: "success",
  INVOICED_UNPRICED: "warning",
  NOT_INVOICED: "neutral",
  OVER_INVOICED: "danger",
  PART_INVOICED: "primary",
};

/** Where a booking is up to with its invoices, as a labelled pill. */
export function BillingPill({ state }: { state: BookingBillingState }) {
  return (
    <StatusPill tone={BILLING_TONE[state]}>
      {BILLING_STATE_LABELS[state]}
    </StatusPill>
  );
}
