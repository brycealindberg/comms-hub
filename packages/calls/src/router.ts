import type { IncomingMessage, ServerResponse } from "node:http";
import { CallError, type CallScope, type NotifierKind } from "./contracts.ts";
import { streamAudio } from "./audio.ts";
import type { MatrixRtcJwtFocus } from "./sources/matrix-rtc-jwt.ts";
import type { CallsService } from "./service.ts";

export interface CallPrincipal {
  identity: string;
  scopes: readonly CallScope[];
}
export type CallsAuth = (request: IncomingMessage) => CallPrincipal | null | Promise<CallPrincipal | null>;

async function readBody(request: IncomingMessage, limit = 65536) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new CallError(413, "Request too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function json(request: IncomingMessage, allowEmpty = true): Promise<Record<string, unknown>> {
  const body = await readBody(request);
  if (!body.length && allowEmpty) return {};
  try {
    const data = JSON.parse(body.toString());
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    throw new CallError(400, "Invalid JSON");
  }
  throw new CallError(400, "Expected object");
}

function field(data: Record<string, unknown>, key: string) {
  const value = data[key];
  if (typeof value !== "string" || !value.trim() || value.length > 1024 || /[\r\n]/.test(value)) {
    throw new CallError(400, "Invalid " + key);
  }
  return value;
}

async function multipart(request: IncomingMessage, limit: number) {
  const contentType = request.headers["content-type"] ?? "";
  if (!/^multipart\/form-data;/i.test(contentType)) throw new CallError(415, "Expected multipart form");
  if (Number(request.headers["content-length"]) > limit) throw new CallError(413, "Request too large");
  const chunks = request.iterator({ destroyOnReturn: false });
  let size = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done) return controller.close();
      size += value.length;
      if (size > limit) throw new CallError(413, "Request too large");
      controller.enqueue(value);
    },
  });
  try {
    return await new Response(body, { headers: { "content-type": contentType } }).formData();
  } catch (error) {
    if (error instanceof CallError) throw error;
    throw new CallError(400, "Invalid multipart form");
  } finally {
    await chunks.return?.();
  }
}

