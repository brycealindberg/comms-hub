import { randomUUID } from "node:crypto";
import { CallError, type CallEvent, type CallSourceAdapter } from "../contracts.ts";

export interface MatrixRtcSignalingOptions {
  homeserverUrl?: string;
  accessToken?: string;
  focusUrl?: string;
  deviceId?: string;
  fetch?: typeof fetch;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function matrixExternalId(room: string, slot = "m.call#room") {
  return slot === "m.call#room" || slot === "m.call#ROOM" ? room : JSON.stringify([room, slot]);
}

function parseRoomId(externalId: string): string | null {
  if (/^!\S+$/.test(externalId)) return externalId;
  if (externalId.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(externalId);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && /^!\S+$/.test(parsed[0])) {
        return parsed[0];
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** A bridge names its device in the answer, in the sticky key or in the state key. */
function senderDevice(sender: string, content: Record<string, unknown>, stateKey: unknown) {
  if (typeof content.device_id === "string" && content.device_id) return content.device_id;
  for (const [key, separator] of [[content.sticky_key, ":"], [stateKey, "_"]] as const) {
    if (typeof key === "string" && key.startsWith(sender + separator)) return key.slice(sender.length + 1) || undefined;
  }
}

export class MatrixRtcCallSource implements CallSourceAdapter {
  readonly kind = "matrix-rtc";
  readonly id: string;
  private readonly signaling?: {
    homeserver: URL;
    accessToken: string;
    focusUrl: string;
    deviceId: string;
    fetch: typeof fetch;
  };
  private userIdPromise?: Promise<string>;
  private ownStateKey?: string;

  constructor(id = "matrix-rtc", options?: MatrixRtcSignalingOptions) {
    this.id = id;
    if (options?.homeserverUrl && options.accessToken?.trim()) {
      const homeserver = new URL(options.homeserverUrl);
      if (!["http:", "https:"].includes(homeserver.protocol) || homeserver.username || homeserver.password) {
        throw new Error("Invalid Matrix homeserver URL");
      }
      const focusUrl = options.focusUrl?.trim() || new URL("/livekit/jwt", homeserver).toString();
      this.signaling = {
        homeserver,
        accessToken: options.accessToken.trim(),
        focusUrl,
        deviceId: options.deviceId?.trim() || "COMMSHUB",
        fetch: options.fetch ?? fetch,
      };
    }
  }

  private resolveUserId(): Promise<string> {
    return this.userIdPromise ??= this.lookUpUserId().catch(error => {
      this.userIdPromise = undefined;
      throw error;
    });
  }

  private async lookUpUserId(): Promise<string> {
    const sig = this.signaling;
    if (!sig) throw new CallError(400, "Matrix calling is not configured");
    const response = await sig.fetch(new URL("/_matrix/client/v3/account/whoami", sig.homeserver), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + sig.accessToken },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CallError(502, "Matrix identity lookup failed");
    }
    const body: unknown = await response.json();
    if (!object(body) || typeof body.user_id !== "string" || !/^@[^:\s]+:/.test(body.user_id)) {
      throw new CallError(502, "Invalid Matrix whoami response");
    }
    return body.user_id;
  }

  private async putMatrix(path: string, body: object) {
    const sig = this.signaling;
    if (!sig) return;
    const response = await sig.fetch(new URL(path, sig.homeserver), {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: "Bearer " + sig.accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    await response.body?.cancel();
    if (!response.ok) throw new CallError(502, "Matrix signaling HTTP " + response.status);
  }

  get reportsPickup() {
    return Boolean(this.signaling);
  }

  async isSelf(contact: string) {
    return Boolean(this.signaling) && contact === await this.resolveUserId();
  }

  private async membershipPath(roomId: string, deviceId: string) {
    this.ownStateKey = "_" + await this.resolveUserId() + "_" + deviceId + "_m.call";
    return "/_matrix/client/v3/rooms/" + encodeURIComponent(roomId)
      + "/state/org.matrix.msc3401.call.member/" + encodeURIComponent(this.ownStateKey);
  }

  private async publishMembership(roomId: string, sessionId: string, marker: object = {}) {
    const sig = this.signaling;
    if (!sig) return;
    await this.putMatrix(await this.membershipPath(roomId, sig.deviceId), {
      application: "m.call",
      call_id: "",
      scope: "m.room",
      device_id: sig.deviceId,
      session_id: sessionId,
      ...marker,
      lifetime: 14400000,
      foci_preferred: [{
        type: "livekit",
        livekit_alias: roomId,
        livekit_service_url: sig.focusUrl,
      }],
    });
  }

  private async clearMembership(roomId: string) {
    const sig = this.signaling;
    if (!sig) return;
    await this.putMatrix(await this.membershipPath(roomId, sig.deviceId), {});
  }

  dialTarget(contact: string): string {
    if (!this.signaling) throw new CallError(400, "Matrix calling is not configured");
    const roomId = parseRoomId(contact.trim());
    if (!roomId) throw new CallError(400, "Matrix dial requires a Matrix room ID");
    return roomId;
  }

  async dial(contact: string, room: string): Promise<string> {
    const roomId = this.dialTarget(contact);
    // The bridge starts a call only when we weren't already in one, and a crash can leave an old membership.
    await this.clearMembership(roomId);
    await this.publishMembership(roomId, room);
    return roomId;
  }

  async answer(externalId: string, room: string): Promise<void> {
    if (!this.signaling) return;
    const roomId = parseRoomId(externalId);
    if (!roomId) return;
    // The bridge must not call the other person back when their call is already gone.
    await this.publishMembership(roomId, room, { "io.commshub.call.answer": true });
  }

  async decline(externalId: string, matrixCallId?: string | null): Promise<void> {
    if (!this.signaling) return;
    const roomId = parseRoomId(externalId);
    if (!roomId) return;
    const path = "/_matrix/client/v3/rooms/" + encodeURIComponent(roomId)
      + "/send/org.matrix.msc4310.rtc.decline/" + encodeURIComponent("ch-" + randomUUID());
    await this.putMatrix(path, matrixCallId ? { call_id: matrixCallId } : {});
  }

  async hangup(externalId: string): Promise<void> {
    if (!this.signaling) return;
    const roomId = parseRoomId(externalId);
    if (!roomId) return;
    await this.clearMembership(roomId);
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
      case "org.matrix.msc4075.call.notify":
        if (content.notification_type === "ring") action = "ring";
        else if (["cancel", "cancelled", "canceled", "hangup"].includes(String(content.notification_type))) {
          action = "hangup";
        } else return null;
        break;
      case "io.commshub.call.answered":
        action = "pickup";
        callId = undefined;
        break;
      case "org.matrix.msc4310.rtc.decline":
        action = "decline";
        break;
      case "m.call.invite":
        action = "ring";
        break;
      case "org.matrix.msc3401.call.member":
      case "org.matrix.msc4143.rtc.member":
      case "m.call.member": {
        const members = content.memberships;
        if (Array.isArray(members)) {
          const member = members.find(m => object(m) && m.application === "m.call");
          if (members.length && !member) return null;
          callId = member?.call_id ?? callId;
          slot = member?.slot_id ?? slot;
          action = member ? "answer" : "hangup";
        } else if (Object.keys(content).every(key => key === "sticky_key" || key === "msc4354_sticky_key")) {
          // The bridge removes our own membership when it can't start the call.
          action = this.ownStateKey !== undefined && input.state_key === this.ownStateKey ? "fail" : "hangup";
        } else {
          const app = content.application;
          const isCallApp = app === "m.call" || (object(app) && (app.type === "m.call" || app.application === "m.call"));
          if (!isCallApp && typeof callId !== "string") return null;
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
    const device = senderDevice(sender, content, input.state_key);
    return { type: action, sourceId: this.id, externalId: matrixExternalId(room_id, slot),
      eventId: event_id, contact: sender, ...(callId && { matrixCallId: callId }), ...(device && { device }),
      ...(typeof input.origin_server_ts === "number" && { at: input.origin_server_ts }) };
  }
}
