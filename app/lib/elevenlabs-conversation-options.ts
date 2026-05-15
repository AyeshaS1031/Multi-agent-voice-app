import type { ConversationProviderProps } from "@elevenlabs/react";

/**
 * Voice uses WebSocket transport by default so we skip LiveKit/WebRTC. That avoids
 * `NegotiationError: negotiation timed out` on networks that block UDP or WebRTC.
 *
 * Opt into WebRTC: `NEXT_PUBLIC_ELEVENLABS_CONNECTION_TYPE=webrtc`
 * Optional region: `NEXT_PUBLIC_ELEVENLABS_SERVER_LOCATION` — us | global | eu-residency | in-residency
 */
export const ELEVENLABS_CONNECTION_TYPE: "webrtc" | "websocket" =
  process.env.NEXT_PUBLIC_ELEVENLABS_CONNECTION_TYPE === "webrtc"
    ? "webrtc"
    : "websocket";

/** Pass to ConversationProvider as `serverLocation={ELEVENLABS_SERVER_LOCATION}` (may be undefined). */
export const ELEVENLABS_SERVER_LOCATION:
  | ConversationProviderProps["serverLocation"]
  | undefined = (() => {
  const loc = process.env.NEXT_PUBLIC_ELEVENLABS_SERVER_LOCATION;
  if (
    loc === "us" ||
    loc === "global" ||
    loc === "eu-residency" ||
    loc === "in-residency"
  ) {
    return loc;
  }
  return undefined;
})();