function stream(service: CallsService, response: ServerResponse) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
  });
  response.write(": connected\n\n");
  const unsubscribe = service.subscribe(call => {
    if (!response.write("event: call\ndata: " + JSON.stringify(call) + "\n\n")) response.end();
  });
  const heartbeat = setInterval(() => response.write(": ping\n\n"), 20000);
  heartbeat.unref();
  response.once("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

export function createCallsRouter(service: CallsService, auth: CallsAuth, focus?: MatrixRtcJwtFocus) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const path = request.url?.split("?")[0] ?? "";
    const rtc = focus && /^\/(?:api\/calls\/matrix-rtc|livekit\/jwt)\/(healthz|sfu\/get)$/.exec(path);
    if (!rtc && !/^\/api\/calls(?:\/|$)/.test(path)) return false;
    const { method } = request;
    function send(data: unknown, status = 200) {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(data));
      return true;
    }
    try {
      if (focus && rtc) {
        if (method === "GET" && rtc[1] === "healthz") return send({ ok: true });
        if (method === "POST" && rtc[1] === "sfu/get") return send(await focus.issue(await json(request)));
        throw new CallError(405, "Method not allowed");
      }
      if (method === "POST" && (path === "/api/calls/webhooks/livekit" || path === "/api/calls/webhook/livekit")) {
        await service.livekitWebhook(await readBody(request, 1024 * 1024), request.headers.authorization ?? "");
        return send({ ok: true });
      }
      let principal;
      try { principal = await auth(request); } catch { throw new CallError(401, "Unauthorized"); }
      if (!principal || typeof principal.identity !== "string" || !principal.identity.trim() ||
        !Array.isArray(principal.scopes)) throw new CallError(401, "Unauthorized");
      const scopes = principal.scopes;
      function requireScope(scope: CallScope) {
        if (!scopes.includes(scope)) throw new CallError(403, "Forbidden");
      }
      const [, , , id, action, ...extra] = path.split("/");
      if (id === "settings" || id === "setup-status" || id === "self-test") {
        if (action !== undefined) throw new CallError(404, "Unknown route");
        if (method === "GET" && id === "settings") {
          requireScope("calls:read");
          return send(service.getSettings());
        }
        if (method === "PATCH" && id === "settings") {
          requireScope("calls:dial");
          return send(service.updateSettings(await json(request, false)));
        }
        if (method === "GET" && id === "setup-status") {
          requireScope("calls:read");
          return send(await service.getSetupStatus());
        }
        if (method === "POST" && id === "self-test") {
          requireScope("calls:dial");
          return send(await service.runSelfTest());
        }
        throw new CallError(405, "Method not allowed");
      }
      if (method === "GET" && id === "contacts" && action === undefined) {
        requireScope("calls:dial");
        const params = new URL(request.url ?? "", "http://localhost").searchParams;
        const query = params.get("q") ?? "";
        const limit = Number(params.get("limit") ?? 50);
        if (query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
          throw new CallError(400, "Invalid contact search");
        }
        return send(service.listContacts(query, limit));
      }
      if (method === "GET" && id && ((action === "audio" && !extra.length) ||
          (action === "tracks" && extra.length === 2 && extra[1] === "audio"))) {
        requireScope("calls:read");
        const name = action === "audio" ? "call.ogg" : extra[0];
        if (!service.mediaDir || !name || !service.store.getCallWithTracks(id)?.tracks.some(t => t.name === name)) {
          throw new CallError(404, "Recording not found");
        }
        await streamAudio(service.mediaDir, id, name, request.headers.range, response);
        return true;
      }
      if (extra.length) throw new CallError(404, "Unknown route");
      if (method === "GET" && !action) {
        requireScope("calls:read");
        if (!id) {
          const settings = service.getSettings();
          return send(service.store.listCalls().map(call => service.withConfirmation(call, settings)));
        }
        if (id === "events") {
          stream(service, response);
          return true;
        }
        const call = service.store.getCallWithTracks(id);
        if (!call) throw new CallError(404, "Call not found");
        if (service.mediaDir) {
          const prefix = "/api/calls/" + encodeURIComponent(id);
          for (const track of call.tracks) {
            track.audioUrl = prefix + "/tracks/" + encodeURIComponent(track.name) + "/audio";
            if (track.name === "call.ogg") call.audioUrl = prefix + "/audio";
          }
        }
        return send(service.withConfirmation(call));
      }
      if (method === "POST" && (!id || id === "dial") && !action) {
        requireScope("calls:dial");
        const data = await json(request);
        return send(await service.dial(data.sourceId === undefined ? "webrtc" : field(data, "sourceId"), field(data, "contact")), 201);
      }
      if (id === "devices") {
        requireScope("calls:devices");
        if (method === "POST" && !action) {
          const data = await json(request);
          const kind = field(data, "kind") as NotifierKind;
          const token = field(data, "token");
          const deviceId = field(data, "id");
          if (!["apns-voip", "sse-web", "ntfy", "webhook"].includes(kind) ||
              deviceId.includes("/") || (kind === "apns-voip" && !/^[a-f0-9]+$/i.test(token))) {
            throw new CallError(400, "Invalid device");
          }
          service.store.registerDevice({ id: deviceId, kind, token });
          return send({ id: deviceId }, 201);
        }
        if (method === "DELETE" && action) {
          service.store.deactivateDevice(action);
          return send({ ok: true });
        }
      }
      if (method === "POST" && id && action) {
        if (action === "recording-status") {
          requireScope("calls:ingest");
          const { status, error } = await json(request);
          if ((status !== "recording" && status !== "failed") ||
              (error !== undefined && typeof error !== "string")) throw new CallError(400, "Invalid recorder status");
          const call = await service.recordingStatus(id, status);
          return send({ id, recordingStatus: call.recordingStatus });
        }
        if (action === "recordings" || action === "recording-complete") {
          requireScope("calls:ingest");
          const form = await multipart(request, service.maxRecordingBytes);
          const call = action === "recording-complete" && request.headers["idempotency-key"] === id
            ? await service.deliverRecording(id, form) : await service.ingest(id, form);
          return send({ id, state: call.state });
        }
        requireScope("calls:join");
        if (action === "join") {
          const data = await json(request);
          let identity = principal.identity;
          if (data.clientId !== undefined) {
            if (typeof data.clientId !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(data.clientId)) {
              throw new CallError(400, "Invalid clientId");
            }
            identity = `${principal.identity}:${data.clientId}`;
          }
          return send(await service.join(id, identity, data.record === true));
        }
        if (action === "consent") {
          const data = await json(request);
          const confirmed = data.granted === true;
          if (!confirmed && data.manual !== true) throw new CallError(400, "Explicit consent confirmation is required");
          return send(await service.confirmConsent(id, data.notice, confirmed));
        }
        if (action === "decline") return send(await service.decline(id));
        if (action === "hangup" || action === "end") {
          const call = await service.hangup(id);
          return send({ id, state: call.state });
        }
      }
      throw new CallError(404, "Unknown route");
    } catch (error) {
      if (response.headersSent || response.destroyed) return true;
      if (error instanceof CallError) {
        return send({ error: error.message, requiredNotice: error.requiredNotice,
          requireConsentConfirmation: error.requireConsentConfirmation }, error.status);
      }
      return send({ error: "Call operation failed" }, 500);
    }
  };
}
