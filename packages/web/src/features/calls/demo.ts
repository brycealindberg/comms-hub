import type { CallRecord, CallRingEvent, CallsApiClient, CallRtcAdapter, CallTrack, CallSettings, CallSetupStatus } from "./types.ts";
import { needsConfirmation } from "./recording.ts";
import { demoAudio } from "./demoAudio.ts";

const turns = [
  { start: 0, end: 3, speaker: "Speaker A", text: "Can you hear the test signal on both channels?" },
  { start: 3, end: 6, speaker: "Speaker B", text: "Yes. The return channel sounds clear." },
  { start: 6, end: 10, speaker: "Speaker A", text: "I’ll switch to the backup microphone now." },
  {
    start: 10,
    end: 14,
    speaker: "Speaker B",
    text: "That one is a little quieter. Can you raise the level?",
  },
  { start: 14, end: 17, speaker: "Speaker A", text: "How does that sound?" },
  { start: 17, end: 20, speaker: "Speaker B", text: "Both levels match. We’re ready to record." },
];

export interface DemoCallsApiClient extends CallsApiClient {
  getSetupStatus(signal?: AbortSignal): Promise<CallSetupStatus>;
  updateSettings(patch: Partial<CallSettings>): Promise<CallSettings>;
  runSelfTest: NonNullable<CallsApiClient["runSelfTest"]>;
  confirmConsent: NonNullable<CallsApiClient["confirmConsent"]>;
  simulateRing(): CallRecord;
  rtc: CallRtcAdapter;
}

