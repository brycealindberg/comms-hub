import { recordingPolicyFrom } from "./recording.ts";
import type { CallJoinGrant, CallRecord, CallRingEvent, CallTrack, CallsApiClient } from "./types.ts";

export { createDemoCallsApiClient, type DemoCallsApiClient } from "./demo.ts";

export interface HttpCallsOptions {
  baseUrl: string;
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Optional override for hosts with custom recording storage. */
  getTrack?: CallsApiClient["getTrack"];
  fetch?: typeof fetch;
}

class CallsDisabledError extends Error {}

async function readEvents(
  response: Response,
  signal: AbortSignal,
  emit: (event: CallRingEvent) => void,
  ready: () => void,
) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new Error("Missing call event stream");
  }
  ready();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (signal.aborted) return;
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        let call: CallRecord;
        try {
          call = JSON.parse(data);
        } catch {
          continue;
        }
        if (!call?.id || !call.state) continue;
        const type =
          call.endedAt != null
            ? "ended"
            : call.state === "ringing" && call.direction === "incoming"
              ? "ring"
              : "updated";
        emit({ type, call });
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function recordingObjectUrl(blob: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const url = URL.createObjectURL(blob);
  signal?.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
  return url;
}

export function createHttpCallsApiClient(options: HttpCallsOptions): Required<CallsApiClient> {
  const base = options.baseUrl.replace(/\/+$/, "").replace(/\/api$/, "") + "/api/calls";
  const send = options.fetch ?? fetch;
  const clientId =
    "web-" +
    (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10));
  async function sendRequest(
    path: string,
    token: string | null | undefined,
    accept: string,
    signal?: AbortSignal,
    body?: object,
    method = body ? "POST" : "GET",
  ) {
    signal?.throwIfAborted();
    const headers = new Headers({ Accept: accept });
    if (token) headers.set("Authorization", "Bearer " + token);
    if (body) headers.set("Content-Type", "application/json");
    const response = await send(base + path, {
      method,
      headers,
      signal: signal ?? AbortSignal.timeout(30000),
      redirect: "error",
      body: body && JSON.stringify(body),
    });
    if (!response.ok && (!path || path === "/events")) {
      if (response.status === 404 || (await response.json().catch(() => null))?.error === "calls_disabled") {
        throw new CallsDisabledError("Calls are disabled");
      }
    }
    if (response.status === 400 && path.endsWith("/consent") && method === "POST") {
      const policy = recordingPolicyFrom(await response.json().catch(() => null));
      if (policy) throw Object.assign(new Error("Recording notice changed"), policy);
    }
    if (!response.ok) throw new Error("Call request failed (" + response.status + ")");
    return response;
  }

  async function request(path: string, signal?: AbortSignal, body?: object, stream = false) {
    const accept = stream ? "text/event-stream" : "application/json";
    return sendRequest(path, await options.getToken?.(), accept, signal, body);
  }

  const path = (id: string) => "/" + encodeURIComponent(id);
  const audioPath = (id: string, trackId?: string) =>
    path(id) + (trackId === undefined ? "" : "/tracks" + path(trackId)) + "/audio";
  return {
    async getSetupStatus(signal) {
      return (await request("/setup-status", signal)).json();
    },
    async updateSettings(patch) {
      const token = await options.getToken?.();
      const response = await sendRequest("/settings", token, "application/json", undefined, patch, "PATCH");
      return response.json();
    },
    async runSelfTest() {
      return (await request("/self-test", undefined, {})).json();
    },
    async listCalls(signal) {
      const data: unknown = await (await request("", signal)).json();
      if (!Array.isArray(data)) throw new Error("Call history unavailable");
      return data as CallRecord[];
    },
    async getCall(id, signal) {
      return (await request(path(id), signal)).json() as Promise<CallRecord>;
    },
    getTrack:
      options.getTrack ??
      (async (id, name, signal) => {
        const route = audioPath(id, name === "call.ogg" ? undefined : name);
        return (await sendRequest(route, await options.getToken?.(), "audio/*", signal)).blob();
      }),
    async getAudioBlobUrl(id, trackId, signal) {
      if (options.getTrack) {
        const name = trackId ?? "call.ogg";
        if (name !== "call.ogg" && name !== "remote.ogg" && name !== "local.ogg" && !/^track-\d+\.ogg$/.test(name)) {
          throw new Error("Unknown recording track");
        }
        return recordingObjectUrl(await options.getTrack(id, name as CallTrack["name"], signal), signal);
      }
      const route = audioPath(id, trackId);
      const token = await options.getToken?.();
      signal?.throwIfAborted();
      if (!token) return base + route;
      const response = await sendRequest(route, token, "audio/*", signal);
      return recordingObjectUrl(await response.blob(), signal);
    },
    async dial(input) {
      return (await request("/dial", undefined, input)).json() as Promise<CallRecord>;
    },
    async join(id) {
      return (await request(path(id) + "/join", undefined, { clientId })).json() as Promise<CallJoinGrant>;
    },
    async confirmConsent(id, notice, confirmed = true) {
      const body = confirmed ? { granted: true, notice } : { manual: true, notice };
      return (await request(path(id) + "/consent", undefined, body)).json() as Promise<CallRecord>;
    },
    async decline(id) {
      await request(path(id) + "/decline", undefined, {});
    },
    async hangup(id) {
      await request(path(id) + "/hangup", undefined, {});
    },
    subscribeCallEvents(onEvent, onConnection) {
      const controller = new AbortController();
      const { signal } = controller;
      let timer: ReturnType<typeof setTimeout>;
      let delay = 1000;
      async function connect() {
        try {
          const response = await request("/events", signal, undefined, true);
          if (signal.aborted) return;
          await readEvents(
            response,
            signal,
            (event) => {
              delay = 1000;
              onEvent(event);
            },
            () => onConnection?.(true),
          );
        } catch (error) {
          if (signal.aborted || error instanceof CallsDisabledError) return;
        }
        if (signal.aborted) return;
        onConnection?.(false);
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      }
      void connect();
      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    },
  };
}

export { createHttpCallsApiClient as createCallsApiClient };
