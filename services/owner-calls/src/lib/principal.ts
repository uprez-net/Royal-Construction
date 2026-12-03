import { DomainAuthorizationError } from "./errors.js";

// Who is acting, as the ported domain code records it.
//
// The app's domain takes a principal (a signed-in user, a system job, an
// anonymous visitor). Here every caller is a system channel: Hermes over the
// local API (authenticated by OWNER_CALLS_API_TOKEN), the carrier's verified
// webhooks, and the service's own timers. The shape matches the app's
// SystemPrincipal, so events written here read the same as the app's
// ("system:hermes", "system:timer:owner-call").

export type SystemPrincipal = {
  readonly kind: "system";
  readonly reason: string;
};

export type DomainPrincipal = SystemPrincipal;

export function systemPrincipal(reason: string): SystemPrincipal {
  return { kind: "system", reason };
}

export function describePrincipal(principal: DomainPrincipal): string {
  return `system:${principal.reason}`;
}

/**
 * The app's guard for "an admin or a trusted system channel". Every caller of
 * this service is a system channel, authenticated before it reaches the
 * domain, so this only keeps the ported code's shape.
 */
export function requireAdminPrincipal(principal: DomainPrincipal): void {
  if ((principal as { kind: string }).kind !== "system") {
    throw new DomainAuthorizationError(
      "Only Agent Factory or the service itself may act on owner calls.",
    );
  }
}

/** Hermes, through the local API (src/http/api.ts). */
export const HERMES_PRINCIPAL = systemPrincipal("hermes");
/** The carrier's verified webhooks and the call's media stream. */
export const CARRIER_PRINCIPAL = systemPrincipal("comms-webhook");
/** The service's own timers and the hourly backstop. */
export const TIMER_PRINCIPAL = systemPrincipal("timer:owner-call");
export const HANDOFF_PRINCIPAL = systemPrincipal("timer:owner-call-handoff");
export const RECORDING_PRINCIPAL = systemPrincipal("timer:call-recording");
