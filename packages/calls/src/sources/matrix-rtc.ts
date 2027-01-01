import type { CallEvent, CallSourceAdapter } from "../contracts.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function matrixExternalId(room: string, slot = "m.call#room") {
  return slot === "m.call#room" || slot === "m.call#ROOM" ? room : JSON.stringify([room, slot]);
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
    let slot = content.slot_id ?? input.slot_id;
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
          slot = member?.slot_id ?? slot;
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
    if (typeof room_id !== "string" || !room_id) return null;
    if (slot !== undefined && (typeof slot !== "string" || !slot.trim())) return null;
    return { type: action, sourceId: this.id, externalId: matrixExternalId(room_id, slot),
      eventId: event_id, contact: sender, ...(callId && { matrixCallId: callId }) };
  }
}
