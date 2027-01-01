import type { CallEvent, CallSourceAdapter } from "../contracts.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class MatrixRtcCallSource implements CallSourceAdapter {
  readonly kind = "matrix-rtc";
  readonly id: string;
  constructor(id = "matrix-rtc") {
    this.id = id;
  }

  normalize(input: unknown): CallEvent | null {
    if (!object(input) || !object(input.content)) return null;
    const { type, event_id, sender, room_id, content } = input;
    if (typeof event_id !== "string" || !event_id || typeof sender !== "string" || !sender) return null;
    let action: CallEvent["type"];
    let callId = content.call_id;
    switch (type) {
      case "org.matrix.msc4075.rtc.notification":
        if (content.notification_type === "ring") action = "ring";
        else if (["cancel", "cancelled", "canceled", "hangup"].includes(String(content.notification_type))) {
          action = "hangup";
        } else return null;
        break;
      case "m.call.invite":
        action = "ring";
        break;
      case "org.matrix.msc3401.call.member":
      case "m.call.member": {
        const members = content.memberships;
        if (Array.isArray(members)) {
          const member = members.find(m => object(m) && m.application === "m.call");
          if (members.length && !member) return null;
          callId = member?.call_id ?? callId;
          action = member ? "answer" : "hangup";
        } else if (Object.keys(content).length === 0) {
          action = "hangup";
        } else {
          if (content.application !== "m.call" && typeof callId !== "string") return null;
          action = "answer";
        }
        break;
      }
      case "m.call.hangup":
        action = content.reason === "user_busy" ? "decline" : "hangup";
        break;
      default: return null;
    }
    if (callId != null && typeof callId !== "string") return null;
    const externalId = callId || room_id;
    if (!externalId || typeof externalId !== "string") return null;
    return { type: action, sourceId: this.id, externalId, eventId: event_id, contact: sender };
  }
}
