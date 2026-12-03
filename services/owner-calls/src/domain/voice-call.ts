// The authority a call's own media stream carries: the stream token the
// service signed for one call (src/voice/token.ts), checked when the stream
// opened. Whatever the call desk does on the call is done as this call and
// no other: the carrier call id must match the Call row it names.

export type VoiceCallAuthority = {
  readonly kind: "voice-call";
  readonly callId: string;
  readonly providerCallId: string;
};

export function voiceCallAuthority(claims: {
  readonly callId: string;
  readonly callControlId: string;
}): VoiceCallAuthority {
  return {
    callId: claims.callId,
    kind: "voice-call",
    providerCallId: claims.callControlId,
  };
}
