import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { CallError, type CallMediaEngine, type MediaEvent, type ParticipantGrant } from "../contracts.ts";

export interface LiveKitOptions {
  url: string;
  apiKey: string;
  apiSecret: string;
  fetch?: typeof fetch;
}
function encode(data: unknown) {
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

export class LiveKitMediaEngine implements CallMediaEngine {
  private readonly options: LiveKitOptions;
  private readonly base: URL;

  constructor(options: LiveKitOptions) {
    if (!options.apiKey || !options.apiSecret) throw new Error("Missing LiveKit credentials");
    this.options = options;
    this.base = new URL(options.url.replace(/^ws(s?):/, "http$1:"));
  }

  private sign(data: string) {
    return createHmac("sha256", this.options.apiSecret).update(data).digest("base64url");
  }

  private token(video: Record<string, unknown>, sub?: string) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: this.options.apiKey, sub, nbf: now, exp: now + 300, video };
    const data = encode({ alg: "HS256", typ: "JWT" }) + "." + encode(claims);
    return data + "." + this.sign(data);
  }

  mintParticipantToken({ identity, room, canPublish = true, canSubscribe = true, canPublishData,
    hidden = false, recorder = false }: ParticipantGrant) {
    if (!room || !identity) throw new Error("Room and identity required");
    return this.token({ roomJoin: true, room, canPublish, canSubscribe, canPublishData, hidden, recorder }, identity);
  }

  verifyWebhook(body: Uint8Array, authorization: string): MediaEvent {
    try {
      const parts = authorization.replace(/^Bearer /i, "").split(".");
      const [header, payload, signature] = parts;
      if (parts.length !== 3 || !header || !payload || !signature ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(header + "." + payload)))) {
        throw new Error();
      }
      const { alg } = JSON.parse(Buffer.from(header, "base64url").toString());
      const { iss, exp, nbf, sha256 } = JSON.parse(Buffer.from(payload, "base64url").toString());
      const now = Math.floor(Date.now() / 1000);
      if (alg !== "HS256" || iss !== this.options.apiKey || !Number.isFinite(exp) || exp <= now ||
          (nbf !== undefined && (!Number.isFinite(nbf) || nbf > now)) ||
          sha256 !== createHash("sha256").update(body).digest("base64")) throw new Error();
    } catch {
      throw new CallError(401, "Invalid LiveKit webhook");
    }
    try {
      const event = JSON.parse(Buffer.from(body).toString());
      if (!event.id || typeof event.id !== "string" || typeof event.event !== "string" ||
          (event.room && typeof event.room.name !== "string")) throw new Error();
      return event;
    } catch {
      throw new CallError(400, "Invalid LiveKit event");
    }
  }

  private async request(method: string, body: object, grant: Record<string, unknown>) {
    const response = await (this.options.fetch ?? fetch)(
      new URL("/twirp/livekit.RoomService/" + method, this.base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.token(grant) },
        body: JSON.stringify(body),
      });
    if (!response.ok) throw new Error("LiveKit " + method + " failed: " + response.status);
    return response;
  }

  async createRoom(room: string) {
    await this.request("CreateRoom", { name: room }, { roomCreate: true });
  }
  async endRoom(room: string) {
    await this.request("DeleteRoom", { room }, { roomCreate: true });
  }
  async listParticipants(room: string): Promise<{ identity: string; sid: string }[]> {
    const response = await this.request("ListParticipants", { room }, { roomAdmin: true, room });
    return (await response.json()).participants ?? [];
  }
}