export function createDemoCallsApiClient(): DemoCallsApiClient {
  const listeners = new Set<(event: CallRingEvent) => void>();
  let settings: CallSettings = {
    autoRecord: true,
    consentMode: "beep",
    requireConsentConfirmation: false,
    retentionDays: 90,
  };
  function setup(): CallSetupStatus {
    const requiresConfirmation = needsConfirmation(settings);
    const ready = settings.autoRecord && !requiresConfirmation;
    return {
      ready,
      livekitPublicUrl: null,
      settings: { ...settings },
      checks: [
        { id: "livekit", label: "Calls", status: "ready", summary: "You can make and answer calls." },
        { id: "recorder", label: "Recording", status: "ready", summary: "Your calls can be saved." },
        { id: "whisper", label: "Transcripts", status: "ready", summary: "You’ll see who said what in your inbox." },
        { id: "apns", label: "iPhone alerts", status: "optional", summary: "You can answer here without phone alerts." },
        { id: "matrix", label: "WhatsApp", status: "optional", summary: "You can make calls without WhatsApp." },
        {
          id: "autoRecord",
          label: "Automatic recording",
          status: ready ? "ready" : "attention",
          summary: !settings.autoRecord ? "Automatic recording is off."
            : requiresConfirmation ? "Recording waits for your confirmation."
            : "Recording starts when you join.",
          ...(!settings.autoRecord && { action: "Turn on automatic recording below." }),
        },
      ],
    };
  }
  let sequence = 0;
  const calls: CallRecord[] = [];
  function create(
    sourceId: string,
    contact: string,
    direction: CallRecord["direction"],
    state: CallRecord["state"],
  ) {
    const id = "sample-" + ++sequence;
    const createdAt = Date.UTC(2026, 0, 1, 9, sequence * 12);
    const call: CallRecord = {
      id,
      externalId: id,
      contact,
      sourceId,
      direction,
      state,
      createdAt,
      endedAt: state === "ringing" ? null : createdAt + 20000,
      transcript: null,
    };
    calls.unshift(call);
    return call;
  }
  create("sip", "Studio intercom", "incoming", "declined");
  create("webrtc", "Review room", "outgoing", "transcribing");
  create("whatsapp", "Support desk", "incoming", "missed");
  const sample = create("webrtc", "Sound check", "outgoing", "completed");
  sample.transcript = { turns, text: turns.map((turn) => turn.text).join("\n") };
  sample.tracks = [
    { name: "call.ogg", speaker: null, size: 160044 },
    { name: "remote.ogg", speaker: "Speaker A", size: 160044 },
    { name: "local.ogg", speaker: "Speaker B", size: 160044 },
  ];

  function find(id: string, state?: CallRecord["state"]) {
    const call = calls.find((item) => item.id === id);
    if (!call || (state && call.state !== state)) throw new Error("Call unavailable");
    return call;
  }
  function snapshot(call: CallRecord) {
    return {
      ...structuredClone(call),
      autoRecord: settings.autoRecord,
      requireConsentConfirmation: needsConfirmation(settings),
    };
  }
  function notify(type: CallRingEvent["type"], call: CallRecord) {
    for (const listener of listeners) listener({ type, call: snapshot(call) });
  }
  function finish(call: CallRecord, state: CallRecord["state"]) {
    call.state = state;
    call.endedAt = call.createdAt + 1000;
    notify("ended", call);
  }

  return {
    async getSetupStatus(signal) {
      signal?.throwIfAborted();
      return setup();
    },
    async updateSettings(patch) {
      settings = { ...settings, ...patch };
      if (settings.consentMode === "off") settings.requireConsentConfirmation = false;
      for (const call of calls) {
        if (call.state === "ringing" && call.endedAt === null) notify("updated", call);
      }
      return { ...settings };
    },
    async runSelfTest() {
      const { ready, checks } = setup();
      return {
        ok: ready,
        testedAt: Date.now(),
        summary: ready ? "Your demo setup is ready." : "Check your recording settings below.",
        checks,
      };
    },
    rtc: {
      async connect() {
        return { async setMuted() {}, disconnect() {} };
      },
    },
    async listCalls() {
      return calls.map(snapshot);
    },
    async getCall(id) {
      return snapshot(find(id));
    },
    async getTrack(id, name: CallTrack["name"]) {
      const track = find(id).tracks?.find((item) => item.name === name);
      if (!track) throw new Error("Track unavailable");
      return demoAudio(turns, track.speaker ?? undefined);
    },
    simulateRing() {
      const call = create("whatsapp", "Test line", "incoming", "ringing");
      notify("ring", call);
      return snapshot(call);
    },
    async dial({ sourceId, contact }) {
      return snapshot(create(sourceId, contact, "outgoing", "ringing"));
    },
    async join(id) {
      const call = find(id, "ringing");
      const { autoRecord, consentMode } = settings;
      const requireConsentConfirmation = needsConfirmation(settings);
      const recording = autoRecord && !requireConsentConfirmation;
      call.state = recording ? "recording" : "active";
      call.recordingStatus = recording ? "recording" : null;
      notify("updated", call);
      return {
        call: snapshot(call), room: id, token: "demo", consent: consentMode,
        canRecord: true, requireConsentConfirmation,
      };
    },
    async confirmConsent(id, notice, confirmed = true) {
      const call = find(id, "active");
      const requireConsentConfirmation = needsConfirmation(settings);
      const policy = { requiredNotice: settings.consentMode, requireConsentConfirmation };
      if (!confirmed && requireConsentConfirmation) {
        throw Object.assign(new Error("Confirm consent before recording"), policy);
      }
      if (notice !== settings.consentMode) throw Object.assign(new Error("Confirm the required notice"), policy);
      call.state = "recording";
      call.recordingStatus = "recording";
      notify("updated", call);
      return snapshot(call);
    },
    async decline(id) {
      finish(find(id, "ringing"), "declined");
    },
    async hangup(id) {
      const call = find(id);
      if (call.endedAt !== null) throw new Error("Call already ended");
      if (call.recordingStatus === "recording") {
        call.recordingStatus = "completed";
        call.tracks = structuredClone(sample.tracks);
        call.transcript = structuredClone(sample.transcript);
      }
      finish(call, "completed");
    },
    subscribeCallEvents(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
