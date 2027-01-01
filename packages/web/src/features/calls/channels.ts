export const defaultChannels = [
  { value: "webrtc", label: "Browser" },
  { value: "sip", label: "Phone" },
  { value: "whatsapp", label: "WhatsApp" },
];

export function channelLabel(id: string, channels = defaultChannels) {
  const label = channels.find((channel) => channel.value === id)?.label;
  if (label === "WebRTC") return "Browser";
  if (label === "SIP") return "Phone";
  return (
    label ??
    ({ "matrix-rtc": "WhatsApp", "webrtc-room": "Browser", "livekit-sip": "Phone" } as Record<string, string>)[
      id
    ] ??
    id
  );
}
