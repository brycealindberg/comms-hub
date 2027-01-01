export const defaultChannels = [
  { value: "webrtc", label: "WebRTC" },
  { value: "sip", label: "SIP" },
  { value: "whatsapp", label: "WhatsApp" },
];

export function channelLabel(id: string, channels = defaultChannels) {
  return (
    channels.find((channel) => channel.value === id)?.label ??
    ({ "matrix-rtc": "WhatsApp", "webrtc-room": "WebRTC", "livekit-sip": "SIP" } as Record<string, string>)[
      id
    ] ??
    id
  );
}
