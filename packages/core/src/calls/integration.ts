import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CallsAdapter } from "@comms-hub/adapter-calls";
import {
  ApnsVoipNotifier, CallsService, CallsStore, LiveKitMediaEngine, MatrixRtcCallSource,
  MatrixRtcJwtFocus, PerTrackWhisperTranscriber, WebhookCallNotifier, parseNativeRecording,
  type CallNotifier, type CallRecorder, type CallSetupCheck, type CompletedCall,
} from "@comms-hub/calls";
import type { CommsHub } from "../supervisor/hub.ts";
import { whatsAppDirectory } from "./directory.ts";
import { hasRecordingNotice, type CallsConfig } from "../config.ts";

function required(value: string | undefined, field: string) {
  if (!value?.trim()) throw new Error("Missing calls." + field);
  return value.trim();
}

function recorderClient(config: CallsConfig, media: LiveKitMediaEngine, send: typeof fetch): CallRecorder | undefined {
  if (!config.recorderUrl) {
    if (config.autoRecordDefault) throw new Error("Missing calls.recorderUrl");
    return;
  }
  const base = config.recorderUrl.replace(/\/+$/, "");
  const key = required(config.recorderApiKey, "recorderApiKey");
  const callback = required(config.recorderCallbackBaseUrl, "recorderCallbackBaseUrl").replace(/\/+$/, "");
  async function post(path: string, data: object) {
    const response = await send(base + "/recordings/" + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Recorder HTTP " + response.status);
  }
  return {
    reportsStatus: true,
    async startRecording({ id }, notice) {
      const token = media.mintParticipantToken({
        room: id, identity: "recorder-" + id, hidden: notice === "off", recorder: true,
        canSubscribe: true, canPublish: notice !== "off", canPublishData: false,
      });
      await post("start", {
        callId: id, roomName: id, token, livekitUrl: config.livekitUrl,
        consentBeep: notice !== "off", consentNotice: notice,
        callbackUrl: callback + "/api/calls/" + id + "/recording-complete", callbackToken: key,
      });
    },
    stopRecording: call => post(call.id + "/stop", {}),
    parseRecordingIngest: parseNativeRecording,
  };
}

async function diagnostics(config: CallsConfig, send: typeof fetch): Promise<CallSetupCheck[]> {
  async function probe(id: "livekit" | "recorder" | "whisper" | "matrix", label: string,
    endpoint: string | undefined, success: string, action: string): Promise<CallSetupCheck> {
    if (!endpoint) {
      if (id === "matrix") return { id, label, status: "optional", summary: "You can call without connecting Matrix." };
      return { id, label, status: "attention", summary: "This still needs to be set up.", action };
    }
    const failure: CallSetupCheck = {
      id, label, status: id === "matrix" ? "attention" : "error",
      summary: "This service didn't respond as expected.", action,
    };
    try {
      const url = new URL(endpoint.replace(/^ws(s?):/, "http$1:"));
      if (id === "recorder") url.pathname = url.pathname.replace(/\/+$/, "") + "/health";
      if (id === "whisper") url.pathname = "/health";
      if (id === "matrix") url.pathname = "/_matrix/federation/v1/openid/userinfo";
      url.search = id === "matrix" ? "access_token=setup-check" : "";
      url.hash = "";
      const response = await send(url, {
        method: "GET", signal: AbortSignal.timeout(3000), redirect: "error",
        headers: id === "recorder" ? { Authorization: "Bearer " + required(config.recorderApiKey, "recorderApiKey") } : {},
      });
      if (response.ok && (id === "recorder" || id === "whisper")) {
        const body = await response.json();
        if (id === "recorder" ? body?.status !== "ok" : body?.ok !== true) return failure;
      } else {
        await response.body?.cancel();
      }
      // Only a homeserver that checks identities turns a made-up token away with 401. Without that check no call connects.
      const ready = id === "matrix" ? response.status === 401 : response.ok;
      return ready ? { id, label, status: "ready", summary: success } : failure;
    } catch {
      return failure;
    }
  }

  return Promise.all([
    probe("livekit", "Call audio", config.livekitUrl, "The call server is responding.",
      "Check that LiveKit is running and try again."),
    probe("recorder", "Call recording", config.recorderUrl, "The recorder is ready to save calls.",
      "Check that the recorder is running and connected to the hub."),
    probe("whisper", "Transcription", config.whisperUrl, "Whisper is ready to turn speech into text.",
      "Check that Whisper is running and has finished loading."),
    config.apnsKeyPath
      ? { id: "apns", label: "iPhone ringing", status: "ready", summary: "Incoming call alerts are set up." }
      : { id: "apns", label: "iPhone ringing", status: "optional", summary: "You can still answer calls in your browser." },
    probe("matrix", "Matrix calling", config.matrixHomeserverUrl, "Your Matrix server can confirm who joins a call.",
      "Check that your Matrix server is running and allows OpenID identity checks (federation API)."),
  ]);
}

function completionHandler(hub: CommsHub, mediaDir: string) {
  const account = hub.config.channels.calls?.accountId;
  const adapter = new CallsAdapter({ accountId: typeof account === "string" ? account : undefined });
  return async ({ call, recordings }: CompletedCall) => {
    const mix = recordings.find(track => track.name === "call.ogg");
    if (!mix && !call.transcript?.text) return;
    const [event] = await adapter.handleWebhook({
      channel: "calls", headers: {},
      body: {
        id: call.id, source: "livekit", participants: [call.contact], ts: call.createdAt,
        direction: call.direction, durationSeconds: ((call.endedAt ?? call.createdAt) - call.createdAt) / 1000,
        text: call.transcript?.text || "Recorded call with " + (call.contactName ?? call.contact), status: call.recordingStatus ?? call.state,
      },
    });
    if (!event) throw new Error("Missing call message");
    const attachments = mix ? [await hub.media.registerCallMix(
      join(mediaDir, call.id, mix.name), mix.audio, event.message.externalId, call.transcript?.text || null,
    )] : [];
    const message = { ...event.message, attachments };
    const row = hub.store.findExternalMessage(event.channel, event.accountId, message.externalId);
    const previous = row && hub.store.getMessageById(String(row.id));
    if (previous && !previous.deleted && previous.text === message.text && previous.ts === message.ts &&
        previous.sender === message.sender && isDeepStrictEqual(previous.extra, message.extra) &&
        isDeepStrictEqual(previous.attachments, attachments)) return;
    hub.ingestInboundEvent({ ...event, message });
  };
}

export function createCallsIntegration(hub: CommsHub, send: typeof fetch = fetch) {
  const config = hub.config.calls;
  if (!config?.enabled) return;
  const { dbPath: hubDb } = hub.config.server;
  const dbPath = config.dbPath ?? (hubDb === ":memory:" ? hubDb : join(dirname(hubDb), "calls.sqlite"));
  const mediaDir = config.audioDir ?? join(dirname(dbPath), "calls-audio");
  const url = required(config.livekitUrl, "livekitUrl");
  const livekitUrl = config.livekitPublicUrl ?? url;
  const media = new LiveKitMediaEngine({
    url, apiKey: required(config.livekitApiKey, "livekitApiKey"),
    apiSecret: required(config.livekitApiSecret, "livekitApiSecret"), fetch: send,
  });
  const recorder = recorderClient(config, media, send);
  if (recorder && config.recorderApiKey === hub.config.auth.bearerToken) {
    throw new Error("Use separate hub and recorder credentials");
  }
  if (config.clientToken && (config.clientToken === hub.config.auth.bearerToken ||
    (config.recorderApiKey && config.clientToken === config.recorderApiKey))) {
    throw new Error("Use a dedicated calls client credential separate from hub and recorder tokens");
  }
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const store = new CallsStore(dbPath);
  try {
    const notifiers: CallNotifier[] = [];
    if (config.apnsKeyPath) notifiers.push(new ApnsVoipNotifier({
      privateKey: readFileSync(config.apnsKeyPath, "utf8"), keyId: required(config.apnsKeyId, "apnsKeyId"),
      teamId: required(config.apnsTeamId, "apnsTeamId"), bundleId: required(config.apnsBundleId, "apnsBundleId"),
      sandbox: config.apnsSandbox, devices: store,
    }));
    if (config.webhookUrl) notifiers.push(new WebhookCallNotifier({
      url: config.webhookUrl, secret: required(config.webhookSecret, "webhookSecret"), fetch: send,
    }));
    const consent = config.consentPolicy ?? "announcement";
    const policy = typeof consent === "string" ? { mode: consent } : consent;
    const matrixFocusUrl = config.matrixFocusUrl
      ?? (config.recorderCallbackBaseUrl ? config.recorderCallbackBaseUrl.replace(/\/+$/, "") + "/livekit/jwt" : undefined);
    const service = new CallsService({
      store, media, mediaDir, livekitUrl, recorder, notifiers, directory: whatsAppDirectory(hub.store),
      requireNoticeConfirmation: config.requireNoticeConfirmation ?? hasRecordingNotice(policy),
      retentionDays: config.retentionDays ?? 0,
      diagnostics: () => diagnostics(config, send),
      autoRecordDefault: config.autoRecordDefault === true,
      consent: policy,
      maxRecordingBytes: config.maxRecordingUploadBytes ?? 256 * 1024 * 1024,
      transcriber: config.whisperUrl
        ? new PerTrackWhisperTranscriber({ endpoint: config.whisperUrl, fetch: send }) : undefined,
      sources: [new MatrixRtcCallSource("matrix-rtc", config.matrixHomeserverUrl ? {
        homeserverUrl: config.matrixHomeserverUrl,
        accessToken: config.matrixAccessToken,
        focusUrl: matrixFocusUrl,
        fetch: send,
      } : undefined), {
        id: "webrtc", kind: "webrtc-room", normalize: () => null, async dial(_contact, room) { return room; },
      }],
      onCallCompleted: completionHandler(hub, mediaDir),
      onError: () => console.error("comms-hub: call provider request failed"),
    });
    const homeserver = config.matrixHomeserverUrl;
    const names = config.matrixAllowedHomeservers;
    const focus = homeserver ? new MatrixRtcJwtFocus({
      calls: service, media, publicLiveKitUrl: livekitUrl, fetch: send,
      matrixHomeservers: Object.fromEntries((names?.length ? names : [new URL(homeserver).host])
        .map(name => [name, homeserver])),
      serviceToken: required(config.matrixAccessToken, "matrixAccessToken"),
    }) : undefined;
    let cleanup = Promise.resolve();
    const expire = () => {
      cleanup = cleanup.then(async () => {
        const retention = service.getSettings().retentionDays;
        if (retention > 0) await service.expireAudio(Date.now() - retention * 86400000);
      }).catch(() => console.error("comms-hub: could not expire call audio"));
    };
    const timer = setInterval(expire, 3600000).unref();
    expire();
    let sweep: Promise<void> | undefined;
    const reconcile = () => {
      if (sweep) return;
      const now = Date.now();
      sweep = service.expireRinging(now - (config.ringingTimeoutMs ?? 90000))
        .then(() => service.reconcileStaleRecordings(now - (config.recordingStartTimeoutMs ?? 90000),
          now - (config.recordingProcessingTimeoutMs ?? 3600000)))
        .catch(() => console.error("comms-hub: could not reconcile calls"))
        .finally(() => { sweep = undefined; });
    };
    const watchdog = setInterval(reconcile, 15000).unref();
    reconcile();
    return { service, focus, async close() {
      clearInterval(timer);
      clearInterval(watchdog);
      await Promise.all([cleanup, sweep]);
      store.db.close();
    } };
  } catch (error) {
    store.db.close();
    throw error;
  }
}
