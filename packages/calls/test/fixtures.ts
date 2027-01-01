import { createHash, createHmac } from "node:crypto";
import { LiveKitMediaEngine, type CallEvent } from "../src/index.ts";

export const ring: CallEvent = {
  sourceId: "matrix", type: "ring", contact: "alice", externalId: "room", eventId: "e1",
};
export const credentials = { url: "wss://example.com", apiKey: "test-key", apiSecret: "test-secret" };

export function livekit(requests: string[] = []) {
  return new LiveKitMediaEngine({ ...credentials, fetch: async input => {
    requests.push(String(input));
    return Response.json({});
  } });
}

export function webhookToken(body: string, claims: object = {}, alg = "HS256") {
  const grant = { iss: credentials.apiKey, exp: Math.floor(Date.now() / 1000) + 60,
    sha256: createHash("sha256").update(body).digest("base64"), ...claims };
  const input = [{ alg }, grant].map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
  return input + "." + createHmac("sha256", credentials.apiSecret).update(input).digest("base64url");
}

export function decode(token: string, part = 1) {
  return JSON.parse(Buffer.from(token.split(".")[part]!, "base64url").toString());
}

export function form() {
  const data = new FormData();
  for (const name of ["remote.ogg", "local.ogg", "call.ogg"]) {
    data.set(name, new Blob(["OggS", name], { type: "audio/ogg" }), name);
  }
  return data;
}
