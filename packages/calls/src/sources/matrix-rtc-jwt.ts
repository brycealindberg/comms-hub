import { createHash, randomUUID } from "node:crypto";
import { CallError, type CallMediaEngine } from "../contracts.ts";
import { matrixExternalId } from "./matrix-rtc.ts";
import type { CallsService } from "../service.ts";

export interface MatrixRtcJwtOptions {
  matrixHomeservers: Readonly<Record<string, string>>;
  serviceToken?: string | Readonly<Record<string, string>>;
  membershipChecker?: (roomId: string, userId: string, serverName: string) => boolean | Promise<boolean>;
  media: Pick<CallMediaEngine, "mintParticipantToken">;
  publicLiveKitUrl: string;
  calls?: CallsService;
  fetch?: typeof fetch;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new CallError(400, "Invalid MatrixRTC request");
  }
  return value;
}

function alias(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64").replace(/=+$/, "");
}

export class MatrixRtcJwtFocus {
  private readonly options: MatrixRtcJwtOptions;
  private readonly servers = new Map<string, URL>();

  constructor(options: MatrixRtcJwtOptions) {
    this.options = options;
    if (!["ws:", "wss:"].includes(new URL(options.publicLiveKitUrl).protocol)) throw new Error("Invalid SFU URL");
    for (const [server, base] of Object.entries(options.matrixHomeservers)) {
      const url = new URL(base);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Invalid Matrix homeserver URL");
      }
      this.servers.set(server, url);
    }
  }

  private async get(url: URL, token?: string) {
    const response = await (this.options.fetch ?? fetch)(url, {
      redirect: "error", signal: AbortSignal.timeout(10000),
      headers: token ? { Authorization: "Bearer " + token } : {},
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CallError(token ? 403 : 401, "Matrix verification failed");
    }
    const result: unknown = await response.json();
    if (!object(result)) throw new CallError(502, "Invalid Matrix response");
    return result;
  }

  private async joined(base: URL, server: string, room: string, user: string) {
    const { membershipChecker, serviceToken } = this.options;
    if (membershipChecker) return (await membershipChecker(room, user, server)) === true;
    const token = typeof serviceToken === "string" ? serviceToken
      : serviceToken && Object.hasOwn(serviceToken, server) ? serviceToken[server] : undefined;
    if (!token?.trim()) return false;
    const path = "/_matrix/client/v3/rooms/" + encodeURIComponent(room) + "/joined_members";
    const { joined } = await this.get(new URL(path, base), token);
    return object(joined) && Object.hasOwn(joined, user) && object(joined[user]);
  }

  async issue(data: Record<string, unknown>) {
    const { openid_token: openid, member = {} } = data;
    if (!object(openid) || !object(member)) throw new CallError(400, "Invalid MatrixRTC request");
    const server = field(openid.matrix_server_name);
    const base = this.servers.get(server);
    if (!base) throw new CallError(403, "Unknown Matrix server");
    const room = field(data.room ?? data.room_id);
    const device = field(data.device_id ?? member.claimed_device_id ?? member.device_id);
    if (!/^!\S+$/.test(room) || (data.room_id !== undefined && data.room_id !== room) ||
        [member.claimed_device_id, member.device_id].some(value => value !== undefined && value !== device)) {
      throw new CallError(400, "Invalid MatrixRTC room or device");
    }
    const slot = data.slot_id === undefined || data.slot_id === "m.call#ROOM" ? "m.call#room" : field(data.slot_id);
    const url = new URL("/_matrix/federation/v1/openid/userinfo", base);
    url.searchParams.set("access_token", field(openid.access_token));
    const { sub } = await this.get(url);
    if (typeof sub !== "string" || !/^@[^:\s]+:/.test(sub) || sub.slice(sub.indexOf(":") + 1) !== server) {
      throw new CallError(401, "Invalid Matrix identity");
    }
    if ([member.claimed_user_id, member.user_id].some(value => value !== undefined && value !== sub) ||
        !await this.joined(base, server, room, sub)) {
      throw new CallError(403, "Matrix room membership required");
    }
    const identity = member.id === undefined ? sub + ":" + device : alias(sub, device, field(member.id));
    const { calls, media, publicLiveKitUrl } = this.options;
    let liveRoom = alias(room, slot);
    if (calls) {
      const externalId = matrixExternalId(room, slot);
      const call = await calls.handleEvent({ type: "ring", sourceId: "matrix-rtc",
        externalId, eventId: randomUUID(), contact: sub });
      if (!call) throw new CallError(409, "Matrix call unavailable");
      liveRoom = call.id;
    }
    const jwt = await media.mintParticipantToken({ room: liveRoom, identity });
    return { url: publicLiveKitUrl, jwt };
  }
}
